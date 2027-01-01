#!/usr/bin/env python3
# Native PipeWire ScreenCast + PipeWire audio replay recorder (monotonic ring buffer in /dev/shm).
import argparse, collections, datetime, json, os, re, shutil, signal, subprocess, sys, threading, time, uuid
import gi
gi.require_version('Gio', '2.0')
gi.require_version('Gst', '1.0')
gi.require_version('GstVideo', '1.0')
from gi.repository import Gio, GLib, Gst, GstVideo

Gst.init(None)
PORTAL = ('org.freedesktop.portal.Desktop', '/org/freedesktop/portal/desktop', 'org.freedesktop.portal.ScreenCast')
TOKEN_FILE = os.path.expanduser('~/.config/medal-recorder/screencast_token')

def log(*a):
    print('[pw-capture]', *a, flush=True)

def portal_call(bus, method, args):
    loop = GLib.MainLoop()
    out = {}
    token = f'medal_{uuid.uuid4().hex[:12]}'
    sender = bus.get_unique_name()[1:].replace('.', '_')
    req_path = f'/org/freedesktop/portal/desktop/request/{sender}/{token}'

    def on_response(_conn, _sender, _path, _iface, _sig, params):
        out['code'], out['results'] = params.unpack()
        loop.quit()

    sub = bus.signal_subscribe(PORTAL[0], 'org.freedesktop.portal.Request', 'Response',
                               req_path, None, Gio.DBusSignalFlags.NONE, on_response)
    try:
        opts = args[-1]
        opts['handle_token'] = GLib.Variant('s', token)
        bus.call_sync(PORTAL[0], PORTAL[1], PORTAL[2], method,
                      GLib.Variant(*_sig_and_val(method, args)),
                      GLib.VariantType('(o)'), Gio.DBusCallFlags.NONE, -1, None)
        GLib.timeout_add_seconds(120, loop.quit)
        loop.run()
    finally:
        bus.signal_unsubscribe(sub)
    if out.get('code', 1) != 0:
        raise RuntimeError(f'{method} rejected or cancelled (code={out.get("code")})')
    return out['results']

def _sig_and_val(method, args):
    if method == 'CreateSession': return ('(a{sv})', args)
    if method == 'SelectSources': return ('(oa{sv})', args)
    if method == 'Start': return ('(osa{sv})', args)
    raise ValueError(method)

def open_screencast(no_cursor=False):
    bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    saved = None
    try:
        saved = open(TOKEN_FILE, encoding='utf-8').read().strip() or None
    except OSError:
        pass

    for attempt in (1, 2):
        sess_tok = f'medal_sess_{uuid.uuid4().hex[:12]}'
        res = portal_call(bus, 'CreateSession', ({'session_handle_token': GLib.Variant('s', sess_tok)},))
        session = res.get('session_handle') or f'/org/freedesktop/portal/desktop/session/{bus.get_unique_name()[1:].replace(".", "_")}/{sess_tok}'
        sel = {
            'types': GLib.Variant('u', 1 | 2),  # monitor or window
            'multiple': GLib.Variant('b', False),
            'cursor_mode': GLib.Variant('u', 1 if no_cursor else 2),
            'persist_mode': GLib.Variant('u', 2),
        }
        if saved:
            sel['restore_token'] = GLib.Variant('s', saved)
        try:
            portal_call(bus, 'SelectSources', (session, sel))
            started = portal_call(bus, 'Start', (session, '', {}))
            break
        except Exception:
            try:
                bus.call_sync(PORTAL[0], session, 'org.freedesktop.portal.Session', 'Close',
                              None, None, Gio.DBusCallFlags.NONE, -1, None)
            except Exception:
                pass
            if not saved or attempt == 2:
                raise
            log('stale restore token rejected, re-prompting once')
            saved = None
            try: os.remove(TOKEN_FILE)
            except OSError: pass

    if tok := started.get('restore_token'):
        os.makedirs(os.path.dirname(TOKEN_FILE), exist_ok=True)
        with open(TOKEN_FILE, 'w', encoding='utf-8') as f:
            f.write(tok)

    streams = started.get('streams') or []
    if not streams:
        raise RuntimeError('ScreenCast returned no PipeWire streams')
    node_id = streams[0][0]
    ret, fds = bus.call_with_unix_fd_list_sync(
        PORTAL[0], PORTAL[1], PORTAL[2], 'OpenPipeWireRemote',
        GLib.Variant('(oa{sv})', (session, {})), GLib.VariantType('(h)'),
        Gio.DBusCallFlags.NONE, -1, None, None)
    pw_fd = os.dup(fds.get(ret.unpack()[0]))
    return bus, session, pw_fd, node_id

def video_encoders(fps, kbps):
    # 0.5s GOP so keyframes land every ~0.5s even under variable framerate
    gop = max(15, fps // 2)
    candidates = [
        ('nvautogpuh264enc', f'nvautogpuh264enc bitrate={kbps} gop-size={gop} bframes=0 zerolatency=true'),
        ('nvh264enc', f'nvh264enc bitrate={kbps} gop-size={gop} bframes=0 zerolatency=true'),
        ('vah264enc', f'vah264enc bitrate={kbps} key-int-max={gop} b-frames=0'),
        ('vaapih264enc', f'vaapih264enc bitrate={kbps} keyframe-period={gop} max-bframes=0'),
        ('x264enc', f'x264enc bitrate={kbps} key-int-max={gop} bframes=0 tune=zerolatency speed-preset=ultrafast'),
        ('openh264enc', f'openh264enc bitrate={kbps * 1000} gop-size={gop}'),
    ]
    return [spec for name, spec in candidates if Gst.ElementFactory.find(name)]

def audio_encoder():
    for name in ('fdkaacenc', 'avenc_aac', 'voaacenc'):
        if Gst.ElementFactory.find(name):
            return f'{name} bitrate=160000'
    raise RuntimeError('no GStreamer AAC encoder installed (fdkaacenc / avenc_aac)')

class SegmentRing:
    # Tracks closed MPEG-TS segments monotonically by wall-clock time (splitmuxsink's own max-files
    # wraps indices modulo max-files, which scrambles lexical order once the buffer fills).
    def __init__(self, shm_dir, keep_seconds, slow_threshold=0.85, on_degraded=None):
        self.shm_dir = shm_dir
        self.keep_seconds = keep_seconds
        self.slow_threshold = slow_threshold
        self.on_degraded = on_degraded
        self.cond = threading.Condition()
        self.closed = collections.deque()  # (start_mono, end_mono, path)
        self.active = {'id': -1, 'start': 0.0, 'path': ''}
        self.gen = 0
        self.slow_streak = 0
        self.last_reset = 0.0

    def next_generation(self):
        with self.cond:
            self.gen += 1
            self.active = {'id': -1, 'start': 0.0, 'path': ''}
            self.slow_streak = 0
            self.last_reset = time.monotonic()

    def on_format_location(self, _mux, fragment_id):
        now = time.monotonic()
        trigger_dur = None
        with self.cond:
            if self.active['id'] >= 0:
                seg_dur = now - self.active['start']
                self.closed.append((self.active['start'], now, self.active['path']))
                while len(self.closed) > 6 and (now - self.closed[0][1]) > self.keep_seconds:
                    _, _, old_path = self.closed.popleft()
                    try: os.remove(old_path)
                    except OSError: pass
                if seg_dur > self.slow_threshold:
                    self.slow_streak += 1
                else:
                    self.slow_streak = 0
                if self.slow_streak >= 8 and self.on_degraded and (now - self.last_reset) > 60.0:
                    self.slow_streak = 0
                    self.last_reset = now
                    trigger_dur = seg_dur
                self.cond.notify_all()
            path = os.path.join(self.shm_dir, f'g{self.gen:03d}_seg_{fragment_id:08d}.ts')
            self.active = {'id': fragment_id, 'start': now, 'path': path}
        if trigger_dur is not None:
            self.on_degraded(trigger_dur)
        return path

    def flush_and_select(self, mux, seconds):
        with self.cond:
            cur_id = self.active['id']
        def trigger_split():
            vpad = mux.get_static_pad('video')
            peer = vpad.get_peer() if vpad else None
            if peer:
                peer.send_event(GstVideo.video_event_new_upstream_force_key_unit(Gst.CLOCK_TIME_NONE, True, 0))
            mux.emit('split-now')
            return False
        GLib.idle_add(trigger_split)
        with self.cond:
            self.cond.wait_for(lambda: self.active['id'] > cur_id, timeout=1.0)
            now = time.monotonic()
            cutoff = now - seconds - 2.5
            selected = [p for (_s, end, p) in self.closed if end >= cutoff]
            # If split timed out (e.g. paused stream), also append current active segment bytes
            if self.active['id'] == cur_id and self.active['path']:
                selected.append(self.active['path'])
            return selected

DISCORD_TOKENS = ('discord', 'vesktop', 'webcord', 'armcord', 'legcord', 'equibop', 'dorion')
BUS_SINKS = (
    ('game', 'medal_cap_game', 'Medal Game Capture'),
    ('discord', 'medal_cap_discord', 'Medal Discord Capture'),
    ('other', 'medal_cap_other', 'Medal System Capture'),
)

def _norm_tokens(items):
    tokens = set()
    for item in items:
        for t in re.split(r'[^a-z0-9]+', (item or '').lower()):
            if len(t) >= 3:
                tokens.add(t)
    return tokens

class AudioRouter:
    # Creates isolated null-sink capture buses and mirrors each PipeWire playback stream
    # into game / discord / other via pw-link without moving user audio or adding latency.
    def __init__(self, game_terms=()):
        self.mod_ids = []
        self.game_tokens = _norm_tokens(game_terms)
        self.lock = threading.Lock()
        self.stop_evt = threading.Event()
        self.thread = None
        self.links = {}  # node_id -> (bucket, [(src_port_id, dst_port_id)])

    def start(self):
        if not (shutil.which('pactl') and shutil.which('pw-dump') and shutil.which('pw-link')):
            log('per-app audio routing unavailable (missing pactl/pw-dump/pw-link), falling back')
            return False
        try:
            for _bucket, sink_name, desc in BUS_SINKS:
                res = subprocess.run(
                    ['pactl', 'load-module', 'module-null-sink',
                     f'sink_name={sink_name}',
                     f'sink_properties=device.description="{desc}"'],
                    capture_output=True, text=True, check=True,
                )
                mod_id = res.stdout.strip()
                if mod_id:
                    self.mod_ids.append(mod_id)
            time.sleep(0.15)
            self.sync_once()
        except Exception as e:
            log('per-app audio routing setup failed:', e)
            self.stop()
            return False
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()
        return True

    def set_game_terms(self, terms):
        with self.lock:
            self.game_tokens = _norm_tokens(terms)
        log('audio router game match updated:', sorted(self.game_tokens) or ['<none>'])
        if self.thread:
            threading.Thread(target=self.sync_once, daemon=True).start()

    def _classify(self, props):
        hay = ' '.join(filter(None, (
            props.get('application.name'),
            props.get('application.process.binary'),
            props.get('node.name'),
        ))).lower()
        if any(tok in hay for tok in DISCORD_TOKENS):
            return 'discord'
        with self.lock:
            gtoks = self.game_tokens
        if gtoks:
            hay_norm = re.sub(r'[^a-z0-9]+', ' ', hay)
            if any(tok in hay_norm for tok in gtoks):
                return 'game'
        return 'other'

    def sync_once(self):
        try:
            raw = subprocess.check_output(['pw-dump'], text=True, stderr=subprocess.DEVNULL)
            objs = json.loads(raw)
        except Exception:
            return

        bus_ports = {}  # bucket -> {'FL': id, 'FR': id}
        stream_nodes = {}  # node_id -> props
        node_out_ports = collections.defaultdict(list)  # node_id -> [(port_id, channel)]
        sink_names = {name: bucket for bucket, name, _ in BUS_SINKS}

        for o in objs:
            otype = o.get('type')
            props = o.get('info', {}).get('props', {})
            if otype == 'PipeWire:Interface:Node':
                if props.get('media.class') == 'Stream/Output/Audio':
                    nname = props.get('node.name') or ''
                    if not nname.startswith('medal_'):
                        stream_nodes[o['id']] = props
            elif otype == 'PipeWire:Interface:Port':
                if props.get('port.direction') == 'in':
                    alias = props.get('port.alias') or ''
                    opath = props.get('object.path') or ''
                    for sname, bucket in sink_names.items():
                        if sname in alias or sname in opath:
                            ch = props.get('audio.channel')
                            if ch:
                                bus_ports.setdefault(bucket, {})[ch] = o['id']
                elif props.get('port.direction') == 'out':
                    nid = props.get('node.id')
                    if nid is not None:
                        node_out_ports[nid].append((o['id'], props.get('audio.channel') or ''))

        if len(bus_ports) < len(BUS_SINKS):
            return

        active_ids = set(stream_nodes.keys())
        for nid in list(self.links.keys()):
            if nid not in active_ids:
                del self.links[nid]

        for nid, props in stream_nodes.items():
            bucket = self._classify(props)
            out_ports = node_out_ports.get(nid, [])
            if not out_ports:
                continue
            dst_map = bus_ports.get(bucket, {})
            desired = []
            for pid, ch in out_ports:
                if ch == 'MONO':
                    for target_ch in ('FL', 'FR'):
                        if target_ch in dst_map:
                            desired.append((pid, dst_map[target_ch]))
                elif ch in dst_map:
                    desired.append((pid, dst_map[ch]))
                elif len(out_ports) == 1:
                    for target_ch in ('FL', 'FR'):
                        if target_ch in dst_map:
                            desired.append((pid, dst_map[target_ch]))
            prev_bucket, prev_pairs = self.links.get(nid, (None, []))
            if prev_bucket == bucket and set(prev_pairs) == set(desired):
                continue
            for sp, dp in set(prev_pairs) - set(desired):
                subprocess.run(['pw-link', '-d', str(sp), str(dp)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            kept = []
            for sp, dp in desired:
                if (sp, dp) in prev_pairs:
                    kept.append((sp, dp))
                else:
                    r = subprocess.run(['pw-link', str(sp), str(dp)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    if r.returncode == 0:
                        kept.append((sp, dp))
            if kept:
                self.links[nid] = (bucket, kept)
                if prev_bucket != bucket:
                    label = props.get('application.name') or props.get('node.name') or nid
                    log(f'audio route: {label} -> {bucket}')

    def _run(self):
        while not self.stop_evt.wait(1.0):
            self.sync_once()

    def stop(self):
        self.stop_evt.set()
        if self.thread:
            self.thread.join(timeout=1.5)
            self.thread = None
        for mod_id in reversed(self.mod_ids):
            subprocess.run(['pactl', 'unload-module', mod_id], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.mod_ids.clear()
        self.links.clear()

def build_pipeline(pw_fd, node_id, ring, args, per_app=False):
    aenc = audio_encoder()
    split_audio = bool(args.split_audio)
    if split_audio and per_app:
        # Track layout: 0=All Audio (mix), 1=Game Audio, 2=Discord, 3=System Audio, [4=Microphone]
        titles = ['All Audio', 'Game Audio', 'Discord', 'System Audio']
        parts = [
            f'audiomixer name=mix latency=50000000 ! audioconvert ! audioresample ! audio/x-raw,rate=48000,channels=2 '
            f'! {aenc} ! aacparse ! mux.audio_0 ',
            f'pulsesrc device="medal_cap_game.monitor" do-timestamp=true ! queue max-size-time=500000000 leaky=downstream '
            f'! audioconvert ! audioresample ! audio/x-raw,rate=48000,channels=2 ! tee name=game_tee '
            f'game_tee. ! queue max-size-time=500000000 leaky=downstream ! mix. '
            f'game_tee. ! queue max-size-time=500000000 leaky=downstream ! {aenc} ! aacparse ! mux.audio_1 ',
            f'pulsesrc device="medal_cap_discord.monitor" do-timestamp=true ! queue max-size-time=500000000 leaky=downstream '
            f'! audioconvert ! audioresample ! audio/x-raw,rate=48000,channels=2 ! tee name=disc_tee '
            f'disc_tee. ! queue max-size-time=500000000 leaky=downstream ! mix. '
            f'disc_tee. ! queue max-size-time=500000000 leaky=downstream ! {aenc} ! aacparse ! mux.audio_2 ',
            f'pulsesrc device="medal_cap_other.monitor" do-timestamp=true ! queue max-size-time=500000000 leaky=downstream '
            f'! audioconvert ! audioresample ! audio/x-raw,rate=48000,channels=2 ! tee name=sys_tee '
            f'sys_tee. ! queue max-size-time=500000000 leaky=downstream ! mix. '
            f'sys_tee. ! queue max-size-time=500000000 leaky=downstream ! {aenc} ! aacparse ! mux.audio_3 ',
        ]
        if args.mic:
            dev = '@DEFAULT_SOURCE@' if args.mic == 'default_input' else args.mic
            titles.append('Microphone')
            parts.append(
                f'pulsesrc device="{dev}" do-timestamp=true ! queue max-size-time=500000000 leaky=downstream '
                f'! audioconvert ! audioresample ! audio/x-raw,rate=48000,channels=2 ! volume volume={args.mic_gain:.3f} ! tee name=mic_tee '
                f'mic_tee. ! queue max-size-time=500000000 leaky=downstream ! mix. '
                f'mic_tee. ! queue max-size-time=500000000 leaky=downstream ! {aenc} ! aacparse ! mux.audio_4 '
            )
        audio_desc = ''.join(parts)
    elif split_audio and args.mic:
        titles = ['All Audio', 'System Audio', 'Microphone']
        dev = '@DEFAULT_SOURCE@' if args.mic == 'default_input' else args.mic
        audio_desc = (
            f'audiomixer name=mix latency=50000000 ! audioconvert ! audioresample ! audio/x-raw,rate=48000,channels=2 '
            f'! {aenc} ! aacparse ! mux.audio_0 '
            f'pulsesrc device="@DEFAULT_MONITOR@" do-timestamp=true ! queue max-size-time=500000000 leaky=downstream '
            f'! audioconvert ! audioresample ! audio/x-raw,rate=48000,channels=2 ! tee name=sys_tee '
            f'sys_tee. ! queue max-size-time=500000000 leaky=downstream ! mix. '
            f'sys_tee. ! queue max-size-time=500000000 leaky=downstream ! {aenc} ! aacparse ! mux.audio_1 '
            f'pulsesrc device="{dev}" do-timestamp=true ! queue max-size-time=500000000 leaky=downstream '
            f'! audioconvert ! audioresample ! audio/x-raw,rate=48000,channels=2 ! volume volume={args.mic_gain:.3f} ! tee name=mic_tee '
            f'mic_tee. ! queue max-size-time=500000000 leaky=downstream ! mix. '
            f'mic_tee. ! queue max-size-time=500000000 leaky=downstream ! {aenc} ! aacparse ! mux.audio_2 '
        )
    else:
        titles = []
        mic_branch = ''
        if args.mic:
            dev = '@DEFAULT_SOURCE@' if args.mic == 'default_input' else args.mic
            mic_branch = f'pulsesrc device="{dev}" do-timestamp=true ! queue max-size-time=500000000 leaky=downstream ! audioconvert ! audioresample ! audio/x-raw,rate=48000,channels=2 ! volume volume={args.mic_gain:.3f} ! mix. '
        audio_desc = (
            f'audiomixer name=mix latency=50000000 ! audioconvert ! audioresample ! audio/x-raw,rate=48000,channels=2 '
            f'! {aenc} ! aacparse ! mux.audio_0 '
            f'pulsesrc device="@DEFAULT_MONITOR@" do-timestamp=true ! queue max-size-time=500000000 leaky=downstream '
            f'! audioconvert ! audioresample ! audio/x-raw,rate=48000,channels=2 ! mix. '
            f'{mic_branch}'
        )

    has_cuda_upload = Gst.ElementFactory.find('cudaupload') is not None
    conv_threads = max(2, min(4, os.cpu_count() or 2))
    q_bufs = max(15, args.fps // 4)

    for venc in video_encoders(args.fps, args.bitrate):
        venc_name = venc.split()[0]
        if venc_name in ('nvautogpuh264enc', 'nvh264enc') and has_cuda_upload:
            vprep = f'queue max-size-buffers={q_bufs} leaky=downstream ! cudaupload'
            prep_label = 'cudaupload'
        else:
            vprep = f'videoconvert n-threads={conv_threads} ! video/x-raw,format=NV12 ! queue max-size-buffers={q_bufs} leaky=downstream'
            prep_label = f'videoconvert({conv_threads}t)'
        desc = (
            f'splitmuxsink name=mux max-size-time=500000000 max-files=0 muxer-factory=mpegtsmux '
            f'pipewiresrc fd={pw_fd} path={node_id} do-timestamp=false keepalive-time=0 resend-last=true '
            f'! video/x-raw,max-framerate={args.fps}/1 '
            f'! {vprep} ! {venc} ! h264parse config-interval=-1 ! mux.video '
            f'{audio_desc}'
        )
        pipe = Gst.parse_launch(desc)
        mux = pipe.get_by_name('mux')
        mux.connect('format-location', ring.on_format_location)
        if pipe.set_state(Gst.State.PLAYING) != Gst.StateChangeReturn.FAILURE:
            state_ret, _, _ = pipe.get_state(3 * Gst.SECOND)
            if state_ret != Gst.StateChangeReturn.FAILURE:
                log(f'capturing PipeWire node {node_id} at {args.fps}fps ({venc_name} + {prep_label}, tracks={titles or ["mixed"]})')
                return pipe, mux, titles
        pipe.set_state(Gst.State.NULL)
        log(f'encoder {venc_name} failed, trying next')
    raise RuntimeError('all H.264 encoders failed')

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', required=True)
    ap.add_argument('--replay', type=int, default=60)
    ap.add_argument('--default-length', type=float, default=30)
    ap.add_argument('--fps', type=int, default=60)
    ap.add_argument('--bitrate', type=int, default=15000)
    ap.add_argument('--mic', default='')
    ap.add_argument('--mic-gain', type=float, default=1.0)
    ap.add_argument('--split-audio', action='store_true')
    ap.add_argument('--game-match', action='append', default=[])
    ap.add_argument('--no-cursor', action='store_true')
    args = ap.parse_args()

    os.makedirs(args.out, exist_ok=True)
    shm_root = '/dev/shm' if os.path.isdir('/dev/shm') else '/tmp'
    shm_dir = os.path.join(shm_root, f'medal-pw-{os.getpid()}')
    os.makedirs(shm_dir, exist_ok=True)

    bus, session, pw_fd, node_id = None, None, -1, 0
    pipe, mux = None, None
    track_titles = []
    router = AudioRouter(args.game_match) if args.split_audio else None
    per_app = router.start() if router else False
    state = {'stop': False, 'restart': False}
    save_lock = threading.Lock()
    loop = GLib.MainLoop()

    def request_stop():
        state['stop'] = True
        GLib.idle_add(loop.quit)

    def on_degraded(seg_dur):
        if save_lock.locked() or state['stop'] or state['restart']:
            return
        log(f'stream pacing degraded ({seg_dur:.2f}s/seg), restarting PipeWire session')
        state['restart'] = True
        GLib.idle_add(loop.quit)

    gop = max(15, args.fps // 2)
    expected_seg = max(0.5, gop / args.fps)
    ring = SegmentRing(
        shm_dir,
        keep_seconds=max(args.replay, int(args.default_length)) + 15,
        slow_threshold=expected_seg * 1.7,
        on_degraded=on_degraded,
    )

    def save_clip(seconds):
        with save_lock:
            if not mux:
                return
            take = ring.flush_and_select(mux, seconds)
            if not take:
                log('no replay segments ready yet')
                return
            snap = os.path.join(shm_dir, 'snap.ts')
            try:
                with open(snap, 'wb') as out_f:
                    for s in take:
                        try:
                            with open(s, 'rb') as in_f:
                                shutil.copyfileobj(in_f, out_f)
                        except OSError:
                            pass
                if os.path.getsize(snap) == 0:
                    return
                stamp = datetime.datetime.now().strftime('%Y-%m-%d_%H-%M-%S_%f')[:-3]
                tmp_mp4 = os.path.join(args.out, f'.Medal_{stamp}.tmp.mp4')
                dst_mp4 = os.path.join(args.out, f'Medal_{stamp}.mp4')
                cmd = ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y',
                       '-sseof', f'-{seconds}', '-i', snap,
                       '-map', '0:v:0', '-map', '0:a',
                       '-c', 'copy', '-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart']
                for idx, title in enumerate(track_titles):
                    cmd += [
                        f'-disposition:a:{idx}', 'default' if idx == 0 else '0',
                        f'-metadata:s:a:{idx}', f'title={title}',
                        f'-metadata:s:a:{idx}', f'handler_name={title}',
                    ]
                cmd.append(tmp_mp4)
                if subprocess.run(cmd).returncode == 0 and os.path.exists(tmp_mp4):
                    os.replace(tmp_mp4, dst_mp4)
                    log('saved clip:', dst_mp4)
                else:
                    try: os.remove(tmp_mp4)
                    except OSError: pass
            finally:
                try: os.remove(snap)
                except OSError: pass

    def stdin_reader():
        for line in sys.stdin:
            raw = line.strip()
            parts = raw.split()
            if parts and parts[0] == 'SAVE':
                sec = float(parts[1]) if len(parts) > 1 else args.default_length
                threading.Thread(target=save_clip, args=(sec,), daemon=True).start()
            elif parts and parts[0] == 'GAME' and router:
                terms = [t for t in raw[4:].strip().split('|') if t]
                router.set_game_terms(terms)
        request_stop()

    signal.signal(signal.SIGUSR1, lambda *_: threading.Thread(target=save_clip, args=(args.default_length,), daemon=True).start())
    signal.signal(signal.SIGINT, lambda *_: request_stop())
    signal.signal(signal.SIGTERM, lambda *_: request_stop())
    threading.Thread(target=stdin_reader, daemon=True).start()

    try:
        while not state['stop']:
            state['restart'] = False
            bus, session, pw_fd, node_id = None, None, -1, 0
            pipe, mux = None, None
            try:
                bus, session, pw_fd, node_id = open_screencast(args.no_cursor)
                pipe, mux, track_titles = build_pipeline(pw_fd, node_id, ring, args, per_app=per_app)
                gst_bus = pipe.get_bus()
                gst_bus.add_signal_watch()
                def on_gst_msg(_bus, msg):
                    if msg.type == Gst.MessageType.ERROR:
                        err, dbg = msg.parse_error()
                        log('pipeline error:', err.message, dbg or '')
                        request_stop()
                    elif msg.type == Gst.MessageType.EOS:
                        request_stop()
                gst_bus.connect('message', on_gst_msg)
                loop.run()
            finally:
                with save_lock:
                    cur_pipe, pipe, mux = pipe, None, None
                if cur_pipe:
                    cur_pipe.set_state(Gst.State.NULL)
                if pw_fd >= 0:
                    try: os.close(pw_fd)
                    except OSError: pass
                if bus and session:
                    try:
                        bus.call_sync(PORTAL[0], session, 'org.freedesktop.portal.Session', 'Close',
                                      None, None, Gio.DBusCallFlags.NONE, -1, None)
                    except Exception:
                        pass
            if not state['restart'] or state['stop']:
                break
            ring.next_generation()
            time.sleep(0.5)
    finally:
        if router:
            router.stop()
        shutil.rmtree(shm_dir, ignore_errors=True)

if __name__ == '__main__':
    main()
