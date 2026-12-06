// Published diagnostics contain only allowlisted metadata and fixed labels.
// Response bodies, header values, paths and query values are never copied out.
const kinds = new Set(['page', 'embed', 'stream_api', 'manifest']);
const outcomes = new Set(['accessible', 'access_blocked', 'http_error', 'unexpected_content_type',
  'challenge_page', 'referer_required', 'network_error']);
const signalNames = new Set(['cf_mitigated_challenge', 'just_a_moment', 'attention_required',
  'access_denied', 'captcha', 'unauthorized', 'rate_limited']);
const cacheStatuses = new Set(['HIT', 'MISS', 'DYNAMIC', 'BYPASS', 'EXPIRED', 'STALE', 'UPDATING', 'REVALIDATED']);
const errors = new Set(['body_limit', 'unsupported_url', 'redirect_without_location', 'redirect_limit',
  'timeout', 'request_failed']);
const networkCodes = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT',
  'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_ABORTED', 'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY']);
const integer = (value, max = 2147483647) => Number.isInteger(value) && value >= 0 && value <= max ? value : undefined;
const roles = new Set(['source', 'embed', 'cdn', 'edge']);
const roleFor = (kind, value) => roles.has(value) ? value : kind === 'page' ? 'source' : kind === 'manifest' ? 'cdn' : 'embed';
const mimeType = value => {
  const mime = String(value || '').split(';', 1)[0].trim().toLowerCase();
  return /^[a-z0-9!#$&^_.+-]{1,80}\/[a-z0-9!#$&^_.+-]{1,80}$/.test(mime) ? mime : undefined;
};

export function responseMetadata(headers) {
  const result = {};
  const contentType = mimeType(headers.get('content-type'));
  if (contentType) result.contentType = contentType;
  const server = (headers.get('server') || '').toLowerCase();
  if (server) result.server = ['cloudflare', 'nginx', 'apache', 'envoy', 'caddy', 'cloudfront', 'microsoft-iis']
    .find(name => server === name || server.startsWith(name + '/') || server.startsWith(name + ' ')) || 'other';
  const length = headers.get('content-length');
  if (length && /^\d{1,12}$/.test(length)) result.contentLength = Number(length);
  if (headers.get('cf-mitigated')?.toLowerCase() === 'challenge') result.cfMitigatedChallenge = true;
  const ray = headers.get('cf-ray');
  if (ray && /^[a-f0-9]{12,32}(?:-[A-Z0-9]{2,8})?$/i.test(ray)) result.cfRay = ray;
  const cache = (headers.get('cf-cache-status') || '').toUpperCase();
  if (cacheStatuses.has(cache)) result.cfCacheStatus = cache;
  const retry = headers.get('retry-after');
  if (retry && /^\d{1,6}$/.test(retry)) result.retryAfterSeconds = Number(retry);
  return result;
}

export function bodySignals(text, metadata = {}) {
  const signals = [];
  if (metadata.cfMitigatedChallenge) signals.push('cf_mitigated_challenge');
  const markers = [
    ['just_a_moment', /<title>\s*just a moment/i],
    ['attention_required', /<title>\s*attention required/i],
    ['access_denied', /<title>\s*access denied|\baccess denied\b/i],
    ['captcha', /\b(?:captcha|turnstile)\b/i],
    ['unauthorized', /\bunauthorized\b/i],
    ['rate_limited', /\btoo many requests\b|\brate limit(?:ed|ing)?\b/i],
  ];
  for (const [name, pattern] of markers) if (pattern.test(text)) signals.push(name);
  return signals;
}

export async function readErrorSample(response, limit = 8192) {
  if (!response.body) return { text: '', sampledBodyBytes: 0, sampleTruncated: false };
  const reader = response.body.getReader();
  const parts = []; let size = 0; let truncated = false;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      const kept = value.subarray(0, limit - size);
      parts.push(kept); size += kept.byteLength;
      // Reaching the limit is conservatively treated as a truncated sample.
      if (size === limit) { truncated = true; break; }
    }
  } finally { await reader.cancel().catch(() => {}); }
  return { text: Buffer.concat(parts).toString('utf8'), sampledBodyBytes: size, sampleTruncated: truncated };
}

function safeMetadata(value = {}) {
  const clean = {};
  const contentType = mimeType(value.contentType);
  if (contentType) clean.contentType = contentType;
  if (['cloudflare', 'nginx', 'apache', 'envoy', 'caddy', 'cloudfront', 'microsoft-iis', 'other'].includes(value.server)) clean.server = value.server;
  for (const field of ['contentLength', 'retryAfterSeconds']) {
    if (integer(value[field], 999999999999) !== undefined) clean[field] = value[field];
  }
  if (value.cfMitigatedChallenge === true) clean.cfMitigatedChallenge = true;
  if (typeof value.cfRay === 'string' && /^[a-f0-9]{12,32}(?:-[A-Z0-9]{2,8})?$/i.test(value.cfRay)) clean.cfRay = value.cfRay;
  if (cacheStatuses.has(value.cfCacheStatus)) clean.cfCacheStatus = value.cfCacheStatus;
  return clean;
}

export function safeStage(stage = {}) {
  const clean = { kind: kinds.has(stage.kind) ? stage.kind : 'unknown',
    status: Number.isInteger(stage.status) && stage.status >= 100 && stage.status <= 599 ? stage.status : null,
    outcome: outcomes.has(stage.outcome) ? stage.outcome : 'unknown', isHls: stage.isHls === true };
  clean.role = roleFor(clean.kind, stage.role);
  for (const field of ['durationMs', 'headersMs', 'bodyBytes', 'sampledBodyBytes', 'iframeCount', 'variantCount', 'segmentReferences']) {
    if (integer(stage[field]) !== undefined) clean[field] = stage[field];
  }
  if (typeof stage.sampleTruncated === 'boolean') clean.sampleTruncated = stage.sampleTruncated;
  clean.diagnostics = safeMetadata(stage.diagnostics);
  clean.signals = Array.isArray(stage.signals) ? [...new Set(stage.signals.filter(s => signalNames.has(s)))] : [];
  clean.requestHeaderNames = Array.isArray(stage.requestHeaderNames)
    ? stage.requestHeaderNames.filter(name => ['User-Agent', 'Referer', 'Sec-Fetch-Site', 'Cookie'].includes(name)) : [];
  clean.cookieNames = Array.isArray(stage.cookieNames)
    ? stage.cookieNames.filter(name => ['file_id', 'aff', 'ref_url'].includes(name)) : [];
  if (errors.has(stage.error)) clean.error = stage.error;
  if (networkCodes.has(stage.networkCode)) clean.networkCode = stage.networkCode;
  clean.hops = Array.isArray(stage.hops) ? stage.hops.slice(0, 8).map(hop => {
    const safe = { status: Number.isInteger(hop.status) && hop.status >= 100 && hop.status <= 599 ? hop.status : null,
      ...safeMetadata(hop.diagnostics || hop) };
    safe.role = roleFor(clean.kind, hop.role || clean.role);
    if (roles.has(hop.redirectRole) || hop.redirectHost) safe.redirectRole = roles.has(hop.redirectRole) ? hop.redirectRole : 'edge';
    if (integer(hop.headersMs) !== undefined) safe.headersMs = hop.headersMs;
    return safe;
  }) : [];
  return clean;
}

export function stageLogLines(value) {
  const stage = safeStage(value);
  const lines = [`${stage.kind}: HTTP ${stage.status ?? '-'} | ${stage.outcome} | ${stage.durationMs ?? '-'} ms`];
  lines.push(`  role=${stage.role}; requestHeaders=${stage.requestHeaderNames.join(',') || '-'}; cookieNames=${stage.cookieNames.join(',') || '-'}`);
  for (const [index, hop] of stage.hops.entries()) {
    lines.push(`  hop ${index + 1}: GET ${hop.role} -> HTTP ${hop.status ?? '-'}; headers=${hop.headersMs ?? '-'} ms; type=${hop.contentType || '-'}; server=${hop.server || '-'}${hop.redirectRole ? '; redirectRole=' + hop.redirectRole : ''}`);
    const details = ['cfRay', 'cfCacheStatus', 'retryAfterSeconds', 'contentLength']
      .filter(key => hop[key] !== undefined).map(key => key + '=' + hop[key]);
    if (hop.cfMitigatedChallenge) details.push('cfMitigatedChallenge=true');
    if (details.length) lines.push('    ' + details.join('; '));
  }
  if (stage.sampledBodyBytes !== undefined) lines.push(`  errorBodySample=${stage.sampledBodyBytes} bytes; truncated=${stage.sampleTruncated === true}; rawBodySaved=false`);
  if (stage.bodyBytes !== undefined) lines.push(`  bodyBytes=${stage.bodyBytes}`);
  lines.push('  blockSignals=' + (stage.signals.join(',') || 'none_detected'));
  if (stage.error || stage.networkCode) lines.push(`  error=${stage.error || '-'}; networkCode=${stage.networkCode || '-'}`);
  return lines;
}

export function sourceSummaryLines(source) {
  if (!source) return [];
  const stages = (source.stages || []).map(safeStage);
  const failure = kinds.has(source.failureStage) ? source.failureStage : 'yok';
  const lines = ['', '### Kaynak istek ayrintilari', '', '- Duran asama: ' + failure, '',
    '| Asama | Rol | HTTP | Sonuc | Sure (ms) | Engel isaretleri |',
    '| --- | --- | --- | --- | ---: | --- |'];
  for (const stage of stages) lines.push(`| ${stage.kind} | ${stage.role} | ${stage.status ?? '-'} | ${stage.outcome} | ${stage.durationMs ?? '-'} | ${stage.signals.join(', ') || 'tespit edilmedi'} |`);
  lines.push('', '```text');
  for (const stage of stages) lines.push(...stageLogLines(stage));
  lines.push('```', '', 'Engel isaretleri yanitta gorulen belirtilerdir; tek basina IP engeli veya kesin neden kaniti degildir.', '');
  return lines;
}
