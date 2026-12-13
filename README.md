# viewerteam

Remote desktop between your own Windows PCs, from anywhere, over Tailscale.
Install it on both PCs and either one can control the other.

- **Streaming:** WebRTC with H.264 (hardware encoding where Windows offers it), up to 240 fps. Matches the lower refresh rate of the two screens and eases off when the link or PC can't keep up
- **Input:** mouse, scroll, full keyboard by scan code (Shift, Ctrl and Alt combos behave like a real keyboard), Windows key button
- **Clipboard:** syncs automatically both ways when you switch in and out of the viewer window
- **Share anything:** a whole screen, one window (for example scrcpy showing an Android phone), or a camera or USB capture device such as an ESP32 board that shows up as a webcam. Switch from the dashboard or from the viewer's ⋯ menu
- **Sound:** this PC's sound or any sound input (USB audio device, microphone), in stereo with no echo cancelling or volume levelling
- **Security:** listens only on your Tailscale IP, and media uses only that address. Devices on your Tailscale account get in without a password; anything else needs one. Other websites can't reach it, wrong passwords lock out, and saved passwords are encrypted
- **Recovery:** short drops resume the same session (held for 45 s); a jammed encoder, hung graphics process or crashed capture process restarts itself; weak PCs get a lower frame rate, then a smaller picture. Drops are noted in `%APPDATA%/LocalDesk/connection.log` (no names, addresses or content)
- **Updates itself:** checks GitHub for a new version, asks you, then installs and restarts in about 20 seconds. Every update is signed, and anything not signed by the release key is refused
- **Lives in the tray:** starts with Windows, shows a red dot and a notification when someone's connected, one click to disconnect them

## Setup (once per PC)

1. Install [Tailscale](https://tailscale.com/download/windows) and sign in. Use the **same account** on both PCs.
2. Install viewerteam (`viewerteam Setup x.y.z.exe`), or unzip the portable build and run `viewerteam.exe`.
3. Work through the **Setup** checklist in the app:
   - **Start with Windows:** on by default
   - **Stay awake when plugged in:** one admin prompt. Stops sleep and hibernate on AC power and keeps laptops running with the lid closed. Battery behaviour is unchanged.
   - **Control admin windows:** one admin prompt. Needed to click and type in Task Manager, installers and other apps running as administrator; Windows ignores remote input to them otherwise. viewerteam then starts with Windows with admin rights.
   - **Firewall rule:** one admin prompt. Allows viewerteam in from Tailscale IPs only. If Windows shows its own firewall popup on first launch, you can cancel it.

Your other PC shows up under **Your devices**. Click **Connect**.

From a phone or any other browser on your tailnet, open `http://<pc-name>:8765` and use the password shown in the app.

## Updates

viewerteam checks for a new version 20 seconds after it starts, then every 6 hours. When one is out, you get a notification, a banner on the dashboard and an **Update to x.y.z** item in the tray menu. Click any of them to install. You can also click **Check for updates** at the bottom of the dashboard.

- The app downloads the update, checks its signature and checksum, closes, swaps in the new files and starts again. If the new version doesn't start, the old one is put back.
- If someone is connected, it asks first. They're disconnected for about 20 seconds, then reconnect by themselves.
- Versions before 0.5.0 can't update themselves. Install 0.5.0 once by hand on each PC; it updates itself from then on.
- It contacts only `api.github.com` and GitHub's download servers, and sends nothing about you or your PCs.

## Viewer tips

- The bar sits below the picture, so the whole remote screen stays clickable. It has the Windows key and a ⋯ menu with what to show, sound, quality, Refresh, fullscreen and disconnect.
- **⟳ Refresh** starts the connection over from scratch. It also happens by itself if the picture doesn't come back, and when you click **Connect** again on a session that isn't working.
- **Quality:** *Smoothest* for up to 240 Hz, *Sharp text* for coding (60 fps, full resolution), *Balanced* for general use (up to 120 fps), *Low bandwidth* for mobile data.
- Windows keeps some shortcuts for itself, such as Alt+Tab, Win+key and Ctrl+Alt+Del. Use the toolbar buttons or go fullscreen.

## Known limits

- It can't see or control the lock screen, sign-in screen or UAC prompts yet. That needs a Windows service running as SYSTEM, which is planned next. Until then, keep the remote PC signed in.
- A sleeping PC drops off Tailscale. The *Stay awake* step covers this while it's plugged in.

## Develop

```bash
npm install
npm start          # run the app
npm test           # unit tests, including updater and swap tests
npx electron test/integration.js   # security + recovery checks, isolated
npx electron test/lifecycle.js     # idle windows are freed and come back
npm run dist       # build dist/viewerteam Setup x.y.z.exe (run on Windows)
```

Pushing a tag like `v0.1.0` to GitHub runs `.github/workflows/build.yml`, which builds on a Windows runner and keeps the files as a workflow artifact.

### Releasing an update

```bash
node scripts/sign-update.js --init     # once: creates the signing key in ~/.viewerteam (never commit it)
npm version 0.5.1 --no-git-tag-version
npm run dist
node scripts/sign-update.js 0.5.1      # writes viewerteam-0.5.1-update.zip, .json and .sig to dist/
node test/update-e2e.js <old win-unpacked> <folder with the update files> 0.5.1   # optional: real update test
```

Attach the installer, the zip and the three `-update` files to the GitHub release. The app only accepts updates signed by the key whose public half is in `src/update-core.js`.

### Layout

```
src/main.js              tray, windows, hosting lifecycle, IPC
src/host/server.js       HTTP + WebSocket: serves the viewer, auth, signaling, input
src/host/capture.js      hidden window: screen capture + one WebRTC peer per viewer
src/host/input.js        SendInput via koffi (scan codes, mouse, wheel, unicode typing)
src/viewer/              the viewer page (served by the host, works in any browser)
src/ui/                  the dashboard
src/tailscale.js         reads `tailscale status --json`: your devices and trust
src/setup.js             autostart, power settings, firewall rule
src/update.js            checks GitHub, downloads, hands over to update-swap.ps1
src/update-core.js       signature, version and download checks (no Electron)
src/update-swap.ps1      swaps the files once the app quits, rolls back if needed
scripts/sign-update.js   signs a release for the updater
```
