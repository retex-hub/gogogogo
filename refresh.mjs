#!/usr/bin/env node
import { createHmac } from 'crypto';
import puppeteer from 'puppeteer';
import { writeFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { isIP } from 'node:net';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

const WORKER_URL = process.env.WORKER_URL;
const SECRET = process.env.MEDIA_TOKEN_SECRET;
const TOKEN_SECONDS = 6 * 60 * 60;

function configuredEpisodes(data) {
  let entries = data.legacyEpisodes;
  const override = process.env.LEGACY_EPISODES;
  if (override) {
    if (override.length > 32768) throw new Error('legacy_episodes_invalid');
    try { entries = JSON.parse(override); }
    catch { throw new Error('legacy_episodes_invalid'); }
  }
  if (entries === undefined || (Array.isArray(entries) && !entries.length)) throw new Error('legacy_episodes_required');
  if (!Array.isArray(entries) || entries.length > 100) throw new Error('legacy_episodes_invalid');
  const codes = new Set();
  return entries.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)
        || typeof item.code !== 'string' || !/^s\d{2}e\d{2}$/.test(item.code)
        || Number(item.code.slice(1, 3)) < 1 || Number(item.code.slice(4, 6)) < 1
        || typeof item.slug !== 'string' || item.slug.length > 200
        || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.slug) || codes.has(item.code)) {
      throw new Error('legacy_episodes_invalid');
    }
    codes.add(item.code);
    return { code: item.code, label: item.code.toUpperCase(), slug: item.slug };
  });
}

function configuredOrigin(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash
        || url.pathname !== '/' || isIP(host.replace(/^\[|\]$/g, '')) || host === 'localhost'
        || /\.(?:localhost|local|internal|lan)$/.test(host)) throw new Error();
    return url.origin;
  } catch { throw new Error('source_config_invalid'); }
}

function readConfiguration() {
  const value = process.env.SOURCE_CONFIG;
  if (!value) throw new Error('source_config_required');
  if (value.length > 32768) throw new Error('source_config_invalid');
  let data;
  try { data = JSON.parse(value); }
  catch { throw new Error('source_config_invalid'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('source_config_invalid');
  return { sourceOrigin: configuredOrigin(data.sourceOrigin), embedOrigin: configuredOrigin(data.embedOrigin),
    episodes: configuredEpisodes(data) };
}

function signToken(url, referer, kind) {
  const now = Math.floor(Date.now() / 1000);
  const payload = { v: 1, u: new URL(url).href, r: referer, k: kind, e: now + TOKEN_SECONDS };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', SECRET).update(encoded).digest().toString('base64url');
  return encoded + '.' + sig;
}

async function resolveHLS(page, slug, sourceOrigin) {
  await page.goto(`${sourceOrigin}/bolum/${slug}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  const embedUrl = await page.evaluate(() => {
    const f = [...document.querySelectorAll('iframe')].find(i => i.src.includes('embed'));
    return f?.src || null;
  });
  if (!embedUrl) throw new Error('no_embed_iframe');

  await page.goto(embedUrl, { waitUntil: 'domcontentloaded', referer: `${sourceOrigin}/`, timeout: 30000 });
  await new Promise(r => setTimeout(r, 4000));

  const dlUrl = await page.evaluate(() => {
    const html = document.documentElement.innerHTML;
    const m = html.match(/fetch\(['"]([^'"]*\/dl\?[^'"]+)['"]\)/);
    return m?.[1] || null;
  });
  if (!dlUrl) throw new Error('stream_api_missing');

  const hlsUrl = await page.evaluate(async (url) => {
    const r = await fetch(url);
    const j = await r.json();
    return j.url || null;
  }, dlUrl);
  if (!hlsUrl) throw new Error('stream_api_empty');

  return hlsUrl;
}

async function main() {
  if (!WORKER_URL || !SECRET) {
    console.error('Required env: WORKER_URL, MEDIA_TOKEN_SECRET, SOURCE_CONFIG');
    process.exitCode = 1;
    return;
  }
  let configuration;
  try { configuration = readConfiguration(); }
  catch (error) {
    const reason = ['source_config_required', 'source_config_invalid', 'legacy_episodes_required', 'legacy_episodes_invalid']
      .includes(error.message) ? error.message : 'source_config_invalid';
    console.error('Configuration error: ' + reason);
    if (reason === 'legacy_episodes_required') console.error('Configure SOURCE_CONFIG.legacyEpisodes or LEGACY_EPISODES with entries { code, slug }.');
    process.exitCode = 1;
    return;
  }
  const { sourceOrigin, embedOrigin, episodes } = configuration;

  const outDir = join(ROOT, 'streams', 'series');
  mkdirSync(outDir, { recursive: true });

  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  });

  const page = await browser.newPage();
  await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');

  const referer = embedOrigin + '/';
  const results = [];

  for (const ep of episodes) {
    try {
      console.log(`[*] ${ep.label} ...`);
      const hlsUrl = await resolveHLS(page, ep.slug, sourceOrigin);
      console.log('    manifest resolved');

      const token = signToken(hlsUrl, referer, 'manifest');
      const proxyUrl = `${WORKER_URL.replace(/\/$/, '')}/api/proxy?token=${token}`;

      const filename = `${ep.code}.m3u8`;
      writeFileSync(join(outDir, filename), `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,NAME="auto"\n${proxyUrl}\n`);
      console.log(`    => ${filename}`);
      results.push({ ...ep, file: filename });
    } catch (e) {
      console.error('    FAIL: source_resolution_failed');
    }
  }

  await browser.close();

  if (results.length) {
    const index = results.map(r => `#EXTINF:-1,${r.label}\nstreams/series/${r.file}`).join('\n');
    writeFileSync(join(outDir, 'index.m3u8'), `#EXTM3U\n${index}\n`);
  }

  console.log(`\nDone: ${results.length}/${episodes.length}`);
  if (!results.length) process.exit(1);
}

main();
