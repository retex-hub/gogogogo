import test from 'node:test';
import assert from 'node:assert/strict';
import worker from './worker.mjs';

const CONFIG = JSON.stringify({
  sourceOrigin: 'https://source.example.invalid', embedOrigin: 'https://embed.example.invalid',
  cdnHosts: ['cdn.example.invalid'], episodes: Object.fromEntries(['01', '02', '03', '05'].map(number => [
    's01e' + number, { embedPath: '/embed-episode' + number + '.html',
      contentDirectory: '/hls2/02/00003/episode' + number + '_n/' },
  ])),
});
const root = 'https://worker.example';
const playlist = code => root + '/sifir-bir.m3u8?bolum=' + code;
const mediaUrl = number => 'https://cdn.example.invalid/hls2/02/00003/episode' + number + '_n/index-v1-a1.m3u8?token=PRIVATE_MEDIA';
const encoded = value => Buffer.from(value).toString('base64url');
const mediaRequest = (value, suffix = '', method = 'GET') => new Request(root + '/media?bolum=s01e01&u=' + encoded(value) + suffix, { method });

function environment(decision = { success: true }) {
  const calls = [];
  return { calls, env: { SOURCE_CONFIG: CONFIG,
    SIFIR_BIR_TEST_LIMIT: { async limit(value) { calls.push(value); return decision; } } } };
}

async function mocked(fetcher, run) {
  const original = globalThis.fetch; globalThis.fetch = fetcher;
  try { return await run(); } finally { globalThis.fetch = original; }
}

test('public playback router', async t => {
  await t.test('valid explicit selections resolve source and return HLS after limiter', async () => {
    const configured = environment(); let calls = 0;
    await mocked(async (value, options) => {
      calls++;
      const url = new URL(value);
      assert.equal(configured.calls.length, calls <= 3 ? 1 : 2);
      const number = calls <= 3 ? '01' : '02';
      if (url.pathname.startsWith('/embed-')) {
        assert.equal(url.href, 'https://embed.example.invalid/embed-episode' + number + '.html');
        assert.equal(options.headers.Referer, 'https://source.example.invalid/');
        return new Response("$.cookie('file_id', 'PRIVATE_COOKIE', { expires: 10 }); fetch('/dl?op=get_stream&hash=PRIVATE_HASH')");
      }
      if (url.pathname === '/dl') {
        assert.equal(options.headers.Cookie, 'file_id=PRIVATE_COOKIE');
        return new Response(JSON.stringify({ url: mediaUrl(number).replace('index-v1-a1.m3u8', 'master.m3u8') }));
      }
      assert.equal(url.pathname, '/hls2/02/00003/episode' + number + '_n/master.m3u8');
      assert.equal(options.headers.Referer, 'https://embed.example.invalid/');
      return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000\nindex-v1-a1.m3u8?token=PRIVATE_VARIANT\n');
    }, async () => {
      for (const code of ['s01e01', 's01e02']) {
        const response = await worker.fetch(new Request(playlist(code)), configured.env);
        assert.equal(response.status, 200);
        assert.match(response.headers.get('Content-Type'), /mpegurl/);
        const body = await response.text();
        assert.match(body, /^#EXTM3U/);
        assert.match(body, /https:\/\/worker\.example\/media\?bolum=/);
        assert.doesNotMatch(body, /example\.invalid|PRIVATE_/);
      }
      assert.equal(calls, 6);
      assert.deepEqual(configured.calls.map(item => item.key), ['playback-s01e01', 'playback-s01e02']);
    });
  });

  await t.test('retired diagnostic routes are empty404 without limiter or network', async () => {
    const configured = environment(); let calls = 0;
    await mocked(async () => { calls++; throw new Error('unexpected network'); }, async () => {
      for (const path of ['/health', '/check', '/test/sifir-bir', '/unknown', '/sifir-bir.m3u8/']) {
        for (const method of ['GET', 'POST', 'OPTIONS']) {
          const response = await worker.fetch(new Request(root + path, { method }), configured.env);
          assert.equal(response.status, 404, path + ' ' + method);
          assert.equal(await response.text(), '');
        }
      }
      assert.equal(calls, 0); assert.equal(configured.calls.length, 0);
    });
  });

  await t.test('missing, duplicate, unknown or extra selectors and invalid methods are404', async () => {
    const configured = environment(); let calls = 0;
    await mocked(async () => { calls++; throw new Error('unexpected network'); }, async () => {
      const paths = ['/sifir-bir.m3u8', '/sifir-bir.m3u8?bolum=',
        '/sifir-bir.m3u8?bolum=s01e01&bolum=s01e02', '/sifir-bir.m3u8?bolum=s01e01&debug=1',
        '/sifir-bir.m3u8?bolum=s01e04', '/sifir-bir.m3u8?bolum=s99e99',
        '/sifir-bir.m3u8?bolum=__proto__', '/sifir-bir.m3u8?bolum=S01E01',
        '/media?bolum=s01e01', '/media?u=YQ', '/media?bolum=s01e01&u=',
        '/media?bolum=s01e01&u=YQ&u=Yg', '/media?bolum=s01e01&u=YQ&debug=1'];
      for (const path of paths) {
        for (const method of ['GET', 'OPTIONS']) {
          const response = await worker.fetch(new Request(root + path, { method }), configured.env);
          assert.equal(response.status, 404, path + ' ' + method);
          assert.equal(await response.text(), '');
        }
      }
      for (const method of ['POST', 'PUT', 'DELETE']) {
        assert.equal((await worker.fetch(new Request(playlist('s01e01'), { method }), configured.env)).status, 404);
      }
      assert.equal(calls, 0); assert.equal(configured.calls.length, 0);
    });
  });

  await t.test('valid OPTIONS succeeds only after query, episode and media-reference validation', async () => {
    const configured = environment(); let calls = 0;
    await mocked(async () => { calls++; throw new Error('unexpected network'); }, async () => {
      assert.equal((await worker.fetch(new Request(playlist('s01e01'), { method: 'OPTIONS' }), configured.env)).status, 204);
      assert.equal((await worker.fetch(mediaRequest(mediaUrl('01'), '', 'OPTIONS'), configured.env)).status, 204);
      const wrong = mediaRequest('https://unrelated.example.invalid/hls2/02/00003/episode01_n/index-v1-a1.m3u8', '', 'OPTIONS');
      assert.equal((await worker.fetch(wrong, configured.env)).status, 404);
      assert.equal(calls, 0); assert.equal(configured.calls.length, 0);
    });
  });

  await t.test('missing, broken or denied limiter prevents all source requests', async () => {
    let calls = 0;
    await mocked(async () => { calls++; throw new Error('unexpected network'); }, async () => {
      const missing = await worker.fetch(new Request(playlist('s01e01')), { SOURCE_CONFIG: CONFIG });
      assert.equal(missing.status, 503); assert.equal(await missing.text(), '');
      const broken = await worker.fetch(new Request(playlist('s01e01')), { SOURCE_CONFIG: CONFIG,
        SIFIR_BIR_TEST_LIMIT: { async limit() { throw new Error('PRIVATE_ERROR'); } } });
      assert.equal(broken.status, 503);
      const denied = await worker.fetch(new Request(playlist('s01e01')), environment({ success: false }).env);
      assert.equal(denied.status, 429); assert.equal(denied.headers.get('Retry-After'), '60');
      assert.equal(await denied.text(), ''); assert.equal(calls, 0);
    });
  });

  await t.test('runtime configuration is required without any hardcoded provider fallback', async () => {
    let calls = 0;
    await mocked(async () => { calls++; throw new Error('unexpected network'); }, async () => {
      for (const env of [{}, { SOURCE_CONFIG: 'PRIVATE_INVALID_CONFIG' }]) {
        const response = await worker.fetch(new Request(playlist('s01e01')), env);
        assert.equal(response.status, 503); assert.equal(await response.text(), '');
      }
      assert.equal(calls, 0);
    });
  });

  await t.test('legitimate upstream failure is502 without exposing private error text', async () => {
    await mocked(async () => { throw new Error('PRIVATE_UPSTREAM https://private.example.invalid/secret'); }, async () => {
      const response = await worker.fetch(new Request(playlist('s01e01')), environment().env);
      assert.equal(response.status, 502);
      assert.doesNotMatch(await response.text(), /PRIVATE_|private\.example/);
    });
  });
});
