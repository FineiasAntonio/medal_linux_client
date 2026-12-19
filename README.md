<div align="center">

# Medal for Linux

**Run [Medal](https://medal.tv) natively on Linux — no Wine, no Windows VM.**

[![Platform: Linux](https://img.shields.io/badge/platform-Linux%20(Wayland%20%7C%20X11)-blue?logo=linux&logoColor=white)](#installation)
[![Capture: PipeWire](https://img.shields.io/badge/capture-PipeWire%20%2B%20GStreamer-2496ED)](#features)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![Build Release](https://img.shields.io/badge/CI-GitHub%20Actions-2088FF?logo=github-actions&logoColor=white)](.github/workflows/release.yml)

Native Electron wrapper + PipeWire ScreenCast replay buffer + KDE/Portal global hotkeys + automatic game detection.

</div>

---

## Installation

### Option 1: Prebuilt binary (recommended)

Download `medal-linux-x86_64` (or `medal-linux-x86_64-debug` for live console logs) from **Releases**, then run:

```bash
chmod +x medal-linux-x86_64
./medal-linux-x86_64 --install   # adds app menu entry + medal:// login handler
./medal-linux-x86_64
```

### Option 2: Build from source

Supports **Debian/Ubuntu**, **Fedora**, and **Arch** (Wayland or X11):

```bash
git clone https://github.com/FineiasAntonio/medal_linux_client.git
cd medal_linux_client
./install.sh
```

`install.sh` installs the required system packages (PipeWire, GStreamer, FFmpeg, 7z, and build tools), ensures Node.js >= 22.12, downloads and patches the official Medal package (`./setup.sh`), and registers the desktop entry.

> **Fedora:** if clip thumbnails fail with `ffmpeg-free`, install full `ffmpeg` from [RPM Fusion](https://rpmfusion.org/).

---

## Usage

Open **Medal** from your application menu or run `./medal-linux.sh`:

1. **First recording:** pick your monitor or game window in the system ScreenCast prompt and enable **Remember** so it won't ask again.
2. **Clip anytime:** press **`F8`** (or customize it in **Settings → Hotkeys**). Clips are saved to `~/Videos/Medal`.

---

## Contributing & License

Issues and pull requests are welcome! See [CONTRIBUTING.md](CONTRIBUTING.md) and our [Code of Conduct](CODE_OF_CONDUCT.md).
Licensed under the [MIT License](LICENSE).

> **Disclaimer:** This is an unofficial community compatibility layer and is not affiliated with Medal B.V. Official Medal assets are fetched directly from `cdn.medal.tv` at setup/build time.
