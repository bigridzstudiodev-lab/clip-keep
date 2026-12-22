const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');
const dns = require('dns').promises;
const net = require('net');
const crypto = require('crypto');
const { Transform, pipeline } = require('stream');
const { spawn, execFile } = require('child_process');
const { v4: uuidv4 } = require('uuid');

const app = express();
app.disable('x-powered-by');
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
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request body too large' });
  }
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
fs.mkdirSync(TMP, { recursive: true, mode: 0o700 });
const tmpStat = fs.lstatSync(TMP);
if (!tmpStat.isDirectory() || tmpStat.isSymbolicLink() ||
    (process.platform !== 'win32' && typeof process.getuid === 'function' && tmpStat.uid !== process.getuid())) {
  throw new Error('ClipKeep temporary directory is not a private directory owned by this user.');
}
if (process.platform !== 'win32') fs.chmodSync(TMP, 0o700);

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
const YT_DLP_RELEASE = '2026.12.12';
const YT_DLP_ASSETS = {
  'linux-x64': ['yt-dlp_linux', '57fb976d662123be366065e364f0f4a8924007c2988c7b1ca3b309201333cc7a'],
  'linux-arm64': ['yt-dlp_linux_aarch64', '13bfe554bc33a4c476a57f95484ddc3003a67d57381002ce2193005b84cbb81a'],
  'darwin-x64': ['yt-dlp_macos', '1f5896e8d8f6a29c97ce1b9831923284cbe852d086a52b9d7286065e5bbed619'],
  'darwin-arm64': ['yt-dlp_macos', '1f5896e8d8f6a29c97ce1b9831923284cbe852d086a52b9d7286065e5bbed619'],
};
const YT_DLP_ASSET = YT_DLP_ASSETS[`${process.platform}-${process.arch}`];
const YT_DLP_DOWNLOAD_URL = YT_DLP_ASSET
  ? `https://github.com/yt-dlp/yt-dlp/releases/download/${YT_DLP_RELEASE}/${YT_DLP_ASSET[0]}`
  : null;
const YT_DLP_SHA256 = YT_DLP_ASSET && YT_DLP_ASSET[1];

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

function fileLimitLabel() {
  if (MAX_FILE_SIZE % (1024 ** 3) === 0) return `${MAX_FILE_SIZE / (1024 ** 3)} GB`;
  if (MAX_FILE_SIZE % (1024 ** 2) === 0) return `${MAX_FILE_SIZE / (1024 ** 2)} MB`;
  return `${MAX_FILE_SIZE} bytes`;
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
    if (!YT_DLP_DOWNLOAD_URL) return null;
    const dest = path.join(TMP, YT_DLP_NAME);
    try {
      if (fs.existsSync(dest)) {
        const hash = await hashFile(dest);
        if (hash === YT_DLP_SHA256) { YT_DLP = dest; return YT_DLP; }
        fs.rmSync(dest, { force: true });
      }
      const temp = `${dest}.${process.pid}.part`;
      const transfer = { controller: new AbortController(), request: null, response: null };
      try {
        const response = await requestDirectResponse(YT_DLP_DOWNLOAD_URL, transfer);
        if (response.statusCode !== 200) {
          response.resume();
          throw new Error(`yt-dlp asset download returned HTTP ${response.statusCode}`);
        }
        let bytes = 0;
        const hash = crypto.createHash('sha256');
        const hasher = new Transform({
          transform(chunk, encoding, callback) {
            bytes += chunk.length;
            if (bytes > 100 * 1024 * 1024) return callback(new Error('yt-dlp asset exceeds size limit'));
            hash.update(chunk);
            callback(null, chunk);
          },
        });
        await new Promise((resolve, reject) => {
          pipeline(response, hasher, fs.createWriteStream(temp, { flags: 'wx' }), error => error ? reject(error) : resolve());
        });
        if (hash.digest('hex') !== YT_DLP_SHA256) throw new Error('yt-dlp checksum verification failed');
        fs.chmodSync(temp, 0o755);
        fs.renameSync(temp, dest);
      } catch (error) {
        try { fs.rmSync(temp, { force: true }); } catch {}
        throw error;
      }
      YT_DLP = dest;
      return YT_DLP;
    } catch (e) {
      console.error('[ClipKeep] Could not provision yt-dlp binary:', e.message);
      return null;
    }
  })();
  return ytDlpInitPromise;
}

function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

const configuredMaxFileSize = Number(process.env.MAX_FILE_SIZE_BYTES);
const MAX_FILE_SIZE = Number.isSafeInteger(configuredMaxFileSize) && configuredMaxFileSize > 0
  ? configuredMaxFileSize
  : 1024 * 1024 * 1024;
const configuredDownloadTimeout = Number(process.env.DOWNLOAD_TIMEOUT_MS);
const DOWNLOAD_TIMEOUT_MS = Number.isSafeInteger(configuredDownloadTimeout) && configuredDownloadTimeout > 0
  ? configuredDownloadTimeout
  : 300000;
const INFO_TIMEOUT_MS = 60000;
const JOB_TTL_MS = 30 * 60 * 1000;
const configuredDirectIdleTimeout = Number(process.env.DIRECT_IDLE_TIMEOUT_MS);
const DIRECT_IDLE_TIMEOUT_MS = Number.isSafeInteger(configuredDirectIdleTimeout) && configuredDirectIdleTimeout > 0
  ? configuredDirectIdleTimeout
  : 30000;
const configuredConcurrency = Number(process.env.MAX_CONCURRENT_JOBS);
const MAX_CONCURRENT_JOBS = Number.isSafeInteger(configuredConcurrency) && configuredConcurrency > 0
  ? Math.min(configuredConcurrency, 16)
  : 4;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX = 30;
const directDownloads = new Map();
const DIRECT_HTTP_AGENT = new http.Agent({ keepAlive: true, maxSockets: MAX_CONCURRENT_JOBS * 2, maxFreeSockets: 4 });
const DIRECT_HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: MAX_CONCURRENT_JOBS * 2, maxFreeSockets: 4 });
const BLOCKED_IPS = new net.BlockList();

for (const subnet of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
]) BLOCKED_IPS.addSubnet(subnet[0], subnet[1], 'ipv4');
for (const subnet of [
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48],
  ['100::', 64], ['2001:db8::', 32], ['2001::', 23], ['2002::', 16],
  ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
]) BLOCKED_IPS.addSubnet(subnet[0], subnet[1], 'ipv6');

// ---------------------------------------------------------------------------
// Info cache avoids repeating extractor work for the same URL during a
// format-selection session. Cache latency depends on the deployment host.
// TTL is 5 minutes: short enough that live/expiring streams get fresh URLs,
// long enough to cover a normal format-pick session.
// ---------------------------------------------------------------------------
const INFO_CACHE = new Map(); // url → { ts, payload }
const INFO_PENDING = new Map();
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

function closeNetworkAgents() {
  DIRECT_HTTP_AGENT.destroy();
  DIRECT_HTTPS_AGENT.destroy();
}

// ---------------------------------------------------------------------------
// In-memory job store
// ---------------------------------------------------------------------------
const jobs = new Map();
const activeDownloads = new Map();
const activeInfoProcesses = new Set();
let activeInfoRequests = 0;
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
  if (!child || !child.pid) return Promise.resolve();
  const pid = child.pid;
  if (process.platform === 'win32') {
    return new Promise(resolve => {
      execFile('taskkill', ['/PID', String(pid), '/T'], { timeout: 8000 }, () => {});
      const forceKill = setTimeout(() => {
        execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 8000 }, () => {
          if (child.exitCode === null) {
            try { child.kill('SIGKILL'); } catch { /* already gone */ }
          }
          resolve();
        });
      }, 2000);
    });
  } else {
    try { process.kill(-pid, 'SIGTERM'); } catch {
      if (child.exitCode === null) {
        try { child.kill('SIGTERM'); } catch { /* already gone */ }
      }
    }
    return new Promise(resolve => {
      const forceKill = setTimeout(() => {
        try { process.kill(-pid, 'SIGKILL'); } catch {
          if (child.exitCode === null) {
            try { child.kill('SIGKILL'); } catch { /* already gone */ }
          }
        }
        resolve();
      }, 2000);
    });
  }
}

function stopJobProcess(id) {
  const proc = activeDownloads.get(id);
  if (proc) {
    killProcessTree(proc);
    activeDownloads.delete(id);
  }
}

function stopDirectDownload(id) {
  const transfer = directDownloads.get(id);
  if (!transfer) return;
  transfer.controller.abort();
  if (transfer.response && !transfer.response.destroyed) transfer.response.destroy();
  if (transfer.request && !transfer.request.destroyed) transfer.request.destroy();
  if (transfer.file && !transfer.file.destroyed) transfer.file.destroy();
  directDownloads.delete(id);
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
const rateHitsTimer = setInterval(cleanRateHits, RATE_LIMIT_WINDOW_MS);
rateHitsTimer.unref();

function rateLimit(ip) {
  const now = Date.now();
  let entry = rateHits.get(ip);
  if (!entry) {
    if (rateHits.size >= 10000) rateHits.delete(rateHits.keys().next().value);
    entry = { filtered: [] };
    rateHits.set(ip, entry);
  }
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

function redactUrl(input) {
  try {
    const url = new URL(input);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch { return '[invalid-url]'; }
}

function redactDiagnostic(text) {
  return String(text).replace(/https?:\/\/[^\s"'<>]+/gi, value => {
    const trailing = value.match(/[),.;]+$/)?.[0] || '';
    return redactUrl(value.slice(0, value.length - trailing.length)) + trailing;
  });
}

function ipv6Bytes(address) {
  let value = address.toLowerCase();
  if (value.includes('.')) {
    const splitAt = value.lastIndexOf(':');
    const ipv4 = value.slice(splitAt + 1).split('.').map(Number);
    if (ipv4.length !== 4 || ipv4.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return null;
    value = `${value.slice(0, splitAt)}:${((ipv4[0] << 8) | ipv4[1]).toString(16)}:${((ipv4[2] << 8) | ipv4[3]).toString(16)}`;
  }
  const halves = value.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
  const words = [...left, ...Array(missing).fill('0'), ...right].map(part => {
    if (!/^[\da-f]{1,4}$/.test(part)) return NaN;
    return parseInt(part, 16);
  });
  if (words.length !== 8 || words.some(Number.isNaN)) return null;
  return words.flatMap(word => [word >> 8, word & 255]);
}

function isPrivateIp(hostname) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (!host) return true;
  const family = net.isIP(host);
  if (!family && (!host.includes('.') || /(^|\.)(localhost|local|localdomain|internal|intranet|lan|home|corp|test|invalid|example|private|onion)$/.test(host))) return true;
  if (family === 4) return BLOCKED_IPS.check(host, 'ipv4');
  if (family === 6) {
    const bytes = ipv6Bytes(host);
    const mappedV4 = bytes && bytes.slice(0, 10).every(byte => byte === 0) && bytes[10] === 255 && bytes[11] === 255;
    if (mappedV4) return BLOCKED_IPS.check(bytes.slice(12).join('.'), 'ipv4');
    if (bytes && bytes.slice(0, 12).every(byte => byte === 0)) {
      return BLOCKED_IPS.check(bytes.slice(12).join('.'), 'ipv4');
    }
    return BLOCKED_IPS.check(host, 'ipv6');
  }
  return false;
}

async function resolvePublicAddresses(hostname, lookup = dns.lookup) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '');
  if (isPrivateIp(host)) throw Object.assign(new Error('Blocked destination'), { code: 'UNSAFE_URL' });
  const family = net.isIP(host);
  if (family) return [{ address: host, family }];
  if (!host.includes('.')) throw Object.assign(new Error('Internal hostname'), { code: 'UNSAFE_URL' });
  const records = await lookup(host, { all: true, verbatim: true });
  if (!records.length || records.some(record => isPrivateIp(record.address))) {
    throw Object.assign(new Error('Blocked DNS destination'), { code: 'UNSAFE_URL' });
  }
  return records;
}

async function validateUrl(url, resolveAddresses = resolvePublicAddresses) {
  try {
    if (typeof url !== 'string' || url.length > 4096) return null;
    const u = new URL(url);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return null;
    const addresses = await resolveAddresses(u.hostname);
    return { url: u, addresses };
  } catch { return null; }
}

function hostnameMatches(host, domain) {
  return host === domain || host.endsWith('.' + domain);
}

function detectPlatform(url) {
  try {
    const u = new URL(url);
    const h = u.hostname.toLowerCase().replace(/\.$/, '');
    const pathname = u.pathname.toLowerCase();

    if (['youtube.com', 'youtu.be'].some(d => hostnameMatches(h, d))) {
      return { platform: 'YouTube', supported: true };
    }
    if (hostnameMatches(h, 'tiktok.com')) {
      return { platform: 'TikTok', supported: true };
    }
    if (['facebook.com', 'fb.watch'].some(d => hostnameMatches(h, d))) {
      return { platform: 'Facebook', supported: true };
    }
    if (hostnameMatches(h, 'instagram.com')) {
      return { platform: 'Instagram', supported: true };
    }
    if (['x.com', 'twitter.com', 't.co'].some(d => hostnameMatches(h, d))) {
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
    stopDirectDownload(id);
    stopJobProcess(id);
    if (job.jobDir) {
      try { fs.rmSync(job.jobDir, { recursive: true, force: true }); } catch {}
    }
  }
  jobs.delete(id);
}

function jobOutputBytes(directory) {
  let total = 0;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) total += jobOutputBytes(fullPath);
    else if (entry.isFile()) total += fs.statSync(fullPath).size;
  }
  return total;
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

function expireJobs(now = Date.now()) {
  for (const [id, job] of jobs.entries()) {
    if (job.createdAt && now - job.createdAt > JOB_TTL_MS) {
      cleanupJob(id);
    }
  }
}
const jobTtlTimer = setInterval(expireJobs, 60000);
jobTtlTimer.unref();

// ---------------------------------------------------------------------------
// yt-dlp info fetch (no double-timeout)
// ---------------------------------------------------------------------------
function runYtDlp(args, timeoutMs, binPath) {
  return new Promise((resolve, reject) => {
    const bin = binPath || YT_DLP;
    if (!bin) return reject({ err: new Error('yt-dlp binary not available'), stdout: '', stderr: '', code: 'ENOENT' });
    const proc = spawn(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    activeInfoProcesses.add(proc);
    let stdout = '';
    let stderr = '';
    let outputBytes = 0;
    let finished = false;
    let timedOut = false;
    let overflow = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(proc);
    }, timeoutMs);

    function finish(error, code) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      activeInfoProcesses.delete(proc);
      if (error) reject({ err: error, stdout, stderr, code: error.code });
      else resolve({ stdout, stderr, code });
    }

    proc.stdout.on('data', chunk => {
      if (overflow) return;
      outputBytes += chunk.length;
      if (outputBytes > 50 * 1024 * 1024) {
        overflow = true;
        killProcessTree(proc);
      } else {
        stdout += chunk.toString();
      }
    });
    proc.stderr.on('data', chunk => {
      if (overflow) return;
      outputBytes += chunk.length;
      if (outputBytes > 50 * 1024 * 1024) {
        overflow = true;
        killProcessTree(proc);
      } else {
        stderr = (stderr + chunk.toString()).slice(-50 * 1024 * 1024);
      }
    });
    proc.once('error', error => finish(error));
    proc.once('close', code => {
      if (timedOut) return finish(Object.assign(new Error('yt-dlp timed out'), { code: 'ETIMEDOUT' }));
      if (overflow) return finish(Object.assign(new Error('yt-dlp output exceeded the limit'), { code: 'ENOBUFS' }));
      if (code !== 0) return finish(Object.assign(new Error(`yt-dlp exited with code ${code}`), { code: code || 'EXTRACTION_FAILED' }));
      finish(null, code);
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
  if (/ffmpeg|ffprobe|postprocessor|merger/.test(text)) {
    return { status: 502, code: 'FFMPEG_FAILED', user: 'Media processing failed. Please try again or choose another format.' };
  }
  return { status: 502, code: 'EXTRACTION_FAILED', user: 'Unable to extract media information. Please check the link and try again.' };
}

function logExtractError(context, url, e) {
  const detail = String((e && (e.stderr || (e.err && e.err.message) || e.message)) || e || '')
    .replace(/\s+/g, ' ').trim().slice(0, 500);
  console.error(`[ClipKeep] ${context} failed for ${redactUrl(url)}: ${redactDiagnostic(detail)}`);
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

function pinnedLookup(addresses) {
  return (_hostname, options, callback) => {
    if (options && options.all) return callback(null, addresses);
    const address = addresses[0];
    callback(null, address.address, address.family);
  };
}

async function requestDirectResponse(target, transfer, redirects = 0, resolver = resolvePublicAddresses) {
  const validated = await validateUrl(target, resolver);
  if (!validated) throw Object.assign(new Error('Unsafe URL or redirect destination'), { code: 'UNSAFE_URL' });
  if (transfer.controller.signal.aborted) throw Object.assign(new Error('Download cancelled'), { code: 'CANCELLED' });
  const url = validated.url;
  const secure = url.protocol === 'https:';
  const transport = secure ? https : http;

  return new Promise((resolve, reject) => {
    const request = transport.get(url, {
      agent: secure ? DIRECT_HTTPS_AGENT : DIRECT_HTTP_AGENT,
      lookup: pinnedLookup(validated.addresses),
      signal: transfer.controller.signal,
    }, response => {
      transfer.response = response;
      const status = response.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status)) {
        const location = response.headers.location;
        response.resume();
        if (!location || redirects >= 5) {
          return reject(Object.assign(new Error('Too many redirects'), { code: 'REDIRECT_REJECTED' }));
        }
        let next;
        try { next = new URL(location, url).toString(); } catch {
          return reject(Object.assign(new Error('Invalid redirect destination'), { code: 'REDIRECT_REJECTED' }));
        }
        requestDirectResponse(next, transfer, redirects + 1, resolver).then(resolve, reject);
        return;
      }
      resolve(response);
    });
    transfer.request = request;
    request.setTimeout(DIRECT_IDLE_TIMEOUT_MS, () => {
      const error = Object.assign(new Error('Source connection timed out'), { code: 'TIMEOUT' });
      transfer.failure = error;
      request.destroy(error);
    });
    request.once('error', reject);
  });
}

function directErrorDetails(error) {
  if (error.code === 'FILE_TOO_LARGE') return { code: 'FILE_TOO_LARGE', message: `File exceeds the configured ${fileLimitLabel()} download limit.` };
  if (error.code === 'TIMEOUT' || error.code === 'ETIMEDOUT') return { code: 'TIMEOUT', message: 'Download timed out. The source server is slow or unavailable.' };
  if (error.code === 'UNSAFE_URL' || error.code === 'REDIRECT_REJECTED') return { code: 'UNSAFE_URL', message: 'The link redirects to an unsafe destination.' };
  if (error.code === 'REMOTE_NOT_FOUND') return { code: 'NOT_FOUND', message: 'The media was not found on the source server.' };
  if (error.code === 'REMOTE_FORBIDDEN') return { code: 'PRIVATE_OR_RESTRICTED', message: 'The source server refused access to this media.' };
  return { code: 'DOWNLOAD_FAILED', message: 'The direct download failed. Please check the link and try again.' };
}

async function runDirectDownload(id, url, filePath, resolver = resolvePublicAddresses) {
  const job = jobs.get(id);
  if (!job) return;
  const transfer = { controller: new AbortController(), request: null, response: null, file: null, failure: null };
  directDownloads.set(id, transfer);
  job.state = 'downloading';
  job.startTime = Date.now();
  const timeout = setTimeout(() => {
    transfer.failure = Object.assign(new Error('Download timed out'), { code: 'TIMEOUT' });
    transfer.controller.abort();
  }, DOWNLOAD_TIMEOUT_MS);

  try {
    const response = await requestDirectResponse(url, transfer, 0, resolver);
    const current = jobs.get(id);
    if (!current || current.cancelled) return;
    if (response.statusCode !== 200) {
      response.resume();
      const error = new Error('Remote server rejected request');
      error.code = response.statusCode === 404 ? 'REMOTE_NOT_FOUND'
        : response.statusCode === 401 || response.statusCode === 403 ? 'REMOTE_FORBIDDEN' : 'REMOTE_ERROR';
      throw error;
    }

    const lengthHeader = response.headers['content-length'];
    const total = /^\d+$/.test(String(lengthHeader || '')) ? Number(lengthHeader) : 0;
    if (total > MAX_FILE_SIZE) {
      response.destroy();
      throw Object.assign(new Error('File exceeds size limit'), { code: 'FILE_TOO_LARGE' });
    }
    current.totalBytes = total;
    const output = fs.createWriteStream(filePath, { flags: 'wx', highWaterMark: 256 * 1024 });
    transfer.file = output;
    let received = 0;
    const limiter = new Transform({
      transform(chunk, encoding, callback) {
        received += chunk.length;
        if (received > MAX_FILE_SIZE) {
          const error = Object.assign(new Error('File exceeds size limit'), { code: 'FILE_TOO_LARGE' });
          transfer.failure = error;
          transfer.controller.abort();
          return callback(error);
        }
        const activeJob = jobs.get(id);
        if (activeJob) {
          activeJob.bytesDownloaded = received;
          const elapsed = Math.max((Date.now() - activeJob.startTime) / 1000, 0.001);
          activeJob.speed = (received / elapsed / (1024 * 1024)).toFixed(1) + ' MB/s';
          if (total) activeJob.pct = Math.min(Math.round(received / total * 100), 95);
        }
        callback(null, chunk);
      },
    });

    await new Promise((resolve, reject) => {
      pipeline(response, limiter, output, error => error ? reject(error) : resolve());
    });
    const finished = jobs.get(id);
    if (!finished || finished.cancelled) return;
    finished.state = 'done';
    finished.pct = 100;
    finished.processing = false;
    finished.filePath = filePath;
  } catch (caught) {
    const error = transfer.failure || caught;
    const failedJob = jobs.get(id);
    if (failedJob && !failedJob.cancelled) {
      const details = directErrorDetails(error);
      failedJob.state = 'error';
      failedJob.code = details.code;
      failedJob.error = details.message;
      failedJob.processing = false;
      console.warn(`[ClipKeep] direct download failed (${details.code}): ${safeError(error)}`);
    }
    try { fs.rmSync(filePath, { force: true }); } catch {}
  } finally {
    clearTimeout(timeout);
    if (directDownloads.get(id) === transfer) directDownloads.delete(id);
  }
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
}, (req, res, next) => {
  if (activeInfoRequests >= MAX_CONCURRENT_JOBS) {
    return res.status(503).json({ error: 'Server is busy. Please try again shortly.' });
  }
  activeInfoRequests++;
  next();
}, async (req, res) => {
  try {
    const { url } = req.body || {};
    if (!url || typeof url !== 'string') {
      return res.status(400).json({ error: 'Missing url' });
    }

    if (!await validateUrl(url)) {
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

    // Reuse metadata when the same URL was looked up recently.
    const cached = infoCacheGet(url);
    if (cached) {
      return res.json({ ...cached, _cached: true });
    }

    let info;
    try {
      let pending = INFO_PENDING.get(url);
      if (!pending) {
        const infoArgs = [
          '--ignore-config', '--dump-json', '--no-playlist', '--no-warnings',
          '--no-progress',
          url,
        ];
        pending = runYtDlp(infoArgs, INFO_TIMEOUT_MS, YT_DLP)
          .then(result => parseYtDlpJson(result.stdout));
        INFO_PENDING.set(url, pending);
      }
      try {
        info = await pending;
      } finally {
        if (INFO_PENDING.get(url) === pending) INFO_PENDING.delete(url);
      }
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
  } finally {
    activeInfoRequests = Math.max(0, activeInfoRequests - 1);
  }
});

// ---------------------------------------------------------------------------
// yt-dlp streaming download with progress tracking
// ---------------------------------------------------------------------------
function downloadWithYtDlp(id, url, kind, formatId, needsMerge, fmt, outputTemplate, binary = YT_DLP) {
  return new Promise((resolve, reject) => {
    const args = ['-o', outputTemplate];

    if (kind === 'audio') {
      args.push('-x', '--audio-quality', '0');
      if (checkFfmpeg()) {
        args.push('--audio-format', fmt || 'mp3');
      } else {
        args.splice(args.indexOf('-x'), 3);
        args.push('-f', formatId || 'bestaudio');
        const job = jobs.get(id);
        if (job) job.warning = 'FFmpeg is unavailable; the original audio format will be kept without conversion.';
      }
      if (checkFfmpeg() && formatId) args.push('-f', formatId);
    } else if (needsMerge) {
      // Pair video-only streams with audio and let yt-dlp stream-copy them
      // through FFmpeg rather than re-encoding.
      if (!checkFfmpeg()) {
        const job = jobs.get(id);
        if (job) job.warning = 'FFmpeg is unavailable; the best video format that already includes audio will be downloaded.';
        // No FFmpeg on the host: merging is impossible. Ask for a progressive
        // format that already contains both streams so the download still has
        // sound (better a lower resolution with audio than a silent file).
        args.push('-f', 'best[acodec!=none]');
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

    // Bound fragment parallelism to four requests; tune this for the deployment
    // host and source platform rather than assuming one setting is universally fastest.
    //
    // --progress-template emits structured output with percent, speed, and ETA.
    //
    // NOTE: --no-part is intentionally NOT used. yt-dlp's merge step requires
    // the intermediate .part files so it can rename them before passing to
    // ffmpeg. Using --no-part when merging two streams breaks the rename step.
    const PROG_TEMPLATE = '%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(progress._total_bytes_str)s|%(progress.status)s';
    args.push(
      '--ignore-config',
      '--max-filesize', String(MAX_FILE_SIZE),
      '--concurrent-fragments', '4',
      '--progress-template', `download:${PROG_TEMPLATE}`,
      '--print', 'after_move:filepath',
      '--newline', '--no-playlist', '--no-warnings',
      url
    );
    if (process.env.FFMPEG_PATH) args.splice(args.length - 1, 0, '--ffmpeg-location', process.env.FFMPEG_PATH);

    // Final race guard: the job may have been cancelled while this function was
    // being prepared. Do not spawn a process for a job that no longer exists.
    const liveJob = jobs.get(id);
    if (!liveJob || liveJob.cancelled) {
      return reject(Object.assign(new Error('Job cancelled'), { code: 'CANCELLED', userMessage: 'Download cancelled.' }));
    }

    const proc = spawn(binary, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    activeDownloads.set(id, proc);

    let stderr = '';
    let stdoutRemainder = '';
    let done   = false;
    let observedSize = 0;
    // Track which stream we are on when merging (video=0, audio=1).
    // yt-dlp downloads video first, then audio. We weight progress so the
    // bar never jumps backward: video download = 0–80 %, audio = 80–95 %.
    let streamIndex = 0;
    const STREAM_WEIGHTS = needsMerge ? [0.80, 0.15] : [0.95];

    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        stopJobProcess(id);
        clearInterval(sizeMonitor);
        const err = new Error('Download timed out');
        err.userMessage = 'Download timed out. The source server is slow or the file is too large.';
        err.code = 'TIMEOUT';
        reject(err);
      }
    }, DOWNLOAD_TIMEOUT_MS);
    const sizeMonitor = setInterval(() => {
      let size = 0;
      try {
        for (const entry of fs.readdirSync(path.dirname(outputTemplate))) {
          const filePath = path.join(path.dirname(outputTemplate), entry);
          try {
            const stat = fs.statSync(filePath);
            if (stat.isFile()) size += stat.size;
          } catch { /* file may be rotating between yt-dlp and FFmpeg */ }
        }
      } catch { /* job cleanup can remove the directory during cancellation */ }
      if (size > observedSize) observedSize = size;
      if (observedSize > MAX_FILE_SIZE && !done) {
        done = true;
        stopJobProcess(id);
        const error = Object.assign(new Error('File exceeds size limit'), {
          code: 'FILE_TOO_LARGE',
          userMessage: `File exceeds the configured ${fileLimitLabel()} download limit.`,
        });
        clearTimeout(timer);
        clearInterval(sizeMonitor);
        reject(error);
      }
    }, 250);

    proc.stdout.on('data', (data) => {
      const lines = (stdoutRemainder + data.toString()).split('\n');
      stdoutRemainder = lines.pop();
      for (const line of lines) {
        const printedPath = line.trim();
        if (path.isAbsolute(printedPath)) {
          const outputDir = `${path.resolve(path.dirname(outputTemplate))}${path.sep}`;
          const resolvedPath = path.resolve(printedPath);
          if (resolvedPath.startsWith(outputDir)) {
            const job = jobs.get(id);
            if (job) job.outputPath = resolvedPath;
            continue;
          }
        }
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
      stderr = (stderr + data.toString()).slice(-65536);
    });

    proc.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(sizeMonitor);
      activeDownloads.delete(id);
      const job = jobs.get(id);
      if (job && job.cancelled) {
        // Cancelled on purpose — not an error.
        return resolve({ stderr, code, cancelled: true });
      }
      if (!job) return resolve({ stderr, code, cancelled: true });
      if (code === 0 && job && !job.error) {
        let outputBytes;
        try {
          outputBytes = jobOutputBytes(job.jobDir);
        } catch (error) {
          const err = new Error('Unable to verify the downloaded file size.');
          err.userMessage = err.message;
          err.code = 'OUTPUT_VERIFY_FAILED';
          job.error = err.userMessage;
          job.code = err.code;
          return reject(err);
        }
        if (outputBytes > MAX_FILE_SIZE) {
          const err = new Error(`File exceeds the configured ${fileLimitLabel()} download limit.`);
          err.userMessage = err.message;
          err.code = 'FILE_TOO_LARGE';
          job.error = err.userMessage;
          job.code = err.code;
          return reject(err);
        }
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
      clearInterval(sizeMonitor);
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

    if (!await validateUrl(url)) {
      return res.status(400).json({ error: 'Unsupported or unsafe URL' });
    }

    const detected = detectPlatform(url);
    if (!detected.supported) {
      return res.status(400).json({ error: 'Unsupported platform' });
    }
    if (kind !== undefined && !['video', 'audio'].includes(kind)) {
      return res.status(400).json({ error: 'Invalid download kind' });
    }
    if (fmt !== undefined && !['mp3', 'm4a', 'wav', 'opus', 'flac'].includes(String(fmt).toLowerCase())) {
      return res.status(400).json({ error: 'Unsupported audio format' });
    }
    if (format_id !== undefined &&
        (typeof format_id !== 'string' || format_id.length > 128 || !/^[A-Za-z0-9_.+-]+$/.test(format_id))) {
      return res.status(400).json({ error: 'Invalid format selection' });
    }
    if (format_id && detected.platform !== 'Direct link') {
      const cached = infoCacheGet(url);
      const compatibleFormats = kind === 'audio' ? cached && cached.audio : cached && cached.video;
      if (cached && !compatibleFormats.some(format => format.format_id === format_id)) {
        return res.status(400).json({ error: 'Invalid format selection' });
      }
    }

    if (activeJobsCount() >= MAX_CONCURRENT_JOBS) {
      return res.status(503).json({ error: 'Server is busy. Please try again shortly.' });
    }

    if (!fs.existsSync(YT_DLP)) {
      await ensureYtDlp();
    }
    if (activeJobsCount() >= MAX_CONCURRENT_JOBS) {
      return res.status(503).json({ error: 'Server is busy. Please try again shortly.' });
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
      res.json({ id });
      setImmediate(() => runDirectDownload(id, url, filePath));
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

        const result = await downloadWithYtDlp(id, url, kind || 'video', format_id || null, needsMerge, fmt ? String(fmt).toLowerCase() : 'mp3', outTemplate);
        if (result && result.cancelled) return;

        const finishedJob = jobs.get(id);
        if (!finishedJob) return; // was cleaned up (TTL or cancel)

        if (finishedJob.state === 'error') return; // yt-dlp set error already

        let finalFile = finishedJob.outputPath;
        if (!finalFile || !fs.existsSync(finalFile) || !fs.statSync(finalFile).isFile()) {
          const candidates = fs.readdirSync(jobDir, { withFileTypes: true })
            .filter(entry => entry.isFile() && !/\.(?:part|ytdl)$/i.test(entry.name))
            .map(entry => path.join(jobDir, entry.name))
            .filter(file => fs.statSync(file).size > 0);
          finalFile = candidates.length === 1 ? candidates[0] : null;
        }

        if (!finalFile) {
          finishedJob.state = 'error';
          finishedJob.error = 'Unable to identify a final media file';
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
        console.error(`[ClipKeep] download failed for ${redactUrl(url)}: ${redactDiagnostic(String(e.stderr || e.message || e).slice(0, 500))}`);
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
    warning:  job.warning || '',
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
function startServer() {
  const host = process.env.HOST || (process.env.NODE_ENV === 'production' || process.env.RENDER || process.env.RAILWAY_ENVIRONMENT || process.env.FLY_APP_NAME || process.env.PORT ? '0.0.0.0' : '127.0.0.1');
  const ffmpegReady = checkFfmpeg();
  const server = app.listen(PORT, host, async () => {
    console.log(`ClipKeep backend running at http://${host}:${PORT}`);
    console.log(`platform: ${process.platform} (${process.arch})`);
    if (!YT_DLP) await ensureYtDlp();
    console.log(`yt-dlp binary: ${YT_DLP ? YT_DLP : 'MISSING'}`);
    console.log(`FFmpeg: ${ffmpegReady ? 'available' : 'NOT FOUND (conversion and merging are limited)'}`);
  });

  let shuttingDown = false;
  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('Shutting down, cleaning up temp files and active jobs...');
    const processStops = [
      ...activeDownloads.values(),
      ...activeInfoProcesses,
    ].map(killProcessTree);
    activeDownloads.clear();
    for (const id of jobs.keys()) cleanupJob(id);
    const serverClosed = new Promise(resolve => server.close(resolve));
    closeNetworkAgents();
    const shutdownTimeout = setTimeout(() => process.exit(1), 15000);
    shutdownTimeout.unref();
    await Promise.all(processStops);
    await serverClosed;
    clearTimeout(shutdownTimeout);
    process.exit(0);
  }
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  return server;
}

if (require.main === module) startServer();

module.exports = {
  app,
  startServer,
  helpers: {
    isPrivateIp, resolvePublicAddresses, validateUrl, detectPlatform,
    requestDirectResponse, runDirectDownload, stopDirectDownload,
    cleanupJob, expireJobs, activeJobsCount, killProcessTree,
    checkFfmpeg, runYtDlp, downloadWithYtDlp,
    closeNetworkAgents,
  },
  jobs,
  directDownloads,
};
