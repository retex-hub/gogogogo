#!/usr/bin/env node
import { createHmac } from 'crypto';
import puppeteer from 'puppeteer';
import { writeFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

const sourceConfig = JSON.parse(process.env.SOURCE_CONFIG || '{}');
const SOURCE_ORIGIN = sourceConfig.sourceOrigin;
const EMBED_ORIGIN = sourceConfig.embedOrigin;
const WORKER_URL = process.env.WORKER_URL;
const SECRET = process.env.MEDIA_TOKEN_SECRET;
const TOKEN_SECONDS = 6 * 60 * 60;

const EPISODES = [
  { slug: 'sifir-bir-1-sezon-1-bolum-izle', label: 'S01E01' },
  { slug: 'sifir-bir-1-sezon-2-bolum-izle', label: 'S01E02' },
  { slug: 'sifir-bir-1-sezon-3-bolum-izle', label: 'S01E03' },
];

function signToken(url, referer, kind) {
  const now = Math.floor(Date.now() / 1000);
  const payload = { v: 1, u: new URL(url).href, r: referer, k: kind, e: now + TOKEN_SECONDS };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', SECRET).update(encoded).digest().toString('base64url');
  return encoded + '.' + sig;
}

async function resolveHLS(page, slug) {
  await page.goto(`${SOURCE_ORIGIN}/bolum/${slug}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  const embedUrl = await page.evaluate(() => {
    const f = [...document.querySelectorAll('iframe')].find(i => i.src.includes('embed'));
    return f?.src || null;
  });
  if (!embedUrl) throw new Error(`no embed iframe on ${slug}`);

  await page.goto(embedUrl, { waitUntil: 'domcontentloaded', referer: `${SOURCE_ORIGIN}/`, timeout: 30000 });
  await new Promise(r => setTimeout(r, 4000));

  const dlUrl = await page.evaluate(() => {
    const html = document.documentElement.innerHTML;
    const m = html.match(/fetch\(['"]([^'"]*\/dl\?[^'"]+)['"]\)/);
    return m?.[1] || null;
  });
  if (!dlUrl) throw new Error(`no /dl URL for ${slug}`);

  const hlsUrl = await page.evaluate(async (url) => {
    const r = await fetch(url);
    const j = await r.json();
    return j.url || null;
  }, dlUrl);
  if (!hlsUrl) throw new Error(`empty HLS response for ${slug}`);

  return hlsUrl;
}

async function main() {
  if (!WORKER_URL || !SECRET || !SOURCE_ORIGIN || !EMBED_ORIGIN) {
    console.error('Required env: WORKER_URL, MEDIA_TOKEN_SECRET, SOURCE_CONFIG');
    process.exit(1);
  }

  const outDir = join(ROOT, 'streams', 'series');
  mkdirSync(outDir, { recursive: true });

  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  });

  const page = await browser.newPage();
  await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');

  const referer = EMBED_ORIGIN + '/';
  const results = [];

  for (const ep of EPISODES) {
    try {
      console.log(`[*] ${ep.label} ...`);
      const hlsUrl = await resolveHLS(page, ep.slug);
      console.log('    manifest resolved');

      const token = signToken(hlsUrl, referer, 'manifest');
      const proxyUrl = `${WORKER_URL.replace(/\/$/, '')}/api/proxy?token=${token}`;

      const filename = `sifir-bir-${ep.label.toLowerCase()}.m3u8`;
      writeFileSync(join(outDir, filename), `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,NAME="auto"\n${proxyUrl}\n`);
      console.log(`    => ${filename}`);
      results.push({ ...ep, file: filename });
    } catch (e) {
      console.error('    FAIL: source_resolution_failed');
    }
  }

  await browser.close();

  if (results.length) {
    const index = results.map(r => `#EXTINF:-1,Sifir Bir ${r.label}\nstreams/series/${r.file}`).join('\n');
    writeFileSync(join(outDir, 'index.m3u8'), `#EXTM3U\n${index}\n`);
  }

  console.log(`\nDone: ${results.length}/${EPISODES.length}`);
  if (!results.length) process.exit(1);
}

main();
