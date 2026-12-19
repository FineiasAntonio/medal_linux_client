# Contributing to Medal for Linux

Thank you for your interest in contributing!

## Guidelines

1. **No proprietary assets:** Never commit `app/`, `*.nupkg`, `*.exe`, `*.dll`, `build/node_modules/`, or `dist/`. All official Medal assets are downloaded and patched at build time by `setup.sh`.
2. **Test your changes:**
   - Run `./setup.sh` and launch via `./medal-linux.sh` (or build with `./package.sh` and test `dist/medal-linux-x86_64-debug`).
   - Check syntax before opening a PR:
     ```sh
     sh -n install.sh setup.sh medal-linux.sh package.sh linux/medal-recorder
     node --check linux/recorder.js
     python3 -m py_compile linux/pw-capture.py
     ```
3. **Keep PRs focused:** Describe the distro, desktop environment (e.g. KDE Plasma Wayland, GNOME Wayland, X11), and GPU when reporting bugs or testing capture/hotkey changes.

## Reporting Issues

- Run the debug binary (`./dist/medal-linux-x86_64-debug`) or attach `~/.local/state/medal-recorder.log`.
- Include your distro, session type (`echo $XDG_SESSION_TYPE`), desktop (`echo $XDG_CURRENT_DESKTOP`), and GPU.
