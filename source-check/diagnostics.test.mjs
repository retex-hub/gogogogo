import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const source = path.dirname(fileURLToPath(import.meta.url));

async function runFixture(t, responses, configOverrides = {}, environmentOverrides = {}, sourceOnly = true) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'source-diagnostics-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  for (const name of ['probe.mjs', 'check-worker.mjs', 'diagnostics.mjs', 'provider-config.mjs']) {
    await fs.copyFile(path.join(source, name), path.join(directory, name));
  }
  await fs.writeFile(path.join(directory, 'config.json'), JSON.stringify({
    pageUrl: 'https://source.example.invalid/episode/',
    preferredEmbedHost: 'embed.example.invalid', requestProfile: 'native',
    sendNavigationReferer: true, timeoutMs: 1000, maxBytes: 1048576, maxRedirects: 5,
    ...configOverrides,
  }));
  await fs.writeFile(path.join(directory, 'responses.json'), JSON.stringify(responses));
  await fs.writeFile(path.join(directory, 'fetch-count.txt'), '');
  await fs.writeFile(path.join(directory, 'request-meta.jsonl'), '');
  const preloader = path.join(directory, 'mock-fetch.mjs');
  await fs.writeFile(preloader, `
import fs from 'node:fs';
import path from 'node:path';
const root = process.env.SOURCE_DIAGNOSTIC_FIXTURE;
const responses = JSON.parse(fs.readFileSync(path.join(root, 'responses.json'), 'utf8'));
let index = 0;
globalThis.fetch = async (input, options = {}) => {
  const address = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  fs.appendFileSync(path.join(root, 'fetch-count.txt'), address.hostname + '\\n');
  fs.appendFileSync(path.join(root, 'request-meta.jsonl'), JSON.stringify({
    host: address.hostname, referer: options.headers?.Referer, cookie: options.headers?.Cookie,
    authorization: options.headers?.Authorization, body: options.body,
  }) + '\\n');
  const item = address.hostname === 'edge.example.invalid' ? responses.at(-1) : responses[index++];
  if (!item) throw new Error('unexpected_fixture_request');
  if (item.error === 'timeout') throw new DOMException('fixture timeout', 'TimeoutError');
  return new Response(item.body || '', { status: item.status, headers: item.headers });
};
`);
  const summaryFile = path.join(directory, 'summary.md');
  const child = spawnSync(process.execPath, [path.join(directory, 'check-worker.mjs'), ...(sourceOnly ? ['--source-only'] : [])], {
    cwd: directory, encoding: 'utf8', timeout: 15000, maxBuffer: 1048576,
    env: { ...process.env, NODE_OPTIONS: '--import=' + pathToFileURL(preloader).href,
      SOURCE_DIAGNOSTIC_FIXTURE: directory, GITHUB_ACTIONS: 'true',
      GITHUB_STEP_SUMMARY: summaryFile, WORKER_URL: '', CHECK_TOKEN: '', SOURCE_CONFIG: '', ...environmentOverrides },
  });
  assert.equal(child.error, undefined, 'fixture process must finish normally');
  const reportText = await fs.readFile(path.join(directory, 'results/cross-env-report.json'), 'utf8');
  const summary = await fs.readFile(summaryFile, 'utf8');
  const requests = (await fs.readFile(path.join(directory, 'fetch-count.txt'), 'utf8')).trim().split('\n').filter(Boolean);
  const requestMetadata = (await fs.readFile(path.join(directory, 'request-meta.jsonl'), 'utf8'))
    .trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const latestText = await fs.readFile(path.join(directory, 'results/latest.json'), 'utf8');
  return { status: child.status, report: JSON.parse(reportText), reportText, latestText, summary, requests,
    requestMetadata, output: child.stdout + child.stderr };
}

function blockedPage(result) {
  assert.equal(result.status, 1);
  assert.equal(result.report.source.result, 'access_blocked');
  assert.equal(result.report.source.failureStage, 'page');
  assert.equal(result.report.source.stages.length, 1, 'embed/API/manifest must not be requested');
  const stage = result.report.source.stages[0];
  assert.equal(stage.kind, 'page');
  assert.equal(stage.status, 403);
  assert.equal(stage.outcome, 'access_blocked');
  return stage;
}

test('403 challenge evidence identifies the failed page in public diagnostics', async t => {
  const result = await runFixture(t, [{ status: 403,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cf-mitigated': 'challenge', server: 'cloudflare' },
    body: '<!doctype html><title>Just a moment...</title><p>Checking your browser</p>' }]);
  const stage = blockedPage(result);
  assert.equal(result.requests.length, 1);
  assert.ok(Number.isFinite(stage.durationMs) && stage.durationMs >= 0);
  assert.ok(stage.signals.some(signal => /challenge|just_a_moment/i.test(signal)), 'fixed challenge evidence is retained');
  assert.match(result.summary, /page/i);
  assert.match(result.summary, /403/);
  assert.match(result.output, /403/);
});

test('ordinary 403 does not fabricate an IP block or challenge reason', async t => {
  const result = await runFixture(t, [{ status: 403,
    headers: { 'content-type': 'text/html' }, body: '<html><h1>Forbidden</h1></html>' }]);
  const stage = blockedPage(result);
  assert.equal(result.requests.length, 1);
  assert.ok(!stage.signals.some(signal => /challenge|just_a_moment|ip.*(?:block|ban)|(?:block|ban).*ip/i.test(signal)));
  assert.doesNotMatch(result.reportText, /"(?:reason|accessReason)"\s*:\s*"ip/i);
});

test('redirect paths, header values, and bodies cannot publish secret sentinels', async t => {
  const sentinels = ['PATHSECRET7', 'QUERYSECRET8', 'BODYSECRET9', 'HEADERSECRET6', 'COOKIESECRET5'];
  const result = await runFixture(t, [
    { status: 302, headers: {
      location: 'https://redirect.example.invalid/PATHSECRET7?token=QUERYSECRET8',
      'set-cookie': 'session=COOKIESECRET5', server: 'HEADERSECRET6',
    } },
    { status: 403, headers: {
      'content-type': 'text/html; secret=HEADERSECRET6',
      server: 'HEADERSECRET6', 'set-cookie': 'session=COOKIESECRET5', 'x-debug': 'HEADERSECRET6',
    }, body: '<title>BODYSECRET9</title><p>https://private.invalid/?token=QUERYSECRET8</p>' },
  ]);
  const stage = blockedPage(result);
  assert.equal(result.requests.length, 2);
  assert.ok(stage.hops.length >= 2, 'redirect and terminal response are diagnosed');
  for (const surface of [result.output, result.summary, result.reportText]) {
    for (const sentinel of sentinels) assert.ok(!surface.includes(sentinel), `public output leaked ${sentinel}`);
  }
});

test('oversized diagnostic body remains bounded and retains HTTP status', async t => {
  const result = await runFixture(t, [{ status: 403, headers: { 'content-type': 'text/html' },
    body: '<title>Access denied</title>' + 'x'.repeat(100000) }]);
  const stage = blockedPage(result);
  assert.ok(stage.sampledBodyBytes > 0 && stage.sampledBodyBytes <= 8192);
  assert.equal(stage.sampleTruncated, true);
  assert.equal(result.requests.length, 1);
});

test('network timeout is represented by a safe stage error', async t => {
  const result = await runFixture(t, [{ error: 'timeout' }]);
  assert.equal(result.status, 1);
  assert.equal(result.report.source.failureStage, 'page');
  assert.equal(result.report.source.stages[0].outcome, 'network_error');
  assert.equal(result.requests.length, 1);
  assert.doesNotMatch(result.output + result.summary + result.reportText, /fixture timeout/);
});

test('successful four-stage HLS resolution keeps temporary addresses private', async t => {
  const sentinels = ['EMBEDPATHSECRET11', 'EMBEDQUERYSECRET12', 'APIQUERYSECRET13',
    'MEDIAPATHSECRET14', 'MEDIAQUERYSECRET15', 'VARIANTQUERYSECRET16', 'COOKIESECRET17'];
  const result = await runFixture(t, [
    { status: 200, headers: { 'content-type': 'text/html' },
      body: '<iframe src="https://embed.example.invalid/EMBEDPATHSECRET11?key=EMBEDQUERYSECRET12"></iframe>' },
    { status: 200, headers: { 'content-type': 'text/html' },
      body: "<script>$.cookie('file_id', 'COOKIESECRET17', { expires: 10 }); fetch('/dl?op=get_stream&hash=APIQUERYSECRET13')</script>" },
    { status: 200, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://cdn.example.invalid/MEDIAPATHSECRET14/master.m3u8?token=MEDIAQUERYSECRET15' }) },
    { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      body: '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-STREAM-INF:BANDWIDTH=500000\nvariant.m3u8?token=VARIANTQUERYSECRET16\n' },
  ]);
  assert.equal(result.status, 0);
  assert.equal(result.report.ok, true);
  assert.equal(result.report.source.result, 'manifest_accessible');
  assert.equal(result.report.workerSkipped, true);
  assert.equal(result.requests.length, 4, 'only page/embed/API/manifest are requested');
  assert.deepEqual(result.report.source.stages.map(stage => stage.kind), ['page', 'embed', 'stream_api', 'manifest']);
  assert.ok(result.report.source.stages.every(stage => stage.status === 200 && stage.outcome === 'accessible'));
  assert.equal(result.report.source.stages.at(-1).isHls, true);
  assert.equal(result.report.source.stages.at(-1).variantCount, 1);
  for (const surface of [result.output, result.summary, result.reportText]) {
    for (const sentinel of sentinels) assert.ok(!surface.includes(sentinel), `public output leaked ${sentinel}`);
  }
});

test('direct embed entry resolves fresh HLS without requesting the catalog page', async t => {
  const sentinels = ['EMBEDCOOKIESECRET21', 'APIQUERYSECRET22', 'MEDIAPATHSECRET23', 'MEDIAQUERYSECRET24'];
  const result = await runFixture(t, [
    { status: 200, headers: { 'content-type': 'text/html' },
      body: "<script>$.cookie('file_id', 'EMBEDCOOKIESECRET21', { expires: 10 }); fetch('/dl?op=get_stream&hash=APIQUERYSECRET22')</script>" },
    { status: 200, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://cdn.example.invalid/MEDIAPATHSECRET23/master.m3u8?token=MEDIAQUERYSECRET24' }) },
    { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      body: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000\nvariant.m3u8\n' },
  ], { entryMode: 'embed', embedUrl: 'https://embed.example.invalid/embed-public-test.html' });
  assert.equal(result.status, 0);
  assert.equal(result.report.ok, true);
  assert.equal(result.report.source.result, 'manifest_accessible');
  assert.equal(result.report.source.entryMode, 'embed');
  assert.equal(result.report.source.catalogDiscoverySkipped, true);
  assert.deepEqual(result.requests, ['embed.example.invalid', 'embed.example.invalid', 'cdn.example.invalid']);
  assert.deepEqual(result.report.source.stages.map(stage => stage.kind), ['embed', 'stream_api', 'manifest']);
  assert.equal(result.requestMetadata[0].referer, 'https://source.example.invalid/');
  assert.equal(result.requestMetadata[1].referer, 'https://source.example.invalid/');
  assert.match(result.requestMetadata[1].cookie, /file_id=EMBEDCOOKIESECRET21/);
  assert.equal(result.report.source.stages.at(-1).isHls, true);
  for (const surface of [result.output, result.summary, result.reportText]) {
    for (const sentinel of sentinels) assert.ok(!surface.includes(sentinel), `public output leaked ${sentinel}`);
  }
});

for (const [name, embedUrl] of [
  ['wrong embed host', 'https://unlisted.example.invalid/embed-public-test.html'],
  ['query credentials', 'https://embed.example.invalid/embed-public-test.html?token=QUERYCREDENTIALSECRET25'],
]) {
  test(`direct embed configuration rejects ${name} before sending requests`, async t => {
    const result = await runFixture(t, [], { entryMode: 'embed', embedUrl });
    assert.equal(result.status, 1);
    assert.equal(result.report.source.result, 'configuration_error');
    assert.equal(result.report.ok, false);
    assert.deepEqual(result.requests, []);
    assert.deepEqual(result.report.source.stages, []);
    assert.doesNotMatch(result.output + result.summary + result.reportText, /QUERYCREDENTIALSECRET25/);
  });
}

test('runtime source configuration resolves three stages without publishing origins or secret values', async t => {
  const secret = JSON.stringify({ sourceOrigin: 'https://source-private.example.invalid',
    embedOrigin: 'https://embed-private.example.invalid', cdnHosts: ['cdn-private.example.invalid'],
    episodes: { s01e01: { embedPath: '/embed-PRIVATE_EPISODE.html', contentDirectory: '/hls2/02/00003/PRIVATE_EPISODE_n/' } } });
  const result = await runFixture(t, [
    { status: 200, headers: { 'content-type': 'text/html' },
      body: "$.cookie('file_id', 'PRIVATE_COOKIE', { expires: 10 }); fetch('/dl?op=get_stream&hash=PRIVATE_API')" },
    { status: 200, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://cdn-private.example.invalid/hls2/02/00003/PRIVATE_EPISODE_n/master.m3u8?t=PRIVATE_TOKEN' }) },
    { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' }, body: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000\nvariant.m3u8\n' },
  ], { entryMode: 'embed', episode: 's01e01', pageUrl: undefined, embedUrl: undefined, preferredEmbedHost: undefined },
  { SOURCE_CONFIG: secret });
  assert.equal(result.status, 0);
  assert.equal(result.report.ok, true);
  assert.deepEqual(result.requests, ['embed-private.example.invalid', 'embed-private.example.invalid', 'cdn-private.example.invalid']);
  assert.deepEqual(result.report.source.stages.map(stage => stage.role), ['embed', 'embed', 'cdn']);
  assert.equal(result.requestMetadata[0].referer, 'https://source-private.example.invalid/');
  assert.equal(result.requestMetadata[1].referer, 'https://source-private.example.invalid/');
  for (const surface of [result.output, result.summary, result.reportText, result.latestText]) {
    assert.doesNotMatch(surface, /PRIVATE_|source-private|embed-private|cdn-private|"host"|SOURCE_CONFIG/);
  }
});

test('generic configuration without its runtime secret fails before any request', async t => {
  const result = await runFixture(t, [], { entryMode: 'embed', episode: 's01e01', pageUrl: undefined,
    embedUrl: undefined, preferredEmbedHost: undefined });
  assert.equal(result.status, 1);
  assert.equal(result.report.source.result, 'configuration_error');
  assert.deepEqual(result.requests, []);
  assert.deepEqual(result.report.source.stages, []);
});

test('generic authenticated Worker mode keeps the exact fresh URL private while publishing only roles', async t => {
  const address = 'https://cdn.example.invalid/PRIVATE_MEDIA/master.m3u8?t=PRIVATE_TOKEN';
  const token = 'PRIVATE_AUTH_TOKEN_' + 'x'.repeat(40);
  const result = await runFixture(t, [
    { status: 200, headers: { 'content-type': 'text/html' }, body: "fetch('/dl?op=get_stream&hash=PRIVATE_HASH')" },
    { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: address }) },
    { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' }, body: '#EXTM3U\n#EXTINF:8,\nseg.ts\n' },
    { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ok: true,
      executionEnvironment: 'cloudflare-worker', validationScope: 'manifest-and-segment-headers',
      checks: [{ kind: 'master', status: 200, host: 'PRIVATE_CDN_HOST.example.invalid', isHls: true }] }) },
  ], { entryMode: 'embed', embedUrl: 'https://embed.example.invalid/embed-public-test.html' },
  { WORKER_URL: 'https://edge.example.invalid', CHECK_TOKEN: token }, false);
  assert.equal(result.status, 0);
  assert.equal(result.report.testMode, 'source-and-worker');
  assert.equal(result.report.workerHttpStatus, 200);
  assert.equal(result.requests.length, 4);
  assert.equal(result.requestMetadata.at(-1).authorization, 'Bearer ' + token);
  assert.equal(JSON.parse(result.requestMetadata.at(-1).body).url, address);
  assert.equal(result.report.worker.checks[0].role, 'cdn');
  for (const surface of [result.output, result.summary, result.reportText, result.latestText]) {
    assert.doesNotMatch(surface, /PRIVATE_|example\.invalid|"host"/);
  }
});
