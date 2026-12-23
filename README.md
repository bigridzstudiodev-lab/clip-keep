# ClipKeep — Social Media Video & Audio Downloader

A small web app that downloads video and audio from public links
(YouTube, TikTok, Facebook, Instagram, X, direct media URLs, and more) straight
to your browser.

## Requirements

- **Node.js** 18 or newer
- **yt-dlp** — the download engine. On Windows `yt-dlp.exe` is included in this
  repo; on Linux/macOS install the platform binary (e.g. `yt-dlp` on `PATH`, or
  set `YT_DLP_PATH`). The server resolves it automatically.
- **FFmpeg** (and FFprobe) on your `PATH` — needed to merge video+audio streams
  and to convert audio to MP3/M4A/WAV. Without it, single-file downloads still
  work; audio stays in its original format and separate video/audio streams
  are not offered as a silent video fallback.

## Run locally

**Windows (easiest):** double-click `start.bat` — it installs dependencies,
opens the browser, and starts the server.

**Manually:**

```powershell
npm install
npm start
```

Then open <http://127.0.0.1:5000>. Set a different port with
`$env:PORT=8080; npm start`.

## How it works

1. Paste a link into the box and press **Download**.
2. Choose **Smart Download** or pick a specific video/audio format.
3. Download — the file is processed in a temporary folder and streamed to your
   device, then removed from the server automatically. Progress is shown live,
   and a download can be cancelled mid-way.

## API

| Method | Route | Purpose |
|---|---|---|
| `GET`  | `/api/health` | `{ ok, yt_dlp, ffmpeg, active_jobs, platform }` |
| `POST` | `/api/info` | Extract metadata + formats (`{ url }`) |
| `POST` | `/api/start` | Start a download job (`{ url, kind, format_id, fmt, name }`) → `{ id }` |
| `GET`  | `/api/progress/:id` | Poll job state (`queued`/`extracting`/`downloading`/`processing`/`done`/`error`/`cancelled`) |
| `POST` | `/api/cancel/:id` | Cancel a running job (kills the whole process tree) |
| `GET`  | `/api/file/:id` | Stream the finished file as an attachment |

Errors return `{ error, code }` with a stable `code` so clients can show a
specific message: `ENGINE_UNAVAILABLE`, `TIMEOUT`, `RATE_LIMIT`,
`PRIVATE_OR_RESTRICTED`, `NOT_FOUND`, `UNSUPPORTED`, `DRM`,
`EXTRACTION_FAILED`, `FILE_TOO_LARGE`, `UNSAFE_URL`, `DOWNLOAD_FAILED`,
`FFMPEG_FAILED`, `INTERNAL`.

Direct downloads resolve and pin public DNS addresses, validate each redirect,
and enforce the streamed size limit (1 GiB by default). Configure
`MAX_FILE_SIZE_BYTES`, `MAX_CONCURRENT_JOBS` (1–16; default 4),
`DOWNLOAD_TIMEOUT_MS`, and `DIRECT_IDLE_TIMEOUT_MS` on the backend. Internal,
private, reserved, or single-label hostnames are rejected.
Direct-link redirects are revalidated and DNS-pinned per hop. yt-dlp controls
its own extractor/CDN requests after the initial URL check; production hosts
should additionally enforce outbound egress rules for those subprocesses.

## Deployment

Vercel serverless functions **cannot** reliably run this backend: yt-dlp and
FFmpeg need real long-running processes and a writable temp directory, and the
repo's `yt-dlp.exe` is a Windows binary that cannot execute on Vercel's Linux
runtime. Host the **backend** on a persistent container host and keep Vercel
for the **frontend**.

### Backend (required — pick one persistent container host)

The repo includes a `Dockerfile` (Node + FFmpeg + SHA-256-pinned Linux yt-dlp) and a
`render.yaml` blueprint.

**Render / Railway / Fly.io (recommended, free tier available):**

1. Create a new **Web Service (Docker)** from this repo.
   - Render can use the included `render.yaml` ("New → Blueprint").
   - Railway: deploy from repo, it detects the `Dockerfile`.
   - Fly.io: `fly launch` from the repo.
2. Set env vars as needed:
   - `NODE_ENV=production` (server binds `0.0.0.0`)
   - `CLIPKEEP_API_ORIGINS=https://clip-keep-8u9n.vercel.app` (frontend CORS allowlist; update for your production frontend domain)
   - `YT_DLP_PATH` (optional override; defaults to `yt-dlp` on PATH)
   - `FFMPEG_PATH` (optional override; defaults to `ffmpeg` on PATH)
3. Note the public URL, e.g. `https://clipkeep-backend.onrender.com`.
4. Verify `https://YOUR-BACKEND/api/health` → `{"ok":true,"yt_dlp":true,"ffmpeg":true,...}`.

### Frontend (Vercel)

Set the Vercel project environment variable `CLIPKEEP_API_URL` to the actual
HTTPS backend URL (for example, `https://YOUR-BACKEND.onrender.com`), then
redeploy. The Vercel build fails if this is missing or not HTTPS, preventing
the static frontend from silently sending API requests to the Vercel origin.
`vercel.json` explicitly rewrites `GET /` to the generated `/index.html`.

The host firewall script and systemd units below require root access to a Linux
Docker host. They are not installed by `render.yaml` and are not applicable to
the Vercel frontend. On a managed backend platform, verify that it provides
destination-level egress filtering for both IP families and metadata endpoints;
do not assume this repository's host policy is active there.

**Any VPS / Docker host:**

```bash
docker build -t clipkeep-backend .
docker network create --driver bridge --ipv6 \
  --subnet 172.31.252.0/29 --gateway 172.31.252.1 \
  --subnet fd42:636c:6970:1::/64 --gateway fd42:636c:6970:1::1 \
  clipkeep-egress
sudo env CLIPKEEP_DOCKER_IPV4_SUBNET=172.31.252.0/29 \
  CLIPKEEP_DOCKER_IPV6_SUBNET=fd42:636c:6970:1::/64 \
  sh scripts/install-docker-egress-policy.sh
```

The image runs as the unprivileged `node` user. Set CPU, memory, PID, and
scratch-disk limits to match the host and configured download concurrency.
Choose non-overlapping subnets for the dedicated bridge. The host script
installs idempotent IPv4/IPv6 `DOCKER-USER` rules scoped to that subnet; it
blocks loopback, private, link-local, reserved, and cloud metadata destinations
at the packet layer, including redirects and yt-dlp/FFmpeg secondary requests.
Set `CLIPKEEP_DOCKER_EXTRA_IPV4_CIDRS` or
`CLIPKEEP_DOCKER_EXTRA_IPV6_CIDRS` to comma-separated additional destination
CIDRs, including any public addresses assigned to host/VPC services.
Persist and reapply the policy after host reboot or Docker firewall recreation,
attach ClipKeep only to the filtered network (never host networking or another
unfiltered network), and start it only after the policy script succeeds. The
default Docker bridge by itself does not provide this protection. If deployment
requires an egress proxy, it must enforce the same destination restrictions.

For reboot and Docker-restart ordering, use the supplied systemd units rather
than a container restart policy. Install the firewall script and units, create
the two environment files, then enable the units:

```bash
sudo install -D -m 0755 scripts/install-docker-egress-policy.sh \
  /usr/local/sbin/clipkeep-egress-policy
sudo install -m 0644 deploy/clipkeep-egress-policy.service \
  /etc/systemd/system/clipkeep-egress-policy.service
sudo install -m 0644 deploy/clipkeep-backend.service \
  /etc/systemd/system/clipkeep-backend.service
sudo tee /etc/clipkeep-egress-policy.env >/dev/null <<'EOF'
CLIPKEEP_DOCKER_IPV4_SUBNET=172.31.252.0/29
CLIPKEEP_DOCKER_IPV6_SUBNET=fd42:636c:6970:1::/64
EOF
sudo tee /etc/clipkeep-backend.env >/dev/null <<'EOF'
NODE_ENV=production
PORT=8080
MAX_CONCURRENT_JOBS=2
MAX_FILE_SIZE_BYTES=536870912
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now clipkeep-egress-policy.service clipkeep-backend.service
```

The backend unit requires the policy unit and connects only to the filtered
network; systemd restarts both after Docker restarts. Do not set a Docker
`--restart` policy for this container or attach it to another network. Check
that the chosen bridge ranges do not overlap host/VPN networks. An IPv6
firewall-chain failure prevents the policy unit and dependent backend from
starting.

### Frontend (Vercel)

The frontend is a static page. `vercel.json` runs
`node scripts/build-frontend.js`, which copies `index.html` + assets to `dist/`
and injects the backend URL into `window.CLIPKEEP_API`.

1. In the Vercel project, add an environment variable:
   `CLIPKEEP_API_URL=https://YOUR-BACKEND-HOST` (trailing slash optional).
2. Redeploy. The page will now call the backend cross-origin (the backend's
   CORS allows all origins, or the allowlist from `CLIPKEEP_API_ORIGINS`).
3. Verify the live site: paste a public link → media info loads → download
   works.

You can also override at runtime with
`https://clip-keep-8u9n.vercel.app/?api=https://YOUR-BACKEND-HOST`.

### Full-stack on one host (simplest)

If you deploy the Docker container publicly, it serves **both** the frontend
and API on the same origin — no `CLIPKEEP_API_URL` needed and no cross-origin
requests. Point your domain at that container instead of Vercel.

## Files

| Path | Purpose |
|---|---|
| `server.js` | Backend: API, job queue, process-tree control, rate limiting, cleanup |
| `index.html` | Frontend UI (single file) |
| `public/manifest.webmanifest` | PWA manifest |
| `public/public/sw.js` | Service worker (offline app shell) |
| `yt-dlp.exe` | Windows download engine (Windows only) |
| `start.bat` | Windows launcher |
| `Dockerfile` / `.dockerignore` | Linux backend image (Node + FFmpeg + yt-dlp) |
| `render.yaml` | Render blueprint for the persistent backend |
| `vercel.json` | Vercel static-frontend build config |
| `scripts/build-frontend.js` | Builds `dist/` and injects the API URL |
| `scripts/local-test.js` | End-to-end API test (info, video, audio, cancel, errors) |
| `scripts/backend-test.js` | Local integration tests for URL safety, streaming, cancellation, limits, and process cleanup |
| `package.json` / `package-lock.json` | Dependencies |

## Notes

- Only public content can be downloaded; private, restricted, or DRM-protected
  media is refused with an explanation.
- Files are temporary: jobs expire after 30 minutes and temporary files are
  deleted after delivery, on failure, on cancel, or on restart.
- Technical error details are logged on the server; users only see short,
  safe messages.
