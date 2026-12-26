#!/bin/sh
# Rebuilds app/ (Medal's Electron app, patched for Linux) from the official nupkg. Re-run after bumping VERSION.
set -eu
cd "$(dirname "$0")"

VERSION="${MEDAL_VERSION:-2640.521.1}"
SHA256="${MEDAL_SHA256:-27a7b0c5b65ff21cd10f4f251e15557181aa94f5177187ee854c6d5a5a252edb}"
NUPKG=Medal-full.nupkg

if [ "$VERSION" = "latest" ]; then
  eval "$(python3 - <<'PY'
import json, urllib.request
data = json.load(urllib.request.urlopen('https://cdn.medal.tv/production/electron/releases.production.json'))
full = next(a for a in data['Assets'] if a.get('Type') == 'Full')
print(f"VERSION={full['Version']}")
print(f"SHA256={full['SHA256'].lower()}")
PY
)"
  echo "resolved latest Medal version: $VERSION ($SHA256)"
fi

if ! echo "$SHA256  $NUPKG" | sha256sum -c --status 2>/dev/null; then
  curl -fL -o "$NUPKG" "https://cdn.medal.tv/production/electron/Medal-$VERSION-production-full.nupkg"
  echo "$SHA256  $NUPKG" | sha256sum -c
fi

rm -rf pkg app
SEVENZ="$(command -v 7zz || command -v 7z || true)"
if [ -z "$SEVENZ" ] || ! "$SEVENZ" x -y -bso0 -bsp0 -opkg "$NUPKG" 'lib/app/resources/*'; then
  rm -rf pkg
  if command -v bsdtar >/dev/null 2>&1; then
    mkdir -p pkg && bsdtar -xf "$NUPKG" -C pkg 'lib/app/resources/*'
  else
    python3 - "$NUPKG" <<'PY'
import os, struct, subprocess, sys, zipfile, zlib
with zipfile.ZipFile(sys.argv[1]) as zf, open(sys.argv[1], 'rb') as fp:
    for info in zf.infolist():
        if not info.filename.startswith('lib/app/resources/') or info.is_dir():
            continue
        fp.seek(info.header_offset)
        hdr = fp.read(30)
        _, _, _, _, _, _, _, _, _, fn_len, ex_len = struct.unpack('<4s5H3I2H', hdr)
        fp.seek(info.header_offset + 30 + fn_len + ex_len)
        raw = fp.read(info.compress_size)
        if info.compress_type == 0:
            data = raw
        elif info.compress_type == 8:
            data = zlib.decompress(raw, -15)
        elif info.compress_type == 93:
            data = subprocess.run(['zstd', '-d', '-q'], input=raw, stdout=subprocess.PIPE, check=True).stdout
        else:
            raise RuntimeError(f'Unsupported zip method {info.compress_type} for {info.filename}')
        out = os.path.join('pkg', info.filename)
        os.makedirs(os.path.dirname(out), exist_ok=True)
        open(out, 'wb').write(data)
PY
  fi
fi
npx -y @electron/asar extract pkg/lib/app/resources/app.asar app
cp -r pkg/lib/app/resources/app.asar.unpacked/. app/
rm -rf pkg app/lib/sqlite3.exe app/lib/binding/*win32* app/node_modules/velopack/lib/native

# `electron --version` forces the lazy binary download that medal-linux.sh relies on
(cd build && npm ci && npx electron --no-sandbox --version && npx electron-rebuild -f -w better-sqlite3 -v 43.2.0)
mkdir -p app/lib/binding/node-v148-linux-x64
cp build/node_modules/better-sqlite3/build/Release/better_sqlite3.node app/lib/binding/node-v148-linux-x64/

python3 - <<'EOF'
def patch(path, pairs):
    s = open(path, encoding='utf-8').read()
    for a, b in pairs:
        assert s.count(a) == 1, f'{path}: anchor not found, Medal changed: {a[:60]}'
        s = s.replace(a, b)
    open(path, 'w', encoding='utf-8').write(s)

patch('app/main.min.js', [
    # no MedalEncoder.exe download / background update timer on linux
    ('async run(){await this.update(),this.#s(),await this.#a()',
     'async run(){process.platform!=="linux"&&(await this.update(),this.#s()),await this.#a()'),
    # spawn our recorder shim directly from ../linux/medal-recorder
    ('async run(){if(process.platform==="win32")return rr("lowDiskSpace",void 0),super.run()}',
     'async run(){if(process.platform==="linux")return this.customExecutablePath??=require("path").join(__dirname,"..","linux","medal-recorder"),super.run();if(process.platform==="win32")return rr("lowDiskSpace",void 0),super.run()}'),
    # thumbnails, film reel, thumbnail resize, trimming: win32-only and need the encoder folder; on linux ffmpeg comes from PATH
    ('generating thumbnail for "${e}"`)),process.platform==="win32"){if(!r)return',
     'generating thumbnail for "${e}"`)),process.platform==="win32"||process.platform==="linux"){if(!r&&process.platform!=="linux")return'),
    ('generating film reel for "${e}"`)),process.platform==="win32"){if(!n)return',
     'generating film reel for "${e}"`)),process.platform==="win32"||process.platform==="linux"){if(!n&&process.platform!=="linux")return'),
    ('async function mj(e,t,r=W.recorder?.namespacePath){if(process.platform==="win32"){if(!r)return',
     'async function mj(e,t,r=W.recorder?.namespacePath){if(process.platform==="win32"||process.platform==="linux"){if(!r&&process.platform!=="linux")return'),
    ('audio streams: ${JSON.stringify(i)}`)),process.platform==="win32"){const a=await Sa(o),',
     'audio streams: ${JSON.stringify(i)}`)),process.platform==="win32"||process.platform==="linux"){const a=await Sa(o),'),
    # main window min size 1100x800 can exceed small screens (1366x768)
    ('minWidth:1100,minHeight:800,',
     'minWidth:Math.min(1100,ne.screen.getPrimaryDisplay().workArea.width),minHeight:Math.min(800,ne.screen.getPrimaryDisplay().workArea.height),'),
    # tray + close-to-background on linux
    ('var sY=process.platform==="win32"||process.platform==="darwin",',
     'var sY=process.platform==="win32"||process.platform==="darwin"||process.platform==="linux",'),
    ('X7=()=>process.platform==="win32"?ne.nativeImage.createFromDataURL(uze):',
     'X7=()=>process.platform==="linux"?ne.nativeImage.createFromPath(`${ne.app.getAppPath()}/src/assets/icon/WindowsTrayIcon.png`):process.platform==="win32"?ne.nativeImage.createFromDataURL(uze):'),
    ('const t=()=>{process.platform==="win32"&&this._show()};',
     'const t=()=>{(process.platform==="win32"||process.platform==="linux")&&this._show()};'),
    # "launch at startup" via XDG autostart entry
    ('function rKe(){return process.platform==="win32"?',
     'function rKe(){if(process.platform==="linux")try{return require("fs").readFileSync(LA(),"utf8").includes(dm)}catch{return!1}return process.platform==="win32"?'),
    ('function nKe(){const e=ne.app.getLoginItemSettings();return',
     'function LA(){return require("path").join(require("os").homedir(),".config","autostart","medal.desktop")}function nKe(){if(process.platform==="linux")return require("fs").existsSync(LA());const e=ne.app.getLoginItemSettings();return'),
    ('return ne.app.setLoginItemSettings({openAtLogin:!!(e??r.automatically),name:Lee,args:t??r.minimized?[dm]:[]}),',
     'if(process.platform==="linux"){const f=require("fs"),on=!!(e??r.automatically),hid=!!(t??r.minimized);on?(f.mkdirSync(require("path").dirname(LA()),{recursive:!0}),f.writeFileSync(LA(),`[Desktop Entry]\\nType=Application\\nName=Medal\\nExec="${require("path").join(__dirname,"..","medal-linux.sh")}"${hid?" "+dm:""}\\n`)):f.rmSync(LA(),{force:!0});return h_()}return ne.app.setLoginItemSettings({openAtLogin:!!(e??r.automatically),name:Lee,args:t??r.minimized?[dm]:[]}),'),
    # hotkey capture in Settings -> Hotkeys via Electron's before-input-event
    ('ne.ipcMain.handle("recorder:sendRecorderWSMessage",(e,t,r)=>W.WSHandler.sendNotification(t,r)),ne.ipcMain.handle("recorder:sendRecorderWSRequest",async(e,t,r)=>{const n=await W.WSHandler.sendRequest(t,r);return t==="activeDisplays"&&Array.isArray(n)&&Lc(n.map(i=>i?.CurrentScreenshot)),n})',
     'ne.ipcMain.handle("recorder:sendRecorderWSMessage",(e,t,r)=>t==="stopHotkeyListening"&&process.platform==="linux"?void global.__hkStop?.():W.WSHandler.sendNotification(t,r)),ne.ipcMain.handle("recorder:sendRecorderWSRequest",async(e,t,r)=>{if(t==="startHotkeyListening"&&process.platform==="linux"){global.__hkStop?.();const wc=e.sender,km={Control:"CTRL",Alt:"ALT",Shift:"SHIFT",Meta:"WIN",ArrowUp:"UP",ArrowDown:"DOWN",ArrowLeft:"LEFT",ArrowRight:"RIGHT"," ":"SPACE"},fn=(ev,i)=>{if(i.isAutoRepeat||i.type!=="keyDown")return;ev.preventDefault();if(i.key==="Escape"){global.__hkStop?.(),at.emit("hotkeyCaptureCancelled",{});return}const mods=[i.control&&"CTRL",i.alt&&"ALT",i.shift&&"SHIFT",i.meta&&"WIN"].filter(Boolean);if(["Control","Alt","Shift","Meta"].includes(i.key)){at.emit("hotkeyCaptureState",{modifiers:mods});return}const k=i.code?.startsWith("Numpad")?`NUMPAD ${i.code.slice(6).replace("Add","+").replace("Subtract","-").replace("Multiply","*").replace("Divide","/").replace("Decimal",".").toUpperCase()}`:(km[i.key]??i.key.toUpperCase());global.__hkStop?.(),at.emit("hotkeyCaptured",{device:"keyboard",inputs:[...mods,k].join(" + ")})};return wc.on("before-input-event",fn),global.__hkStop=()=>{!wc.isDestroyed()&&wc.removeListener("before-input-event",fn),global.__hkStop=null},!0}const n=await W.WSHandler.sendRequest(t,r);return t==="activeDisplays"&&Array.isArray(n)&&Lc(n.map(i=>i?.CurrentScreenshot)),n})'),
])

# no native velopack updater on linux: "not installed" calls throw (Medal's dev path), the rest no-op
patch('app/node_modules/velopack/lib/load.js', [
    ('const load_1 = require("@neon-rs/load");',
     '''if (process.platform === "linux") {
    const notInstalled = new Set(["js_appbuilder_run", "js_new_update_manager"]);
    module.exports = new Proxy({}, { get: (_, k) => () => { if (notInstalled.has(k)) throw new Error(`velopack disabled on linux (${String(k)})`); } });
    return;
}
const load_1 = require("@neon-rs/load");'''),
])
EOF

rm -f "$NUPKG"
echo "done: ./medal-linux.sh"
