#!/usr/bin/env node
/**
 * Build the static frontend for Vercel (or any static host).
 *
 * Copies index.html + public assets into ./dist and injects the production
 * backend URL from the CLIPKEEP_API_URL (or VERCEL_API_URL) environment
 * variable into window.CLIPKEEP_API. If no variable is set the frontend falls
 * back to same-origin requests (correct for full-stack deployments and local).
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const API_URL = (process.env.CLIPKEEP_API_URL || process.env.VERCEL_API_URL || '')
  .trim().replace(/\/+$/, '');

if (process.env.VERCEL === '1') {
  let apiUrl;
  try {
    apiUrl = new URL(API_URL);
  } catch {}
  if (!apiUrl || apiUrl.protocol !== 'https:' || apiUrl.username || apiUrl.password) {
    console.error('[build-frontend] Set CLIPKEEP_API_URL to the HTTPS URL of the deployed backend before building on Vercel.');
    process.exit(1);
  }
}

fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(DIST, { recursive: true });

let html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const anchor = "window.CLIPKEEP_API = window.CLIPKEEP_API || '';";
if (!html.includes(anchor)) {
  console.error('[build-frontend] Could not find the CLIPKEEP_API anchor in index.html');
  process.exit(1);
}
html = html.replace(anchor, `window.CLIPKEEP_API = ${JSON.stringify(API_URL)};`);
fs.writeFileSync(path.join(DIST, 'index.html'), html, 'utf8');

// Static assets. The repo stores the manifest under public/ and the service
// worker under public/public/ (legacy layout); flatten them for the static host.
const manifest = path.join(ROOT, 'public', 'manifest.webmanifest');
if (fs.existsSync(manifest)) fs.copyFileSync(manifest, path.join(DIST, 'manifest.webmanifest'));
const sw = path.join(ROOT, 'public', 'public', 'sw.js');
if (fs.existsSync(sw)) fs.copyFileSync(sw, path.join(DIST, 'sw.js'));

console.log(`[build-frontend] dist/ ready. API base: ${API_URL || '(same-origin)'}`);
