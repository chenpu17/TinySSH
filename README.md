# TinySSH

[![ci](https://github.com/chenpu17/TinySSH/actions/workflows/ci.yml/badge.svg)](https://github.com/chenpu17/TinySSH/actions/workflows/ci.yml)
[![release](https://img.shields.io/github/v/release/chenpu17/TinySSH)](https://github.com/chenpu17/TinySSH/releases/latest)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

**A desktop workspace for local terminals and SSH.** Organize tabs by host, compare logs in split panes, transfer files and return to processes running on a server.

**English** · [中文](README.zh-CN.md) · [Website](https://chenpu17.github.io/TinySSH/)

## Start a session

1. Open **This machine** or add an SSH host. Verify its fingerprint on first connection. Ordinary SSH needs no remote helper.
2. On your first connection to a saved, supported Linux host, you can approve the per-user `tinyssh-sessiond` helper. New sessions, splits and project terminals on that host then stay running by default. Choose **Disconnect** to resume from the sidebar later, or **End session** to stop the remote task. Existing SSH tasks stay in their original terminals. For a one-off regular SSH session, right-click the host.
3. Use the classic terminal for full-screen tools. With shell integration active, switch to the stream view to read output by command and search history.
4. Run installed CLI tools such as Claude Code and Codex directly in the terminal. Each tool manages its own sign-in, permissions and conversations.

The desktop app also includes SFTP, port forwarding, host search and an encrypted credential vault. Reopening a saved workspace starts fresh shells for ordinary terminals. Persistent sessions reattach if the process is still running on the server.

## Download

[Download stable](https://github.com/chenpu17/TinySSH/releases/latest) · [Browse prereleases](https://github.com/chenpu17/TinySSH/releases)

This guide covers the development branch. Install previews manually. The stable updater skips prereleases.

| Platform | Artifact |
|---|---|
| Windows 10/11 x64 | `TinySSH_<ver>_windows_x64_portable.exe` — single file, needs only the built-in WebView2 |
| macOS (Apple Silicon & Intel) | `TinySSH_<ver>_macos_<arch>.dmg` or `.app.zip` |
| Linux amd64 | `TinySSH_<ver>_linux_amd64.deb` (auto-deps) or `.tar.gz` (needs libwebkit2gtk-4.1) |
| Android arm64 | Check the release assets for APK availability. Mobile features differ from desktop. |

Windows portable builds and local macOS builds may lack distribution signatures or notarization. Verify the source and checksum first. On macOS, drag the app into Applications and check the identity of any app requesting Keychain access.

### Run 1.1.4 and Beta together

Keep 1.1.4 installed. On macOS install `TinySSH Beta.app`, on Windows keep both versioned portable executables, and on Linux install `tinyssh-beta` or extract and run `tinyssh-beta-app`. Android still replaces the installed version.

- The separate Beta app uses `~/.tinyssh-beta/tinyssh.db`. At startup it imports hosts and credentials from `~/.tinyssh/tinyssh.db`, the default for 1.1.4 and Betas 1–3. Use the same OS account and original keychain or passphrase. Favorites are copied on first import.
- Restart Beta to pick up stable changes. Beta keeps local edits and deletions and skips hosts with changed trusted fingerprints or conflicting credentials or jump hosts. Deletions never propagate. Check both copies when revoking credentials. Connections, history, settings and workspaces stay separate.
- To return to 1.1.4, open the original app. New Beta data stays in Beta. Quit the corresponding app before backing up. The Beta CLI on macOS and Linux is `tinyssh-beta`. Setting `TINYSSH_DB` or CLI `--db` disables import. Each database allows one writer.

### Verify downloads and upgrade from 1.1.4

1. Download the installer and `SHA256SUMS.txt` from the same release. Replace `FILE` with the filename and run `Get-FileHash -Algorithm SHA256 FILE` in Windows PowerShell, `shasum -a 256 FILE` on macOS or `sha256sum FILE` on Linux. Stop if the full digest differs from the entry for that file.
2. On desktop, quit TinySSH and run `tinyssh vault backup before-2.db` with the 1.1.4 CLI. Use a new filename. Keep the backup, old installer and access to the original keychain or passphrase. The backup excludes the master key. If using a custom database, use the same `TINYSSH_DB` for the app and CLI.
3. These restore steps apply only to in-place upgrades. With the separate Beta database, simply reopen 1.1.4. After installing 2.0, check your hosts and logins. To roll back, quit the app, run `tinyssh vault backup after-2.db` with the 2.0 CLI to save new data, then run `tinyssh vault restore before-2.db`. Wait for success before starting 1.1.4. Restoring replaces the current database. The automatic `.pre-restore.bak` keeps only the previous state.
4. On Android, a beta replaces the installed app. Downgrading may require uninstalling and clearing app data. Use a test device. The desktop CLI backup procedure only applies to desktop installations.

## Build from source

Install Rust, Node.js 22 or later and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/). Run from the repository root. The browser demo uses simulated hosts. For desktop development, leave the dev server running and start Cargo in a second terminal. Run test suites sequentially.

```bash
npm --prefix ui ci
npm --prefix ui run dev
cargo run --locked -j 4 -p tinyssh-app
```

```bash
npm --prefix ui run test:isolated
cargo test --workspace --locked -j 4
npm --prefix ui run build
cargo build --locked -j 4 -p tinyssh-app --release --features custom-protocol
```

## Docs & contributing

[Design](docs/architecture/v2.0-blueprint.md) · [Release checklist](docs/architecture/v2.0-release-checklist.md) · [Known issues](docs/known-issues.md)

## License

Apache-2.0. Built on [russh](https://github.com/Eugeny/russh), [portable-pty](https://github.com/wez/portable-pty), [alacritty_terminal](https://github.com/alacritty/alacritty), [xterm.js](https://github.com/xtermjs/xterm.js), [Tauri](https://github.com/tauri-apps/tauri).
