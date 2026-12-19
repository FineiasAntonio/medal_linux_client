#!/bin/sh
# One-shot install on a fresh machine: system packages (PipeWire + GStreamer), Node >= 22,
# the patched Medal app (setup.sh), and a menu entry with the medal:// handler. Safe to re-run.
set -eu
cd "$(dirname "$0")"
HERE="$(pwd)"
say() { printf '\n==> %s\n' "$*"; }

# --- system packages: unpacking (7z), native rebuild of better-sqlite3, thumbnails/muxing (ffmpeg),
# PipeWire ScreenCast + GStreamer capture, audio tools (pw-play, pw-record, pactl) ---
say "System packages"
if command -v apt-get >/dev/null; then
  sudo apt-get update
  sudo apt-get install -y curl python3 python3-gi gir1.2-gst-plugins-base-1.0 \
    gstreamer1.0-pipewire gstreamer1.0-plugins-base gstreamer1.0-plugins-good \
    gstreamer1.0-plugins-bad gstreamer1.0-plugins-ugly gstreamer1.0-libav \
    libglib2.0-bin pulseaudio-utils build-essential ffmpeg pipewire-bin xdg-utils
  sudo apt-get install -y 7zip || sudo apt-get install -y p7zip-full
elif command -v dnf >/dev/null; then
  FFMPEG_PKG=ffmpeg-free
  command -v ffmpeg >/dev/null && FFMPEG_PKG=
  sudo dnf install -y curl p7zip p7zip-plugins python3 python3-gobject \
    gstreamer1-plugin-pipewire gstreamer1-plugins-base gstreamer1-plugins-good \
    gstreamer1-plugins-bad-free glib2 pulseaudio-utils gcc-c++ make \
    $FFMPEG_PKG pipewire-utils xdg-utils
elif command -v pacman >/dev/null; then
  sudo pacman -S --needed --noconfirm curl 7zip python python-gobject \
    gst-plugin-pipewire gst-plugins-base gst-plugins-good gst-plugins-bad \
    gst-plugins-ugly gst-libav glib2 libpulse base-devel ffmpeg pipewire xdg-utils
else
  echo "unsupported distro: install curl, 7z, python3 (+ PyGObject), GStreamer (+ pipewire/base/good/bad/libav), gdbus, pactl, a C++ toolchain, ffmpeg and pw-play, then re-run" >&2
  exit 1
fi

# --- Node >= 22.12 (@electron/rebuild's minimum); fall back to a local copy when distro Node is older ---
say "Node.js"
node_ok() { command -v node >/dev/null && node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=12)?0:1)'; }
if ! node_ok; then
  case "$(uname -m)" in x86_64) ARCH=x64 ;; aarch64) ARCH=arm64 ;; *) echo "unsupported CPU $(uname -m)" >&2; exit 1 ;; esac
  BASE=https://nodejs.org/dist/latest-v24.x
  FILE=$(curl -fsSL "$BASE/SHASUMS256.txt" | grep -oE "node-v[0-9.]+-linux-$ARCH\.tar\.xz" | head -1)
  mkdir -p .tools
  curl -fL -o ".tools/$FILE" "$BASE/$FILE"
  (cd .tools && curl -fsSL "$BASE/SHASUMS256.txt" | grep " $FILE\$" | sha256sum -c -)
  rm -rf .tools/node && mkdir .tools/node && tar -xJf ".tools/$FILE" -C .tools/node --strip-components=1 && rm ".tools/$FILE"
  export PATH="$HERE/.tools/node/bin:$PATH"
fi
node --version

say "Medal app (download + patch)"
./setup.sh

say "Menu entry + medal:// login handler"
./medal-linux.sh --install

cat <<EOF

Done. Start Medal from the app menu or with ./medal-linux.sh
- First recording: the desktop portal asks which screen/window to share via PipeWire; pick it and allow restoring.
- Clip hotkey (F8 by default, configurable in Medal Settings > Hotkeys).
EOF
