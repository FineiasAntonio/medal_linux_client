const { app } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { spawnSync } = require('node:child_process')
const { randomUUID } = require('node:crypto')

const { createHotkeyManager } = require('./hotkeys')
const { createAudioManager } = require('./audio')
const { createGameDetector } = require('./games')
const { createCaptureManager } = require('./capture')

const port = process.argv[process.argv.indexOf('--electronPort') + 1]
const clipDir = process.env.MEDAL_CLIP_DIR || path.join(os.homedir(), 'Videos', 'Medal')
const defaultReplaySec = Number(process.env.MEDAL_REPLAY_SECONDS) || 30
const alwaysRecord = process.env.MEDAL_ALWAYS_RECORD === '1'
const configDir = path.join(os.homedir(), '.config', 'medal-recorder')
const UNCATEGORIZED_ID = '3_6Tqqmcd'
const SCREEN_CAPTURE_ID = '1b7CpvXVSuB'
const log = (...a) => console.log('[medal-recorder]', ...a)

fs.mkdirSync(clipDir, { recursive: true })
fs.mkdirSync(configDir, { recursive: true })

const isKde = (spawnSync('gdbus', [
  'call', '--session', '--dest', 'org.freedesktop.DBus',
  '--object-path', '/org/freedesktop/DBus',
  '--method', 'org.freedesktop.DBus.NameHasOwner', 'org.kde.kglobalaccel'
], { encoding: 'utf8' }).stdout ?? '').includes('true')

if (!isKde) app.commandLine.appendSwitch('enable-features', 'GlobalShortcutsPortal')
app.setName('medal-recorder')
app.setDesktopName('medal.desktop')
app.setPath('userData', configDir)
app.disableHardwareAcceleration()
app.on('window-all-closed', () => {})

let ws
let nextId = 1
const pending = new Map()
const send = (msg) => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ jsonrpc: '2.0', ...msg }))
const request = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve, reject })
    send({ id, method, params })
  })

let user = null
let game = null
let polling = false
const medalSettings = {}
const sessionId = randomUUID()

const games = createGameDetector({ targetedFile: path.join(configDir, 'targeted.json') })
const audio = createAudioManager({ configDir, settings: medalSettings, log })
const hotkeys = createHotkeyManager({ isKde, defaultReplaySec, onClip: (sec) => capture.saveClip(sec), log })
const capture = createCaptureManager({
  clipDir,
  defaultReplaySec,
  screenCaptureId: SCREEN_CAPTURE_ID,
  settings: medalSettings,
  audio,
  hotkeys,
  getGame: () => game,
  request,
  onStateChange: sendGameState,
  log
})

function sendGameState() {
  let contexts = []
  if (game) {
    contexts = [{ type: 'CATEGORY', externalId: game.categoryId, metadata: { name: game.categoryName, recording: capture.isActive() }, members: [] }]
  } else if (capture.isActive() && (alwaysRecord || medalSettings.ScreenCaptureEnabled === true)) {
    contexts = [{ type: 'CATEGORY', externalId: SCREEN_CAPTURE_ID, metadata: { name: 'Screen Capture', recording: true }, members: [] }]
  }
  return request('gameState', { sessionId, contexts }).catch(() => {})
}

function applySettings(settings) {
  if (!Array.isArray(settings)) return
  for (const { key, value } of settings) medalSettings[key] = value
  const hk = settings.find((s) => s.key === 'Hotkeys')?.value
  const list = Array.isArray(hk) ? hk : hk?.hotkeys
  if (Array.isArray(list)) hotkeys.bind(list)
  const screenRecording = settings.find((s) => s.key === 'ScreenCaptureEnabled')?.value
  if (screenRecording === true) capture.start().then(sendGameState)
  else if (screenRecording === false && !game && !alwaysRecord) {
    capture.stop()
    sendGameState()
  }
}

async function refreshGameCategory() {
  if (!game || !user?.key) return
  const currentKey = game.key
  const cat = await games.resolveCategory(game.rawName, user).catch(() => null)
  if (!cat || !game || game.key !== currentKey || game.categoryId === cat.categoryId) return
  const prev = { categoryId: game.categoryId, categoryName: game.categoryName }
  game.categoryId = cat.categoryId
  game.categoryName = cat.categoryName
  log('game category resolved:', JSON.stringify(game))
  await request('gameEnded', prev).catch(() => {})
  await request('gameStarted', { categoryId: game.categoryId, categoryName: game.categoryName })
  await request('captureStarted', { categoryId: game.categoryId, categoryName: game.categoryName })
  await sendGameState()
}

async function pollGame() {
  if (polling) return
  polling = true
  try {
    const detected = await games.detectRunningGame()
    if (game && game.key !== detected?.key) {
      const g = game
      game = null
      log('game ended:', JSON.stringify(g))
      if (!alwaysRecord && medalSettings.ScreenCaptureEnabled !== true) capture.stop()
      else capture.setGame(null)
      await request('captureStopped', { categoryId: g.categoryId, categoryName: g.categoryName })
      await request('gameEnded', { categoryId: g.categoryId, categoryName: g.categoryName })
      await sendGameState()
    }
    if (!game && detected) {
      const cat = await games.resolveCategory(detected.name, user).catch((e) => { log('category lookup failed:', e.message); return null })
      game = {
        key: detected.key,
        rawName: detected.name,
        processName: detected.processName,
        categoryId: cat?.categoryId ?? UNCATEGORIZED_ID,
        categoryName: cat?.categoryName ?? detected.name
      }
      log('game started:', JSON.stringify(game))
      await request('gameStarted', { categoryId: game.categoryId, categoryName: game.categoryName })
      await capture.start()
      capture.setGame(game)
      await request('captureStarted', { categoryId: game.categoryId, categoryName: game.categoryName })
      await sendGameState()
    }
  } catch (e) {
    log('game poll failed:', e.message)
  } finally {
    polling = false
  }
}

const handlers = {
  getTargetedProcesses: () => games.loadTargeted().map((processName) => ({ processName })),
  setTargetProcess: ({ data } = {}) => {
    const name = data?.processName?.trim()
    if (!name) return
    const cur = games.loadTargeted()
    if (!cur.includes(name)) games.saveTargeted([...cur, name])
    request('targetProcess', { status: 'success', processName: name, captionName: name }).catch(() => {})
    pollGame()
  },
  deleteTargetProcess: ({ processName } = {}) => {
    if (!processName) return
    games.saveTargeted(games.loadTargeted().filter((p) => p !== processName))
    pollGame()
  },
  getActiveProcesses: () => games.listActiveUserProcesses(),
  micTesting: (p) => audio.micTesting(p),
  activeDisplays: () => capture.activeDisplays(),
  soundAlertTest: ({ clipSoundPath } = {}) => capture.playClipSound(clipSoundPath),
  availableMicDevices: () => audio.availableMics(),
  availableAudioDevices: () => audio.availableOutputs(),
  getDefaultAudioDevices: () => audio.defaultDevices(),
  hardwareId: () => null,
  user: (p) => {
    user = p ?? user
    if (game && game.categoryId === UNCATEGORIZED_ID) refreshGameCategory()
  },
  settings: ({ settings } = {}) => applySettings(settings),
  shutdown: () => {
    hotkeys.cleanup()
    capture.stop()
    ws.close(1000, 'shutdown')
    setTimeout(() => process.exit(0), 200)
  }
}

function connect() {
  ws = new WebSocket(`ws://127.0.0.1:${port}`)

  ws.addEventListener('message', ({ data }) => {
    const msg = JSON.parse(data)
    if (msg.method) {
      const fn = handlers[msg.method]
      Promise.resolve(fn ? fn(msg.params) : null).then((result) => {
        if (msg.id !== undefined) send({ id: msg.id, result: result ?? null })
      })
      return
    }
    const p = pending.get(msg.id)
    if (!p) return
    pending.delete(msg.id)
    msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result)
  })

  ws.addEventListener('open', async () => {
    log('connected to Medal on port', port, '- clip folder:', clipDir, '- kde:', isKde)
    await request('handshake', { preferredVersion: 1, supportedVersions: [1] })
    capture.watchClips()
    await request('recordingReady')
    const [initSettings, initUser] = await Promise.all([
      request('recordingSettings').catch(() => null),
      request('user').catch(() => null)
    ])
    if (initUser?.data) user = initUser.data
    if (Array.isArray(initSettings?.data)) applySettings(initSettings.data)
    else hotkeys.bind([{ action: `clip;length=${defaultReplaySec}`, device: 'keyboard', inputs: 'F8' }])
    if (alwaysRecord) await capture.start().then(sendGameState)
    setInterval(pollGame, 3000)
    pollGame()
  })

  ws.addEventListener('close', () => {
    hotkeys.cleanup()
    capture.stop()
    process.exit(0)
  })
  ws.addEventListener('error', (e) => {
    log('websocket error', e.message ?? e)
    process.exit(1)
  })
}

process.on('SIGUSR1', () => capture.saveClip(defaultReplaySec))
app.on('will-quit', () => {
  hotkeys.cleanup()
  capture.stop()
})
app.whenReady().then(connect)
