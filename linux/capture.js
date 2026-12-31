const { Notification, screen } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { randomUUID } = require('node:crypto')

const VIDEO = /\.(mp4|mkv|webm|mov)$/i

async function whenStable(file, last = -1) {
  for (;;) {
    const { size } = fs.statSync(file)
    if (size > 0 && size === last) return file
    last = size
    await new Promise((r) => setTimeout(r, 250))
  }
}

function createCaptureManager({ clipDir, defaultReplaySec, screenCaptureId, settings, audio, hotkeys, getGame, request, onStateChange, log }) {
  const assets = [
    path.join(__dirname, '..', 'app', 'src', 'assets'),
    path.join(__dirname, '..', 'src', 'assets')
  ].find((p) => fs.existsSync(p)) ?? path.join(__dirname, '..', 'app', 'src', 'assets')

  const seen = new Set(fs.readdirSync(clipDir))
  let capture = null
  let starting = false
  let lastClipSec = defaultReplaySec

  function captureCommand() {
    if (process.env.MEDAL_CAPTURE_CMD) return process.env.MEDAL_CAPTURE_CMD.split(' ')
    const fps = Number(settings.TargetFPS) || 60
    const bitrateKbps = (Number(settings.Bitrate) || 15) * 1000
    const replay = Math.max(hotkeys.getMaxReplaySec(), defaultReplaySec)
    const args = [
      path.join(__dirname, 'pw-capture.py'),
      '--out', clipDir,
      '--replay', String(replay),
      '--default-length', String(defaultReplaySec),
      '--fps', String(fps),
      '--bitrate', String(bitrateKbps)
    ]
    if (settings.MultipleAudioTracks === true) {
      args.push('--split-audio')
      const g = getGame()
      if (g?.processName) args.push('--game-match', g.processName)
      if (g?.rawName && g.rawName !== g.processName) args.push('--game-match', g.rawName)
    }
    if (settings.MicEnabled !== false) {
      args.push('--mic', audio.activeMicSource(), '--mic-gain', audio.micGain().toFixed(3))
    }
    if (settings.ShowCursor === false) args.push('--no-cursor')
    return ['python3', ...args]
  }

  async function start() {
    if (capture || starting) return
    starting = true
    await audio.startDenoise()
    starting = false
    if (capture) return
    const [bin, ...args] = captureCommand()
    log('starting PipeWire capture:', bin, args.join(' '))
    const proc = spawn(bin, args, { stdio: ['pipe', 'inherit', 'inherit'] })
    capture = proc
    proc.on('error', (e) => log(`capture backend "${bin}" unavailable: ${e.message}`))
    proc.on('exit', (code) => {
      if (capture === proc) {
        capture = null
        onStateChange()
      }
      if (code) log(`capture backend exited with ${code}`)
    })
  }

  function stop() {
    if (capture) {
      try { capture.stdin?.end() } catch {}
      capture.kill('SIGINT')
    }
    capture = null
    audio.stopDenoise()
  }

  function playClipSound(overridePath) {
    if (!overridePath && (settings.GlobalSoundAlerts === false || settings.ClipSavedSoundAlerts === false)) return
    const named = path.join(assets, 'sound-alerts', `${settings.ClipSound}.wav`)
    const file = [overridePath, settings.ClipSoundPath, named].find((f) => f && fs.existsSync(f)) ?? path.join(assets, 'sound-alerts', 'pop.wav')
    spawn('pw-play', [`--volume=${settings.AudioNotificationVolume ?? 1}`, file], { stdio: 'ignore' })
      .on('error', (e) => log('clip sound failed:', e.message))
  }

  function showClipPopup(sec) {
    const n = new Notification({
      title: 'Clip saved',
      body: `${getGame()?.categoryName ?? 'Desktop'} · last ${sec}s`,
      icon: path.join(assets, 'icon', 'MedalApp.png'),
      urgency: 'critical',
      silent: true
    })
    n.show()
    setTimeout(() => n.close(), 4000)
  }

  function saveClip(sec = defaultReplaySec) {
    if (!capture) {
      log('hotkey pressed, but capture is not active')
      return
    }
    lastClipSec = sec
    if (capture.stdin?.writable) capture.stdin.write(`SAVE ${sec}\n`)
    else capture.kill('SIGUSR1')
    playClipSound()
  }

  async function reportClip(file) {
    const sec = lastClipSec
    const g = getGame()
    const res = await request('contentCreate', {
      uuid: randomUUID(),
      clipLocation: file,
      createdAt: Date.now(),
      clipType: 'clip',
      captureType: 'linux-pipewire',
      processName: g?.processName ?? 'pipewire',
      gameCategoryId: g?.categoryId ?? screenCaptureId,
      metadata: { triggerType: 'Hotkey', clipDurationSec: sec }
    })
    log('clip reported:', file, JSON.stringify(res))
    if (res?.result === 'success') showClipPopup(sec)
  }

  function watchClips() {
    fs.watch(clipDir, (_, name) => {
      if (!name || name.startsWith('.') || seen.has(name) || !VIDEO.test(name)) return
      seen.add(name)
      whenStable(path.join(clipDir, name)).then(reportClip).catch((e) => log('clip skipped:', e.message))
    })
  }

  function activeDisplays() {
    const primaryId = screen.getPrimaryDisplay()?.id
    return screen.getAllDisplays().map((d, i) => ({
      DeviceName: d.label || `Display-${i + 1}`,
      IsPrimaryScreen: d.id === primaryId,
      Width: Math.round(d.size.width * (d.scaleFactor || 1)),
      Height: Math.round(d.size.height * (d.scaleFactor || 1)),
      CurrentScreenshot: null
    }))
  }

  function setGame(g) {
    if (!capture?.stdin?.writable) return
    const terms = [g?.processName, g?.rawName].filter(Boolean).join('|')
    capture.stdin.write(`GAME ${terms}\n`)
  }

  return { isActive: () => !!capture, start, stop, saveClip, setGame, watchClips, playClipSound, activeDisplays }
}

module.exports = { createCaptureManager }
