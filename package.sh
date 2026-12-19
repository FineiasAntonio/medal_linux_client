#!/bin/sh
# Builds self-contained Linux executables in dist/:
#   dist/medal-linux-<arch>        (release)
#   dist/medal-linux-<arch>-debug  (opens console window with live Electron + recorder logs)
set -eu
cd "$(dirname "$0")"

if [ ! -d app ] || [ ! -x build/node_modules/electron/dist/electron ]; then
  ./setup.sh
fi

ARCH="$(uname -m)"
VERSION="$(node -p 'require("./app/package.json").version')"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

mkdir -p "$STAGE/payload" dist
cp -a app linux medal-linux.sh "$STAGE/payload/"
cp -a build/node_modules/electron/dist "$STAGE/payload/electron"
chmod +x "$STAGE/payload/medal-linux.sh" "$STAGE/payload/linux/medal-recorder" "$STAGE/payload/linux/pw-capture.py"

echo "Compressing payload (Medal $VERSION, $ARCH)..."
tar -C "$STAGE/payload" -cf - . | xz -T0 -3 > "$STAGE/payload.tar.xz"
BUILD_ID="${VERSION}-$(sha256sum "$STAGE/payload.tar.xz" | cut -c1-12)"

make_bin() {
  OUT="$1"
  DEBUG_FLAG="$2"
  cat > "$OUT" <<EOF
#!/bin/sh
set -eu
SELF="\$(readlink -f "\$0")"
BUILD_ID="$BUILD_ID"
DEBUG_MODE="$DEBUG_FLAG"
CACHE_DIR="\${XDG_CACHE_HOME:-\$HOME/.cache}/medal-linux/\$BUILD_ID"

if [ "\$DEBUG_MODE" = "1" ] && [ "\${1:-}" != "--install" ] && [ -z "\${MEDAL_IN_TERM:-}" ] && [ ! -t 1 ]; then
  export MEDAL_IN_TERM=1
  if command -v konsole >/dev/null 2>&1; then exec konsole --hold -e "\$SELF" "\$@"; fi
  if command -v ptyxis >/dev/null 2>&1; then exec ptyxis -- "\$SELF" "\$@"; fi
  if command -v gnome-terminal >/dev/null 2>&1; then exec gnome-terminal -- "\$SELF" "\$@"; fi
  if command -v kitty >/dev/null 2>&1; then exec kitty --hold "\$SELF" "\$@"; fi
  if command -v alacritty >/dev/null 2>&1; then exec alacritty --hold -e "\$SELF" "\$@"; fi
  if command -v xfce4-terminal >/dev/null 2>&1; then exec xfce4-terminal --hold -e "\$SELF \$*"; fi
  if command -v xterm >/dev/null 2>&1; then exec xterm -hold -e "\$SELF" "\$@"; fi
fi

if [ ! -x "\$CACHE_DIR/electron/electron" ]; then
  echo "Extracting Medal (\$BUILD_ID)..."
  mkdir -p "\$(dirname "\$CACHE_DIR")"
  TMP="\$(mktemp -d "\${CACHE_DIR}.tmp.XXXXXX")"
  SKIP=\$(awk '/^__ARCHIVE_BELOW__\$/{print NR + 1; exit 0}' "\$SELF")
  tail -n +" \$SKIP" "\$SELF" | tar -xJf - -C "\$TMP"
  rm -rf "\$CACHE_DIR"
  mv "\$TMP" "\$CACHE_DIR"
fi

export MEDAL_BIN="\$SELF"
if [ "\$DEBUG_MODE" = "1" ] && [ "\${1:-}" != "--install" ]; then
  export MEDAL_DEBUG=1
  "\$CACHE_DIR/medal-linux.sh" "\$@"
  RC=\$?
  if [ -n "\${MEDAL_IN_TERM:-}" ]; then
    echo ""
    echo "[medal-debug] exited with code \$RC (press Enter to close)"
    read -r _ || true
  fi
  exit \$RC
fi

exec "\$CACHE_DIR/medal-linux.sh" "\$@"
__ARCHIVE_BELOW__
EOF
  # Fix accidental space in `tail -n +" $SKIP"` if any
  sed -i 's/tail -n +" \$SKIP"/tail -n +"\$SKIP"/' "$OUT"
  cat "$STAGE/payload.tar.xz" >> "$OUT"
  chmod +x "$OUT"
}

make_bin "dist/medal-linux-${ARCH}" 0
make_bin "dist/medal-linux-${ARCH}-debug" 1
ls -lh "dist/medal-linux-${ARCH}" "dist/medal-linux-${ARCH}-debug"
