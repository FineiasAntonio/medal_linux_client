const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')

const STEAM_IGNORED_IDS = new Set(['228980', '1070560', '1391110', '1628350', '3810310'])
const STEAM_TOOL_PREFIX = /^(Proton\b|Steam Linux Runtime\b|Steamworks Common\b)/i
const LAUNCHER_RE = /(?:^|[-_.])(steam|steamwebhelper|steamvr|vrurlhandler|vrmonitor|vrcompositor|vrdashboard|vrwebhelper|lutris|heroic|bottles|faugus|prismlauncher|curseforge|nexusmods|owmods|medal|electron|discord|blender|godot\d*|winemine|gamescope|launcher)(?:$|[-_.]|\d)/i
const WINE_SYSTEM_EXES = new Set([
  'services.exe', 'winedevice.exe', 'plugplay.exe', 'svchost.exe', 'explorer.exe',
  'rpcss.exe', 'tabtip.exe', 'conhost.exe', 'wineboot.exe', 'winemenubuilder.exe',
  'steam.exe', 'steamwebhelper.exe', 'epicgameslauncher.exe', 'epicwebhelper.exe',
  'battle.net.exe', 'agent.exe', 'riotclientservices.exe', 'riotclientux.exe',
  'crs-handler.exe', 'crashpad_handler.exe', 'unitycrashhandler64.exe', 'unitycrashhandler32.exe'
])
const FLATPAK_NAME_OVERRIDES = { 'org.vinegarhq.sober': 'Roblox' }
const STOP_SINGLE = new Set(['the', 'game', 'online', 'edition', 'demo', 'playtest', 'beta', 'remastered'])

const norm = (s) => (s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
const words = (s) => (s ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
const matchesWords = (needle, hay) =>
  (needle.length >= 2 && hay.some((_, i) => needle.every((w, j) => hay[i + j] === w))) ||
  (needle.length === 1 && needle[0].length >= 3 && !STOP_SINGLE.has(needle[0]) && hay.includes(needle[0]))

function steamLibraries() {
  const home = os.homedir()
  const roots = [
    path.join(home, '.local', 'share', 'Steam'),
    path.join(home, '.steam', 'root'),
    path.join(home, '.steam', 'steam'),
    path.join(home, '.var', 'app', 'com.valvesoftware.Steam', '.local', 'share', 'Steam')
  ]
  const libs = new Set()
  for (const r of roots) {
    try {
      const real = fs.realpathSync(r)
      if (!fs.existsSync(real)) continue
      libs.add(real)
      const vdf = fs.readFileSync(path.join(real, 'steamapps', 'libraryfolders.vdf'), 'utf8')
      for (const m of vdf.matchAll(/"path"\s+"([^"]+)"/g)) libs.add(m[1].replace(/\\\\/g, '/'))
    } catch {}
  }
  return [...libs]
}

const steamStoreCache = new Map()
async function steamGameName(appId, fallback) {
  for (const lib of steamLibraries()) {
    try {
      const acf = fs.readFileSync(path.join(lib, 'steamapps', `appmanifest_${appId}.acf`), 'utf8')
      const m = acf.match(/"name"\s+"([^"]+)"/)
      if (m?.[1]) return m[1]
    } catch {}
  }
  if (steamStoreCache.has(appId)) return steamStoreCache.get(appId) ?? fallback ?? `Steam App ${appId}`
  try {
    const res = await fetch(`https://store.steampowered.com/api/appdetails?appids=${appId}`)
    if (res.ok) {
      const name = (await res.json())?.[appId]?.data?.name ?? null
      steamStoreCache.set(appId, name)
      if (name) return name
    }
  } catch {}
  steamStoreCache.set(appId, null)
  return fallback ?? `Steam App ${appId}`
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
      let exe = ''
      try { exe = fs.readlinkSync(`/proc/${pid}/exe`) } catch {}
      let cgroup = ''
      try { cgroup = fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8') } catch {}
      procs.push({ pid: Number(pid), raw, args: raw.split('\0').filter(Boolean), exe, cgroup })
    } catch {}
  }
  return procs
}

function prettyExeName(winPath) {
  const parts = winPath.replace(/\\/g, '/').split('/').filter(Boolean)
  const exeBase = (parts.pop() ?? '').replace(/\.exe$/i, '')
  const generic = /^(game|client|shipping|win64|win32|binaries|x64|x86|launcher|start)$/i
  if (/-Win64-Shipping$/i.test(exeBase)) return exeBase.replace(/-Win64-Shipping$/i, '')
  if (!generic.test(exeBase)) return exeBase
  for (let i = parts.length - 1; i >= 0; i--) {
    if (!generic.test(parts[i]) && !/^(drive_c|program files( \(x86\))?|users|games)$/i.test(parts[i])) return parts[i]
  }
  return exeBase
}

function createGameDetector({ targetedFile }) {
  const categoryCache = new Map()

  function loadTargeted() {
    try { return JSON.parse(fs.readFileSync(targetedFile, 'utf8')) } catch { return [] }
  }

  function saveTargeted(list) {
    fs.writeFileSync(targetedFile, JSON.stringify(list))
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

  async function detectRunningGame() {
    const procs = scanProcesses()
    const targeted = new Set(loadTargeted().map((s) => s.toLowerCase()))

    if (targeted.size > 0) {
      for (const p of procs) {
        const hit = [path.basename(p.exe || ''), path.basename(p.args[0] || '')].filter(Boolean).find((c) => targeted.has(c.toLowerCase()))
        if (hit) return { key: `target:${hit.toLowerCase()}`, name: hit.replace(/\.exe$/i, ''), processName: hit }
      }
    }

    const steamApps = []
    for (const p of procs) {
      const m = p.raw.match(/(?:^|\0)SteamLaunch\0AppId=(\d+)\0/)
      if (m && !STEAM_IGNORED_IDS.has(m[1])) steamApps.push({ appId: m[1], pid: p.pid })
    }
    if (steamApps.length > 0) {
      steamApps.sort((a, b) => b.pid - a.pid)
      const nonVr = steamApps.filter((a) => a.appId !== '250820')
      for (const cand of nonVr.length ? nonVr : steamApps) {
        const exeArg = procs.find((p) => p.pid > cand.pid && /\.exe$/i.test(p.args[0] ?? '') && !WINE_SYSTEM_EXES.has(path.basename(p.args[0].replace(/\\/g, '/')).toLowerCase()))
        const hint = exeArg ? prettyExeName(exeArg.args[0]) : null
        const name = await steamGameName(cand.appId, hint)
        if (STEAM_TOOL_PREFIX.test(name)) continue
        return { key: `steam:${cand.appId}`, appId: cand.appId, name, processName: hint ?? name }
      }
    }

    const { byExec, byFlatpak } = desktopGames()
    for (const p of procs) {
      const cg = p.cgroup.match(/app-flatpak-([a-zA-Z0-9_.-]+)-\d+\.scope/)
      const fpId = (cg?.[1] ?? (p.args[0]?.endsWith('bwrap') ? p.args.find((a) => /^[a-z0-9_]+\.[a-z0-9_]+\.[a-z0-9_.-]+$/i.test(a)) : null))?.toLowerCase()
      if (fpId && (FLATPAK_NAME_OVERRIDES[fpId] || byFlatpak.has(fpId))) {
        return { key: `flatpak:${fpId}`, name: FLATPAK_NAME_OVERRIDES[fpId] ?? byFlatpak.get(fpId), processName: fpId }
      }
      for (const bin of [path.basename(p.exe || ''), path.basename(p.args[0] || '')]) {
        const low = bin.toLowerCase()
        if (low && byExec.has(low)) return { key: `desktop:${low}`, name: byExec.get(low), processName: bin }
      }
    }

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
        if (name && !LAUNCHER_RE.test(name)) return { key: `wine:${base}`, name, processName: base }
      }
    }
    return null
  }

  async function resolveCategory(name, user) {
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

  return { loadTargeted, saveTargeted, listActiveUserProcesses, detectRunningGame, resolveCategory }
}

module.exports = { createGameDetector, desktopGames, prettyExeName, matchesWords, words }
