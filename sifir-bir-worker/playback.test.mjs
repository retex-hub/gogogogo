import test from 'node:test';
import assert from 'node:assert/strict';
import { serveEpisodePlaylist as playlist, serveEpisodeMedia as media } from './playback.mjs';

const ORIGIN = 'https://worker.example';
const CONFIG = {
  sourceOrigin: 'https://source.example.invalid', embedOrigin: 'https://embed.example.invalid',
  cdnHosts: ['cdn.example.invalid', 'edge.example.invalid'],
  episodes: {
    s01e01: { embedPath: '/embed-fixture-one.html', contentDirectory: '/hls2/01/00001/episode-one/' },
    s01e05: { embedPath: '/embed-fixture-five.html', contentDirectory: '/hls2/01/00001/episode-five/' },
  },
};
const ENV = { SOURCE_CONFIG: JSON.stringify(CONFIG) };
const serveEpisodePlaylist = (request, _env, code = 's01e01') => playlist(request, ENV, code);
const serveEpisodeMedia = request => media(request, ENV);
const DIRECTORY = CONFIG.episodes.s01e01.contentDirectory;
const MASTER = 'https://cdn.example.invalid' + DIRECTORY + 'master.m3u8?t=FRESHSECRET';
const relay = (value, code = 's01e01') => ORIGIN + '/media?bolum=' + code + '&u=' + Buffer.from(value).toString('base64url');
const address = (file, host = 'cdn.example.invalid') => 'https://' + host + DIRECTORY + file;

async function mocked(fetcher, body) {
  const original = globalThis.fetch;
  globalThis.fetch = fetcher;
  try { return await body(); } finally { globalThis.fetch = original; }
}

test('fixed entry freshly resolves source and rewrites master URLs and URI attributes', async () => {
  const calls = []; let generation = 0;
  await mocked(async (value, options) => {
    const url = new URL(value); calls.push({ url, options });
    if (url.pathname.endsWith('.html')) {
      assert.equal(url.origin, CONFIG.embedOrigin);
      assert.equal(options.headers.Referer, CONFIG.sourceOrigin + '/');
      generation++;
      return new Response("<script>$.cookie('file_id','FRESHCOOKIE',{expires:10});fetch('/dl?op=get_stream&view_id=" + generation + "')</script>");
    }
    if (url.pathname === '/dl') {
      assert.equal(url.origin, CONFIG.embedOrigin);
      assert.equal(options.headers.Referer, CONFIG.sourceOrigin + '/');
      assert.match(options.headers.Cookie, /file_id=FRESHCOOKIE/);
      return Response.json({ url: MASTER + generation });
    }
    assert.equal(url.pathname, DIRECTORY + 'master.m3u8');
    assert.equal(options.headers.Referer, CONFIG.embedOrigin + '/');
    assert.equal(options.headers.Origin, CONFIG.embedOrigin);
    assert.equal(options.headers.Authorization, undefined);
    assert.equal(options.headers.Cookie, undefined);
    return new Response('#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,URI="audio.m3u8?t=AUDIOSECRET"\n#EXT-X-STREAM-INF:BANDWIDTH=100000\nindex-v1-a1.m3u8?t=VIDEOSECRET' + generation + '\n');
  }, async () => {
    const bodies = [];
    for (let run = 0; run < 2; run++) {
      const response = await serveEpisodePlaylist(new Request(ORIGIN + '/?bolum=s01e01'), {}, 's01e01');
      assert.equal(response.status, 200);
      assert.match(response.headers.get('Content-Type'), /mpegurl/);
      assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
      assert.equal(response.headers.get('Cache-Control'), 'no-store');
      const text = await response.text(); bodies.push(text);
      assert.match(text, /^#EXTM3U/);
      assert.ok(!text.includes('VIDEOSECRET') && !text.includes('AUDIOSECRET'));
      const variant = new URL(text.split('\n').find(line => line.startsWith(ORIGIN + '/media')));
      assert.equal(variant.searchParams.get('bolum'), 's01e01');
      assert.equal(Buffer.from(variant.searchParams.get('u'), 'base64url').toString(), address('index-v1-a1.m3u8?t=VIDEOSECRET' + (run + 1)));
      const audio = new URL(text.match(/URI="([^"]+)"/)[1]);
      assert.equal(Buffer.from(audio.searchParams.get('u'), 'base64url').toString(), address('audio.m3u8?t=AUDIOSECRET'));
    }
    assert.equal(calls.length, 6, 'each root request freshly fetches embed, API and master');
    assert.notEqual(bodies[0], bodies[1]);
  });
});

test('variant rewrites segments and initialization URI; Range media is streamed with safe headers', async () => {
  let calls = 0;
  await mocked(async (value, options) => {
    calls++;
    if (new URL(value).pathname.endsWith('.m3u8')) return new Response('#EXTM3U\n#EXT-X-MAP:URI="init.mp4?t=INITSECRET"\n#EXTINF:8,\nseg-1-v1-a1.ts?t=SEGSECRET\n');
    assert.equal(options.headers.Range, 'bytes=0-2');
    assert.equal(options.method, 'GET');
    const body = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([1, 2, 3])); controller.close(); } });
    const response = new Response(body, { status: 206, headers: {
      'Content-Type': 'video/mp2t', 'Content-Range': 'bytes 0-2/100', 'Accept-Ranges': 'bytes',
      'Set-Cookie': 'UPSTREAMCOOKIESECRET', Authorization: 'UPSTREAMAUTHSECRET',
    } });
    response.arrayBuffer = () => { throw new Error('relay must stream, not buffer'); };
    response.text = () => { throw new Error('relay must stream, not buffer'); };
    return response;
  }, async () => {
    const variant = await serveEpisodeMedia(new Request(relay(address('index-v1-a1.m3u8?t=TEST'))));
    assert.equal(variant.status, 200);
    const text = await variant.text();
    assert.match(text, /#EXT-X-MAP:URI="https:\/\/worker\.example\/media\?/);
    const segmentUrl = text.split('\n').find(line => line.startsWith(ORIGIN));
    const response = await serveEpisodeMedia(new Request(segmentUrl, { headers: { Range: 'bytes=0-2', Cookie: 'CLIENTCOOKIE' } }));
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), 'bytes 0-2/100');
    assert.equal(response.headers.get('Accept-Ranges'), 'bytes');
    assert.equal(response.headers.get('Set-Cookie'), null);
    assert.equal(response.headers.get('Authorization'), null);
    assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [1, 2, 3]);
    assert.equal(calls, 2);
  });
});

test('unsupported episode, host, traversal, credentials and malformed Range are rejected without network', async () => {
  let calls = 0;
  await mocked(async () => { calls++; throw new Error('network must not run'); }, async () => {
    assert.equal((await serveEpisodePlaylist(new Request(ORIGIN + '/'), {}, 's01e99')).status, 404);
    for (const url of [
      relay('https://example.com' + DIRECTORY + 'seg.ts'),
      relay(address('seg.ts'), 's01e99'),
      relay('https://cdn.example.invalid' + DIRECTORY + '%2e%2e/seg.ts'),
      relay('https://cdn.example.invalid' + DIRECTORY + '../seg.ts'),
      relay('https://user:pass@cdn.example.invalid' + DIRECTORY + 'seg.ts'),
      relay('https://cdn.example.invalid/hls2/other/seg.ts'),
      relay(address('not-supported.key')),
    ]) {
      const response = await serveEpisodeMedia(new Request(url));
      assert.equal(response.status, 404);
      assert.equal(await response.text(), '');
    }
    assert.equal((await serveEpisodeMedia(new Request(relay(address('seg.ts')), { headers: { Range: 'bytes=1-2,4-5' } }))).status, 404);
    assert.equal(calls, 0);
  });
});

test('every redirect remains in the selected episode directory', async () => {
  let calls = 0;
  await mocked(async () => {
    calls++;
    return new Response(null, { status: 302, headers: { Location: 'https://cdn.example.invalid/hls2/other/seg.ts' } });
  }, async () => {
    const response = await serveEpisodeMedia(new Request(relay(address('seg.ts'))));
    assert.equal(response.status, 404);
    assert.equal(calls, 1);
  });
});

test('upstream errors are cancelled and never returned as raw bodies', async () => {
  let cancelled = 0;
  await mocked(async () => new Response(new ReadableStream({ cancel() { cancelled++; } }), {
    status: 403, headers: { 'Set-Cookie': 'PRIVATECOOKIE', 'Content-Type': 'text/html' },
  }), async () => {
    const response = await serveEpisodeMedia(new Request(relay(address('seg.ts?t=UPSTREAMSECRET'))));
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error, 'media_http_error');
    assert.equal(response.headers.get('Set-Cookie'), null);
    assert.equal(cancelled, 1);
  });
});

test('encrypted playlists are refused and key resources are not fetched', async () => {
  let calls = 0;
  await mocked(async () => { calls++; return new Response('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="secret.key"\n#EXTINF:8,\nseg.ts\n'); }, async () => {
    const response = await serveEpisodeMedia(new Request(relay(address('index.m3u8'))));
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error, 'encrypted_stream_not_supported');
    assert.equal(calls, 1);
  });
});

test('CORS preflight and media HEAD are supported without consuming a media body', async () => {
  let calls = 0;
  await mocked(async (_url, options) => {
    calls++;
    assert.equal(options.method, 'HEAD');
    return new Response(null, { headers: { 'Content-Type': 'video/mp2t', 'Accept-Ranges': 'bytes' } });
  }, async () => {
    assert.equal((await serveEpisodeMedia(new Request(ORIGIN + '/media', { method: 'OPTIONS' }))).status, 404);
    const options = await serveEpisodeMedia(new Request(relay(address('seg.ts')), { method: 'OPTIONS' }));
    assert.equal(options.status, 204);
    assert.equal(calls, 0);
    const head = await serveEpisodeMedia(new Request(relay(address('seg.ts')), { method: 'HEAD' }));
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
    assert.equal(calls, 1);
  });
});

test('a configured secondary CDN remains constrained to the selected episode directory', async () => {
  let calls = 0;
  await mocked(async url => { calls++; assert.equal(new URL(url).hostname, 'edge.example.invalid'); return new Response(null, { headers: { 'Content-Type': 'video/mp2t' } }); }, async () => {
    const url = 'https://edge.example.invalid' + CONFIG.episodes.s01e05.contentDirectory + 'seg.ts';
    const head = await serveEpisodeMedia(new Request(relay(url, 's01e05'), { method: 'HEAD' }));
    assert.equal(head.status, 200);
    assert.equal(calls, 1);
  });
});

test('missing or malformed runtime configuration fails closed before any network request', async () => {
  let calls = 0;
  await mocked(async () => { calls++; throw new Error('network must not run'); }, async () => {
    for (const env of [{}, { SOURCE_CONFIG: 'invalid-json' }]) {
      const entry = await playlist(new Request(ORIGIN + '/?bolum=s01e01'), env, 's01e01');
      assert.equal(entry.status, 503);
      assert.equal((await entry.json()).error, 'source_not_configured');
      const response = await media(new Request(relay(address('seg.ts'))), env);
      assert.equal(response.status, 503);
      assert.equal((await response.json()).error, 'source_not_configured');
    }
    assert.equal(calls, 0);
  });
});
