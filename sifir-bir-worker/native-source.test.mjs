import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveNativeSource as resolveConfiguredNativeSource, NativeSourceError } from './native-source.mjs';

const ENV = { SOURCE_CONFIG: JSON.stringify({
  sourceOrigin: 'https://source.example.invalid', embedOrigin: 'https://embed.example.invalid',
  cdnHosts: ['cdn.example.invalid'], episodes: {
    s01e01: { embedPath: '/embed-episode01.html', contentDirectory: '/hls2/02/00003/episode01_n/' },
    s01e02: { embedPath: '/embed-episode02.html', contentDirectory: '/hls2/02/00003/episode02_n/' },
  },
}) };
const resolveNativeSource = (checks = [], code = undefined) => resolveConfiguredNativeSource(checks, code, ENV);
const EMBED = 'https://embed.example.invalid/embed-episode01.html';
const SOURCE = 'https://source.example.invalid/';
const MEDIA = 'https://cdn.example.invalid/hls2/02/00003/episode01_n/master.m3u8?t=PRIVATE_MEDIA_TOKEN';
const API = '/dl?op=get_stream&view_id=PRIVATE_VIEW_ID&hash=PRIVATE_HASH';
const html = (route = API, cookies = '') => `<script>${cookies}fetch('${route}')</script>`;

async function mocked(fetcher, run) {
  const original = globalThis.fetch;
  globalThis.fetch = fetcher;
  try { return await run(); }
  finally { globalThis.fetch = original; }
}

async function rejected(run, code) {
  await assert.rejects(run, error => {
    assert.ok(error instanceof NativeSourceError);
    assert.equal(error.code, code);
    assert.doesNotMatch(error.message, /PRIVATE_/);
    return true;
  });
}

test('fixed native source resolution', async t => {
  await t.test('fixed embed/API navigation uses observed headers and fresh literal cookies only', async () => {
    const checks = []; const calls = [];
    const cookies = "$.cookie('file_id', 'PRIVATE_COOKIE A', { expires: 10 });"
      + "$.cookie('aff', 'PRIVATE_AFF', { expires: 10 });"
      + "$.cookie('ref_url', 'https://source.example.invalid/PRIVATE_REF', { expires: 10 });"
      + "$.cookie('session', 'PRIVATE_UNAPPROVED_COOKIE', { expires: 10 });";
    await mocked(async (value, options) => {
      const url = new URL(value); const headers = new Headers(options.headers);
      calls.push({ url, headers });
      assert.equal(options.redirect, 'manual');
      assert.equal(headers.get('Referer'), SOURCE);
      assert.match(headers.get('User-Agent') || '', /Firefox\/160\.0/);
      if (calls.length === 1) {
        assert.equal(url.href, EMBED);
        assert.equal(headers.has('Cookie'), false);
        return new Response(html(API, cookies), { headers: {
          'Content-Type': 'text/html', 'Set-Cookie': 'session=PRIVATE_SET_COOKIE_SESSION',
        } });
      }
      assert.equal(url.origin, 'https://embed.example.invalid');
      assert.equal(url.pathname, '/dl');
      assert.equal(url.searchParams.get('view_id'), 'PRIVATE_VIEW_ID');
      assert.equal(url.searchParams.get('hash'), 'PRIVATE_HASH');
      assert.equal(headers.get('Sec-Fetch-Site'), 'same-origin');
      const cookie = headers.get('Cookie') || '';
      assert.match(cookie, /file_id=PRIVATE_COOKIE%20A/);
      assert.match(cookie, /aff=PRIVATE_AFF/);
      assert.match(cookie, /ref_url=https%3A%2F%2Fsource\.example\.invalid%2FPRIVATE_REF/);
      assert.doesNotMatch(cookie, /PRIVATE_SET_COOKIE_SESSION|PRIVATE_UNAPPROVED_COOKIE|session=/);
      return new Response(JSON.stringify({ url: MEDIA }), { headers: { 'Content-Type': 'application/json' } });
    }, async () => {
      assert.equal(await resolveNativeSource(checks), MEDIA);
      assert.equal(calls.length, 2, 'resolver does not fetch media URLs');
      assert.deepEqual(checks.map(item => item.kind), ['embed', 'stream_api']);
      assert.ok(checks.every(item => item.role === 'embed' && !('host' in item) && item.status === 200 && item.outcome === 'accessible'));
      assert.doesNotMatch(JSON.stringify(checks), /PRIVATE_|https?:\/\/|\/embed|\/dl\?/);
    });
  });

  await t.test('cookies from a prior invocation are never carried into a later invocation', async () => {
    let calls = 0;
    await mocked(async (_value, options) => {
      calls++;
      const headers = new Headers(options.headers);
      if (calls % 2 === 1) return new Response(html(API, calls === 1
        ? "$.cookie('file_id', 'PRIVATE_PREVIOUS_COOKIE', { expires: 10 });" : ''));
      if (calls === 2) assert.match(headers.get('Cookie') || '', /PRIVATE_PREVIOUS_COOKIE/);
      else assert.equal(headers.has('Cookie'), false);
      return new Response(JSON.stringify({ url: MEDIA }));
    }, async () => {
      assert.equal(await resolveNativeSource([]), MEDIA);
      assert.equal(await resolveNativeSource([]), MEDIA);
      assert.equal(calls, 4);
    });
  });

  await t.test('selected episode02 uses its verified embed and fresh page API parameters', async () => {
    let calls = 0; const checks = [];
    const episodeMedia = 'https://cdn.example.invalid/hls2/02/00003/episode02_n/master.m3u8?t=PRIVATE_EPISODE02';
    await mocked(async (value, options) => {
      calls++;
      const url = new URL(value); const headers = new Headers(options.headers);
      if (calls === 1) {
        assert.equal(url.href, 'https://embed.example.invalid/embed-episode02.html');
        return new Response(html('/dl?op=get_stream&hash=PRIVATE_EPISODE02_HASH',
          "$.cookie('file_id', 'PRIVATE_EPISODE02_COOKIE', { expires: 10 });"));
      }
      assert.equal(url.origin, 'https://embed.example.invalid');
      assert.equal(url.pathname, '/dl');
      assert.equal(url.searchParams.get('hash'), 'PRIVATE_EPISODE02_HASH');
      assert.equal(headers.get('Cookie'), 'file_id=PRIVATE_EPISODE02_COOKIE');
      return new Response(JSON.stringify({ url: episodeMedia }));
    }, async () => {
      assert.equal(await resolveNativeSource(checks, 's01e02'), episodeMedia);
      assert.equal(calls, 2);
      assert.deepEqual(checks.map(item => item.kind), ['embed', 'stream_api']);
      assert.doesNotMatch(JSON.stringify(checks), /PRIVATE_|episode02|https?:\/\//);
    });
  });

  await t.test('unknown or inherited episode keys are rejected before any network request', async () => {
    let calls = 0;
    await mocked(async () => { calls++; throw new Error('unexpected network'); }, async () => {
      for (const code of ['s99e99', 'toString', '__proto__', 'constructor', 'https://unrelated.example/', '', null, {}]) {
        const checks = [];
        await rejected(() => resolveNativeSource(checks, code), 'episode_not_available');
        assert.deepEqual(checks, []);
      }
      assert.equal(calls, 0);
    });
  });

  await t.test('unsafe literal API URLs never receive a request', async () => {
    const unsafe = [
      'https://unrelated.example/dl?op=get_stream&hash=PRIVATE_HASH',
      'http://embed.example.invalid/dl?op=get_stream&hash=PRIVATE_HASH',
      'https://name:PRIVATE_PASSWORD@embed.example.invalid/dl?op=get_stream',
      '/other-path?op=get_stream&hash=PRIVATE_HASH',
      '/dl?op=get_stream&op=other&hash=PRIVATE_HASH',
    ];
    for (const route of unsafe) {
      let calls = 0;
      await mocked(async () => { calls++; return new Response(html(route)); }, async () => {
        await rejected(() => resolveNativeSource([]), 'source_api_not_found');
        assert.equal(calls, 1, route);
      });
    }
  });

  await t.test('API unauthorized JSON remains a failed source and triggers no further request', async () => {
    let calls = 0; const checks = [];
    await mocked(async () => {
      calls++;
      return new Response(calls === 1 ? html() : JSON.stringify({ error: 'unauthorized', detail: 'PRIVATE_DETAIL' }));
    }, async () => {
      await rejected(() => resolveNativeSource(checks), 'source_api_unauthorized');
      assert.equal(calls, 2);
      assert.equal(checks.at(-1).kind, 'stream_api');
      assert.equal(checks.at(-1).outcome, 'access_blocked');
      assert.doesNotMatch(JSON.stringify(checks), /PRIVATE_/);
    });
  });

  await t.test('source responses larger than256KiB are cancelled and not parsed', async () => {
    let calls = 0; const checks = [];
    await mocked(async () => { calls++; return new Response('x'.repeat(256 * 1024 + 1)); }, async () => {
      await rejected(() => resolveNativeSource(checks), 'source_body_too_large');
      assert.equal(calls, 1);
      assert.equal(checks[0].status, 200);
    });
  });

  await t.test('redirects are not followed and private Location is not exposed', async () => {
    let calls = 0; const checks = [];
    await mocked(async () => { calls++; return new Response(null, { status: 302,
      headers: { Location: 'https://unrelated.example/PRIVATE_PATH?token=PRIVATE_TOKEN' } }); }, async () => {
      await rejected(() => resolveNativeSource(checks), 'source_redirect_not_allowed');
      assert.equal(calls, 1);
      assert.equal(checks[0].status, 302);
      assert.doesNotMatch(JSON.stringify(checks), /PRIVATE_|unrelated/);
    });
  });

  await t.test('an HTTP200 challenge page is detected before any API request', async () => {
    let calls = 0; const checks = [];
    await mocked(async () => { calls++; return new Response('<title>Just a moment...</title>PRIVATE_CHALLENGE_BODY', {
      headers: { 'CF-Mitigated': 'challenge' },
    }); }, async () => {
      await rejected(() => resolveNativeSource(checks), 'source_challenge_page');
      assert.equal(calls, 1);
      assert.equal(checks[0].outcome, 'challenge_page');
      assert.doesNotMatch(JSON.stringify(checks), /PRIVATE_/);
    });
  });

  await t.test('raw network exceptions never escape in source metadata or errors', async () => {
    const checks = [];
    await mocked(async () => { throw new Error('PRIVATE_NETWORK_URL https://private.example/?token=PRIVATE_TOKEN'); }, async () => {
      await rejected(() => resolveNativeSource(checks), 'source_network_error');
      assert.equal(checks[0].outcome, 'network_error');
      assert.doesNotMatch(JSON.stringify(checks), /PRIVATE_|private\.example/);
    });
  });

  await t.test('missing runtime source configuration is rejected before any outgoing request', async () => {
    let calls = 0; const checks = [];
    await mocked(async () => { calls++; throw new Error('unexpected network'); }, async () => {
      await rejected(() => resolveConfiguredNativeSource(checks, undefined, {}), 'source_config_required');
      assert.equal(calls, 0);
      assert.deepEqual(checks, []);
    });
  });
});
