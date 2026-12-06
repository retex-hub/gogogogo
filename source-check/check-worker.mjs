import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { safeStage, sourceSummaryLines } from './diagnostics.mjs';

const base = path.dirname(fileURLToPath(import.meta.url));
const local = process.argv.includes('--local-worker');
const sourceOnly = process.argv.includes('--source-only');
const report = {
  checkedAt: new Date().toISOString(), ok: false,
  sourceEnvironment: process.env.GITHUB_ACTIONS === 'true' ? 'github-actions' : 'local-node',
  testMode: sourceOnly ? 'source-only' : 'source-and-worker',
  workerTarget: sourceOnly ? 'not-requested' : local ? 'loopback-local' : 'configured-https-endpoint',
  mediaUrlPublished: false, videoPlaybackVerified: false,
};

class CheckError extends Error {}
const code = value => typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : undefined;

function workerEndpoint() {
  if (!process.env.WORKER_URL) throw new CheckError('worker_url_required');
  let target;
  try { target = new URL(process.env.WORKER_URL); }
  catch { throw new CheckError('worker_url_invalid'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname);
  if ((target.protocol !== 'https:' && !(local && loopback && target.protocol === 'http:'))
      || target.username || target.password) throw new CheckError('worker_url_requires_https');
  if (local && !loopback) throw new CheckError('local_mode_requires_loopback');
  target.pathname = '/check'; target.search = ''; target.hash = '';
  return target;
}

function safeResult(value) {
  if (!value || typeof value !== 'object') throw new CheckError('worker_invalid_response');
  const result = { ok: value.ok === true };
  for (const key of ['error', 'validationScope', 'executionEnvironment']) {
    if (typeof value[key] === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(value[key])) result[key] = value[key];
  }
  if (typeof value.checkedAt === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(value.checkedAt)) result.checkedAt = value.checkedAt;
  if (typeof value.segmentBodyRead === 'boolean') result.segmentBodyRead = value.segmentBodyRead;
  result.checks = Array.isArray(value.checks) ? value.checks.slice(0, 8).map(item => {
    const clean = {};
    if (!item || typeof item !== 'object') return clean;
    if (typeof item.kind === 'string' && /^[a-z_-]{1,30}$/.test(item.kind)) clean.kind = item.kind;
    if (Number.isInteger(item.status) && item.status >= 100 && item.status <= 599) clean.status = item.status;
    if (Number.isInteger(item.bytes) && item.bytes >= 0 && item.bytes <= 1048576) clean.bytes = item.bytes;
    for (const key of ['isHls', 'bodyRead']) if (typeof item[key] === 'boolean') clean[key] = item[key];
    if (typeof item.host === 'string' && /^[a-zA-Z0-9.-]{1,253}$/.test(item.host)) clean.host = item.host;
    return clean;
  }) : [];
  return result;
}

async function limitedJson(response) {
  if (!response.body) throw new CheckError('worker_empty_response');
  const reader = response.body.getReader(); const parts = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 65536) throw new CheckError('worker_response_too_large');
      parts.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch (error) { if (error instanceof CheckError) throw error; throw new CheckError('worker_invalid_json'); }
}

async function run() {
  let target, secret;
  if (!sourceOnly) {
    target = workerEndpoint();
    secret = process.env.CHECK_TOKEN || '';
    if (secret.length < 32 || /[\r\n]/.test(secret) || /^CHANGE_ME/i.test(secret)) throw new CheckError('check_token_required_min_32');
  }
  console.log((sourceOnly ? '1/1' : '1/2') + ': Yeni medya adresi aliniyor...');
  const child = spawnSync(process.execPath, [path.join(base, 'probe.mjs')], {
    cwd: base, encoding: 'utf8', timeout: 180000, maxBuffer: 262144,
    env: { ...process.env, CHECK_TOKEN: '', WORKER_URL: '' },
  });
  // The resolver prints only allowlisted diagnostics, never signed URLs/bodies.
  if (child.stdout) process.stdout.write(child.stdout);
  if (child.error) throw new CheckError('resolver_start_or_timeout');
  let source;
  try { source = JSON.parse(await fs.readFile(path.join(base, 'results/latest.json'), 'utf8')); }
  catch { throw new CheckError('resolver_report_missing'); }
  report.source = {
    ok: source.manifestResolved === true,
    result: code(source.result) || 'unknown', profile: code(source.requestProfile) || 'unknown',
    entryMode: ['page', 'embed'].includes(source.entryMode) ? source.entryMode : 'page',
    catalogDiscoverySkipped: source.catalogDiscoverySkipped === true,
    stages: (source.stages || []).slice(0, 8).map(safeStage),
  };
  if (!source.manifestResolved) report.source.failureStage = report.source.stages.at(-1)?.kind || 'unknown';
  if (child.status !== 0 || !source.manifestResolved) throw new CheckError('source_resolution_failed');
  if (sourceOnly) {
    report.ok = true;
    report.validationScope = 'source-manifest-only';
    report.workerSkipped = true;
    return;
  }
  const address = (await fs.readFile(path.join(base, 'results/stream-url-private.txt'), 'utf8')).trim();
  let url;
  try { url = new URL(address); } catch { throw new CheckError('resolver_url_invalid'); }
  if (url.protocol !== 'https:' || url.username || url.password) throw new CheckError('resolver_url_invalid');
  report.mediaHost = url.hostname;
  console.log('2/2: Ayni adres Worker tarafindan kontrol ediliyor...');
  const response = await fetch(target, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(90000),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + secret },
    body: JSON.stringify({ url: address }),
  });
  report.workerHttpStatus = response.status;
  report.worker = safeResult(await limitedJson(response));
  if (!response.ok || report.worker.ok !== true) throw new CheckError('worker_access_check_failed');
  report.ok = true;
}

try { await run(); }
catch (error) {
  report.error = error instanceof CheckError ? error.message :
    ['TimeoutError', 'AbortError'].includes(error?.name) ? 'worker_timeout' : 'request_or_runtime_failed';
  process.exitCode = 1;
} finally {
  await fs.mkdir(path.join(base, 'results'), { recursive: true });
  await fs.writeFile(path.join(base, 'results/cross-env-report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(report.ok ? 'TEST BASARILI' : 'TEST BASARISIZ: ' + report.error);
  console.log('Rapor: results/cross-env-report.json');
  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = [sourceOnly ? '## GitHub m3u8 kaynak testi' : '## GitHub kaynak / Worker erisim testi', '',
      '- Sonuc: ' + (report.ok ? 'BASARILI' : 'BASARISIZ'),
      '- Test modu: ' + report.testMode,
      '- Kaynak ortami: ' + report.sourceEnvironment,
      '- Kaynak cozumu: ' + (report.source?.result || 'calistirilmadi'),
      '- Baslangic: ' + (report.source?.entryMode || 'calistirilmadi'),
      '- Hata: ' + (report.error || 'yok'),
      '- Kapsam: m3u8 adresini coz ve HLS listesini dogrula'];
    if (!sourceOnly) lines.push(
      '- Worker hedefi: ' + report.workerTarget,
      '- Worker HTTP: ' + (report.workerHttpStatus || 'istek atilmadi'),
      '- Worker sonucu: ' + (report.worker?.ok === true ? 'basarili' : report.worker?.error || 'dogrulanmadi'));
    lines.push('', 'Tam medya adresi ve cerez/token degerleri bu ozete veya artefakta yazilmaz.', '');
    lines.push(...sourceSummaryLines(report.source));
    await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, lines.join('\n'));
  }
}
