const { globalShortcut } = require('electron')
const { spawn, spawnSync } = require('node:child_process')

const MODIFIERS = { CTRL: 'Control', CONTROL: 'Control', ALT: 'Alt', SHIFT: 'Shift', WIN: 'Super', SUPER: 'Super', META: 'Super' }
const ELECTRON_KEYS = {
  'NUMPAD +': 'numadd', 'NUMPAD -': 'numsub', 'NUMPAD *': 'nummult', 'NUMPAD /': 'numdiv', 'NUMPAD .': 'numdec',
  'PAGE UP': 'PageUp', 'PAGE DOWN': 'PageDown', 'CAPS LOCK': 'Capslock', 'NUM LOCK': 'Numlock', 'SCROLL LOCK': 'Scrolllock',
  PRINTSCREEN: 'PrintScreen', 'PRINT SCREEN': 'PrintScreen'
}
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

const toAccelerator = (inputs) =>
  inputs.split('+').map((k) => k.trim()).filter(Boolean).map((k) => {
    const u = k.toUpperCase()
    if (MODIFIERS[u]) return MODIFIERS[u]
    if (ELECTRON_KEYS[u]) return ELECTRON_KEYS[u]
    const num = u.match(/^NUMPAD\s+(\d)$/)
    return num ? `num${num[1]}` : k
  }).join('+')

function toQtKey(inputs) {
  let mods = 0
  let key = 0
  // Preserve '+' in "NUMPAD +" before splitting on '+'
  const tokens = inputs
    .replace(/NUMPAD\s*\+/gi, 'NUMPAD_PLUS')
    .split('+')
    .map((t) => t.trim().toUpperCase().replace('NUMPAD_PLUS', 'NUMPAD +'))
    .filter(Boolean)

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

function kglobalaccel(objPath, method, ...args) {
  return spawnSync('gdbus', [
    'call', '--session', '--dest', 'org.kde.kglobalaccel',
    '--object-path', objPath, '--method', method, ...args
  ], { encoding: 'utf8' }).stdout ?? ''
}

function createHotkeyManager({ isKde, defaultReplaySec, onClip, log }) {
  let boundSignature = ''
  let maxReplaySec = defaultReplaySec
  let kdeMonitor = null
  let legacyPortalCleaned = false
  const kdeActions = new Map()

  function ensureKdeMonitor() {
    if (kdeMonitor) return
    // Remove leftover portal-created entries so KDE doesn't open System Settings on startup
    if (!legacyPortalCleaned) {
      legacyPortalCleaned = true
      const infos = kglobalaccel('/component/medal', 'org.kde.kglobalaccel.Component.allShortcutInfos')
      for (const [, id] of infos.matchAll(/\('([^']+)', 'medal-recorder shortcut/g)) {
        kglobalaccel('/kglobalaccel', 'org.kde.KGlobalAccel.unregister', 'medal', id)
      }
    }
    const proc = spawn('gdbus', ['monitor', '--session', '--dest', 'org.kde.kglobalaccel', '--object-path', '/component/medal'], {
      stdio: ['ignore', 'pipe', 'ignore']
    })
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

  function bind(hotkeys) {
    const entries = []
    let maxSec = defaultReplaySec
    for (const h of hotkeys) {
      const [kind, ...rest] = (h.action ?? '').split(';')
      if (kind !== 'clip' || (h.device && h.device !== 'keyboard') || !h.inputs?.trim()) continue
      const sec = Number(rest.find((p) => p.startsWith('length='))?.split('=')[1]) || defaultReplaySec
      maxSec = Math.max(maxSec, sec)
      entries.push({ inputs: h.inputs.trim(), action: h.action, sec, fn: () => onClip(sec) })
    }
    maxReplaySec = maxSec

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

  function cleanup() {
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

  return { bind, cleanup, getMaxReplaySec: () => maxReplaySec }
}

module.exports = { createHotkeyManager, toQtKey, toAccelerator }
