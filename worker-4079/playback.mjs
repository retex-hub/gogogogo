import { NativeSourceError, resolveNativeSource } from './native-source.mjs';
import { sourceConfig } from './episodes.mjs';
import { PlaybackTicketError, requirePlaybackSecret, sealPlaybackTicket, openPlaybackTicket } from './playback-ticket.mjs';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:160.0) Gecko/20100101 Firefox/160.0';
const MAX_MANIFEST = 256 * 1024;
const MAX_URL = 4096;
const CORS = {
  'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range',
  'Access-Control-Expose-Headers': 'Content-Type, Content-Length, Content-Range, Accept-Ranges',
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
};

class PlaybackError extends Error {
  constructor(code, status = 502) { super(code); this.code = code; this.status = status; }
}

function runtimeConfig(env) {
  try {
    const config = sourceConfig(env);
    if (!config || typeof config.embedOrigin !== 'string' || !Array.isArray(config.cdnHosts)
        || !config.episodes || typeof config.episodes !== 'object') throw new Error();
    return config;
  } catch { throw new PlaybackError('source_not_configured', 503); }
}

function episodeFor(code, config) {
  if (typeof code !== 'string' || !Object.hasOwn(config.episodes, code)) throw new PlaybackError('episode_not_supported', 400);
  return config.episodes[code];
}

function allowedUrl(value, code, config, base) {
  const episode = episodeFor(code, config);
  const raw = value instanceof URL ? value.href : value;
  if (typeof raw !== 'string' || !raw || raw.length > MAX_URL || /[\x00-\x20\x7f]/.test(raw)) {
    throw new PlaybackError('media_url_not_allowed', 400);
  }
  const rawPath = raw.split(/[?#]/, 1)[0];
  if (/[\\%]/.test(rawPath) || /(?:^|\/)\.{1,2}(?:\/|$)/.test(rawPath)) throw new PlaybackError('media_url_not_allowed', 400);
  let url;
  try { url = new URL(raw, base); } catch { throw new PlaybackError('media_url_not_allowed', 400); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash
      || !config.cdnHosts.includes(url.hostname) || !url.pathname.startsWith(episode.contentDirectory)
      || !/^[A-Za-z0-9_./-]+$/.test(url.pathname) || !/\.(?:m3u8|ts|m4s|mp4|aac)$/i.test(url.pathname)) {
    throw new PlaybackError('media_url_not_allowed', 400);
  }
  return url;
}

function rangeHeader(request) {
  const value = request.headers.get('Range');
  if (value === null) return null;
  const match = value.length <= 64 && /^bytes=(\d{0,20})-(\d{0,20})$/.exec(value);
  if (!match || (!match[1] && !match[2]) || (match[1] && match[2] && BigInt(match[1]) > BigInt(match[2]))
      || (!match[1] && BigInt(match[2]) === 0n)) throw new PlaybackError('range_invalid', 400);
  return value;
}

async function upstream(value, code, request, config, { range = null, method = 'GET' } = {}) {
  let url = allowedUrl(value, code, config);
  const controller = new AbortController();
  const abort = () => controller.abort();
  request.signal.addEventListener('abort', abort, { once: true });
  if (request.signal.aborted) abort();
  const timer = setTimeout(abort, 15000);
  const close = () => { clearTimeout(timer); request.signal.removeEventListener('abort', abort); };
  const headers = { 'User-Agent': UA, Referer: config.embedOrigin + '/', Origin: config.embedOrigin, 'Accept-Encoding': 'identity' };
  if (range) headers.Range = range;
  try {
    for (let hop = 0; hop <= 3; hop++) {
      const response = await fetch(url.href, { method, headers, redirect: 'manual', signal: controller.signal });
      if (![301, 302, 303, 307, 308].includes(response.status)) return { response, url, close };
      const location = response.headers.get('Location');
      await response.body?.cancel();
      if (!location || hop === 3) throw new PlaybackError('media_redirect_failed');
      url = allowedUrl(location, code, config, url);
    }
  } catch (error) {
    close();
    if (error instanceof PlaybackError) throw error;
    throw new PlaybackError(controller.signal.aborted ? 'media_timeout' : 'media_request_failed');
  }
}

async function manifestText(response) {
  if (!response.body) throw new PlaybackError('manifest_empty');
  const reader = response.body.getReader(); const parts = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_MANIFEST) throw new PlaybackError('manifest_too_large');
      parts.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
  const text = new TextDecoder().decode(bytes);
  if (!/^\uFEFF?\s*#EXTM3U(?:\s|$)/.test(text)) throw new PlaybackError('response_is_not_hls');
  return text;
}

async function rewriteManifest(text, finalUrl, code, origin, config, env) {
  let count = 0;
  const expires = Math.floor(Date.now() / 1000) + 7200;
  const tickets = new Map();
  const reference = async value => {
    if (++count > 12000) throw new PlaybackError('manifest_reference_limit');
    const url = allowedUrl(value, code, config, finalUrl);
    if (!tickets.has(url.href)) tickets.set(url.href, sealPlaybackTicket({ v: 1, k: 'media', c: code, u: url.href, e: expires }, env));
    return origin + '/media?bolum=' + encodeURIComponent(code) + '&u=' + await tickets.get(url.href);
  };
  const lines = [];
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) { lines.push(line); continue; }
    if (!trimmed.startsWith('#')) { lines.push(await reference(trimmed)); continue; }
    if (/^#EXT-X-(?:SESSION-)?KEY:/i.test(trimmed)
        && !/^#EXT-X-(?:SESSION-)?KEY:\s*METHOD=NONE(?:\s*(?:,|$))/i.test(trimmed)) {
      throw new PlaybackError('encrypted_stream_not_supported');
    }
    const uriCount = [...line.matchAll(/\bURI\s*=/gi)].length;
    let replaced = 0, last = 0, output = '';
    for (const match of line.matchAll(/\bURI\s*=\s*(["'])(.*?)\1/gi)) {
      replaced++; output += line.slice(last, match.index) + 'URI=' + match[1] + await reference(match[2]) + match[1];
      last = match.index + match[0].length;
    }
    output += line.slice(last);
    if (uriCount !== replaced) throw new PlaybackError('manifest_uri_invalid');
    lines.push(output);
  }
  return lines.join('\n');
}

function errorResponse(error, head = false) {
  const known = error instanceof PlaybackError || error instanceof PlaybackTicketError;
  if (known && [400, 404, 405].includes(error.status)) return new Response(null, { status: 404, headers: CORS });
  const source = error instanceof NativeSourceError && /^[a-z][a-z0-9_]{0,63}$/.test(error.code);
  return new Response(head ? null : JSON.stringify({ ok: false, error: known || source ? error.code : 'playback_request_failed' }), {
    status: known ? error.status : 502, headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function methods(request) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 404, headers: CORS });
  return null;
}

async function playlistResponse(remote, request, code, config, env) {
  try {
    if (remote.response.status !== 200) {
      await remote.response.body?.cancel();
      throw new PlaybackError('manifest_http_error');
    }
    const body = await rewriteManifest(await manifestText(remote.response), remote.url, code, new URL(request.url).origin, config, env);
    return new Response(request.method === 'HEAD' ? null : body, {
      headers: { ...CORS, 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8' },
    });
  } finally { remote.close(); }
}

export async function serveEpisodePlaylist(request, env, episodeCode = 's01e01') {
  const methodResponse = methods(request);
  if (methodResponse) return methodResponse;
  try {
    requirePlaybackSecret(env);
    const config = runtimeConfig(env);
    const episode = episodeFor(episodeCode, config);
    const address = allowedUrl(await resolveNativeSource([], episodeCode, env), episodeCode, config);
    if (address.pathname !== episode.contentDirectory + 'master.m3u8') throw new PlaybackError('master_not_allowed');
    return await playlistResponse(await upstream(address, episodeCode, request, config), request, episodeCode, config, env);
  } catch (error) { return errorResponse(error, request.method === 'HEAD'); }
}

export async function createPlayerManifestUrl(request, env, episodeCode = 's01e01') {
  requirePlaybackSecret(env);
  const config = runtimeConfig(env);
  const episode = episodeFor(episodeCode, config);
  const address = allowedUrl(await resolveNativeSource([], episodeCode, env), episodeCode, config);
  if (address.pathname !== episode.contentDirectory + 'master.m3u8') throw new PlaybackError('master_not_allowed');
  const token = await sealPlaybackTicket({ v: 1, k: 'entry', c: episodeCode, u: address.href,
    e: Math.floor(Date.now() / 1000) + 180 }, env);
  return new URL('/watch.m3u8?t=' + token, request.url).href;
}

export async function serveResolvedPlaylist(request, env) {
  const methodResponse = request.method === 'OPTIONS' ? null : methods(request);
  if (methodResponse) return methodResponse;
  try {
    const params = new URL(request.url).searchParams;
    if ([...params.keys()].length !== 1 || params.getAll('t').length !== 1) throw new PlaybackError('playback_ticket_invalid', 400);
    const config = runtimeConfig(env);
    const ticket = await openPlaybackTicket(params.get('t'), env);
    if (ticket.k !== 'entry') throw new PlaybackError('playback_ticket_invalid', 400);
    const episode = episodeFor(ticket.c, config), address = allowedUrl(ticket.u, ticket.c, config);
    if (address.pathname !== episode.contentDirectory + 'master.m3u8') throw new PlaybackError('master_not_allowed', 400);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    return await playlistResponse(await upstream(address, ticket.c, request, config), request, ticket.c, config, env);
  } catch (error) { return errorResponse(error, request.method === 'HEAD'); }
}

function streamedBody(body, close) {
  if (!body) { close(); return null; }
  const reader = body.getReader();
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) { close(); reader.releaseLock(); controller.close(); }
        else controller.enqueue(value);
      } catch { close(); controller.error(new Error('media_stream_failed')); }
    },
    async cancel(reason) { try { await reader.cancel(reason); } finally { close(); reader.releaseLock(); } },
  });
}

export async function serveEpisodeMedia(request, env) {
  const methodResponse = request.method === 'OPTIONS' ? null : methods(request);
  if (methodResponse) return methodResponse;
  try {
    const config = runtimeConfig(env);
    const params = new URL(request.url).searchParams;
    if ([...params.keys()].some(key => !['bolum', 'u'].includes(key))
        || params.getAll('bolum').length !== 1 || params.getAll('u').length !== 1) throw new PlaybackError('media_query_invalid', 400);
    const code = params.get('bolum');
    const ticket = await openPlaybackTicket(params.get('u'), env);
    if (ticket.k !== 'media' || ticket.c !== code) throw new PlaybackError('media_reference_invalid', 400);
    const address = allowedUrl(ticket.u, code, config);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const isPlaylist = /\.m3u8$/i.test(address.pathname);
    const range = rangeHeader(request);
    if (isPlaylist && range) throw new PlaybackError('playlist_range_not_supported', 400);
    const remote = await upstream(address, code, request, config, {
      range, method: request.method === 'HEAD' && !isPlaylist ? 'HEAD' : 'GET',
    });
    if (isPlaylist || /\.m3u8$/i.test(remote.url.pathname)) return await playlistResponse(remote, request, code, config, env);
    if (![200, 206].includes(remote.response.status)) {
      await remote.response.body?.cancel(); remote.close(); throw new PlaybackError('media_http_error');
    }
    const type = (remote.response.headers.get('Content-Type') || '').split(';', 1)[0].trim().toLowerCase();
    const allowedTypes = new Set(['video/mp2t', 'video/mp4', 'video/iso.segment', 'audio/iso.segment', 'audio/aac', 'audio/mp4', 'audio/mpeg', 'application/octet-stream', 'binary/octet-stream', 'application/mp4']);
    if (type && !allowedTypes.has(type)) {
      await remote.response.body?.cancel(); remote.close(); throw new PlaybackError('media_content_type_invalid');
    }
    const headers = new Headers({ ...CORS, 'Content-Type': type || (/\.ts$/i.test(remote.url.pathname) ? 'video/mp2t' : 'application/octet-stream') });
    const contentRange = remote.response.headers.get('Content-Range');
    if (contentRange && /^bytes \d+-\d+\/(?:\d+|\*)$/.test(contentRange)) headers.set('Content-Range', contentRange);
    if (remote.response.headers.get('Accept-Ranges') === 'bytes') headers.set('Accept-Ranges', 'bytes');
    if (request.method === 'HEAD') {
      await remote.response.body?.cancel(); remote.close();
      return new Response(null, { status: remote.response.status, headers });
    }
    return new Response(streamedBody(remote.response.body, remote.close), { status: remote.response.status, headers });
  } catch (error) { return errorResponse(error, request.method === 'HEAD'); }
}
