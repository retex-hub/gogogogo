#!/usr/bin/env node
// Quick sanity check: signs a test token and decodes it back.
// Run: MEDIA_TOKEN_SECRET=your-secret-here node test-signing.mjs
import { createHmac } from 'crypto';

const SECRET = process.env.MEDIA_TOKEN_SECRET || 'test-secret-at-least-32-chars-long!!';
const TOKEN_SECONDS = 6 * 60 * 60;

function signToken(url, referer, kind) {
  const now = Math.floor(Date.now() / 1000);
  const payload = { v: 1, u: new URL(url).href, r: referer, k: kind, e: now + TOKEN_SECONDS };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', SECRET).update(encoded).digest().toString('base64url');
  return encoded + '.' + sig;
}

function verify(token) {
  const [encoded, sig] = token.split('.');
  const expected = createHmac('sha256', SECRET).update(encoded).digest().toString('base64url');
  const payload = JSON.parse(Buffer.from(encoded, 'base64url'));
  return { valid: sig === expected, payload, keys: Object.keys(payload).sort().join(',') };
}

const testUrl = 'https://cdn.example.invalid/hls2/02/00003/test/master.m3u8?t=abc&s=123&e=3600';
const token = signToken(testUrl, 'https://embed.example.invalid/', 'manifest');
const result = verify(token);

console.log('Token length:', token.length);
console.log('Parts:', token.split('.').length === 2 ? 'OK (2)' : 'FAIL');
console.log('HMAC valid:', result.valid);
console.log('Keys:', result.keys, result.keys === 'e,k,r,u,v' ? 'OK' : 'FAIL');
console.log('Payload:', JSON.stringify(result.payload, null, 2));
console.log('\nSample proxy URL:');
console.log(`https://YOUR-WORKER.workers.dev/api/proxy?token=${token.slice(0, 60)}...`);
