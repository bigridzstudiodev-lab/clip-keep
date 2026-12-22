# ClipKeep — Social Media Video & Audio Downloader

A small self-hosted web app that downloads video and audio from public links
(YouTube, TikTok, Facebook, Instagram, and direct media URLs) straight to your
browser.

## Requirements

- **Node.js** 18 or newer
- **yt-dlp.exe** in this folder (already included) — the download engine
- **FFmpeg** on your `PATH` — needed to merge video+audio streams and to
  convert audio to MP3/M4A/WAV. Without it, single-file downloads still work
  but high-resolution video and audio conversion will be limited.

## Run

**Windows (easiest):** double-click `start.bat` — it installs dependencies,
opens the browser, and starts the server.

**Manually:**

```powershell
npm install
npm start
```

Then open <http://127.0.0.1:5000> in your browser.
Set a different port with `$env:PORT=8080; npm start`.

## How it works

1. Paste a supported link into the box and press **Get media**.
2. Choose video (with quality options) or audio (MP3 / M4A / WAV).
3. Download — the file is processed in a temporary folder and streamed to your
   device, then removed from the server automatically.

## Files

| Path | Purpose |
|---|---|
| `server.js` | Backend: API, job queue, rate limiting, cleanup |
| `index.html` | Frontend UI (single file) |
| `public/manifest.webmanifest` | PWA manifest |
| `public/public/sw.js` | Service worker (offline app shell) |
| `yt-dlp.exe` | Download engine |
| `start.bat` | Windows launcher |
| `package.json` / `package-lock.json` | Dependencies |

## Notes

- Only public content can be downloaded; private, restricted, or DRM-protected
  media is refused with an explanation.
- Files are temporary: jobs expire after 30 minutes and temporary files are
  deleted after delivery, on failure, or on restart.
