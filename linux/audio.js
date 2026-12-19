const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { spawn, spawnSync } = require('node:child_process')

const DENOISED_MIC = 'medal_mic_denoised'
const MIC_TEST = { STOP: 0, START: 1, REMOVE_FILE: 2 }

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

// Mirrors Medal's WebAudio curve: main.min.js divides MicSoundGain by 100 before sending over WS
function computeMicGain(rawValue) {
  const raw = Number(rawValue ?? 0.5)
  const pct = raw <= 1 ? raw * 100 : raw
  return pct >= 50 ? 1 + 3 * ((pct - 50) / 50) : 0.001 + 0.999 * (pct / 50)
}

function createAudioManager({ configDir, settings, log }) {
  const denoiseConf = path.join(configDir, 'denoise.conf')
  const micTestFile = path.join(os.homedir(), 'Music', 'Medal', 'mic_test.wav')
  let denoise = null
  let micTest = null

  function micNode() {
    const chosen = settings.SelectedMicDevice
    if (!chosen || chosen === 'Auto') return 'default_input'
    return audioDevices('sources').find((d) => d.description === chosen)?.name ?? 'default_input'
  }

  async function startDenoise() {
    if (denoise || settings.MicEnabled === false || settings.MicNoiseSuppressionEnabled !== true) return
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

  return {
    availableMics: () => audioDevices('sources').filter((d) => !d.monitor && !d.name.startsWith('medal_mic_')).map((d) => d.description).filter(Boolean),
    availableOutputs: () => audioDevices('sinks').map((d) => d.description).filter(Boolean),
    defaultDevices: () => ({ input: defaultAudioDevice('source'), output: defaultAudioDevice('sink') }),
    activeMicSource: () => (denoise ? DENOISED_MIC : micNode()),
    micGain: () => computeMicGain(settings.MicSoundGain),
    startDenoise,
    stopDenoise,
    micTesting
  }
}

module.exports = { createAudioManager, computeMicGain }
