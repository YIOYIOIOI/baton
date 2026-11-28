# Baton Windows Desktop (`desktop/`)

Lightweight native Windows GUI shell & daemon supervisor for Baton, built with Windows native WinForms + Microsoft Edge WebView2 (`.NET Framework 4.8` `csc.exe`, zero Electron/Chromium duplication).

## Key Capabilities

- **Full Baton Workspace UI**: Embeds the complete React 19 Desktop Web UI (`web/dist`) via system Edge WebView2 and automatically signs in the local host Owner using a Windows DPAPI-protected `d2.*` device credential (`%LOCALAPPDATA%\Baton\desktop-auth-*.dat`) so you never need to enter a 12-character pairing code on your own PC.
- **Ultra-Low Memory System Tray Mode**: Closing the main window (`X`) or starting with `--tray` disposes the WebView2 browser engine and trims the process working set (`EmptyWorkingSet`), keeping background resident RAM around **~10–20 MB** while the Baton daemon stays active.
- **Native Host Control Center**:
  - **Service & Autostart**: Start/stop/restart the Baton daemon, switch bind scope (`127.0.0.1` vs `0.0.0.0` LAN/Tailscale), toggle `allowSend` read-only mode, toggle Windows login autostart (`HKCU\Software\Microsoft\Windows\CurrentVersion\Run` -> `"<exe>" --tray`), and launch Cloudflare Quick Tunnels (`cloudflared`).
  - **Pairing & QR Modal**: Instant native GDI+ QR code rendering (`QrEncoder.cs`, matching `src/qr.js`) with endpoint switching across Quick Tunnel HTTPS, Tailscale, LAN Wi-Fi, and 12-character codes for `owner` or configured `guest` principals.
  - **Connected Devices**: View and immediately revoke paired devices (`DELETE /api/v1/devices/:id`).
  - **Doctor & Live Logs**: Run `baton doctor --json`, export diagnostic bundles (`baton doctor --bundle`), and tail `daemon.out.log`.

## Building Deliverables

From the repository root on Windows (requires **Node.js `>= 24`**):

```powershell
npm run desktop:build
```

Outputs in `dist/desktop/`:

| Artifact | Description |
|---|---|
| `Baton-Portable.exe` | Single-file green portable `.exe` (~2.3 MB) embedding Baton daemon, `web/dist`, `app/dist`, `sidecars`, and WebView2 interop assemblies. Move anywhere and double-click. |
| `Baton-Setup.exe` | Per-user Windows GUI Setup Wizard + Uninstaller (`%LOCALAPPDATA%\Programs\Baton`, Desktop/Start Menu shortcuts, optional tray autostart, Windows Installed Apps registry entry, and `--silent` CLI mode). |
| `SHA256SUMS.txt` | SHA-256 checksums for both executables. |

## Command-Line Flags

### `Baton-Portable.exe` / `Baton.exe`

- `--tray` / `--minimized`: Start silently in the Windows System Tray without opening the main window.
- `--baton-dir <dir>`: Override the Baton state directory (defaults to `BATON_DIR`, adjacent `baton-data\` if present, or `%USERPROFILE%\.baton`).
- `--host <addr>` / `--port <N>`: Override daemon bind address or port.

### `Baton-Setup.exe`

- `--silent` / `/S`: Unattended silent installation.
- `--install-dir <dir>`: Custom target directory (default `%LOCALAPPDATA%\Programs\Baton`).
- `--autostart`: Enable tray autostart at Windows login during silent install.
- `--no-shortcuts` / `--no-launch`: Skip shortcut creation or post-install launch.
- `--uninstall`: Uninstall Baton (preserves `~/.baton` session settings).
