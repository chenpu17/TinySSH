# TinySSH

[![ci](https://github.com/chenpu17/TinySSH/actions/workflows/ci.yml/badge.svg)](https://github.com/chenpu17/TinySSH/actions/workflows/ci.yml)
[![release](https://img.shields.io/github/v/release/chenpu17/TinySSH)](https://github.com/chenpu17/TinySSH/releases/latest)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

**A native desktop workbench for local terminals, SSH, and persistent remote sessions.** Organize tabs by host, run long-lived remote tasks that survive disconnects, sync sessions across devices with clear observe/control handoff, compare logs in split panes, and transfer or edit files over SFTP.

**English** · [中文](README.zh-CN.md) · [Website](https://chenpu17.github.io/TinySSH/)

![TinySSH v2.1 Workbench: Tokyo Night dark theme, per-host tabs, and persistent session tree](website/img/ui-workbench.png)

## Screenshots

| Stream Console (OSC 133 blocks & clickable paths) | Persistent Sessions (`tinyssh-sessiond` & CLI agents) |
|---|---|
| ![Stream Console](website/img/ui-stream.png) | ![Persistent Sessions](website/img/ui-persistent.png) |

| Side-by-Side Split Panes | SFTP Remote File Browser & Transfers |
|---|---|
| ![Split Panes](website/img/ui-splits.png) | ![SFTP File Browser](website/img/ui-files.png) |

| Fleet Resource Monitor (General + Ascend NPU) | 19 Color Palettes (Light Eye-Care · 4.5:1 Contrast Guard) |
|---|---|
| ![Fleet Monitor](website/img/ui-monitor.png) | ![Light Eye-Care Theme](website/img/ui-theme-light.png) |

> All screenshots are captured in browser demo mode with synthetic data—no real hosts or credentials.

## Highlights in v2.1

1. **Local & SSH in one workbench**: Open **This machine** or add SSH hosts (with `~/.ssh/config` import, TOFU host-key verification, jump hosts, and 2FA). Ordinary SSH requires no remote software.
2. **Persistent remote sessions (`tinyssh-sessiond`)**: On your first connection to a saved Linux host (`x86_64` / `aarch64`), you can explicitly approve installing the per-user static `tinyssh-sessiond` helper (≤5 MiB, Ed25519 manifest verified). New sessions, splits, and project terminals on that host then keep running even if your laptop sleeps or the network drops—choose **Disconnect** to reattach later, or **End session** to stop the remote task. Right-click a host anytime for a one-off regular SSH session.
3. **Cross-device sync, Observe mode & Take Control**: When another desktop client (e.g. macOS and Windows) connects to the same host, TinySSH automatically discovers active remote persistent sessions into the sidebar navigation tree. Opening a session currently controlled elsewhere enters a distinct amber **Observe mode** (live screen sync, input locked) with one-click **Take Control** once the other side disconnects.
4. **Classic Terminal & Stream Console**: Use the classic xterm.js terminal (19 color palettes, 13 fonts, Unicode 11 width, 4.5:1 contrast guard, Sixel/iTerm2 images) for full-screen tools, or switch to the Stream Console when shell integration (OSC 133) is active to browse output by command block, search history with `Ctrl+R`, and open clickable file links.
5. **Native hosting for CLI agents**: Run tools such as Claude Code, Codex, and agy directly inside local or persistent remote terminals. Each tool manages its own sign-in, permissions, and conversations—TinySSH does not bundle a model service.
6. **SFTP, remote editing, split panes & encrypted vault**: Built-in SFTP transfer queue with retry/verification, conflict-checked remote file editing, split panes & tmux multiplexing, port forwarding, broadcast input (automatically skips read-only observe sessions), and a local-first XChaCha20-Poly1305 encrypted vault (schema 10) backed by your OS keychain.

## Download

[Download latest stable (v2.1.3)](https://github.com/chenpu17/TinySSH/releases/latest) · [All releases](https://github.com/chenpu17/TinySSH/releases)

| Platform | Artifact |
|---|---|
| Windows 10/11 x64 | `TinySSH_<ver>_windows_x64_portable.exe` (single-file portable, needs only built-in WebView2) + `tinyssh-cli_<ver>_windows_x64.exe` |
| macOS (Apple Silicon & Intel) | `TinySSH_<ver>_macos_<arch>.dmg` or `.app.zip` + `tinyssh-cli_<ver>_macos_<arch>.tar.gz` |
| Linux amd64 | `TinySSH_<ver>_linux_amd64.deb` (auto-deps, includes CLI) or `.tar.gz` (needs `libwebkit2gtk-4.1-0`) |
| Android 7.0+ arm64 | `TinySSH_<ver>_android_arm64.apk` (signed APK; mobile v1 covers SSH + tmux) |
| Remote persistent helper (optional) | `tinyssh-sessiond_<ver>_linux_<arch>_musl` + `.manifest.json` / `.manifest.json.sig` (auto-fetched on user approval) |

Desktop macOS and Windows builds include signed in-app auto-updates (**Settings → About**). Because desktop installers are not commercially code-signed/notarized, verify `SHA256SUMS.txt` before installing; on Windows choose **More info → Run anyway** in SmartScreen, and on macOS drag `TinySSH.app` into `/Applications` and right-click → **Open** on first launch.

### Verify downloads & upgrade from 1.1.4 / 2.0 Beta

1. **Verify checksums**: Download the installer and `SHA256SUMS.txt` from the same release, then check the SHA-256 digest with `Get-FileHash -Algorithm SHA256 FILE` (Windows PowerShell), `shasum -a 256 FILE` (macOS), or `sha256sum FILE` (Linux).
2. **Automatic Vault backup (schema 9 → 10)**: TinySSH 2.1 uses Vault schema 10. Before migrating a v9 database, it automatically writes a `VACUUM INTO` copy to `<db>.v9.bak` (mode `0600` on Unix) and aborts the migration if backup creation fails. For extra safety, you can also quit the older version and run `tinyssh --db <old.db> vault backup before-2.1.db` first.
3. **Rollback**: Clients prior to 2.1 cannot open a schema 10 database. To roll back to an older version, quit TinySSH, keep a copy of the v10 database, and run `tinyssh vault restore <backup.db>` using the **previous** version's CLI (the 2.1 CLI upgrades restored databases to v10).
4. **Coexisting with 2.0 Beta**: Standalone Beta builds store data separately in `~/.tinyssh-beta/tinyssh.db`, while stable v2.1 uses `~/.tinyssh/tinyssh.db`.

## Build from source

Install Rust (≥ 1.86), Node.js 22 or later, and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/). Run from the repository root. The browser dev server uses simulated demo hosts; for desktop development, leave Vite running and start Cargo in a second terminal.

```bash
npm --prefix ui ci
npm --prefix ui run dev
cargo run --locked -j 4 -p tinyssh-app
```

```bash
npm --prefix ui run test:isolated
cargo test --workspace --locked -j 4
npm --prefix ui run build -- --mode native
cargo build --locked -j 4 -p tinyssh-app --release --features custom-protocol
```

## Docs & contributing

[Architecture blueprint](docs/architecture/v2.0-blueprint.md) · [2.1 Audit & compatibility](docs/architecture/v2.1-audit.md) · [Known issues](docs/known-issues.md)

## License

Apache-2.0. Built on [russh](https://github.com/Eugeny/russh), [portable-pty](https://github.com/wez/portable-pty), [alacritty_terminal](https://github.com/alacritty/alacritty), [xterm.js](https://github.com/xtermjs/xterm.js), [Tauri](https://github.com/tauri-apps/tauri).
