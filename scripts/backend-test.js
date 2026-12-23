#!/usr/bin/env node
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

process.env.MAX_FILE_SIZE_BYTES = '1024';
process.env.MAX_CONCURRENT_JOBS = '4';
process.env.DIRECT_IDLE_TIMEOUT_MS = '200';
process.env.FFMPEG_PATH = path.join(os.tmpdir(), 'clipkeep-missing-ffmpeg');
process.env.CLIPKEEP_API_ORIGINS = 'https://clip-keep-8u9n.vercel.app';
const engineStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipkeep-engine-test-'));
const testEngine = path.join(engineStateDir, 'fake-yt-dlp');
fs.writeFileSync(testEngine, `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
fs.writeFileSync(path.join(process.env.CLIPKEEP_ENGINE_STATE, 'parent.pid'), String(process.pid));
const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(path.join(process.env.CLIPKEEP_ENGINE_STATE, 'worker.pid'), String(worker.pid));
setInterval(() => {}, 1000);
`);
fs.chmodSync(testEngine, 0o755);
process.env.YT_DLP_PATH = testEngine;
process.env.CLIPKEEP_ENGINE_STATE = engineStateDir;
const outputEngine = path.join(engineStateDir, 'output-yt-dlp');
fs.writeFileSync(outputEngine, `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const template = args[args.indexOf('-o') + 1];
const output = template.replace('%(title)s.%(ext)s', 'fixture.webm');
fs.writeFileSync(output, Buffer.alloc(Number(process.env.CLIPKEEP_TEST_OUTPUT_SIZE)));
fs.writeFileSync(path.join(path.dirname(output), 'limit-argument.txt'), args[args.indexOf('--max-filesize') + 1]);
process.stdout.write(output + '\\n');
`);
fs.chmodSync(outputEngine, 0o755);

const dns = require('dns').promises;
const originalLookup = dns.lookup;
dns.lookup = async (hostname, options) => {
  if (['safe.example.com', 'example.com', 'youtube.com'].includes(hostname)) {
    const records = [{ address: '93.184.216.34', family: 4 }];
    return options && options.all ? records : records[0];
  }
  return originalLookup(hostname, options);
};

const { app, helpers, jobs, directDownloads } = require('../server');
let apiServer;
let fixtureServer;
let apiBase;
let fixturePort;
let slowClosed = 0;

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for test condition');
    await wait(10);
  }
}

function testResolver(hostname) {
  if (hostname === 'safe.example.com') return Promise.resolve([{ address: '127.0.0.1', family: 4 }]);
  return helpers.resolvePublicAddresses(hostname);
}

function createJob(id, directory, values = {}) {
  fs.mkdirSync(directory, { recursive: true });
  jobs.set(id, {
    state: 'queued', processing: true, pct: 0, jobDir: directory,
    createdAt: Date.now(), cancelled: false, ...values,
  });
}

async function post(route, body) {
  return fetch(apiBase + route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test.before(async () => {
  fixtureServer = http.createServer((req, res) => {
    if (req.url === '/binary.mp4') {
      const body = Buffer.from('small controlled media fixture');
      res.writeHead(200, { 'Content-Length': body.length });
      res.end(body);
      return;
    }
    if (req.url === '/chunked.mp4') {
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      res.write(Buffer.alloc(512, 1));
      res.end(Buffer.alloc(1024, 2));
      return;
    }
    if (req.url === '/slow.mp4') {
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      const interval = setInterval(() => res.write(Buffer.alloc(256, 3)), 30);
      res.on('close', () => { slowClosed++; clearInterval(interval); });
      return;
    }
    if (req.url === '/stall.mp4') {
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      res.flushHeaders();
      const timer = setTimeout(() => res.end(), 2000);
      res.on('close', () => clearTimeout(timer));
      return;
    }
    if (req.url === '/redirect-safe.mp4') {
      res.writeHead(302, { Location: '/binary.mp4' });
      res.end();
      return;
    }
    if (req.url === '/redirect-private.mp4') {
      res.writeHead(302, { Location: `http://127.0.0.1:${fixturePort}/binary.mp4` });
      res.end();
      return;
    }
    if (req.url === '/missing.mp4') {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => fixtureServer.listen(0, '127.0.0.1', resolve));
  fixturePort = fixtureServer.address().port;
  apiServer = app.listen(0, '127.0.0.1');
  await new Promise(resolve => apiServer.once('listening', resolve));
  apiBase = `http://127.0.0.1:${apiServer.address().port}`;
});

test.after(async () => {
  for (const id of jobs.keys()) helpers.cleanupJob(id);
  helpers.closeNetworkAgents();
  apiServer.close();
  fixtureServer.close();
  apiServer.closeAllConnections();
  fixtureServer.closeAllConnections();
  fs.rmSync(engineStateDir, { recursive: true, force: true });
  await Promise.all([
    new Promise(resolve => apiServer.once('close', resolve)),
    new Promise(resolve => fixtureServer.once('close', resolve)),
  ]);
});

test('health, syntax-level configuration and FFmpeg detection', async () => {
  const response = await fetch(apiBase + '/api/health');
  const health = await response.json();
  assert.equal(response.status, 200);
  assert.equal(health.yt_dlp, true);
  assert.equal(health.ffmpeg, false);
  assert.equal(helpers.checkFfmpeg(), false);
});

test('GET / returns HTTP 200 and serves the ClipKeep homepage', async () => {
  const response = await fetch(apiBase + '/');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /text\/html/);
  assert.match(await response.text(), /<title>ClipKeep/);
});

test('Vercel build requires an HTTPS backend URL and embeds it in the homepage', () => {
  const response = spawnSync(process.execPath, ['scripts/build-frontend.js'], {
    cwd: path.join(__dirname, '..'),
    encoding: 'utf8',
    env: { ...process.env, VERCEL: '1', CLIPKEEP_API_URL: '', VERCEL_API_URL: '' },
  });
  assert.notEqual(response.status, 0);
  assert.match(response.stderr, /Set CLIPKEEP_API_URL/);

  const configuredBuild = spawnSync(process.execPath, ['scripts/build-frontend.js'], {
    cwd: path.join(__dirname, '..'),
    encoding: 'utf8',
    env: {
      ...process.env,
      VERCEL: '1',
      CLIPKEEP_API_URL: 'https://backend.example.test/',
      VERCEL_API_URL: '',
    },
  });
  assert.equal(configuredBuild.status, 0, configuredBuild.stderr);

  const html = fs.readFileSync(path.join(__dirname, '..', 'dist', 'index.html'), 'utf8');
  assert.match(html, /<title>ClipKeep/);
  assert.match(html, /window\.CLIPKEEP_API = "https:\/\/backend\.example\.test";/);
  const vercelConfig = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'vercel.json'), 'utf8'));
  assert.deepEqual(vercelConfig.rewrites, [{ source: '/', destination: '/index.html' }]);
});

test('allows the configured frontend origin across API routes and rejects other origins', async () => {
  const origin = 'https://clip-keep-8u9n.vercel.app';
  const preflight = await fetch(apiBase + '/api/start', {
    method: 'OPTIONS',
    headers: {
      Origin: origin,
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type',
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
  assert.match(preflight.headers.get('access-control-allow-methods') || '', /\bPOST\b/);

  for (const [route, init] of [
    ['/api/health', { headers: { Origin: origin } }],
    ['/api/info', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }],
    ['/api/progress/missing-job', { headers: { Origin: origin } }],
    ['/api/file/missing-job', { headers: { Origin: origin } }],
    ['/api/cancel/missing-job', { method: 'POST', headers: { Origin: origin } }],
    ['/api/start', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }],
  ]) {
    const response = await fetch(apiBase + route, init);
    assert.equal(response.headers.get('access-control-allow-origin'), origin, route);
  }

  const blocked = await fetch(apiBase + '/api/health', {
    headers: { Origin: 'https://untrusted.example' },
  });
  assert.equal(blocked.headers.has('access-control-allow-origin'), false);
});

test('returns safe JSON errors for malformed bodies', async () => {
  const response = await fetch(apiBase + '/api/info', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{',
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'Invalid JSON in request body' });
});

test('rejects invalid, private IPv4, and private IPv6 URLs', async () => {
  for (const url of ['not-a-url', 'http://127.0.0.1/file.mp4', 'http://10.1.2.3/file.mp4',
    'http://[::1]/file.mp4', 'http://[fd00::1]/file.mp4', 'http://[fe80::1]/file.mp4']) {
    const response = await post('/api/info', { url });
    assert.equal(response.status, 400, url);
  }
});

test('rejects DNS answers containing private addresses and handles lookup failure', async () => {
  await assert.rejects(
    helpers.resolvePublicAddresses('mixed.example.com', async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '192.168.1.20', family: 4 },
    ]),
    { code: 'UNSAFE_URL' },
  );
  await assert.rejects(
    helpers.resolvePublicAddresses('missing.example.com', async () => { throw new Error('NXDOMAIN'); }),
  );
  assert.deepEqual(
    await helpers.resolvePublicAddresses('public.example.com', async () => [{ address: '93.184.216.34', family: 4 }]),
    [{ address: '93.184.216.34', family: 4 }],
  );
});

test('blocks reserved address classes and accurately detects supported hostnames', () => {
  for (const ip of ['0.1.2.3', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.1.1',
    '172.16.0.1', '192.0.2.1', '192.168.1.1', '198.18.0.1', '203.0.113.1',
    '224.0.0.1', '255.255.255.255', '::', '::1', '::ffff:10.0.0.1',
    '64:ff9b::a00:1', 'fc00::1', 'fe80::1', 'fec0::1', 'ff02::1',
    '2001:db8::1', '::192.168.1.1']) {
    assert.equal(helpers.isPrivateIp(ip), true, ip);
  }
  assert.equal(helpers.isPrivateIp('2606:4700:4700::1111'), false);
  assert.equal(helpers.detectPlatform('https://m.youtube.com/watch?v=x').supported, true);
  assert.equal(helpers.detectPlatform('https://youtube.com.attacker.example/watch?v=x').supported, false);
});

test('unsupported public platform returns a clear API response', async () => {
  const response = await post('/api/info', { url: 'https://example.com/page' });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.note, 'This website is not supported.');
});

test('validates and follows redirects, rejecting a redirect into loopback', async () => {
  const base = `http://safe.example.com:${fixturePort}`;
  const transfer = { controller: new AbortController() };
  const response = await helpers.requestDirectResponse(base + '/redirect-safe.mp4', transfer, 0, testResolver);
  assert.equal(response.statusCode, 200);
  response.resume();
  const rejectedTransfer = { controller: new AbortController() };
  await assert.rejects(
    helpers.requestDirectResponse(base + '/redirect-private.mp4', rejectedTransfer, 0, testResolver),
    { code: 'UNSAFE_URL' },
  );
});

test('streams direct media and rejects a chunked body over the byte limit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipkeep-test-size-'));
  const id = 'direct-small';
  createJob(id, dir);
  const output = path.join(dir, 'small.mp4');
  await helpers.runDirectDownload(id, `http://safe.example.com:${fixturePort}/binary.mp4`, output, testResolver);
  assert.equal(jobs.get(id).state, 'done');
  assert.equal(fs.readFileSync(output, 'utf8'), 'small controlled media fixture');
  helpers.cleanupJob(id);

  const largeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipkeep-test-limit-'));
  const largeId = 'direct-too-large';
  createJob(largeId, largeDir);
  await helpers.runDirectDownload(
    largeId, `http://safe.example.com:${fixturePort}/chunked.mp4`,
    path.join(largeDir, 'large.mp4'), testResolver,
  );
  assert.equal(jobs.get(largeId).state, 'error');
  assert.equal(jobs.get(largeId).code, 'FILE_TOO_LARGE');
  assert.equal(fs.existsSync(path.join(largeDir, 'large.mp4')), false);
  helpers.cleanupJob(largeId);

  const missingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipkeep-test-missing-'));
  const missingId = 'direct-missing';
  createJob(missingId, missingDir);
  await helpers.runDirectDownload(
    missingId, `http://safe.example.com:${fixturePort}/missing.mp4`,
    path.join(missingDir, 'missing.mp4'), testResolver,
  );
  assert.equal(jobs.get(missingId).state, 'error');
  assert.equal(jobs.get(missingId).code, 'NOT_FOUND');
  helpers.cleanupJob(missingId);
});

test('times out stalled direct responses and completes concurrent bounded transfers', async () => {
  const stalledDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipkeep-test-timeout-'));
  const stalledId = 'direct-timeout';
  createJob(stalledId, stalledDir);
  await helpers.runDirectDownload(
    stalledId, `http://safe.example.com:${fixturePort}/stall.mp4`,
    path.join(stalledDir, 'stall.mp4'), testResolver,
  );
  assert.equal(jobs.get(stalledId).state, 'error');
  assert.equal(jobs.get(stalledId).code, 'TIMEOUT');
  assert.equal(fs.existsSync(path.join(stalledDir, 'stall.mp4')), false);
  helpers.cleanupJob(stalledId);

  const transfers = Array.from({ length: 4 }, (_, index) => {
    const id = `direct-parallel-${index}`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipkeep-test-parallel-'));
    createJob(id, dir);
    return { id, dir, promise: helpers.runDirectDownload(
      id, `http://safe.example.com:${fixturePort}/binary.mp4`,
      path.join(dir, 'parallel.mp4'), testResolver,
    ) };
  });
  await Promise.all(transfers.map(transfer => transfer.promise));
  assert.ok(transfers.every(transfer => jobs.get(transfer.id).state === 'done'));
  assert.equal(directDownloads.size, 0);
  transfers.forEach(transfer => helpers.cleanupJob(transfer.id));
});

test('cancellation and TTL expiry abort active direct requests and remove partial files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipkeep-test-cancel-'));
  const id = 'direct-cancel';
  createJob(id, dir);
  const transferPromise = helpers.runDirectDownload(
    id, `http://safe.example.com:${fixturePort}/slow.mp4`, path.join(dir, 'slow.mp4'), testResolver,
  );
  await waitFor(() => directDownloads.has(id));
  await waitFor(() => slowClosed > 0 || directDownloads.get(id).response);
  jobs.get(id).cancelled = true;
  helpers.cleanupJob(id);
  await transferPromise;
  assert.equal(directDownloads.has(id), false);
  assert.equal(fs.existsSync(path.join(dir, 'slow.mp4')), false);
  await waitFor(() => slowClosed > 0);

  const expiredDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipkeep-test-expire-'));
  const expiredId = 'direct-expired';
  createJob(expiredId, expiredDir, { createdAt: Date.now() - 31 * 60 * 1000 });
  const expiredPromise = helpers.runDirectDownload(
    expiredId, `http://safe.example.com:${fixturePort}/slow.mp4`, path.join(expiredDir, 'expired.mp4'), testResolver,
  );
  await waitFor(() => directDownloads.has(expiredId));
  helpers.expireJobs();
  await expiredPromise;
  assert.equal(jobs.has(expiredId), false);
  assert.equal(directDownloads.has(expiredId), false);
});

test('concurrent starts are refused when the configured job capacity is full', async () => {
  for (let index = 0; index < 4; index++) jobs.set(`busy-${index}`, { state: 'downloading' });
  const responses = await Promise.all(Array.from({ length: 8 }, () => post('/api/start', {
    url: `http://safe.example.com:${fixturePort}/binary.mp4`, kind: 'video',
  })));
  assert.ok(responses.every(response => response.status === 503));
  for (let index = 0; index < 4; index++) jobs.delete(`busy-${index}`);
});

test('API cancellation terminates yt-dlp and its descendant process', async () => {
  const response = await post('/api/start', {
    url: 'https://youtube.com/watch?v=controlled-test', kind: 'video',
  });
  assert.equal(response.status, 200);
  const { id } = await response.json();
  await waitFor(() => fs.existsSync(path.join(engineStateDir, 'worker.pid')));
  const workerPid = Number(fs.readFileSync(path.join(engineStateDir, 'worker.pid'), 'utf8'));
  const cancelled = await post(`/api/cancel/${id}`, {});
  assert.equal(cancelled.status, 200);
  await waitFor(() => !jobs.has(id));
  await wait(100);
  let state = '';
  try { state = fs.readFileSync(`/proc/${workerPid}/stat`, 'utf8').split(' ')[2]; } catch {}
  assert.ok(!state || state === 'Z', `yt-dlp descendant remains active (state=${state})`);
});

test('info-process timeout kills descendants and yt-dlp output size is checked after exit', async () => {
  fs.rmSync(path.join(engineStateDir, 'parent.pid'), { force: true });
  fs.rmSync(path.join(engineStateDir, 'worker.pid'), { force: true });
  await assert.rejects(helpers.runYtDlp([], 150, testEngine), { code: 'ETIMEDOUT' });
  const workerPid = Number(fs.readFileSync(path.join(engineStateDir, 'worker.pid'), 'utf8'));
  await wait(100);
  let state = '';
  try { state = fs.readFileSync(`/proc/${workerPid}/stat`, 'utf8').split(' ')[2]; } catch {}
  assert.ok(!state || state === 'Z', `timed-out yt-dlp descendant remains active (state=${state})`);

  const smallDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipkeep-test-ytdlp-size-'));
  process.env.CLIPKEEP_TEST_OUTPUT_SIZE = '512';
  createJob('yt-small', smallDir);
  const smallTemplate = path.join(smallDir, '%(title)s.%(ext)s');
  await helpers.downloadWithYtDlp(
    'yt-small', 'https://youtube.com/watch?v=fixture', 'video', null, false, 'mp3', smallTemplate, outputEngine,
  );
  assert.equal(jobs.get('yt-small').outputPath, path.join(smallDir, 'fixture.webm'));
  assert.equal(fs.readFileSync(path.join(smallDir, 'limit-argument.txt'), 'utf8'), '1024');
  helpers.cleanupJob('yt-small');

  const largeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipkeep-test-ytdlp-limit-'));
  process.env.CLIPKEEP_TEST_OUTPUT_SIZE = '2048';
  createJob('yt-large', largeDir);
  await assert.rejects(
    helpers.downloadWithYtDlp(
      'yt-large', 'https://youtube.com/watch?v=fixture', 'video', null, false, 'mp3',
      path.join(largeDir, '%(title)s.%(ext)s'), outputEngine,
    ),
    { code: 'FILE_TOO_LARGE' },
  );
  assert.equal(jobs.get('yt-large').code, 'FILE_TOO_LARGE');
  helpers.cleanupJob('yt-large');
  delete process.env.CLIPKEEP_TEST_OUTPUT_SIZE;
});

test('Docker egress policy blocks reserved destinations for both IP families', {
  skip: typeof process.getuid !== 'function' || process.getuid() !== 0,
}, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipkeep-egress-test-'));
  const firewallLog = path.join(dir, 'rules.log');
  fs.writeFileSync(path.join(dir, 'iptables'), `#!/bin/sh
printf 'ipv4 %s\\n' "$*" >> "$CLIPKEEP_FIREWALL_LOG"
case " $* " in *" -C "*) exit 1;; esac
exit 0
`);
  fs.writeFileSync(path.join(dir, 'ip6tables'), `#!/bin/sh
printf 'ipv6 %s\\n' "$*" >> "$CLIPKEEP_FIREWALL_LOG"
case " $* " in *" -C "*) exit 1;; esac
exit 0
`);
  fs.chmodSync(path.join(dir, 'iptables'), 0o755);
  fs.chmodSync(path.join(dir, 'ip6tables'), 0o755);
  const script = path.join(__dirname, 'install-docker-egress-policy.sh');
  const result = spawnSync('sh', [script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      CLIPKEEP_FIREWALL_LOG: firewallLog,
      CLIPKEEP_DOCKER_IPV4_SUBNET: '172.31.252.0/29',
      CLIPKEEP_DOCKER_IPV6_SUBNET: 'fd42:636c:6970:1::/64',
      CLIPKEEP_DOCKER_EXTRA_IPV4_CIDRS: '198.51.100.12/32',
      CLIPKEEP_DOCKER_EXTRA_IPV6_CIDRS: '2001:4860:4860::8888/128',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const rules = fs.readFileSync(firewallLog, 'utf8');
  assert.match(rules, /-d 169\.254\.0\.0\/16 -j DROP/);
  assert.match(rules, /-d 168\.63\.129\.16\/32 -j DROP/);
  assert.match(rules, /-d fc00::\/7 -j DROP/);
  assert.match(rules, /-d 64:ff9b::\/96 -j DROP/);
  assert.match(rules, /-d 198\.51\.100\.12\/32 -j DROP/);
  assert.match(rules, /-d 2001:4860:4860::8888\/128 -j DROP/);
  assert.match(rules, /-I DOCKER-USER -s 172\.31\.252\.0\/29 -j CLIPKEEP-DOCKER-EGRESS/);
  assert.match(rules, /-I DOCKER-USER -s fd42:636c:6970:1::\/64 -j CLIPKEEP-DOCKER-EGRESS/);
  assert.match(rules, /-I INPUT -s 172\.31\.252\.0\/29 -j CLIPKEEP-DOCKER-HOST/);
  assert.match(rules, /-I INPUT -s fd42:636c:6970:1::\/64 -j CLIPKEEP-DOCKER-HOST/);
  const ruleLines = rules.split('\n');
  const extraDropIndex = ruleLines.findIndex(line =>
    line.startsWith('ipv4') && line.includes('-d 198.51.100.12/32') && line.includes('CLIPKEEP-DOCKER-HOST'));
  const hostReturnIndex = ruleLines.findIndex(line =>
    line.startsWith('ipv4') && line.includes('-A CLIPKEEP-DOCKER-HOST -j RETURN'));
  assert.ok(extraDropIndex >= 0 && extraDropIndex < hostReturnIndex);

  const failedDir = path.join(dir, 'ipv6-failure');
  fs.mkdirSync(failedDir);
  fs.writeFileSync(path.join(failedDir, 'iptables'), `#!/bin/sh
printf 'ipv4 %s\\n' "$*" >> "$CLIPKEEP_FIREWALL_LOG"
case " $* " in *" -C "*) exit 1;; esac
exit 0
`);
  fs.writeFileSync(path.join(failedDir, 'ip6tables'), `#!/bin/sh
printf 'ipv6 %s\\n' "$*" >> "$CLIPKEEP_FIREWALL_LOG"
case " $* " in *" -I "*) exit 1;; esac
case " $* " in *" -C "*) exit 1;; esac
exit 0
`);
  fs.chmodSync(path.join(failedDir, 'iptables'), 0o755);
  fs.chmodSync(path.join(failedDir, 'ip6tables'), 0o755);
  const failureLog = path.join(failedDir, 'rules.log');
  const failed = spawnSync('sh', [script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${failedDir}:${process.env.PATH}`,
      CLIPKEEP_FIREWALL_LOG: failureLog,
      CLIPKEEP_DOCKER_IPV4_SUBNET: '172.31.252.0/29',
      CLIPKEEP_DOCKER_IPV6_SUBNET: 'fd42:636c:6970:1::/64',
    },
  });
  assert.notEqual(failed.status, 0);
  const failedRules = fs.readFileSync(failureLog, 'utf8');
  assert.match(failedRules, /ipv6 .* -I /);
  assert.doesNotMatch(failedRules, /ipv4 .* -A |ipv4 .* -I /);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('audio fallback does not ask yt-dlp to transcode without FFmpeg', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipkeep-test-audio-'));
  const argsFile = path.join(dir, 'args.json');
  const fakeEngine = path.join(dir, 'fake-ytdlp');
  fs.writeFileSync(fakeEngine, '#!/usr/bin/env node\nrequire("fs").writeFileSync(process.env.CLIPKEEP_TEST_ARGS, JSON.stringify(process.argv.slice(2)));\n');
  fs.chmodSync(fakeEngine, 0o755);
  process.env.CLIPKEEP_TEST_ARGS = argsFile;
  const id = 'audio-no-ffmpeg';
  createJob(id, dir);
  await helpers.downloadWithYtDlp(
    id, 'https://youtube.com/watch?v=fixture', 'audio', '140', false, 'mp3',
    path.join(dir, '%(title)s.%(ext)s'), fakeEngine,
  );
  const args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
  assert.equal(args.includes('-x'), false);
  assert.equal(args.includes('--audio-format'), false);
  assert.ok(args.includes('140'));
  assert.match(jobs.get(id).warning, /original audio format/);
  const videoId = 'video-no-ffmpeg';
  createJob(videoId, dir);
  await helpers.downloadWithYtDlp(
    videoId, 'https://youtube.com/watch?v=fixture', 'video', '137', true, 'mp3',
    path.join(dir, '%(video)s.%(ext)s'), fakeEngine,
  );
  const videoArgs = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
  const formatIndex = videoArgs.indexOf('-f');
  assert.equal(videoArgs[formatIndex + 1], 'best[acodec!=none]');
  assert.match(jobs.get(videoId).warning, /already includes audio/);
  delete process.env.CLIPKEEP_TEST_ARGS;
  helpers.cleanupJob(id);
  helpers.cleanupJob(videoId);
});

test('FFmpeg-enabled audio conversion requests the selected output format and best quality', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipkeep-test-ffmpeg-'));
  const argsFile = path.join(dir, 'args.json');
  const fakeFfmpeg = path.join(dir, 'fake-ffmpeg');
  const fakeEngine = path.join(dir, 'fake-ytdlp');
  fs.writeFileSync(fakeFfmpeg, '#!/usr/bin/env node\nprocess.exit(0);\n');
  fs.writeFileSync(fakeEngine, '#!/usr/bin/env node\nrequire("fs").writeFileSync(process.env.CLIPKEEP_TEST_ARGS, JSON.stringify(process.argv.slice(2)));\n');
  fs.chmodSync(fakeFfmpeg, 0o755);
  fs.chmodSync(fakeEngine, 0o755);
  const childCode = `
    const path = require('path');
    const { helpers, jobs } = require('./server');
    jobs.set('audio-with-ffmpeg', { cancelled: false, jobDir: process.env.CLIPKEEP_TEST_DIR });
    helpers.downloadWithYtDlp(
      'audio-with-ffmpeg', 'https://youtube.com/watch?v=fixture',
      'audio', '140', false, 'mp3', path.join(process.env.CLIPKEEP_TEST_DIR, 'out.%(ext)s'),
      process.env.YT_DLP_PATH
    ).catch(error => { console.error(error); process.exitCode = 1; });
  `;
  const result = spawnSync(process.execPath, ['-e', childCode], {
    cwd: path.resolve(__dirname, '..'),
    encoding: 'utf8',
    env: {
      ...process.env,
      YT_DLP_PATH: fakeEngine,
      FFMPEG_PATH: fakeFfmpeg,
      CLIPKEEP_TEST_ARGS: argsFile,
      CLIPKEEP_TEST_DIR: dir,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
  assert.ok(args.includes('-x'));
  assert.deepEqual(args.slice(args.indexOf('--audio-quality'), args.indexOf('--audio-quality') + 2), ['--audio-quality', '0']);
  assert.deepEqual(args.slice(args.indexOf('--audio-format'), args.indexOf('--audio-format') + 2), ['--audio-format', 'mp3']);
  assert.ok(args.includes('140'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('POSIX cancellation terminates the detached process group', { skip: process.platform === 'win32' }, async () => {
  const child = spawn(process.execPath, ['-e', `
    const { spawn } = require('child_process');
    const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    process.stdout.write(String(worker.pid) + '\\n');
    setInterval(() => {}, 1000);
  `], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk.toString(); });
  await waitFor(() => output.includes('\n'));
  const workerPid = Number(output.trim());
  helpers.killProcessTree(child);
  await new Promise(resolve => child.once('close', resolve));
  await wait(100);
  let state = '';
  try { state = fs.readFileSync(`/proc/${workerPid}/stat`, 'utf8').split(' ')[2]; } catch {}
  assert.ok(!state || state === 'Z', `worker remains active (state=${state})`);
});
