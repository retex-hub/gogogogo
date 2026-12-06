// HTTPS probe with either browser navigation or the observed native HTTP
// profile. Referer comes from a fetched or previously observed source page;
// cookies/API parameters are obtained fresh from the embed in this run.
// No borrowed sessions, generated signatures or challenge automation.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isIP } from 'node:net';
import { responseMetadata, bodySignals, readErrorSample, stageLogLines, safeStage } from './diagnostics.mjs';
import { parseProviderConfig } from './provider-config.mjs';

const base = path.dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(await fs.readFile(path.join(base, 'config.json'), 'utf8'));
let configured = true;
try {
  if (process.env.SOURCE_CONFIG) {
    const provider = parseProviderConfig(process.env.SOURCE_CONFIG);
    const episode = config.episode || 's01e01';
    if (!Object.hasOwn(provider.episodes, episode)) throw new Error('episode_not_available');
    Object.assign(config, { embedUrl: provider.episodes[episode].embedUrl,
      pageUrl: provider.sourceOrigin + '/', preferredEmbedHost: new URL(provider.embedOrigin).hostname });
  } else {
    // Direct configuration is limited to offline .invalid fixtures; deployments
    // obtain all real origins and episode mappings from runtime configuration.
    const values = [config.pageUrl, config.embedUrl].filter(value => value !== undefined);
    if (!values.length || values.some(value => !new URL(value).hostname.endsWith('.example.invalid'))
        || (config.preferredEmbedHost && !config.preferredEmbedHost.endsWith('.example.invalid'))) throw new Error('source_config_required');
  }
} catch { configured = false; }
const nativeProfile = config.requestProfile === 'native';
const entryMode = config.entryMode || 'page';
const NATIVE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:160.0) Gecko/20100101 Firefox/160.0';
const report = { timestamp: new Date().toISOString(),
  environment: process.env.GITHUB_ACTIONS === 'true' ? 'github-actions' : 'local-node', stages: [],
  requestProfile: nativeProfile ? 'native' : 'browser-navigation',
  entryMode, catalogDiscoverySkipped: entryMode === 'embed',
  policy: { normalHttpsOnly: true, cookies: 'fresh-page-same-origin-only', cookiePersistence: false,
    navigationReferer: config.sendNavigationReferer === true, arbitraryReferer: false,
    navigationSource: entryMode === 'embed' ? 'previously-observed-source-page' : 'fetched-source-page',
    apiRefererPolicy: nativeProfile ? 'source-page-origin' : 'embed-navigation',
    challengeAutomation: false, mediaSegmentsDownloaded: false, tokensPublished: false } };

function checkedUrl(value, context) {
  const url = new URL(value, context);
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || isIP(host.replace(/^\[|\]$/g, ''))
      || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new Error('unsupported_url');
  }
  return url;
}

function publicUrl(value) {
  const url = new URL(value);
  url.search = ''; url.hash = ''; url.username = ''; url.password = '';
  url.pathname = url.pathname.split('/').map(part => part.length > 80 ? '[redacted]' : part).join('/');
  return url.href;
}

function navigationReferer(source, target) {
  const ref = checkedUrl(source);
  ref.hash = '';
  // Match a browser's strict-origin-when-cross-origin navigation policy.
  return ref.origin === checkedUrl(target).origin ? ref.href : ref.origin + '/';
}

async function textLimited(response) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = []; let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > config.maxBytes) throw new Error('body_limit');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  return Buffer.concat(chunks).toString('utf8');
}

async function inspect(kind, value, navigationSource = null, pageCookies = []) {
  const started = performance.now();
  let url = checkedUrl(value);
  const requestOrigin = url.origin;
  const role = kind === 'page' ? 'source' : kind === 'manifest' ? 'cdn' : 'embed';
  const stage = { kind, role, host: url.hostname, requestedUrl: publicUrl(url), redirects: [], hops: [], signals: [] };
  const headers = {};
  if (nativeProfile) headers['User-Agent'] = NATIVE_UA;
  if (navigationSource) {
    const origin = checkedUrl(navigationSource).origin;
    stage.refererOrigin = origin;
  }
  report.stages.push(stage);
  try {
    // One budget covers redirects and the response body, not just headers.
    const signal = AbortSignal.timeout(config.timeoutMs);
    for (let count = 0; count <= config.maxRedirects; count++) {
      if (navigationSource) headers.Referer = navigationReferer(navigationSource, url);
      delete headers['Sec-Fetch-Site'];
      if (nativeProfile && kind === 'stream_api' && url.origin === requestOrigin) {
        headers['Sec-Fetch-Site'] = 'same-origin';
      }
      delete headers.Cookie;
      delete stage.cookieNames;
      // JavaScript cookies from this exact page navigation, scoped as in a browser.
      if (kind === 'stream_api') {
        const applicable = pageCookies.filter(cookie =>
          cookie.origin === url.origin && (url.pathname === cookie.path
            || url.pathname.startsWith(cookie.path.endsWith('/') ? cookie.path : cookie.path + '/')));
        if (applicable.length) {
          headers.Cookie = applicable.map(cookie => cookie.name + '=' + encodeURIComponent(cookie.value)).join('; ');
          stage.cookieNames = applicable.map(cookie => cookie.name);
        }
      }
      stage.requestHeaderNames = Object.keys(headers);
      const hopStarted = performance.now();
      const hop = { host: url.hostname, role: url.origin === requestOrigin ? role : 'edge' };
      stage.hops.push(hop);
      const response = await fetch(url, { redirect: 'manual', signal, headers });
      hop.headersMs = Math.round(performance.now() - hopStarted);
      hop.status = response.status;
      hop.diagnostics = responseMetadata(response.headers);
      stage.headersMs = hop.headersMs;
      stage.diagnostics = hop.diagnostics;
      stage.signals = bodySignals('', stage.diagnostics);
      stage.status = response.status;
      stage.finalUrl = publicUrl(url);
      stage.contentType = response.headers.get('content-type') || '';
      stage.server = response.headers.get('server') || '';
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        await response.body?.cancel();
        if (!location) throw new Error('redirect_without_location');
        url = checkedUrl(location, url);
        hop.redirectHost = url.hostname;
        hop.redirectRole = url.origin === requestOrigin ? role : 'edge';
        stage.redirects.push({ status: response.status, to: publicUrl(url) });
        if (count === config.maxRedirects) throw new Error('redirect_limit');
        continue;
      }
      if (!response.ok) {
        stage.outcome = [401, 403, 429].includes(response.status) ? 'access_blocked' : 'http_error';
        // Read only a bounded text sample to identify known block-page markers.
        // Neither the sample nor arbitrary response text reaches logs/artifacts.
        if (/text\/|html|javascript|json/i.test(stage.contentType)) {
          try {
            const sample = await readErrorSample(response);
            stage.sampledBodyBytes = sample.sampledBodyBytes;
            stage.sampleTruncated = sample.sampleTruncated;
            stage.signals = bodySignals(sample.text, stage.diagnostics);
          } catch (error) {
            stage.error = ['TimeoutError', 'AbortError'].includes(error.name) ? 'timeout' : 'request_failed';
          }
        } else await response.body?.cancel();
        return { stage, url, text: '' };
      }
      if (kind !== 'manifest' && !/text\/|html|javascript|json|mpegurl/i.test(stage.contentType)) {
        await response.body?.cancel();
        stage.outcome = 'unexpected_content_type';
        return { stage, url, text: '' };
      }
      const text = await textLimited(response);
      stage.signals = bodySignals(text, stage.diagnostics);
      const challenge = response.headers.get('cf-mitigated') === 'challenge'
        || /<title>\s*(?:just a moment|attention required|access denied)/i.test(text);
      const refererGate = kind === 'embed' && /(?:referer|referrer)\s+(?:gerekir|required)|invalid\s+(?:referer|referrer)/i.test(text);
      stage.outcome = challenge ? 'challenge_page' : refererGate ? 'referer_required' : 'accessible';
      stage.bodyBytes = Buffer.byteLength(text);
      if (refererGate) stage.message = 'Embed returned an access message requiring a Referer, despite HTTP 200.';
      stage.isHls = /^\uFEFF?\s*#EXTM3U(?:\s|$)/.test(text);
      return { stage, url, text: challenge || refererGate ? '' : text };
    }
  } catch (error) {
    stage.outcome = 'network_error';
    stage.error = ['body_limit', 'unsupported_url', 'redirect_without_location', 'redirect_limit'].includes(error.message)
      ? error.message : (['TimeoutError', 'AbortError'].includes(error.name) ? 'timeout' : 'request_failed');
    // Keep certificate/DNS failure codes, but never raw exception text or URLs.
    if (typeof error.cause?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(error.cause.code)) stage.networkCode = error.cause.code;
    return { stage, url, text: '' };
  } finally {
    stage.durationMs = Math.round(performance.now() - started);
  }
}

function iframeUrls(text, context) {
  const matches = [...text.matchAll(/<iframe\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi)];
  const result = [];
  for (const match of matches) {
    try {
      const url = checkedUrl((match[1] || match[2] || match[3]).replaceAll('&amp;', '&'), context);
      if (!result.some(existing => existing.href === url.href)) result.push(url);
    } catch { /* Ignore inline, non-HTTPS and local frames. */ }
  }
  return result.sort((a, b) => Number(b.hostname === config.preferredEmbedHost) - Number(a.hostname === config.preferredEmbedHost));
}

function streamApi(text, context) {
  // Inspect literal fetch URLs only. Never execute the site's JavaScript.
  for (const match of text.matchAll(/\bfetch\s*\(\s*(["'])([^"'<>\r\n]+)\1\s*\)/g)) {
    try {
      const url = checkedUrl(match[2], context);
      if (url.origin === context.origin && url.pathname === '/dl'
          && url.searchParams.get('op') === 'get_stream') return url;
    } catch { /* Ignore unsupported routes. */ }
  }
  return null;
}

function literalNavigationCookies(text, pageUrl) {
  // The fetched page itself sets these three public navigation cookies.
  // Match its literal calls only; do not run JavaScript or invent credentials.
  const pattern = /\$\.cookie\(\s*(['"])(file_id|aff|ref_url)\1\s*,\s*("(?:[^"\\]|\\.)*"|'[^'\\\r\n]*')\s*,\s*\{\s*expires\s*:\s*10\s*\}\s*\)/g;
  const directory = pageUrl.pathname.slice(0, pageUrl.pathname.lastIndexOf('/')) || '/';
  const cookies = new Map();
  for (const match of text.matchAll(pattern)) {
    try {
      const value = match[3].startsWith('"') ? JSON.parse(match[3]) : match[3].slice(1, -1);
      if (typeof value === 'string' && value.length <= 4096 && !/[\r\n\x00]/.test(value)) {
        cookies.set(match[2], { name: match[2], value, path: directory, origin: pageUrl.origin });
      }
    } catch { /* Unsupported literals are not evaluated. */ }
  }
  return [...cookies.values()];
}

async function resolveStream(embed, sourcePage) {
  const apiUrl = streamApi(embed.text, embed.url);
  if (!apiUrl) return 'embed_accessible_manifest_not_resolved';
  report.mediaRequest = { method: 'GET', role: 'embed', path: apiUrl.pathname,
    operation: 'get_stream', queryKeys: [...apiUrl.searchParams.keys()], responseField: 'url', playerField: 'Playerjs.file' };
  const cookies = literalNavigationCookies(embed.text, embed.url);
  const apiSource = nativeProfile ? sourcePage : embed.url;
  const api = await inspect('stream_api', apiUrl, apiSource, cookies);
  if (api.stage.outcome !== 'accessible') return api.stage.outcome;
  let data;
  try { data = JSON.parse(api.text); }
  catch { return 'stream_api_invalid_json'; }
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    api.stage.responseKeys = Object.keys(data).filter(key => /^[A-Za-z0-9_-]{1,40}$/.test(key)).slice(0,20);
    // Only retain short error labels, never the URL or arbitrary JSON values.
    for (const key of ['error', 'message', 'msg', 'status']) {
      const value = data[key];
      if (typeof value === 'string' && /^[A-Za-z0-9 .,!:;_()\/-]{1,160}$/.test(value)
          && !/https?:|token|cookie|bearer/i.test(value)) {
        api.stage[key === 'status' ? 'apiStatus' : 'apiMessage'] = value;
      }
    }
  }
  if (typeof data?.error === 'string' && /^unauthorized$/i.test(data.error)) {
    api.stage.outcome = 'access_blocked';
    api.stage.accessReason = 'api_unauthorized';
    return 'stream_api_unauthorized';
  }
  if (!data || typeof data.url !== 'string' || !data.url) return 'stream_api_missing_url';
  let address;
  try { address = checkedUrl(data.url, embed.url); }
  catch { return 'stream_api_unsupported_url'; }
  const manifest = await inspect('manifest', address, embed.url);
  if (manifest.stage.outcome !== 'accessible') return manifest.stage.outcome;
  if (!manifest.stage.isHls) return 'response_is_not_hls';
  manifest.stage.variantCount = (manifest.text.match(/^#EXT-X-STREAM-INF:/gm) || []).length;
  manifest.stage.segmentReferences = (manifest.text.match(/^#EXTINF:/gm) || []).length;
  // Keep the temporary playback URL locally, under the ignored results folder.
  // Do not commit it, rewrite it, fetch keys or download video segments.
  const local = path.join(base, 'results');
  await fs.mkdir(local, { recursive: true });
  await fs.writeFile(path.join(local, 'stream-url-private.txt'), address.href + '\n');
  report.privateUrlFile = 'results/stream-url-private.txt';
  return 'manifest_accessible';
}

let result = 'unresolved';
// A failed refresh must not leave an old URL looking like the current result.
await fs.rm(path.join(base, 'results/stream-url-private.txt'), { force: true });
try {
  if (!configured) throw new Error('source_config_invalid');
  if (!['page', 'embed'].includes(entryMode)) throw new Error('unsupported_entry_mode');
  if (entryMode === 'embed') {
    // Match the native resolver's caller-supplied public embed entry point.
    // Do not treat a temporary playback URL or an arbitrary host as an embed.
    const address = checkedUrl(config.embedUrl);
    const sourcePage = checkedUrl(config.pageUrl);
    if (address.hostname !== config.preferredEmbedHost || address.search || address.hash
        || !/^\/embed(?:-|\/)[A-Za-z0-9_./-]+$/.test(address.pathname)) throw new Error('invalid_embed_entry');
    const embed = await inspect('embed', address, config.sendNavigationReferer === true ? sourcePage : null);
    if (embed.stage.outcome !== 'accessible') result = embed.stage.outcome;
    else if (embed.stage.isHls) result = 'manifest_accessible';
    else result = await resolveStream(embed, sourcePage);
  } else {
    const page = await inspect('page', config.pageUrl);
    if (page.stage.outcome !== 'accessible') result = page.stage.outcome;
    else if (page.stage.isHls) result = 'manifest_accessible';
    else {
      const frames = iframeUrls(page.text, page.url);
      page.stage.iframeCount = frames.length;
      if (!frames.length) result = 'no_public_iframe';
      else {
        const embed = await inspect('embed', frames[0], config.sendNavigationReferer === true ? page.url : null);
        if (embed.stage.outcome !== 'accessible') result = embed.stage.outcome;
        else if (embed.stage.isHls) result = 'manifest_accessible';
        else result = await resolveStream(embed, page.url);
      }
    }
  }
} catch {
  result = 'configuration_error';
}
report.result = result;
report.manifestResolved = result === 'manifest_accessible';
report.deploymentPerformed = false;
report.limit = 'This resolver verifies manifest access in its reported environment only; Worker results are in cross-env-report.json. Video playback is not verified.';
await fs.mkdir(path.join(base, 'results'), { recursive: true });
await fs.writeFile(path.join(base, 'results/latest.json'), JSON.stringify({ ...report, stages: report.stages.map(safeStage) }, null, 2) + '\n');
console.log('Baslangic: ' + entryMode + ' | katalog istegi=' + (entryMode === 'embed' ? 'atlanir (bilinen embed)' : 'yapilir'));
for (const stage of report.stages) for (const line of stageLogLines(stage)) console.log(line);
console.log('Sonuc: ' + result);
console.log('Rapor: ' + path.join(base, 'results/latest.json'));
process.exitCode = report.manifestResolved ? 0 : 2;
