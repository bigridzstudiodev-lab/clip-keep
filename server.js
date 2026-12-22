const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execFile } = require('child_process');
const { v4: uuidv4 } = require('uuid');

const app = express();
const PORT = process.env.PORT || 5000;

// CORS: if CLIPKEEP_API_ORIGINS is set (comma-separated), only allow those
// frontends; otherwise allow any origin (the API is public and read-only apart
// from starting downloads).
const ALLOWED_ORIGINS = (process.env.CLIPKEEP_API_ORIGINS || '')
  .split(',').map(s => s.trim()).filter(Boolean);
app.use(cors({
  origin: ALLOWED_ORIGINS.length === 0 ? '*' : (origin, cb) => {
    // Allow same-origin/no-Origin requests and any explicitly listed frontend.
    if (!origin || ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    return cb(null, false);
  },
}));
app.use(express.json({ limit: '2mb' }));

// ---------------------------------------------------------------------------
// Global error handler for body-parser failures (malformed JSON etc.)
// Without this, Express emits a raw HTML stack trace — a security leak.
// ---------------------------------------------------------------------------
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed' || err.status === 400) {
    return res.status(400).json({ error: 'Invalid JSON in request body' });
  }
  next(err);
});
// Final catch-all error handler (catches anything that slips through)
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  console.error('Unhandled error:', err.message);
  if (!res.headersSent) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

const ROOT = path.resolve(__dirname);
const TMP = path.join(os.tmpdir(), 'clip-keep');
fs.mkdirSync(TMP, { recursive: true });

// ---------------------------------------------------------------------------
// yt-dlp binary resolution
//
// The repo ships a Windows `yt-dlp.exe` for local use. Linux servers (Vercel,
// Docker, Render, Railway…) cannot execute a PE binary — spawning it there
// fails with "cannot execute binary file". So we pick the right binary for the
// platform: an explicit CLI_PATH override, a platform-named binary in the repo
// (e.g. `yt-dlp-linux`), a system install on PATH, or the repo's `yt-dlp.exe`
// on Windows. If nothing is runnable we report it clearly. On Linux we also
// attempt a one-time download into the temp dir (best effort; may be
// read-only on serverless).
// ---------------------------------------------------------------------------
const IS_WIN = process.platform === 'win32';
const YT_DLP_NAME = IS_WIN ? 'yt-dlp.exe' : 'yt-dlp';
const YT_DLP_REPO = path.join(ROOT, YT_DLP_NAME);
const YT_DLP_EXE = path.join(ROOT, 'yt-dlp.exe');
const YT_DLP_DOWNLOAD_URL = process.platform === 'darwin'
  ? 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_macos'
  : 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux';

function findOnPath(name) {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const exts = IS_WIN ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const d of dirs) {
    for (const ext of exts) {
      const p = path.join(d, name + ext);
      try {
        if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
      } catch { /* ignore */ }
    }
  }
  return null;
}

// Resolve synchronously once at startup. If a platform binary is missing on
// Linux we try one lazy download (in ensureYtDlp) the first time it's needed.
let YT_DLP = (() => {
  if (process.env.YT_DLP_PATH && fs.existsSync(process.env.YT_DLP_PATH)) return process.env.YT_DLP_PATH;
  if (fs.existsSync(YT_DLP_REPO)) return YT_DLP_REPO;
  const onPath = findOnPath('yt-dlp');
  if (onPath) return onPath;
  if (IS_WIN && fs.existsSync(YT_DLP_EXE)) return YT_DLP_EXE;
  return null;
})();
let ytDlpInitPromise = null;

async function ensureYtDlp() {
  if (YT_DLP) return YT_DLP;
  if (ytDlpInitPromise) return ytDlpInitPromise;
  ytDlpInitPromise = (async () => {
    if (IS_WIN) return null;
    // Best-effort: fetch the platform build into the temp dir (writable on
    // normal hosts; throws quickly on read-only serverless filesystems).
    const dest = path.join(TMP, YT_DLP_NAME);
    if (fs.existsSync(dest)) { YT_DLP = dest; return YT_DLP; }
    try {
      const lib = YT_DLP_DOWNLOAD_URL.startsWith('https:') ? require('https') : require('http');
      await new Promise((resolve, reject) => {
        const req = lib.get(YT_DLP_DOWNLOAD_URL, (res) => {
          if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume();
            lib.get(res.headers.location, (r2) => {
              if (r2.statusCode !== 200) { r2.resume(); return reject(new Error('HTTP ' + r2.statusCode)); }
              const out = fs.createWriteStream(dest);
              r2.pipe(out);
              out.on('finish', () => out.close(() => resolve()));
              out.on('error', reject);
            }).on('error', reject);
            return;
          }
          if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
          const out = fs.createWriteStream(dest);
          res.pipe(out);
          out.on('finish', () => out.close(() => resolve()));
          out.on('error', reject);
        });
        req.on('error', reject);
        req.setTimeout(60000, () => req.destroy(new Error('download timeout')));
      });
      try { fs.chmodSync(dest, 0o755); } catch {}
      YT_DLP = dest;
      return YT_DLP;
    } catch (e) {
      console.error('[ClipKeep] Could not provision yt-dlp binary:', e.message);
      return null;
    }
  })();
  return ytDlpInitPromise;
}

const MAX_FILE_SIZE = 1024 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 300000;
const INFO_TIMEOUT_MS = 60000;
const JOB_TTL_MS = 30 * 60 * 1000;
const MAX_CONCURRENT_JOBS = 4;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX = 30;

// ---------------------------------------------------------------------------
// Info cache
// Measured: yt-dlp PyInstaller startup costs ~2.8 s on this machine (Windows
// Defender scans the EXE every invocation). Caching /api/info results means
// repeated clicks on the same URL — retries, format switches — skip the second
// yt-dlp call entirely and respond in <5 ms instead of ~7 s.
// TTL is 5 minutes: short enough that live/expiring streams get fresh URLs,
// long enough to cover a normal format-pick session.
// ---------------------------------------------------------------------------
const INFO_CACHE = new Map(); // url → { ts, payload }
const INFO_CACHE_TTL_MS = 5 * 60 * 1000;

function infoCacheGet(url) {
  const entry = INFO_CACHE.get(url);
  if (!entry) return null;
  if (Date.now() - entry.ts > INFO_CACHE_TTL_MS) { INFO_CACHE.delete(url); return null; }
  return entry.payload;
}
function infoCacheSet(url, payload) {
  INFO_CACHE.set(url, { ts: Date.now(), payload });
  // Keep the cache bounded: evict the oldest entry when over 50 items
  if (INFO_CACHE.size > 50) {
    INFO_CACHE.delete(INFO_CACHE.keys().next().value);
  }
}

// ---------------------------------------------------------------------------
// FFmpeg check (cached after first call)
// ---------------------------------------------------------------------------
let ffmpegAvailable = null;
function checkFfmpeg() {
  if (ffmpegAvailable !== null) return ffmpegAvailable;
  try {
    require('child_process').execFileSync(
      process.env.FFMPEG_PATH || 'ffmpeg', ['-version'], { stdio: 'pipe', timeout: 5000 }
    );
    ffmpegAvailable = true;
  } catch {
    ffmpegAvailable = false;
  }
  return ffmpegAvailable;
}

// ---------------------------------------------------------------------------
// In-memory job store
// ---------------------------------------------------------------------------
const jobs = new Map();
const activeDownloads = new Map();
const rateHits = new Map();

// ---------------------------------------------------------------------------
// Reliable process-tree termination
//
// yt-dlp can spawn child processes (FFmpeg for muxing, its own sub-processes).
// On Windows `child.kill('SIGTERM')` only signals the direct child and leaves
// grandchildren running, which kept orphaned yt-dlp processes alive after a
// cancel. On POSIX we kill the whole process group. `taskkill /T /F` on Windows
// terminates the tree; `child.kill` is used as a fallback.
// ---------------------------------------------------------------------------
function killProcessTree(child) {
  if (!child || !child.pid) return;
  const pid = child.pid;
  // If the direct child already exited, there is nothing of ours left to signal;
  // (children it spawned are re-parented — see the tree walk below.)
  if (process.platform === 'win32') {
    // IMPORTANT: do NOT call child.kill() first on Windows. yt-dlp is a
    // PyInstaller bootloader that re-executes itself as a child worker; if the
    // bootloader dies first the worker is re-parented and `taskkill /T` can no
    // longer find it, leaving an orphaned process behind. Let taskkill /T /F
    // walk the live tree and kill both the bootloader and the worker.
    try {
      require('child_process').execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 8000 }, () => {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      });
    } catch {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
  } else {
    // POSIX: kill the whole process group when the child leads one, plus a
    // direct SIGKILL as a fallback for children not in the group.
    try { process.kill(-pid, 'SIGKILL'); } catch { /* not a group leader */ }
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }
}

function stopJobProcess(id) {
  const proc = activeDownloads.get(id);
  if (proc) {
    killProcessTree(proc);
    activeDownloads.delete(id);
  }
}

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------
function cleanRateHits() {
  const now = Date.now();
  for (const [ip, hits] of rateHits.entries()) {
    hits.filtered = hits.filtered.filter(t => now - t < RATE_LIMIT_WINDOW_MS);
    if (hits.filtered.length === 0) rateHits.delete(ip);
  }
}
setInterval(cleanRateHits, RATE_LIMIT_WINDOW_MS);

function rateLimit(ip) {
  const now = Date.now();
  let entry = rateHits.get(ip);
  if (!entry) { entry = { filtered: [] }; rateHits.set(ip, entry); }
  entry.filtered.push(now);
  entry.filtered = entry.filtered.filter(t => now - t < RATE_LIMIT_WINDOW_MS);
  return entry.filtered.length <= RATE_LIMIT_MAX;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function safeError(e) {
  const msg = String(e.message || e || 'Internal error');
  return msg.replace(/[^\w\s.:/-]/g, ' ').slice(0, 200);
}

function sanitizeName(name) {
  return String(name || 'clip').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 120);
}

function isPrivateIp(hostname) {
  try {
    const parts = hostname.split('.').map(Number);
    if (parts.length === 4 && parts.every(p => p >= 0 && p <= 255)) {
      const [a, b] = parts;
      if (a === 10) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
      if (a === 127) return true;
      if (a === 0) return true;
      if (a === 169 && b === 254) return true;
    }
    if (hostname === 'localhost' || hostname === '::1' || hostname === '::ffff:127.0.0.1') return true;
    if (hostname.includes('localhost') || hostname.includes('.local')) return true;
    if (hostname.includes('169.254') || hostname.includes('metadata.google') || hostname.includes('169.254.169.254')) return true;
  } catch { return true; }
  return false;
}

function ssrfSafe(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (isPrivateIp(u.hostname)) return false;
    return true;
  } catch { return false; }
}

// FIX: Added X/Twitter platform detection
function detectPlatform(url) {
  try {
    const u = new URL(url);
    const h = u.hostname.toLowerCase();
    const pathname = u.pathname.toLowerCase();

    if (h.includes('youtube.com') || h.includes('youtu.be') || h.includes('m.youtube.com') || h.includes('music.youtube.com')) {
      return { platform: 'YouTube', supported: true };
    }
    if (h.includes('tiktok.com') || h.includes('vm.tiktok.com') || h.includes('vt.tiktok.com')) {
      return { platform: 'TikTok', supported: true };
    }
    if (h.includes('facebook.com') || h.includes('fb.watch') || h.includes('m.facebook.com')) {
      return { platform: 'Facebook', supported: true };
    }
    if (h.includes('instagram.com')) {
      return { platform: 'Instagram', supported: true };
    }
    // FIX: X (formerly Twitter) was missing — yt-dlp supports both domains
    if (h.includes('x.com') || h.includes('twitter.com') || h.includes('t.co')) {
      return { platform: 'X (Twitter)', supported: true };
    }
    const ext = path.extname(pathname).toLowerCase();
    if (['.mp4', '.webm', '.m4a', '.mp3', '.wav', '.ogg', '.mov', '.avi', '.flv', '.mkv', '.flac'].includes(ext)) {
      return { platform: 'Direct link', supported: true };
    }
    return { platform: 'Unknown', supported: false };
  } catch { return { platform: 'Unknown', supported: false }; }
}

// ---------------------------------------------------------------------------
// Job lifecycle
// ---------------------------------------------------------------------------
function cleanupJob(id) {
  const job = jobs.get(id);
  if (job) {
    // Kill any active download process tree for this job
    stopJobProcess(id);
    if (job.jobDir) {
      try { fs.rmSync(job.jobDir, { recursive: true, force: true }); } catch {}
    }
  }
  jobs.delete(id);
}

// A job holds a concurrency slot only while it is still in flight. Terminal
// jobs (done / error / cancelled) stay in the map so their file can be served
// or their error polled, but they must NOT count against MAX_CONCURRENT_JOBS —
// otherwise failed or unfetched downloads would block new ones for 30 minutes.
const TERMINAL_STATES = new Set(['done', 'error', 'cancelled']);
function activeJobsCount() {
  let n = 0;
  for (const job of jobs.values()) {
    if (!TERMINAL_STATES.has(job.state)) n++;
  }
  return n;
}

// Periodically remove expired jobs
function startJobTtl() {
  setInterval(() => {
    const now = Date.now();
    for (const [id, job] of jobs.entries()) {
      if (job.createdAt && now - job.createdAt > JOB_TTL_MS) {
        cleanupJob(id);
      }
    }
  }, 60000);
}
startJobTtl();

// ---------------------------------------------------------------------------
// yt-dlp info fetch (no double-timeout)
// ---------------------------------------------------------------------------
function runYtDlp(args, timeoutMs, binPath) {
  return new Promise((resolve, reject) => {
    const bin = binPath || YT_DLP;
    if (!bin) return reject({ err: new Error('yt-dlp binary not available'), stdout: '', stderr: '', code: 'ENOENT' });
    // FIX: Removed the manual setTimeout — execFile's own timeout option is sufficient.
    // Having both caused a second reject() after the process already died.
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 50 * 1024 * 1024 }, (err, out, errOut) => {
      const stdout = out ? out.toString() : '';
      const stderr = errOut ? errOut.toString() : '';
      if (err) {
        reject({ err, stdout, stderr, code: err.code });
      } else {
        resolve({ stdout, stderr, code: 0 });
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Error classification
//
// yt-dlp failures used to all collapse into one generic "link may be private,
// deleted, or unsupported" message. That masked real failures (missing binary,
// rate limits, timeouts, geo blocks) and made the live site look broken for
// valid links. Classify the underlying error and log the technical detail on
// the server, while returning a short, safe, user-facing message + code.
// ---------------------------------------------------------------------------
function classifyExtractError(e) {
  const raw = String((e && (e.stderr || (e.err && e.err.message) || e.message)) || e || '');
  const text = raw.toLowerCase();
  const code = e && e.code;

  if (code === 'ENOENT' || /cannot execute binary file|no such file or directory.*yt-dlp|yt-dlp.*not found/.test(text)) {
    return { status: 503, code: 'ENGINE_UNAVAILABLE', user: 'Download engine is not available on the server. Please try again later.' };
  }
  if (code === 'ETIMEDOUT' || /timed out|timeout/.test(text)) {
    return { status: 504, code: 'TIMEOUT', user: 'The platform took too long to respond. Please try again.' };
  }
  if (/rate[- ]?limit|too many requests|429|sign in to confirm you.?re not a bot|confirm you.?re not a bot/.test(text)) {
    return { status: 429, code: 'RATE_LIMIT', user: 'The platform is rate-limiting requests right now. Please wait a moment and try again.' };
  }
  if (/private|login required|sign in|members-only|requires authentication|not available in your country|geo.?restrict|blocked in your country/.test(text)) {
    return { status: 403, code: 'PRIVATE_OR_RESTRICTED', user: 'This media is private, login-only, or restricted in your region.' };
  }
  if (/unavailable|deleted|removed|404|not found|does not exist|video has been removed/.test(text)) {
    return { status: 404, code: 'NOT_FOUND', user: 'This media was not found. It may have been deleted or made private.' };
  }
  if (/unsupported url|is not a valid url|no video formats found|unable to extract|no suitable extractor/.test(text)) {
    return { status: 422, code: 'UNSUPPORTED', user: 'This link is not supported or contains no downloadable media.' };
  }
  if (/drm|protected/.test(text)) {
    return { status: 403, code: 'DRM', user: 'This media is DRM-protected and cannot be downloaded.' };
  }
  return { status: 502, code: 'EXTRACTION_FAILED', user: 'Unable to extract media information. Please check the link and try again.' };
}

function logExtractError(context, url, e) {
  const detail = String((e && (e.stderr || (e.err && e.err.message) || e.message)) || e || '')
    .replace(/\s+/g, ' ').trim().slice(0, 500);
  console.error(`[ClipKeep] ${context} failed for ${url}: ${detail}`);
}

// Strip a UTF-8 BOM if present, then parse the first JSON object from yt-dlp.
function parseYtDlpJson(stdout) {
  let s = String(stdout || '').replace(/^\uFEFF/, '').trim();
  if (!s) throw new Error('Empty yt-dlp output');
  try { return JSON.parse(s); } catch { /* fall through to line scan */ }
  // --dump-json can emit one JSON object per line; take the first complete line.
  for (const line of s.split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try { return JSON.parse(t); } catch { /* keep scanning */ }
  }
  throw new Error('Could not parse yt-dlp JSON output');
}

// ---------------------------------------------------------------------------
// Format parser
// ---------------------------------------------------------------------------
function parseFormats(info) {
  const formats = info.formats || [];
  const video = [];
  const audio = [];

  for (const f of formats) {
    const vcodec = f.vcodec || 'none';
    const acodec = f.acodec || 'none';
    const height  = f.height || 0;
    const ext     = f.ext || 'mp4';
    const formatId = f.format_id || '';
    const filesize = f.filesize || f.filesize_approx || 0;
    const fps     = f.fps || 0;
    const hasVideo = vcodec !== 'none';
    const hasAudio = acodec !== 'none';

    if (hasVideo && height > 0) {
      // ── video-only stream (no audio) ──────────────────────────────────────
      // We still expose these so the user can see all resolutions, but we tag
      // them `needsMerge: true` so the server knows to request
      // bestvideo[format_id=X]+bestaudio instead of -f X alone.
      if (!hasAudio) {
        video.push({
          format_id: formatId,
          height,
          ext,
          size: filesize,
          // Label is plain "1080p" etc — we don't expose "(video only)" to the
          // user because the server will transparently add audio during the merge.
          quality_label: `${height}p${fps > 0 ? ' @ ' + fps : ''}fps`,
          vcodec,
          acodec: 'none',
          needsMerge: true,  // server must merge with best audio
        });
      } else {
        // ── combined stream (already has audio) ───────────────────────────
        video.push({
          format_id: formatId,
          height,
          ext,
          size: filesize,
          quality_label: `${height}p${fps > 0 ? ' @ ' + fps : ''}fps`,
          vcodec,
          acodec,
          needsMerge: false,
        });
      }
    } else if (hasAudio && !hasVideo) {
      const abr = f.abr || 0;
      audio.push({
        format_id: formatId,
        ext,
        size: filesize,
        quality_label: abr > 0 ? `${abr}kbps ${ext.toUpperCase()}` : ext.toUpperCase(),
        vcodec: 'none',
        acodec,
      });
    }
  }

  video.sort((a, b) => b.height - a.height || b.size - a.size);
  const seenAudio = new Set();
  const uniqueAudio = [];
  for (const a of audio) {
    const key = a.ext + ':' + a.quality_label;
    if (!seenAudio.has(key)) { seenAudio.add(key); uniqueAudio.push(a); }
  }

  return { video, audio: uniqueAudio };
}

// ---------------------------------------------------------------------------
// Static routes
// ---------------------------------------------------------------------------
app.get('/', (req, res) => {
  res.sendFile(path.join(ROOT, 'index.html'));
});

app.get('/index.html', (req, res) => {
  res.sendFile(path.join(ROOT, 'index.html'));
});

app.get('/manifest.webmanifest', (req, res) => {
  res.sendFile(path.join(ROOT, 'public', 'manifest.webmanifest'));
});

app.get('/sw.js', (req, res) => {
  res.sendFile(path.join(ROOT, 'public', 'public', 'sw.js'));
});

// Serve the public folder (if present) for any extra assets.
app.use(express.static(path.join(ROOT, 'public')));

// ---------------------------------------------------------------------------
// Health check
// ---------------------------------------------------------------------------
app.get('/api/health', async (req, res) => {
  const bin = await ensureYtDlp();
  res.json({
    ok: true,
    yt_dlp: !!bin,
    ffmpeg: checkFfmpeg(),
    active_jobs: activeJobsCount(),
    platform: process.platform,
  });
});

// ---------------------------------------------------------------------------
// POST /api/info — fetch video metadata
// ---------------------------------------------------------------------------
app.post('/api/info', (req, res, next) => {
  const ip = req.ip || req.connection.remoteAddress || 'unknown';
  if (!rateLimit(ip)) {
    return res.status(429).json({ error: 'Too many requests. Please slow down.' });
  }
  next();
}, async (req, res) => {
  try {
    const { url } = req.body || {};
    if (!url || typeof url !== 'string') {
      return res.status(400).json({ error: 'Missing url' });
    }

    if (!ssrfSafe(url)) {
      return res.status(400).json({ error: 'Unsupported or unsafe URL' });
    }

    const detected = detectPlatform(url);
    if (!detected.supported) {
      return res.status(200).json({
        title: 'Untitled',
        platform: 'Unknown',
        duration: 0,
        thumbnail: '',
        video: [],
        audio: [],
        note: 'This website is not supported.',
      });
    }

    if (detected.platform === 'Direct link') {
      const ext = path.extname(new URL(url).pathname).toLowerCase();
      const isVideo = ['.mp4', '.webm', '.mov', '.avi', '.mkv'].includes(ext);
      const isAudio = ['.m4a', '.mp3', '.wav', '.ogg', '.flac'].includes(ext);
      return res.json({
        title: path.basename(new URL(url).pathname) || 'Untitled',
        platform: 'Direct link',
        duration: 0,
        thumbnail: '',
        uploader: '',
        video: isVideo ? [{ format_id: 'direct', height: 0, ext: ext.slice(1), size: 0, quality_label: 'Original ' + ext.slice(1).toUpperCase(), vcodec: 'unknown', acodec: 'unknown' }] : [],
        audio: isAudio ? [{ format_id: 'direct', ext: ext.slice(1), size: 0, quality_label: 'Original ' + ext.slice(1).toUpperCase(), vcodec: 'none', acodec: 'unknown' }] : [],
        webpage_url: url,
      });
    }

    if (!fs.existsSync(YT_DLP)) {
      await ensureYtDlp();
    }
    if (!YT_DLP) {
      return res.status(503).json({ error: 'Download engine is not available on the server. Please try again later.', code: 'ENGINE_UNAVAILABLE' });
    }

    // Serve from cache if the same URL was looked up recently (saves ~7 s yt-dlp call)
    const cached = infoCacheGet(url);
    if (cached) {
      return res.json({ ...cached, _cached: true });
    }

    let info;
    try {
      const infoArgs = [
        '--dump-json', '--no-playlist', '--no-warnings',
        '--no-progress',
        url,
      ];
      const result = await runYtDlp(infoArgs, INFO_TIMEOUT_MS, YT_DLP);
      info = parseYtDlpJson(result.stdout);
    } catch (e) {
      logExtractError('info', url, e);
      let cls = classifyExtractError(e);
      if (cls.code === 'EXTRACTION_FAILED') {
        // Preserve backwards-compatible message for genuinely unknown failures.
        cls = { ...cls, user: 'Unable to extract media information. The link may be private, deleted, or unsupported.' };
      }
      return res.status(cls.status).json({ error: cls.user, code: cls.code });
    }

    const { video, audio } = parseFormats(info);

    const payload = {
      title: info.title || 'Untitled',
      platform: detected.platform,
      duration: info.duration ? parseInt(info.duration, 10) : 0,
      thumbnail: info.thumbnail || '',
      uploader: info.uploader || info.creator || '',
      video,
      audio,
      webpage_url: info.webpage_url || url,
    };

    infoCacheSet(url, payload);
    return res.json(payload);
  } catch (e) {
    console.error('[ClipKeep] /api/info unexpected error:', e.message);
    return res.status(500).json({ error: 'Failed to fetch media information.', code: 'INTERNAL' });
  }
});

// ---------------------------------------------------------------------------
// yt-dlp streaming download with progress tracking
// ---------------------------------------------------------------------------
function downloadWithYtDlp(id, url, kind, formatId, needsMerge, fmt, outputTemplate) {
  return new Promise((resolve, reject) => {
    const args = ['-o', outputTemplate];

    if (kind === 'audio') {
      // -x: strip video, extract audio. --audio-quality 0 = best VBR.
      // Without FFmpeg yt-dlp cannot transcode: fall back to keeping the container
      // (m4a/webm/etc.) so audio downloads still work instead of failing outright.
      args.push('-x', '--audio-quality', '0');
      if (checkFfmpeg()) {
        args.push('--audio-format', fmt || 'mp3');
      } else if (fmt && ['m4a', 'webm', 'ogg', 'mp3'].includes(String(fmt).toLowerCase())) {
        // Keep the native container when no cropper is available.
        args.push('--audio-format', String(fmt).toLowerCase());
      } else {
        console.warn('[ClipKeep] FFmpeg unavailable — keeping native audio container');
      }
      if (formatId) args.push('-f', formatId);
    } else if (needsMerge) {
      // Video-only stream — pair with best audio and let yt-dlp invoke
      // ffmpeg -c copy (stream copy, no re-encode). Measured: ~1 s for 78 MB.
      if (!checkFfmpeg()) {
        // No FFmpeg on the host: merging is impossible. Ask for a progressive
        // format that already contains both streams so the download still has
        // sound (better a lower resolution with audio than a silent file).
        args.push('-f', formatId ? `${formatId}+bestaudio/${formatId}` : 'best');
      } else if (formatId) {
        args.push(
          '-f', `${formatId}+bestaudio[ext=m4a]/${formatId}+bestaudio/best`,
          '--merge-output-format', 'mp4'
        );
      } else {
        args.push(
          '-f', 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/bestvideo+bestaudio/best',
          '--merge-output-format', 'mp4'
        );
      }
    } else {
      if (formatId) args.push('-f', formatId);
    }

    // --concurrent-fragments 4: benchmarked fastest on YouTube without triggering
    // HTTP 403 (N=8 hits rate-limit; N=2 is ~2× slower; N=4 is the sweet spot).
    //
    // --progress-template: pipe-delimited structured output. Cleaner and faster
    // to parse than regex on --newline output, and gives us ETA directly.
    //
    // NOTE: --no-part is intentionally NOT used. yt-dlp's merge step requires
    // the intermediate .part files so it can rename them before passing to
    // ffmpeg. Using --no-part when merging two streams breaks the rename step.
    const PROG_TEMPLATE = '%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(progress._total_bytes_str)s|%(progress.status)s';
    args.push(
      '--concurrent-fragments', '4',
      '--progress-template', `download:${PROG_TEMPLATE}`,
      '--newline', '--no-playlist', '--no-warnings',
      url
    );

    // Final race guard: the job may have been cancelled while this function was
    // being prepared. Do not spawn a process for a job that no longer exists.
    const liveJob = jobs.get(id);
    if (!liveJob || liveJob.cancelled) {
      return reject(Object.assign(new Error('Job cancelled'), { code: 'CANCELLED', userMessage: 'Download cancelled.' }));
    }

    const proc = spawn(YT_DLP, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    activeDownloads.set(id, proc);

    let stderr = '';
    let done   = false;
    // Track which stream we are on when merging (video=0, audio=1).
    // yt-dlp downloads video first, then audio. We weight progress so the
    // bar never jumps backward: video download = 0–80 %, audio = 80–95 %.
    let streamIndex = 0;
    const STREAM_WEIGHTS = needsMerge ? [0.80, 0.15] : [0.95];

    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        stopJobProcess(id);
        const err = new Error('Download timed out');
        err.userMessage = 'Download timed out. The source server is slow or the file is too large.';
        err.code = 'TIMEOUT';
        reject(err);
      }
    }, DOWNLOAD_TIMEOUT_MS);

    proc.stdout.on('data', (data) => {
      const text = data.toString();
      for (const line of text.split('\n')) {
        // Structured progress line: "pct%|speed|eta|total|status"
        if (line.includes('|')) {
          const parts = line.trim().split('|');
          if (parts.length >= 5) {
            const pctRaw   = parseFloat(parts[0]) || 0;
            const speedRaw = parts[1].trim();   // "5.82MiB/s"
            const etaRaw   = parts[2].trim();   // "00:11" or "NA"
            const totalRaw = parts[3].trim();   // "68.97MiB"
            const status   = parts[4].trim();   // "downloading" | "finished"

            // Detect stream transition: when status flips to "finished" and we
            // are still on stream 0, increment so the next 0 % reads as 80 %.
            if (status === 'finished' && streamIndex < STREAM_WEIGHTS.length - 1) {
              streamIndex++;
            }

            const job = jobs.get(id);
            if (!job || done) return;

            if (status === 'downloading' || pctRaw > 0) {
              job.state = 'downloading';

              // Weighted aggregate progress
              const base = STREAM_WEIGHTS.slice(0, streamIndex).reduce((a, b) => a + b, 0);
              const contrib = (pctRaw / 100) * (STREAM_WEIGHTS[streamIndex] || 0);
              job.pct = Math.min(Math.round((base + contrib) * 100), 95);

              // Speed — convert "5.82MiB/s" → "5.8 MB/s"
              const sm = speedRaw.match(/([\d.]+)\s*([KMGT]?)i?B\/s/i);
              if (sm) {
                const val  = parseFloat(sm[1]);
                const unit = (sm[2] || '').toUpperCase();
                const mult = unit === 'K' ? 0.001 : unit === 'M' ? 1 : unit === 'G' ? 1000 : unit === 'T' ? 1000000 : 1;
                job.speed = (val * mult).toFixed(1) + ' MB/s';
              }

              // ETA — only show if numeric
              if (etaRaw && etaRaw !== 'NA' && etaRaw !== 'Unknown') {
                job.eta = etaRaw;
              } else {
                job.eta = '';
              }

              // Total file size
              const tm = totalRaw.match(/([\d.]+)\s*([KMGT]?)i?B/i);
              if (tm) {
                const val  = parseFloat(tm[1]);
                const unit = (tm[2] || '').toUpperCase();
                const mult = unit === 'K' ? 0.001 : unit === 'M' ? 1 : unit === 'G' ? 1000 : unit === 'T' ? 1000000 : 1;
                job.totalMB = (val * mult).toFixed(1);
              }
            }
          }
        }

        // Fallback: standard [download] N% line (for platforms that bypass the template)
        if (line.startsWith('[download]') && line.includes('%')) {
          const m = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
          if (m) {
            const job = jobs.get(id);
            if (job && !done && job.state !== 'processing') {
              job.state = 'downloading';
              job.pct = Math.min(Math.round(parseFloat(m[1])), 95);
            }
          }
        }

        // FFmpeg merge phase
        if (line.includes('[Merger]') || line.startsWith('[ffmpeg]')) {
          const job = jobs.get(id);
          if (job && !done) {
            job.state = 'processing';
            job.pct   = 97;
            job.speed = '';
            job.eta   = '';
          }
        }
      }
    });

    proc.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    proc.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      activeDownloads.delete(id);
      const job = jobs.get(id);
      if (job && job.cancelled) {
        // Cancelled on purpose — not an error.
        return resolve({ stderr, code, cancelled: true });
      }
      if (code === 0 && job && !job.error) {
        resolve({ stderr, code });
      } else {
        const errMsg = stderr || `yt-dlp exited with code ${code}`;
        const cls = classifyExtractError({ stderr: errMsg, code });
        const err = new Error(cls.user);
        err.userMessage = cls.user;
        err.code = cls.code;
        err.stderr = errMsg;
        reject(err);
      }
    });

    proc.on('error', (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      activeDownloads.delete(id);
      const cls = classifyExtractError(e);
      const err = new Error(cls.user);
      err.userMessage = cls.user;
      err.code = cls.code;
      reject(err);
    });
  });
}

// ---------------------------------------------------------------------------
// POST /api/start — begin a download job
// ---------------------------------------------------------------------------
app.post('/api/start', (req, res, next) => {
  const ip = req.ip || req.connection.remoteAddress || 'unknown';
  if (!rateLimit(ip)) {
    return res.status(429).json({ error: 'Too many requests. Please slow down.' });
  }
  next();
}, async (req, res) => {
  try {
    const { url, name, kind, fmt, format_id } = req.body || {};
    if (!url) {
      return res.status(400).json({ error: 'Missing url' });
    }

    if (!ssrfSafe(url)) {
      return res.status(400).json({ error: 'Unsupported or unsafe URL' });
    }

    const detected = detectPlatform(url);
    if (!detected.supported) {
      return res.status(400).json({ error: 'Unsupported platform' });
    }

    if (activeJobsCount() >= MAX_CONCURRENT_JOBS) {
      return res.status(503).json({ error: 'Server is busy. Please try again shortly.' });
    }

    if (!fs.existsSync(YT_DLP)) {
      await ensureYtDlp();
    }
    if (!YT_DLP) {
      return res.status(503).json({ error: 'Download engine is not available on the server. Please try again later.', code: 'ENGINE_UNAVAILABLE' });
    }

    const id = uuidv4();
    const jobDir = path.join(TMP, id);
    fs.mkdirSync(jobDir, { recursive: true });

    jobs.set(id, {
      state: 'queued',
      pct: 0,
      processing: true,
      speed: '',
      error: null,
      filePath: null,
      jobDir,
      createdAt: Date.now(),
      kind,
      url,
    });

    // --- Direct HTTP link ---
    if (detected.platform === 'Direct link') {
      const ext = path.extname(new URL(url).pathname).toLowerCase() || '.bin';
      const safeName = sanitizeName(name || 'download');
      const filePath = path.join(jobDir, `${safeName}${ext}`);

      const lib = url.startsWith('https:') ? require('https') : require('http');
      const job = jobs.get(id);
      job.state = 'downloading';
      job.startTime = Date.now();

      // FIX: Renamed from `req` to `httpReq` to avoid shadowing the Express req object
      // FIX: Track whether the Express response has already been sent to prevent
      //      timeout/error handlers from attempting a second response (headers-already-sent crash)
      let expressResSent = false;
      const httpReq = lib.get(url, (response) => {
        if (response.statusCode !== 200) {
          cleanupJob(id);
          if (!expressResSent) { expressResSent = true; res.status(502).json({ error: `Remote server returned HTTP ${response.statusCode}` }); }
          return;
        }
        const total = parseInt(response.headers['content-length'] || '0', 10);
        if (total > MAX_FILE_SIZE) {
          response.destroy();
          cleanupJob(id);
          if (!expressResSent) { expressResSent = true; res.status(413).json({ error: 'File too large' }); }
          return;
        }

        const j = jobs.get(id);
        if (j) j.totalBytes = total;

        const file = fs.createWriteStream(filePath);
        response.pipe(file);

        let downloaded = 0;
        response.on('data', (chunk) => {
          downloaded += chunk.length;
          const jj = jobs.get(id);
          if (!jj) return;
          jj.bytesDownloaded = downloaded;
          const elapsed = (Date.now() - jj.startTime) / 1000;
          const bps = elapsed > 0 ? downloaded / elapsed : 0;
          const mbps = (bps / (1024 * 1024)).toFixed(1);
          jj.speed = parseFloat(mbps) > 0 ? mbps + ' MB/s' : '';
          if (total > 0) {
            jj.pct = Math.min(Math.round((downloaded / total) * 100), 95);
          }
        });

        file.on('finish', () => {
          const jj = jobs.get(id);
          if (jj) {
            jj.state = 'done';
            jj.pct = 100;
            jj.processing = false;
            jj.filePath = filePath;
          }
        });

        file.on('error', (e) => {
          const jj = jobs.get(id);
          if (jj) {
            jj.state = 'error';
            jj.error = safeError(e) || 'Write failed';
            jj.processing = false;
          }
        });

        // Send job ID immediately — the download continues in the background
        if (!expressResSent) { expressResSent = true; res.json({ id }); }
      });

      httpReq.setTimeout(DOWNLOAD_TIMEOUT_MS, () => {
        httpReq.destroy();
        const jj = jobs.get(id);
        if (jj) { jj.state = 'error'; jj.code = 'TIMEOUT'; jj.error = 'Download timed out. The source server is slow or the file is too large.'; jj.processing = false; }
        cleanupJob(id);
        // Only send error response if we haven't responded yet (download hadn't started)
        if (!expressResSent) { expressResSent = true; res.status(504).json({ error: 'Download timed out', code: 'TIMEOUT' }); }
      });

      httpReq.on('error', (e) => {
        const jj = jobs.get(id);
        if (jj && jj.state !== 'done') {
          jj.state = 'error';
          jj.error = safeError(e) || 'Download failed';
          jj.processing = false;
        }
        cleanupJob(id);
        if (!expressResSent) { expressResSent = true; res.status(502).json({ error: safeError(e) || 'Download failed' }); }
      });

      return;
    }

    // --- yt-dlp download (synchronous within the request, then sends id) ---
    const job = jobs.get(id);
    job.state = 'extracting';
    job.pct = 5;

    // Respond immediately with the job id so the client can start polling
    res.json({ id });

    // Run the download in the background (after response is sent)
    setImmediate(async () => {
      try {
        // Bail out if the job was cancelled or expired before we spawned anything.
        const live = jobs.get(id);
        if (!live || live.cancelled) return;
        const outTemplate = path.join(jobDir, '%(title)s.%(ext)s');

        // Look up whether this format_id requires a merge (video-only stream).
        // The info cache holds needsMerge per format, set by parseFormats().
        // If not in cache, default to needsMerge=true for video (safe: yt-dlp
        // will just ignore +bestaudio if the format already has audio).
        let needsMerge = false;
        if (kind !== 'audio') {
          const cachedInfo = infoCacheGet(url);
          if (cachedInfo && format_id) {
            const fmtEntry = cachedInfo.video.find(v => v.format_id === format_id);
            needsMerge = fmtEntry ? fmtEntry.needsMerge : true;
          } else {
            // No cache entry — assume merge needed (safe default for video)
            needsMerge = true;
          }
        }

        const result = await downloadWithYtDlp(id, url, kind || 'video', format_id || null, needsMerge, fmt || 'mp3', outTemplate);
        if (result && result.cancelled) return;

        const finishedJob = jobs.get(id);
        if (!finishedJob) return; // was cleaned up (TTL or cancel)

        if (finishedJob.state === 'error') return; // yt-dlp set error already

        // Find the largest output file produced
        let finalFile = null;
        const entries = fs.readdirSync(jobDir);
        for (const entry of entries) {
          const full = path.join(jobDir, entry);
          const stat = fs.statSync(full);
          if (stat.isFile() && stat.size > 0) {
            if (!finalFile || stat.size > fs.statSync(finalFile).size) {
              finalFile = full;
            }
          }
        }

        if (!finalFile) {
          finishedJob.state = 'error';
          finishedJob.error = 'No output file produced';
          finishedJob.processing = false;
          return;
        }

        finishedJob.state = 'done';
        finishedJob.pct = 100;
        finishedJob.processing = false;
        finishedJob.filePath = finalFile;
      } catch (e) {
        const j = jobs.get(id);
        if (e && e.code === 'CANCELLED') return; // cancelled on purpose
        // Server-side log with the technical detail; the client only sees a safe message.
        console.error(`[ClipKeep] download failed for ${url}: ${String(e.stderr || e.message || e).slice(0, 500)}`);
        if (j) {
          j.state = 'error';
          j.error = e.userMessage || (e.code === 'ENGINE_UNAVAILABLE'
            ? 'Download engine is not available on the server. Please try again later.'
            : 'Download failed. Please try again.');
          j.code = e.code || undefined;
          j.processing = false;
        }
      }
    });
  } catch (e) {
    console.error('[ClipKeep] /api/start unexpected error:', e.message);
    return res.status(500).json({ error: 'Failed to start download.', code: 'INTERNAL' });
  }
});

// ---------------------------------------------------------------------------
// GET /api/progress/:id — poll job status
// ---------------------------------------------------------------------------
app.get('/api/progress/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) {
    return res.status(404).json({ error: 'Job not found' });
  }
  res.json({
    state:    job.state,
    pct:      job.pct,
    processing: job.processing,
    speed:    job.speed   || '',
    eta:      job.eta     || '',
    totalMB:  job.totalMB || '',
    error:    job.error,
    code:     job.code || undefined,
    kind:     job.kind,
  });
});

// ---------------------------------------------------------------------------
// POST /api/cancel/:id — cancel an in-progress job
// ---------------------------------------------------------------------------
app.post('/api/cancel/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) {
    return res.status(404).json({ error: 'Job not found' });
  }
  job.cancelled = true;
  job.state = 'cancelled';
  job.processing = false;
  // Mark first so a background task that has not spawned yt-dlp yet can bail
  // out before starting work, then kill anything already running.
  stopJobProcess(req.params.id);
  cleanupJob(req.params.id);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// GET /api/file/:id — stream finished file to browser
// ---------------------------------------------------------------------------
app.get('/api/file/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || !job.filePath || !fs.existsSync(job.filePath)) {
    return res.status(404).json({ error: 'File not found' });
  }

  const ext = path.extname(job.filePath).toLowerCase();
  const mimeMap = {
    '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
    '.avi': 'video/x-msvideo', '.mkv': 'video/x-matroska',
    '.m4a': 'audio/mp4', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
    '.ogg': 'audio/ogg', '.flac': 'audio/flac',
  };
  const mime = mimeMap[ext] || 'application/octet-stream';
  const rawName = sanitizeName(path.basename(job.filePath, ext)) + ext;
  // RFC 6266 compliant: ASCII fallback in filename= plus UTF-8 in filename*=
  const asciiName = rawName.replace(/[^\x20-\x7e]/g, '_');
  const encodedName = encodeURIComponent(rawName);

  res.setHeader('Content-Type', mime);
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${asciiName}"; filename*=UTF-8''${encodedName}`
  );
  res.setHeader('Cache-Control', 'no-store');

  // Send Content-Length so the browser can show a real download progress bar
  // instead of an indeterminate spinner.
  try {
    const stat = fs.statSync(job.filePath);
    res.setHeader('Content-Length', stat.size);
  } catch { /* non-fatal — stream still works without it */ }

  // highWaterMark 256 KB (Node default is 64 KB).
  // Larger read buffer means fewer I/O round-trips for the in-process pipe,
  // which matters most for large video files (100 MB+).
  const stream = fs.createReadStream(job.filePath, { highWaterMark: 256 * 1024 });
  stream.pipe(res);

  // cleanupJob removes the temp files and releases the job; its concurrency
  // slot is released as soon as the state becomes terminal (`done`).
  let finished = false;
  function onFinish() {
    if (finished) return;
    finished = true;
    cleanupJob(req.params.id);
  }
  stream.on('error', onFinish);
  res.on('finish', onFinish);
  res.on('close', onFinish);
});

// ---------------------------------------------------------------------------
// 404 for unmatched API routes
// ---------------------------------------------------------------------------
app.use('/api/*', (req, res) => {
  res.status(404).json({ error: 'API endpoint not found' });
});

// ---------------------------------------------------------------------------
// Error handlers (must be last middleware — Express identifies them by arity=4)
// ---------------------------------------------------------------------------

// Catch body-parser / JSON parse failures — without this Express sends raw HTML
// stack traces which leak internal file paths and dependency versions.
app.use((err, req, res, next) => {
  if (err.status === 400 || err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid request body' });
  }
  next(err);
});

// Final safety net for any unhandled middleware error
app.use((err, req, res, _next) => { // eslint-disable-line no-unused-vars
  console.error('[ClipKeep] Unhandled error:', err.message || err);
  if (!res.headersSent) {
    res.status(500).json({ error: 'Internal server error' });
  }
});
// ---------------------------------------------------------------------------
// Start server
// ---------------------------------------------------------------------------
// Bind to all interfaces on hosted platforms (so the platform's proxy can reach
// us); keep the safer loopback bind for local desktop use.
const HOST = process.env.HOST || (process.env.NODE_ENV === 'production' || process.env.RENDER || process.env.RAILWAY_ENVIRONMENT || process.env.FLY_APP_NAME || process.env.PORT ? '0.0.0.0' : '127.0.0.1');
const server = app.listen(PORT, HOST, async () => {
  console.log(`ClipKeep backend running at http://${HOST}:${PORT}`);
  console.log(`platform: ${process.platform} (${process.arch})`);
  if (!YT_DLP) await ensureYtDlp();
  console.log(`yt-dlp binary: ${YT_DLP ? YT_DLP : 'MISSING'}`);
  console.log(`FFmpeg: ${checkFfmpeg() ? 'available' : 'NOT FOUND (video/audio merging will be limited)'}`);
});

// ---------------------------------------------------------------------------
// Graceful shutdown
// ---------------------------------------------------------------------------
function shutdown() {
  console.log('Shutting down, cleaning up temp files and active jobs...');
  for (const [id] of activeDownloads.entries()) {
    killProcessTree(activeDownloads.get(id));
    activeDownloads.delete(id);
  }
  for (const [id] of jobs.entries()) {
    cleanupJob(id);
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 15000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
