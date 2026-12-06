// A fresh, fixed public embed is the only source entry point. This module
// neither executes page scripts nor returns raw source values in diagnostics.
import { sourceConfig } from './episodes.mjs';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:160.0) Gecko/20100101 Firefox/160.0';
const MAX_BODY = 256 * 1024;
const TIMEOUT_MS = 15000;

export class NativeSourceError extends Error {
  constructor(code) { super(code); this.code = code; }
}

async function limitedText(response) {
  if (!response.body) return '';
  const reader = response.body.getReader(); const parts = []; let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BODY) throw new NativeSourceError('source_body_too_large');
      parts.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  const joined = new Uint8Array(bytes); let offset = 0;
  for (const part of parts) { joined.set(part, offset); offset += part.byteLength; }
  return new TextDecoder().decode(joined);
}

async function sourceRequest(kind, address, headers, checks) {
  const check = { kind, role: 'embed', status: null, outcome: 'network_error' };
  checks.push(check);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(address.href, { method: 'GET', headers,
      redirect: 'manual', signal: controller.signal });
    check.status = response.status;
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel(); check.outcome = 'redirect_blocked';
      throw new NativeSourceError('source_redirect_not_allowed');
    }
    if (!response.ok) {
      await response.body?.cancel();
      check.outcome = [401, 403, 429].includes(response.status) ? 'access_blocked' : 'http_error';
      throw new NativeSourceError(kind === 'embed' ? 'source_embed_http_error' : 'source_api_http_error');
    }
    const text = await limitedText(response);
    if (response.headers.get('cf-mitigated') === 'challenge'
        || /<title>\s*(?:just a moment|attention required|access denied)/i.test(text)) {
      check.outcome = 'challenge_page';
      throw new NativeSourceError('source_challenge_page');
    }
    check.outcome = 'accessible';
    return text;
  } catch (error) {
    if (error instanceof NativeSourceError) {
      if (error.code === 'source_body_too_large') check.outcome = 'body_limit';
      throw error;
    }
    check.outcome = 'network_error';
    throw new NativeSourceError(controller.signal.aborted ? 'source_timeout' : 'source_network_error');
  } finally { clearTimeout(timer); }
}

function literalApi(text, embed) {
  for (const match of text.matchAll(/\bfetch\s*\(\s*(["'])([^"'<>\r\n]+)\1\s*\)/g)) {
    try {
      if (match[2].includes('\\')) continue;
      const url = new URL(match[2], embed);
      if (url.origin === embed.origin && !url.username && !url.password && !url.hash
          && url.pathname === '/dl' && url.searchParams.getAll('op').length === 1
          && url.searchParams.get('op') === 'get_stream') return url;
    } catch { /* Unsupported page literals are ignored, never evaluated. */ }
  }
  throw new NativeSourceError('source_api_not_found');
}

function literalCookies(text) {
  const pattern = /\$\.cookie\(\s*(['"])(file_id|aff|ref_url)\1\s*,\s*("(?:[^"\\]|\\.)*"|'[^'\\\r\n]*')\s*,\s*\{\s*expires\s*:\s*10\s*\}\s*\)/g;
  const cookies = new Map();
  for (const match of text.matchAll(pattern)) {
    try {
      const value = match[3].startsWith('"') ? JSON.parse(match[3]) : match[3].slice(1, -1);
      if (typeof value === 'string' && value.length <= 4096 && !/[\r\n\x00]/.test(value)) {
        cookies.set(match[2], encodeURIComponent(value));
      }
    } catch { /* Unsupported values are not evaluated. */ }
  }
  const header = [...cookies].map(([name, value]) => name + '=' + value).join('; ');
  if (header.length > 8192) throw new NativeSourceError('source_cookie_limit');
  return header;
}

export async function resolveNativeSource(sourceChecks = [], episodeCode = 's01e01', env = {}) {
  let config;
  try { config = sourceConfig(env); }
  catch (error) {
    throw new NativeSourceError(error?.code === 'source_config_required' ? 'source_config_required' : 'source_config_invalid');
  }
  // The runtime configuration selects the embed; request values cannot be URLs.
  const selected = typeof episodeCode === 'string' && Object.hasOwn(config.episodes, episodeCode)
    ? config.episodes[episodeCode] : null;
  if (!selected) throw new NativeSourceError('episode_not_available');
  let embed;
  try { embed = new URL(selected.embedUrl); }
  catch { throw new NativeSourceError('episode_not_available'); }
  if (embed.origin !== config.embedOrigin || embed.username || embed.password || embed.search || embed.hash
      || !/^\/embed(?:-|\/)[A-Za-z0-9_./-]+$/.test(embed.pathname)) throw new NativeSourceError('episode_not_available');
  const headers = { 'User-Agent': USER_AGENT, Referer: config.sourceOrigin + '/' };
  const html = await sourceRequest('embed', embed, headers, sourceChecks);
  const address = literalApi(html, embed);
  const apiHeaders = { ...headers, 'Sec-Fetch-Site': 'same-origin' };
  const cookies = literalCookies(html);
  if (cookies) apiHeaders.Cookie = cookies;
  const text = await sourceRequest('stream_api', address, apiHeaders, sourceChecks);
  let data;
  try { data = JSON.parse(text); }
  catch { sourceChecks.at(-1).outcome = 'invalid_json'; throw new NativeSourceError('source_api_invalid_json'); }
  if (typeof data?.error === 'string' && /^unauthorized$/i.test(data.error)) {
    sourceChecks.at(-1).outcome = 'access_blocked';
    throw new NativeSourceError('source_api_unauthorized');
  }
  if (typeof data?.url !== 'string' || !data.url || data.url.length > 4096) {
    sourceChecks.at(-1).outcome = 'missing_url';
    throw new NativeSourceError('source_manifest_url_missing');
  }
  // The caller must validate this internal temporary address with masterUrl()
  // before fetching. No URL, page text or cookie value is part of sourceChecks.
  return data.url;
}
