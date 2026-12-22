/**
 * Local end-to-end verification for the ClipKeep API.
 * Usage: node scripts/local-test.js [baseUrl]
 */
const BASE = (process.argv[2] || 'http://127.0.0.1:5199').replace(/\/+$/, '');
const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');

function post(pathname, body) {
  const u = new URL(BASE + pathname);
  const lib = u.protocol === 'https:' ? https : require('http');
  return new Promise((resolve, reject) => {
    const req = lib.request(u, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(JSON.stringify(body || {})) },
    }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        let json = null; try { json = JSON.parse(data); } catch {}
        resolve({ status: res.statusCode, body: data, json });
      });
    });
    req.on('error', reject);
    req.end(JSON.stringify(body || {}));
  });
}

function get(pathname) {
  const u = new URL(BASE + pathname);
  const lib = u.protocol === 'https:' ? https : require('http');
  return new Promise((resolve, reject) => {
    lib.get(u, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        let json = null; try { json = JSON.parse(data); } catch {}
        resolve({ status: res.statusCode, body: data, json });
      });
    }).on('error', reject);
  });
}

function download(pathname, dest) {
  const u = new URL(BASE + pathname);
  const lib = u.protocol === 'https:' ? https : require('http');
  return new Promise((resolve, reject) => {
    lib.get(u, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      const out = fs.createWriteStream(dest);
      res.pipe(out);
      out.on('finish', () => { out.close(); resolve(fs.statSync(dest).size); });
      out.on('error', reject);
    }).on('error', reject);
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function runJob(label, payload) {
  const start = await post('/api/start', payload);
  console.log(`\n[${label}] /api/start -> ${start.status} ${start.body.slice(0, 200)}`);
  if (start.status !== 200 || !start.json || !start.json.id) return { ok: false, start };
  const id = start.json.id;
  let last = null;
  for (let i = 0; i < 300; i++) {
    await sleep(500);
    const p = await get('/api/progress/' + id);
    last = p;
    if (p.status !== 200) { console.log(`  progress HTTP ${p.status}`); break; }
    if (p.json && (p.json.state === 'error' || p.json.state === 'done')) break;
  }
  console.log(`[${label}] final progress: ${last && last.body}`);
  if (!last || !last.json || last.json.state !== 'done') return { ok: false, last };
  const ext = path.extname((last.json.kind === 'audio') ? '.mp3' : '.mp4');
  const dest = path.join(os.tmpdir(), `ck-verify-${label}${ext}`);
  const size = await download('/api/file/' + id, dest);
  console.log(`[${label}] downloaded ${size} bytes -> ${dest}`);
  return { ok: true, id, dest, size, progress: last.json };
}

(async () => {
  const results = {};

  // 1. health
  const h = await get('/api/health');
  console.log('HEALTH:', h.status, h.body);
  results.health = h.status === 200 && h.json && h.json.yt_dlp === true;

  // 2. info (valid)
  const info = await post('/api/info', { url: 'https://www.youtube.com/watch?v=jNQXAC9IVRw' });
  const infoOk = info.status === 200 && info.json && info.json.title && info.json.video.length > 0;
  console.log(`INFO: ${info.status} title=${info.json && info.json.title} video=${info.json && info.json.video.length} audio=${info.json && info.json.audio.length}`);
  results.info = infoOk;

  // 3. info error: deleted video -> NOT_FOUND (404), not generic
  const del = await post('/api/info', { url: 'https://www.youtube.com/watch?v=00000000000' });
  console.log(`INFO DELETED: ${del.status} ${del.body}`);
  results.info_deleted = del.status === 404 && del.json && del.json.code === 'NOT_FOUND';

  // 4. unsupported platform
  const uns = await post('/api/info', { url: 'https://example.com/page' });
  console.log(`INFO UNSUPPORTED: ${uns.status} ${uns.body}`);
  results.info_unsupported = uns.status === 200 && uns.json && uns.json.note && uns.json.video.length === 0;

  // 5. bad url
  const bad = await post('/api/info', { url: 'not-a-url' });
  console.log(`INFO BAD URL: ${bad.status} ${bad.body}`);
  results.info_bad_url = bad.status === 400;

  // 6. video download (smart / no format_id -> best merged) with audio
  const v = await runJob('video', { url: 'https://www.youtube.com/watch?v=jNQXAC9IVRw', kind: 'video' });
  results.video = v.ok;

  // 7. verify the downloaded mp4 has an audio stream (ffprobe)
  if (v.ok) {
    const { spawnSync } = require('child_process');
    const pr = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'json', v.dest], { encoding: 'utf8' });
    let types = [];
    try { types = JSON.parse(pr.stdout).streams.map(s => s.codec_type); } catch {}
    console.log('VIDEO STREAMS:', types.join(', '));
    results.video_has_audio = types.includes('video') && types.includes('audio');
  }

  // 8. audio download
  const a = await runJob('audio', { url: 'https://www.youtube.com/watch?v=jNQXAC9IVRw', kind: 'audio', fmt: 'mp3' });
  results.audio = a.ok;

  // 9. cancel: start a larger download then cancel it quickly
  const big = await post('/api/start', { url: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ', kind: 'video' });
  if (big.status === 200 && big.json && big.json.id) {
    await sleep(1200);
    const c = await post('/api/cancel/' + big.json.id, {});
    console.log('CANCEL:', c.status, c.body);
    results.cancel = c.status === 200;
  } else {
    console.log('CANCEL: could not start job', big.status, big.body);
    results.cancel = false;
  }

  console.log('\n=== RESULTS ===');
  let allOk = true;
  for (const [k, ok] of Object.entries(results)) { console.log(`${ok ? 'PASS' : 'FAIL'}  ${k}`); if (!ok) allOk = false; }
  process.exit(allOk ? 0 : 1);
})().catch(e => { console.error('TEST CRASH:', e); process.exit(2); });
