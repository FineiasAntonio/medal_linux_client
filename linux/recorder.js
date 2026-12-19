// linux-port: stand-in for MedalEncoder.exe. Speaks Medal's JSON-RPC-over-WebSocket protocol:
// detects running games (Steam, Flatpak, XDG Game .desktop entries, Minecraft, Wine, and user-targeted
// processes), keeps a native PipeWire ScreenCast + PipeWire audio replay buffer running, binds hotkeys
// directly through KDE KGlobalAccel (falling back to GlobalShortcuts portal elsewhere), and reports saved clips.
const { app, globalShortcut, Notification, screen } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { spawn, spawnSync } = require('node:child_process')
const { randomUUID } = require('node:crypto')

const port = process.argv[process.argv.indexOf('--electronPort') + 1]
const clipDir = process.env.MEDAL_CLIP_DIR || path.join(os.homedir(), 'Videos', 'Medal')
const defaultReplaySec = Number(process.env.MEDAL_REPLAY_SECONDS) || 30
const alwaysRecord = process.env.MEDAL_ALWAYS_RECORD === '1'
const configDir = path.join(os.homedir(), '.config', 'medal-recorder')
const targetedFile = path.join(configDir, 'targeted.json')
const VIDEO = /\.(mp4|mkv|webm|mov)$/i
const UNCATEGORIZED_ID = '3_6Tqqmcd'
const SCREEN_CAPTURE_ID = '1b7CpvXVSuB'
const log = (...a) => console.log('[medal-recorder]', ...a)

fs.mkdirSync(clipDir, { recursive: true })
fs.mkdirSync(configDir, { recursive: true })

const isKde = (() => {
  const out = spawnSync('gdbus', [
    'call', '--session', '--dest', 'org.freedesktop.DBus',
    '--object-path', '/org/freedesktop/DBus',
    '--method', 'org.freedesktop.DBus.NameHasOwner', 'org.kde.kglobalaccel'
  ], { encoding: 'utf8' }).stdout ?? ''
  return out.includes('true')
})()

if (!isKde) app.commandLine.appendSwitch('enable-features', 'GlobalShortcutsPortal')
app.setName('medal-recorder')
app.setDesktopName('medal.desktop')
app.setPath('userData', configDir)
app.disableHardwareAcceleration()
app.on('window-all-closed', () => {})
app.whenReady().then(connect)

// --- JSON-RPC 2.0 over WebSocket (Medal's main process is the server) ---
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
const medalSettings = {}

function loadTargeted() {
  try { return JSON.parse(fs.readFileSync(targetedFile, 'utf8')) } catch { return [] }
}

function saveTargeted(list) {
  fs.writeFileSync(targetedFile, JSON.stringify(list))
}

function applySettings(settings) {
  if (!Array.isArray(settings)) return
  for (const { key, value } of settings) medalSettings[key] = value
  const value = settings.find((s) => s.key === 'Hotkeys')?.value
  const hotkeys = Array.isArray(value) ? value : value?.hotkeys
  if (Array.isArray(hotkeys)) bindHotkeys(hotkeys)
  const screenRecording = settings.find((s) => s.key === 'ScreenCaptureEnabled')?.value
  if (screenRecording === true) startCapture().then(sendGameState)
  else if (screenRecording === false && !game && !alwaysRecord) {
    stopCapture()
    sendGameState()
  }
}

const handlers = {
  getTargetedProcesses: () => loadTargeted().map((processName) => ({ processName })),
  setTargetProcess: ({ data } = {}) => {
    const name = data?.processName?.trim()
    if (!name) return
    const cur = loadTargeted()
    if (!cur.includes(name)) saveTargeted([...cur, name])
    request('targetProcess', { status: 'success', processName: name, captionName: name }).catch(() => {})
    pollGame()
  },
  deleteTargetProcess: ({ processName } = {}) => {
    if (!processName) return
    saveTargeted(loadTargeted().filter((p) => p !== processName))
    pollGame()
  },
  getActiveProcesses: () => listActiveUserProcesses(),
  micTesting,
  activeDisplays,
  soundAlertTest: ({ clipSoundPath } = {}) => playClipSound(clipSoundPath),
  availableMicDevices: () => audioDevices('sources').filter((d) => !d.monitor && !d.name?.startsWith('medal_mic_')).map((d) => d.description).filter(Boolean),
  availableAudioDevices: () => audioDevices('sinks').map((d) => d.description).filter(Boolean),
  getDefaultAudioDevices: () => ({ input: defaultAudioDevice('source'), output: defaultAudioDevice('sink') }),
  hardwareId: () => null,
  user: (p) => {
    user = p ?? user
    if (game && game.categoryId === UNCATEGORIZED_ID) refreshGameCategory()
  },
  settings: ({ settings } = {}) => applySettings(settings),
  shutdown: () => {
    cleanupShortcuts()
    stopCapture()
    ws.close(1000, 'shutdown')
    setTimeout(() => process.exit(0), 200)
  }
}

function audioDevices(kind) {
  const out = spawnSync('pactl', ['list', kind], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }).stdout ?? ''
  return out.split(/^(?=(?:Source|Sink) #)/m).map((b) => ({
    name: b.match(/^\s*Name: (.+)$/m)?.[1],
    description: b.match(/^\s*Description: (.+)$/m)?.[1],
    monitor: /^\s*Monitor of Sink: (?!n\/a)/m.test(b)
  })).filter((d) => d.name)
}

function defaultAudioDevice(kind) {
  const name = (spawnSync('pactl', [`get-default-${kind}`], { encoding: 'utf8' }).stdout ?? '').trim()
  return audioDevices(`${kind}s`).find((d) => d.name === name)?.description ?? null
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
    watchClips()
    await request('recordingReady')
    const [initSettings, initUser] = await Promise.all([
      request('recordingSettings').catch(() => null),
      request('user').catch(() => null)
    ])
    if (initUser?.data) user = initUser.data
    if (Array.isArray(initSettings?.data)) applySettings(initSettings.data)
    if (!boundSignature) bindHotkeys([{ action: `clip;length=${defaultReplaySec}`, device: 'keyboard', inputs: 'F8' }])
    if (alwaysRecord) await startCapture().then(sendGameState)
    setInterval(pollGame, 3000)
    pollGame()
  })

  ws.addEventListener('close', () => {
    cleanupShortcuts()
    stopCapture()
    process.exit(0)
  })
  ws.addEventListener('error', (e) => {
    log('websocket error', e.message ?? e)
    process.exit(1)
  })
}

// --- hotkeys: direct KGlobalAccel D-Bus on KDE (never triggers portal/System Settings dialog), Electron fallback elsewhere ---
const MODIFIERS = { CTRL: 'Control', CONTROL: 'Control', ALT: 'Alt', SHIFT: 'Shift', WIN: 'Super', SUPER: 'Super', META: 'Super' }
const ELECTRON_KEYS = {
  'NUMPAD +': 'numadd', 'NUMPAD -': 'numsub', 'NUMPAD *': 'nummult', 'NUMPAD /': 'numdiv', 'NUMPAD .': 'numdec',
  'PAGE UP': 'PageUp', 'PAGE DOWN': 'PageDown', 'CAPS LOCK': 'Capslock', 'NUM LOCK': 'Numlock', 'SCROLL LOCK': 'Scrolllock',
  PRINTSCREEN: 'PrintScreen', 'PRINT SCREEN': 'PrintScreen'
}
const toAccelerator = (inputs) =>
  inputs.split('+').map((k) => k.trim()).filter(Boolean).map((k) => {
    const u = k.toUpperCase()
    if (MODIFIERS[u]) return MODIFIERS[u]
    if (ELECTRON_KEYS[u]) return ELECTRON_KEYS[u]
    const num = u.match(/^NUMPAD\s+(\d)$/)
    return num ? `num${num[1]}` : k
  }).join('+')

const QT_MODS = { SHIFT: 0x02000000, CTRL: 0x04000000, CONTROL: 0x04000000, ALT: 0x08000000, WIN: 0x10000000, SUPER: 0x10000000, META: 0x10000000 }
const QT_SPECIAL = {
  ESCAPE: 0x01000000, ESC: 0x01000000, TAB: 0x01000001, BACKSPACE: 0x01000003,
  RETURN: 0x01000004, ENTER: 0x01000004, INSERT: 0x01000006, INS: 0x01000006,
  DELETE: 0x01000007, DEL: 0x01000007, PAUSE: 0x01000008, PRINT: 0x01000009,
  PRINTSCREEN: 0x01000009, 'PRINT SCREEN': 0x01000009, HOME: 0x01000010, END: 0x01000011,
  LEFT: 0x01000012, UP: 0x01000013, RIGHT: 0x01000014, DOWN: 0x01000015,
  PAGEUP: 0x01000016, 'PAGE UP': 0x01000016, PAGEDOWN: 0x01000017, 'PAGE DOWN': 0x01000017,
  CAPSLOCK: 0x01000024, 'CAPS LOCK': 0x01000024, NUMLOCK: 0x01000025, 'NUM LOCK': 0x01000025,
  SCROLLLOCK: 0x01000026, 'SCROLL LOCK': 0x01000026, SPACE: 0x20, PLUS: 0x2b, MINUS: 0x2d
}

function toQtKey(inputs) {
  let mods = 0
  let key = 0
  // Handle '+' both as separator ("ALT + F8") and key ("NUMPAD +")
  const tokens = inputs.replace(/NUMPAD\s*\+/gi, 'NUMPAD_PLUS').split('+').map((t) => t.trim().toUpperCase().replace('NUMPAD_PLUS', 'NUMPAD +')).filter(Boolean)
  for (const t of tokens) {
    if (QT_MODS[t]) { mods |= QT_MODS[t]; continue }
    const fn = t.match(/^F(\d{1,2})$/)
    if (fn) { key = 0x01000030 + Number(fn[1]) - 1; continue }
    const np = t.match(/^NUMPAD\s+(.+)$/)
    if (np) {
      mods |= 0x20000000
      const sub = np[1].trim()
      key = sub === 'ENTER' ? 0x01000005 : sub.charCodeAt(0)
      continue
    }
    if (QT_SPECIAL[t]) { key = QT_SPECIAL[t]; continue }
    if (t.length === 1) key = t.charCodeAt(0)
  }
  return key ? (mods | key) : 0
}

function parseHotkeyAction(actionStr) {
  if (!actionStr) return null
  const [kind, ...rest] = actionStr.split(';')
  if (kind !== 'clip') return null
  const lenParam = rest.find((p) => p.startsWith('length='))
  const sec = Number(lenParam?.split('=')[1]) || defaultReplaySec
  return { sec, fn: () => saveClip(sec) }
}

let boundSignature = ''
let maxConfiguredReplay = defaultReplaySec
let kdeMonitor = null
const kdeActions = new Map()
let legacyPortalCleaned = false

function kglobalaccel(objPath, method, ...args) {
  return spawnSync('gdbus', ['call', '--session', '--dest', 'org.kde.kglobalaccel', '--object-path', objPath, '--method', method, ...args], { encoding: 'utf8' }).stdout ?? ''
}

function ensureKdeMonitor() {
  if (kdeMonitor) return
  if (!legacyPortalCleaned) {
    legacyPortalCleaned = true
    const infos = kglobalaccel('/component/medal', 'org.kde.kglobalaccel.Component.allShortcutInfos')
    for (const [, id] of infos.matchAll(/\('([^']+)', 'medal-recorder shortcut/g)) {
      kglobalaccel('/kglobalaccel', 'org.kde.KGlobalAccel.unregister', 'medal', id)
    }
  }
  const proc = spawn('gdbus', ['monitor', '--session', '--dest', 'org.kde.kglobalaccel', '--object-path', '/component/medal'], { stdio: ['ignore', 'pipe', 'ignore'] })
  kdeMonitor = proc
  let buf = ''
  proc.stdout.setEncoding('utf8')
  proc.stdout.on('data', (chunk) => {
    buf += chunk
    const lines = buf.split('\n')
    buf = lines.pop() ?? ''
    for (const line of lines) {
      const m = line.match(/globalShortcutPressed \('medal', '([^']+)'/)
      if (m) kdeActions.get(m[1])?.()
    }
  })
  proc.on('exit', () => { if (kdeMonitor === proc) kdeMonitor = null })
}

function cleanupShortcuts() {
  if (isKde) {
    for (const id of kdeActions.keys()) {
      kglobalaccel('/kglobalaccel', 'org.kde.KGlobalAccel.setInactive', `['medal', '${id}', 'Medal', '']`)
    }
    kdeMonitor?.kill()
    kdeMonitor = null
  } else {
    globalShortcut.unregisterAll()
  }
}

function bindHotkeys(hotkeys) {
  const entries = []
  let maxSec = defaultReplaySec
  for (const h of hotkeys) {
    const parsed = parseHotkeyAction(h.action)
    if (!parsed || (h.device && h.device !== 'keyboard') || !h.inputs?.trim()) continue
    maxSec = Math.max(maxSec, parsed.sec)
    entries.push({ inputs: h.inputs.trim(), action: h.action, ...parsed })
  }
  maxConfiguredReplay = maxSec
  const sig = JSON.stringify(entries.map((e) => [e.action, e.inputs]))
  if (sig === boundSignature) return
  boundSignature = sig

  if (isKde) {
    ensureKdeMonitor()
    const nextIds = new Set()
    entries.forEach((e, idx) => {
      const qtKey = toQtKey(e.inputs)
      if (!qtKey) { log(`hotkey ${e.action} -> ${e.inputs}: unrecognized key`); return }
      const id = idx === 0 ? 'clip' : `clip_${idx}`
      const label = idx === 0 ? 'Save Clip' : `Save Clip (${e.sec}s)`
      nextIds.add(id)
      kdeActions.set(id, e.fn)
      const actionId = `['medal', '${id}', 'Medal', '${label}']`
      kglobalaccel('/kglobalaccel', 'org.kde.KGlobalAccel.doRegister', actionId)
      const res = kglobalaccel('/kglobalaccel', 'org.kde.KGlobalAccel.setShortcut', actionId, `[${qtKey}]`, '2')
      log(`hotkey ${e.action} -> ${e.inputs} (KDE):`, res.includes(String(qtKey)) ? 'registered' : res.trim() || 'taken')
    })
    for (const oldId of [...kdeActions.keys()]) {
      if (!nextIds.has(oldId)) {
        kdeActions.delete(oldId)
        kglobalaccel('/kglobalaccel', 'org.kde.KGlobalAccel.unregister', 'medal', oldId)
      }
    }
    return
  }

  globalShortcut.unregisterAll()
  for (const e of entries) {
    const accel = toAccelerator(e.inputs)
    try {
      log(`hotkey ${e.action} -> ${accel}:`, globalShortcut.register(accel, e.fn) ? 'registered' : 'taken')
    } catch (err) {
      log(`hotkey ${e.action} -> ${accel}: invalid (${err.message})`)
    }
  }
}

// --- game detection: targeted processes, Steam (native + Proton), XDG Game .desktop / Flatpak, Minecraft, Wine ---
let game = null // { key, appId, name, categoryId, categoryName }

const STEAM_IGNORED_IDS = new Set([
  '228980', // Steamworks Common Redistributables
  '1070560', '1391110', '1628350', '3810310' // Steam Linux Runtimes
])
const STEAM_TOOL_PREFIX = /^(Proton\b|Steam Linux Runtime\b|Steamworks Common\b)/i
const LAUNCHER_RE = /(?:^|[-_.])(steam|steamwebhelper|steamvr|vrurlhandler|vrmonitor|vrcompositor|vrdashboard|vrwebhelper|lutris|heroic|bottles|faugus|prismlauncher|curseforge|nexusmods|owmods|medal|electron|discord|blender|godot\d*|winemine|gamescope|launcher)(?:$|[-_.]|\d)/i
const WINE_SYSTEM_EXES = new Set([
  'services.exe', 'winedevice.exe', 'plugplay.exe', 'svchost.exe', 'explorer.exe',
  'rpcss.exe', 'tabtip.exe', 'conhost.exe', 'wineboot.exe', 'winemenubuilder.exe',
  'steam.exe', 'steamwebhelper.exe', 'epicgameslauncher.exe', 'epicwebhelper.exe',
  'battle.net.exe', 'agent.exe', 'riotclientservices.exe', 'riotclientux.exe',
  'crs-handler.exe', 'crashpad_handler.exe', 'unitycrashhandler64.exe', 'unitycrashhandler32.exe'
])
const FLATPAK_NAME_OVERRIDES = {
  'org.vinegarhq.sober': 'Roblox'
}

function steamRoots() {
  const home = os.homedir()
  const candidates = [
    path.join(home, '.local', 'share', 'Steam'),
    path.join(home, '.steam', 'root'),
    path.join(home, '.steam', 'steam'),
    path.join(home, '.var', 'app', 'com.valvesoftware.Steam', '.local', 'share', 'Steam')
  ]
  const seen = new Set()
  const out = []
  for (const c of candidates) {
    try {
      const real = fs.realpathSync(c)
      if (!seen.has(real) && fs.existsSync(real)) { seen.add(real); out.push(real) }
    } catch {}
  }
  return out
}

function steamLibraries() {
  const libs = new Set()
  for (const root of steamRoots()) {
    libs.add(root)
    try {
      const vdf = fs.readFileSync(path.join(root, 'steamapps', 'libraryfolders.vdf'), 'utf8')
      for (const m of vdf.matchAll(/"path"\s+"([^"]+)"/g)) libs.add(m[1].replace(/\\\\/g, '/'))
    } catch {}
  }
  return [...libs]
}

const steamStoreCache = new Map()
async function steamGameName(appId, childExeHint) {
  for (const lib of steamLibraries()) {
    try {
      const acf = fs.readFileSync(path.join(lib, 'steamapps', `appmanifest_${appId}.acf`), 'utf8')
      const m = acf.match(/"name"\s+"([^"]+)"/)
      if (m?.[1]) return m[1]
    } catch {}
  }
  if (steamStoreCache.has(appId)) return steamStoreCache.get(appId) ?? childExeHint ?? `Steam App ${appId}`
  try {
    const res = await fetch(`https://store.steampowered.com/api/appdetails?appids=${appId}`)
    if (res.ok) {
      const name = (await res.json())?.[appId]?.data?.name ?? null
      steamStoreCache.set(appId, name)
      if (name) return name
    }
  } catch {}
  steamStoreCache.set(appId, null)
  return childExeHint ?? `Steam App ${appId}`
}

let desktopCache = { at: 0, byExec: new Map(), byFlatpak: new Map() }
function desktopGames() {
  if (Date.now() - desktopCache.at < 30000) return desktopCache
  const byExec = new Map()
  const byFlatpak = new Map()
  const dirs = [
    path.join(os.homedir(), '.local', 'share', 'applications'),
    '/var/lib/flatpak/exports/share/applications',
    path.join(os.homedir(), '.local', 'share', 'flatpak', 'exports', 'share', 'applications'),
    '/usr/local/share/applications',
    '/usr/share/applications'
  ]
  for (const dir of dirs) {
    let files
    try { files = fs.readdirSync(dir) } catch { continue }
    for (const file of files) {
      if (!file.endsWith('.desktop') || /\.Settings\.desktop$/i.test(file)) continue
      let text
      try { text = fs.readFileSync(path.join(dir, file), 'utf8') } catch { continue }
      const entry = text.split(/^\[Desktop Action /m)[0]
      if (!/^Categories=.*\bGame\b/m.test(entry)) continue
      const name = entry.match(/^Name=(.+)$/m)?.[1]?.trim()
      const execLine = entry.match(/^Exec=(.+)$/m)?.[1]?.trim()
      if (!name || !execLine || /^steam(\s|$)|steam:\/\/rungameid\//i.test(execLine)) continue
      const flatpakId = entry.match(/^X-Flatpak=(.+)$/m)?.[1]?.trim() || (execLine.includes('flatpak') ? file.replace(/\.desktop$/, '') : null)
      if (flatpakId) {
        const key = flatpakId.toLowerCase()
        if (!LAUNCHER_RE.test(key) && !LAUNCHER_RE.test(name)) byFlatpak.set(key, FLATPAK_NAME_OVERRIDES[key] ?? name)
        continue
      }
      const firstToken = (execLine.match(/^"([^"]+)"|^(\S+)/)?.[1] ?? execLine.match(/^(\S+)/)?.[1] ?? '').replace(/^env$/, '')
      const base = path.basename(firstToken).toLowerCase()
      if (base && !LAUNCHER_RE.test(base) && !LAUNCHER_RE.test(file) && !byExec.has(base)) byExec.set(base, name)
    }
  }
  desktopCache = { at: Date.now(), byExec, byFlatpak }
  return desktopCache
}

function scanProcesses() {
  const uid = process.getuid?.() ?? -1
  const procs = []
  for (const pid of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue
    try {
      if (uid >= 0 && fs.statSync(`/proc/${pid}`).uid !== uid) continue
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8')
      if (!raw) continue
      const args = raw.split('\0').filter(Boolean)
      let exe = ''
      try { exe = fs.readlinkSync(`/proc/${pid}/exe`) } catch {}
      let cgroup = ''
      try { cgroup = fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8') } catch {}
      procs.push({ pid: Number(pid), raw, args, exe, cgroup })
    } catch {}
  }
  return procs
}

function listActiveUserProcesses() {
  const seen = new Set()
  const out = []
  for (const p of scanProcesses()) {
    const base = path.basename(p.exe || p.args[0] || '')
    if (!base || seen.has(base) || LAUNCHER_RE.test(base)) continue
    seen.add(base)
    out.push({ processName: base, windowTitle: base })
  }
  return out
}

function prettyExeName(winPath) {
  const parts = winPath.replace(/\\/g, '/').split('/').filter(Boolean)
  const exeBase = (parts.pop() ?? '').replace(/\.exe$/i, '')
  const generic = /^(game|client|shipping|win64|win32|binaries|x64|x86|launcher|start)$/i
  if (!generic.test(exeBase) && !/-Win64-Shipping$/i.test(exeBase)) return exeBase
  if (/-Win64-Shipping$/i.test(exeBase)) return exeBase.replace(/-Win64-Shipping$/i, '')
  for (let i = parts.length - 1; i >= 0; i--) {
    if (!generic.test(parts[i]) && !/^(drive_c|program files( \(x86\))?|users|games)$/i.test(parts[i])) return parts[i]
  }
  return exeBase
}

async function detectRunningGame() {
  const procs = scanProcesses()
  const targeted = new Set(loadTargeted().map((s) => s.toLowerCase()))

  // 1. User-targeted processes ("Add Game" in Medal Settings)
  if (targeted.size > 0) {
    for (const p of procs) {
      const candidates = [path.basename(p.exe || ''), path.basename(p.args[0] || '')].filter(Boolean)
      const hit = candidates.find((c) => targeted.has(c.toLowerCase()))
      if (hit) return { key: `target:${hit.toLowerCase()}`, name: hit.replace(/\.exe$/i, ''), processName: hit }
    }
  }

  // 2. Steam games (`reaper SteamLaunch AppId=N`)
  const steamApps = []
  for (const p of procs) {
    const m = p.raw.match(/(?:^|\0)SteamLaunch\0AppId=(\d+)\0/)
    if (m && !STEAM_IGNORED_IDS.has(m[1])) steamApps.push({ appId: m[1], pid: p.pid })
  }
  if (steamApps.length > 0) {
    steamApps.sort((a, b) => b.pid - a.pid)
    const nonVr = steamApps.filter((a) => a.appId !== '250820') // prefer the VR game over SteamVR itself
    for (const cand of nonVr.length ? nonVr : steamApps) {
      const exeArg = procs.find((p) => p.pid > cand.pid && /\.exe$/i.test(p.args[0] ?? '') && !WINE_SYSTEM_EXES.has(path.basename(p.args[0].replace(/\\/g, '/')).toLowerCase()))
      const hint = exeArg ? prettyExeName(exeArg.args[0]) : null
      const name = await steamGameName(cand.appId, hint)
      if (STEAM_TOOL_PREFIX.test(name)) continue
      return { key: `steam:${cand.appId}`, appId: cand.appId, name, processName: hint ?? name }
    }
  }

  // 3. Flatpak & XDG Categories=Game desktop entries
  const { byExec, byFlatpak } = desktopGames()
  for (const p of procs) {
    const cg = p.cgroup.match(/app-flatpak-([a-zA-Z0-9_.-]+)-\d+\.scope/)
    const fpId = (cg?.[1] ?? (p.args[0]?.endsWith('bwrap') ? p.args.find((a) => /^[a-z0-9_]+\.[a-z0-9_]+\.[a-z0-9_.-]+$/i.test(a)) : null))?.toLowerCase()
    if (fpId && (FLATPAK_NAME_OVERRIDES[fpId] || byFlatpak.has(fpId))) {
      const name = FLATPAK_NAME_OVERRIDES[fpId] ?? byFlatpak.get(fpId)
      return { key: `flatpak:${fpId}`, name, processName: fpId }
    }
    for (const bin of [path.basename(p.exe || ''), path.basename(p.args[0] || '')]) {
      const low = bin.toLowerCase()
      if (low && byExec.has(low)) return { key: `desktop:${low}`, name: byExec.get(low), processName: bin }
    }
  }

  // 4. Minecraft (Java) & standalone Wine/Lutris/Heroic .exe games
  for (const p of procs) {
    const bin = path.basename(p.exe || p.args[0] || '').toLowerCase()
    if (bin.startsWith('java') && (/net\.minecraft\./.test(p.raw) || /-Dminecraft\./.test(p.raw))) {
      return { key: 'java:minecraft', name: 'Minecraft', processName: 'java' }
    }
    if (/^(wine|wine64)(-preloader)?$/.test(bin) || /\.exe$/i.test(p.args[0] ?? '')) {
      const exeArg = p.args.find((a) => /\.exe$/i.test(a))
      if (!exeArg) continue
      const base = path.basename(exeArg.replace(/\\/g, '/')).toLowerCase()
      if (WINE_SYSTEM_EXES.has(base)) continue
      const name = prettyExeName(exeArg)
      if (name && !LAUNCHER_RE.test(name)) {
        return { key: `wine:${base}`, name, processName: base }
      }
    }
  }
  return null
}

const norm = (s) => (s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
const words = (s) => (s ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
const STOP_SINGLE = new Set(['the', 'game', 'online', 'edition', 'demo', 'playtest', 'beta', 'remastered'])
const matchesWords = (needle, hay) =>
  (needle.length >= 2 && hay.some((_, i) => needle.every((w, j) => hay[i + j] === w))) ||
  (needle.length === 1 && needle[0].length >= 3 && !STOP_SINGLE.has(needle[0]) && hay.includes(needle[0]))

const categoryCache = new Map()
async function resolveCategory(name) {
  if (!user?.key) return null
  if (categoryCache.has(name)) return categoryCache.get(name)
  const stripped = name
    .replace(/\s*[:\-–]\s*(java|bedrock|definitive|complete|goty|enhanced|remastered|anniversary).*$/i, '')
    .replace(/\s+(demo|playtest|prologue|beta|alpha|remastered|public test)$/i, '')
    .trim()
  const nameWords = words(name)
  const candidates = [...new Set([
    name,
    stripped,
    ...nameWords.slice(1).map((_, i) => nameWords.slice(i + 1).join(' ')).filter((q) => words(q).length >= 2)
  ].filter(Boolean))].slice(0, 4)

  for (const q of candidates) {
    const target = norm(q)
    const qWords = words(q)
    const qs = new URLSearchParams({ q, context: 'MAIN_SEARCH', limit: '10' })
    const res = await fetch(`https://api-v2.medal.tv/categories/search?${qs}`, {
      headers: { 'X-Authentication': `${user.userId},${user.key}` }
    })
    if (!res.ok) throw new Error(`category search HTTP ${res.status}`)
    const items = ((await res.json()).items ?? []).filter((c) => c.isGame && c.categoryId)
    let best = items.find((c) => [c.categoryName, c.alternativeName].some((n) => norm(n) === target || norm(n) === norm(name)))
    if (!best) {
      let bestLen = 0
      for (const c of items) {
        for (const n of [c.categoryName, c.alternativeName]) {
          const w = words(n)
          if ((matchesWords(w, nameWords) || matchesWords(w, qWords)) && w.length > bestLen) {
            best = c
            bestLen = w.length
          }
        }
      }
    }
    if (best) {
      const resolved = { categoryId: best.categoryId, categoryName: best.categoryName }
      categoryCache.set(name, resolved)
      return resolved
    }
  }
  categoryCache.set(name, null)
  return null
}

async function refreshGameCategory() {
  if (!game || !user?.key) return
  const currentKey = game.key
  const cat = await resolveCategory(game.rawName).catch(() => null)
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

let polling = false
async function pollGame() {
  if (polling) return
  polling = true
  try {
    const detected = await detectRunningGame()
    if (game && game.key !== detected?.key) await endGame()
    if (!game && detected) await startGame(detected)
  } catch (e) {
    log('game poll failed:', e.message)
  } finally {
    polling = false
  }
}

async function startGame(detected) {
  const cat = await resolveCategory(detected.name).catch((e) => { log('category lookup failed:', e.message); return null })
  game = {
    key: detected.key,
    rawName: detected.name,
    processName: detected.processName,
    categoryId: cat?.categoryId ?? UNCATEGORIZED_ID,
    categoryName: cat?.categoryName ?? detected.name
  }
  log('game started:', JSON.stringify(game))
  await request('gameStarted', { categoryId: game.categoryId, categoryName: game.categoryName })
  await startCapture()
  await request('captureStarted', { categoryId: game.categoryId, categoryName: game.categoryName })
  await sendGameState()
}

async function endGame() {
  const g = game
  game = null
  log('game ended:', JSON.stringify(g))
  const keepDesktop = alwaysRecord || medalSettings.ScreenCaptureEnabled === true
  if (!keepDesktop) stopCapture()
  await request('captureStopped', { categoryId: g.categoryId, categoryName: g.categoryName })
  await request('gameEnded', { categoryId: g.categoryId, categoryName: g.categoryName })
  await sendGameState()
}

const sessionId = randomUUID()
function sendGameState() {
  let contexts = []
  if (game) {
    contexts = [{ type: 'CATEGORY', externalId: game.categoryId, metadata: { name: game.categoryName, recording: !!capture }, members: [] }]
  } else if (capture && (alwaysRecord || medalSettings.ScreenCaptureEnabled === true)) {
    contexts = [{ type: 'CATEGORY', externalId: SCREEN_CAPTURE_ID, metadata: { name: 'Screen Capture', recording: true }, members: [] }]
  }
  return request('gameState', { sessionId, contexts }).catch(() => {})
}

// --- capture backend: native PipeWire ScreenCast + PipeWire audio (linux/pw-capture.py) ---
let capture = null

function micNode() {
  const chosen = medalSettings.SelectedMicDevice
  if (!chosen || chosen === 'Auto') return 'default_input'
  return audioDevices('sources').find((d) => d.description === chosen)?.name ?? 'default_input'
}

const DENOISED_MIC = 'medal_mic_denoised'
const denoiseConf = path.join(configDir, 'denoise.conf')
let denoise = null

async function startDenoise() {
  if (denoise || medalSettings.MicEnabled === false || medalSettings.MicNoiseSuppressionEnabled !== true) return
  let target = micNode()
  if (target === 'default_input') target = (spawnSync('pactl', ['get-default-source'], { encoding: 'utf8' }).stdout ?? '').trim()
  if (!target) return
  fs.writeFileSync(denoiseConf, `context.properties = { log.level = 2 }
context.spa-libs = { audio.convert.* = audioconvert/libspa-audioconvert, support.* = support/libspa-support }
context.modules = [
  { name = libpipewire-module-protocol-native }
  { name = libpipewire-module-client-node }
  { name = libpipewire-module-adapter }
  { name = libpipewire-module-echo-cancel
    args = {
      library.name = aec/libspa-aec-webrtc
      aec.args = { webrtc.noise_suppression = true webrtc.gain_control = false webrtc.echo_cancel = false webrtc.voice_detection = false webrtc.high_pass_filter = false }
      capture.props = { node.name = "medal_mic_capture" node.passive = true target.object = "${target}" }
      source.props = { node.name = "${DENOISED_MIC}" node.description = "Medal denoised mic" }
      sink.props = { node.name = "medal_mic_aec_sink" node.passive = true }
      playback.props = { node.name = "medal_mic_playback" node.passive = true }
    }
  }
]
`)
  const proc = spawn('pipewire', ['-c', denoiseConf], { stdio: 'ignore' })
  denoise = proc
  proc.on('error', (e) => log('noise suppression unavailable:', e.message))
  proc.on('exit', () => { if (denoise === proc) denoise = null })
  for (let i = 0; i < 30 && !audioDevices('sources').some((d) => d.name === DENOISED_MIC); i++) {
    await new Promise((r) => setTimeout(r, 100))
  }
}

function stopDenoise() {
  denoise?.kill()
  denoise = null
}

const micTestFile = path.join(os.homedir(), 'Music', 'Medal', 'mic_test.wav')
let micTest = null
const MIC_TEST = { STOP: 0, START: 1, REMOVE_FILE: 2 }

function micTesting({ state }) {
  if (state === MIC_TEST.START) {
    micTest?.kill('SIGINT')
    fs.mkdirSync(path.dirname(micTestFile), { recursive: true })
    const node = micNode()
    micTest = spawn('pw-record', [...(node === 'default_input' ? [] : ['--target', node]), micTestFile], { stdio: 'ignore' })
    micTest.on('error', (e) => log('mic test failed:', e.message))
    return
  }
  micTest?.kill('SIGINT')
  micTest = null
  if (state === MIC_TEST.REMOVE_FILE) fs.rmSync(micTestFile, { force: true })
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

function captureCommand() {
  if (process.env.MEDAL_CAPTURE_CMD) return process.env.MEDAL_CAPTURE_CMD.split(' ')
  const fps = Number(medalSettings.TargetFPS) || 60
  const bitrateKbps = (Number(medalSettings.Bitrate) || 15) * 1000
  const replay = Math.max(maxConfiguredReplay, defaultReplaySec)
  const args = [
    path.join(__dirname, 'pw-capture.py'),
    '--out', clipDir,
    '--replay', String(replay),
    '--default-length', String(defaultReplaySec),
    '--fps', String(fps),
    '--bitrate', String(bitrateKbps)
  ]
  if (medalSettings.MicEnabled !== false) {
    const raw = Number(medalSettings.MicSoundGain ?? 0.5)
    const pct = raw <= 1 ? raw * 100 : raw
    const gain = pct >= 50 ? 1 + 3 * ((pct - 50) / 50) : 0.001 + 0.999 * (pct / 50)
    args.push('--mic', denoise ? DENOISED_MIC : micNode(), '--mic-gain', gain.toFixed(3))
  }
  if (medalSettings.ShowCursor === false) args.push('--no-cursor')
  return ['python3', ...args]
}

let starting = false
async function startCapture() {
  if (capture || starting) return
  starting = true
  await startDenoise()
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
      sendGameState()
    }
    if (code) log(`capture backend exited with ${code}`)
  })
}

function stopCapture() {
  if (capture) {
    try { capture.stdin?.end() } catch {}
    capture.kill('SIGINT')
  }
  capture = null
  stopDenoise()
}

app.on('will-quit', () => {
  cleanupShortcuts()
  stopCapture()
})

let lastClipSec = defaultReplaySec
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

// --- clip feedback ---
const assets = [
  path.join(__dirname, '..', 'app', 'src', 'assets'),
  path.join(__dirname, '..', 'src', 'assets')
].find((p) => fs.existsSync(p)) ?? path.join(__dirname, '..', 'app', 'src', 'assets')

function playClipSound(overridePath) {
  const s = medalSettings
  if (!overridePath && (s.GlobalSoundAlerts === false || s.ClipSavedSoundAlerts === false)) return
  const named = path.join(assets, 'sound-alerts', `${s.ClipSound}.wav`)
  const file = [overridePath, s.ClipSoundPath, named].find((f) => f && fs.existsSync(f)) ?? path.join(assets, 'sound-alerts', 'pop.wav')
  const volume = s.AudioNotificationVolume ?? 1
  spawn('pw-play', [`--volume=${volume}`, file], { stdio: 'ignore' }).on('error', (e) => log('clip sound failed:', e.message))
}

function showClipPopup(sec) {
  const n = new Notification({
    title: 'Clip saved',
    body: `${game?.categoryName ?? 'Desktop'} · last ${sec}s`,
    icon: path.join(assets, 'icon', 'MedalApp.png'),
    urgency: 'critical',
    silent: true
  })
  n.show()
  setTimeout(() => n.close(), 4000)
}

process.on('SIGUSR1', () => saveClip(defaultReplaySec))

// --- clip folder -> contentCreate ---
const seen = new Set(fs.readdirSync(clipDir))
function watchClips() {
  fs.watch(clipDir, (_, name) => {
    if (!name || name.startsWith('.') || seen.has(name) || !VIDEO.test(name)) return
    seen.add(name)
    whenStable(path.join(clipDir, name)).then(reportClip).catch((e) => log('clip skipped:', e.message))
  })
}

async function whenStable(file, last = -1) {
  for (;;) {
    const { size } = fs.statSync(file)
    if (size > 0 && size === last) return file
    last = size
    await new Promise((r) => setTimeout(r, 250))
  }
}

async function reportClip(file) {
  const sec = lastClipSec
  const res = await request('contentCreate', {
    uuid: randomUUID(),
    clipLocation: file,
    createdAt: Date.now(),
    clipType: 'clip',
    captureType: 'linux-pipewire',
    processName: game?.processName ?? 'pipewire',
    gameCategoryId: game?.categoryId ?? SCREEN_CAPTURE_ID,
    metadata: { triggerType: 'Hotkey', clipDurationSec: sec }
  })
  log('clip reported:', file, JSON.stringify(res))
  if (res?.result === 'success') showClipPopup(sec)
}
