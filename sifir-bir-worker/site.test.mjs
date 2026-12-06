import test from 'node:test';
import assert from 'node:assert/strict';
import { handleSite } from './site.mjs';

const SOURCE_CONFIG = JSON.stringify({ sourceOrigin: 'https://source.example.invalid',
  embedOrigin: 'https://embed.example.invalid', cdnHosts: ['cdn.example.invalid'], episodes: {
    s01e01: { embedPath: '/embed-private-one.html', contentDirectory: '/hls2/01/00001/private-one/' },
    s01e02: { embedPath: '/embed-private-two.html', contentDirectory: '/hls2/01/00001/private-two/' },
    s02e01: { embedPath: '/embed-private-three.html', contentDirectory: '/hls2/01/00001/private-three/' },
  } });
const env = { SOURCE_CONFIG };
const req = (path = '/', method = 'GET') => new Request('https://edge.example' + path, { method });

test('series page preserves branding, season selection and selected episode without source details', async () => {
  const response = await handleSite(req('/?bolum=s02e01'), env);
  const text = await response.text();
  assert.equal(response.status, 200);
  assert.match(text, /Sıfır Bir/);
  assert.match(text, /Bluflix/);
  assert.match(text, /<option value="2" selected>2\. Sezon<\/option>/);
  assert.match(text, /data-episode="s02e01"/);
  assert.match(text, /data-episode-link="s02e01"[^>]*aria-current="page"/);
  assert.match(text, /\/site\.css/);
  for (const privateValue of ['source.example', 'embed.example', 'cdn.example', 'private-one', 'private-two', 'private-three']) assert.ok(!text.includes(privateValue));
  assert.match(response.headers.get('content-security-policy'), /frame-src 'self'/);
});

test('public episode data publishes labels only', async () => {
  const response = await handleSite(req('/api/episodes'), env);
  const text = await response.text();
  const value = JSON.parse(text);
  assert.deepEqual(value.episodes.map(item => item.code), ['s01e01', 's01e02', 's02e01']);
  assert.deepEqual(Object.keys(value.episodes[0]).sort(), ['code', 'episode', 'season', 'title']);
  assert.ok(!text.includes('example.invalid'));
  assert.ok(!text.includes('private-'));
});

test('unknown selectors and methods stay unavailable; unhandled routes fall through', async () => {
  for (const path of ['/?bolum=s99e99', '/?bolum=s01e01&bolum=s01e02', '/?url=external', '/yayin/', '/api/episodes?url=external']) {
    assert.equal((await handleSite(req(path), env)).status, 404, path);
  }
  assert.equal((await handleSite(req('/', 'POST'), env)).status, 404);
  assert.equal(await handleSite(req('/unknown'), env), null);
  assert.equal(await handleSite(req('/sifir-bir.m3u8?bolum=s01e01'), env), null);
});

test('site assets use only local asset binding and service assets use fixed player paths', async () => {
  const calls = [];
  const bindings = { ...env,
    ASSETS: { fetch: async request => { calls.push(['asset', new URL(request.url).pathname]); return new Response('local-css'); } },
    SPORTS: { fetch: async request => { calls.push(['player', new URL(request.url).pathname]); return new Response('player-js'); } },
  };
  assert.equal(await (await handleSite(req('/site.css?v=1'), bindings)).text(), 'local-css');
  assert.equal(await (await handleSite(req('/live-player.js?v=1'), bindings)).text(), 'player-js');
  assert.equal(await handleSite(req('/assets/secret.json'), bindings), null);
  assert.deepEqual(calls, [['asset', '/site.css'], ['player', '/live-player.js']]);
});

test('player binding gets fixed template and rewrites selected canonical HLS URL', async () => {
  const saved = globalThis.HTMLRewriter;
  const changes = [];
  globalThis.HTMLRewriter = class {
    on(selector, handlers) {
      handlers.element({ setAttribute: (key, value) => changes.push([selector, key, value]),
        setInnerContent: value => changes.push([selector, 'text', value]) });
      return this;
    }
    transform(response) { return response; }
  };
  const calls = [];
  try {
    const response = await handleSite(req('/yayin/?bolum=s01e02'), { ...env,
      SPORTS: { fetch: async request => { calls.push(new URL(request.url)); return new Response('<main id="hlsPlayer"></main>'); } },
    });
    assert.equal(response.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].pathname, '/hls-player/');
    assert.ok(changes.some(([selector, key, value]) => selector === 'main#hlsPlayer' && key === 'data-manifest'
      && value === 'https://edge.example/sifir-bir.m3u8?bolum=s01e02'));
    assert.ok(changes.some(([, key, value]) => key === 'text' && value.includes('1. Sezon · 2. Bölüm')));
    assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'self'/);
  } finally { if (saved === undefined) delete globalThis.HTMLRewriter; else globalThis.HTMLRewriter = saved; }
});

test('HEAD renders headers without a document body', async () => {
  const response = await handleSite(req('/', 'HEAD'), env);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '');
});
