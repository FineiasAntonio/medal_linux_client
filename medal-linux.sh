#!/bin/sh
# Launch Medal on Linux Electron. `--install` registers the desktop entry + medal:// handler.
HERE="$(cd "$(dirname "$0")" && pwd)"
if [ -x "$HERE/electron/electron" ]; then
  export MEDAL_ELECTRON="$HERE/electron/electron"
else
  export MEDAL_ELECTRON="$HERE/build/node_modules/electron/dist/electron"
fi

if [ "${1:-}" = "--install" ]; then
  mkdir -p "$HOME/.local/share/applications" "$HOME/.config"
  BIN="${MEDAL_BIN:-$HERE/medal-linux.sh}"
  cat > "$HOME/.local/share/applications/medal.desktop" <<EOF
[Desktop Entry]
Name=Medal
Exec="$BIN" %u
Icon=$HERE/app/src/assets/icon/MedalApp.png
Type=Application
Categories=Game;AudioVideo;
MimeType=x-scheme-handler/medal;
StartupWMClass=Medal
EOF
  xdg-mime default medal.desktop x-scheme-handler/medal
  update-desktop-database "$HOME/.local/share/applications" 2>/dev/null || true
  echo "installed medal.desktop -> $BIN"
  exit 0
fi

if [ "${MEDAL_DEBUG:-0}" = "1" ]; then
  LOG="${XDG_STATE_HOME:-$HOME/.local/state}/medal-recorder.log"
  mkdir -p "$(dirname "$LOG")"
  : > "$LOG"
  echo "[medal-debug] electron=$MEDAL_ELECTRON"
  echo "[medal-debug] recorder_log=$LOG"
  tail -n 0 -F "$LOG" &
  TAIL_PID=$!
  trap 'kill "$TAIL_PID" 2>/dev/null || true' EXIT INT TERM
  export ELECTRON_ENABLE_LOGGING=1
  "$MEDAL_ELECTRON" "$HERE/app" "$@"
  exit $?
fi

exec "$MEDAL_ELECTRON" "$HERE/app" "$@"
