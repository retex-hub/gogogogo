import { getEpisodes } from './episodes.mjs';
import { createPlayerManifestUrl } from './playback.mjs';

const PLAYER_ASSETS = new Set(['/styles.css', '/tv-layout.js', '/live-player.js', '/hls-playback.js', '/assets/hls.min.js']);
const SITE_ASSETS = new Set(['/site.css', '/site.js', '/vod.css', '/vod.js', '/assets/brand.png', '/assets/Poppins-Regular.ttf', '/assets/Poppins-SemiBold.ttf']);
const PAGE_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const PLAYER_CSP = "default-src 'none'; script-src 'self'; worker-src blob:; style-src 'self' 'unsafe-inline'; connect-src 'self' https:; media-src blob: https:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
const missing = () => new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
const reading = request => request.method === 'GET' || request.method === 'HEAD';
const escape = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const pageTitle = env => env?.PAGE_TITLE?.trim() || '4079';

function metadata(env) {
  return Object.keys(getEpisodes(env)).sort().map(code => ({ code,
    season: Number(code.slice(1, 3)), episode: Number(code.slice(4, 6)),
    title: Number(code.slice(1, 3)) + '. Sezon · ' + Number(code.slice(4, 6)) + '. Bölüm',
  }));
}

function selectedEpisode(url, episodes, optional = false) {
  const keys = [...url.searchParams.keys()];
  if (keys.some(key => key !== 'bolum') || keys.length > 1) return null;
  const code = url.searchParams.get('bolum') || (optional ? episodes[0]?.code : null);
  return episodes.find(item => item.code === code) || null;
}

function htmlResponse(request, html, policy = PAGE_CSP, status = 200) {
  return new Response(request.method === 'HEAD' ? null : html, { status, headers: {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store',
    'Content-Security-Policy': policy, 'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow',
  } });
}

function playerUnavailable(request, status) {
  return htmlResponse(request, '<!doctype html><html lang="tr"><meta charset="utf-8"><title>Bölüm açılamadı</title><body data-player-unavailable style="background:#090809;color:#f9f4f5"><p>Bölüm şu anda açılamadı.</p></body></html>', PLAYER_CSP, status);
}

async function readStylesheet(request, env, path) {
  if (request.method !== 'GET' || !env?.ASSETS?.fetch) return '';
  try {
    const response = await env.ASSETS.fetch(new Request(new URL(path, request.url)));
    if (!response.ok || !/^text\/css\b/i.test(response.headers.get('Content-Type') || '')) {
      await response.body?.cancel();
      return '';
    }
    const css = await response.text();
    return /<\/style/i.test(css) ? '' : css.trim();
  } catch { return ''; }
}

async function renderPage(request, env, episode, episodes) {
  const title = escape(pageTitle(env));
  const brand = escape(env?.BRAND_TITLE?.trim() || '');
  const brandSuffix = brand ? ' · ' + brand : '';
  let stylesheet = '<link rel="stylesheet" href="/site.css?v=2">';
  let policy = PAGE_CSP;
  const css = await readStylesheet(request, env, '/site.css');
  if (css) {
    const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
    stylesheet = `<style nonce="${nonce}">${css}</style>`;
    policy = PAGE_CSP.replace("style-src 'self'", `style-src 'self' 'nonce-${nonce}'`);
  }
  const seasons = [...new Set(episodes.map(item => item.season))];
  const options = seasons.map(season => `<option value="${season}"${season === episode.season ? ' selected' : ''}>${season}. Sezon</option>`).join('');
  const links = episodes.map(item => `<li data-season="${item.season}"${item.season === episode.season ? '' : ' hidden'}><a href="/?bolum=${item.code}" data-episode-link="${item.code}" data-title="${escape(item.title)}"${item.code === episode.code ? ' aria-current="page"' : ''}><span class="episode-number">${String(item.episode).padStart(2, '0')}</span><span>${item.episode}. Bölüm</span><span class="episode-play" aria-hidden="true">▶</span></a></li>`).join('');
  return htmlResponse(request, `<!doctype html>
<html lang="tr">
<head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="theme-color" content="#090809"><meta name="robots" content="noindex,nofollow">
  <title>${title} · ${escape(episode.title)}${brandSuffix}</title>
  <link rel="icon" type="image/png" href="/assets/brand.png">
  ${stylesheet}<script src="/site.js?v=3" defer></script>
</head>
<body data-episode="${episode.code}" data-page-title="${title}" data-brand-title="${brand}">
  <header class="site-header"><div class="shell header-inner"><img class="brand" src="/assets/brand.png" width="1984" height="793" alt="${brand}"></div></header>
  <main class="shell">
    <div class="series-heading"><div><p class="eyebrow">DİZİ</p><h1>${title}</h1></div><p id="current-episode">${escape(episode.title)}</p></div>
    <div class="watch-layout">
      <section class="player" id="player" aria-label="${title} oynatıcı">
        <div class="stage" id="stage"><div class="standby" aria-hidden="true"></div><div class="stage-action" id="stage-action"><span class="spinner" id="spinner" aria-hidden="true"></span><div class="message" id="unavailable-message" hidden><p>Bölüm şu anda açılamadı.</p><button type="button" class="action-button" id="retry">Yeniden dene</button></div></div></div>
        <p class="visually-hidden" id="status" role="status" aria-live="polite">Bölüm hazırlanıyor…</p>
        <noscript><p class="script-notice">Oynatıcı için JavaScript’i etkinleştirin.</p></noscript>
      </section>
      <aside class="channel-panel" aria-label="Sezonlar ve bölümler">
        <div class="season-control"><label for="season-select">Sezon seç</label><select id="season-select">${options}</select></div>
        <nav class="channels" aria-label="Bölümler"><ul id="episodes-list">${links}</ul></nav>
      </aside>
    </div>
  </main>
</body></html>`, policy);
}

function serviceRequest(env, path, query = '', method = 'GET') {
  if (typeof env?.SPORTS?.fetch !== 'function') return Promise.resolve(new Response(null, { status: 503 }));
  // Only this fixed service binding receives requests; callers cannot choose a host.
  const url = new URL(path, env.PLAYER_ORIGIN || 'https://player.example.invalid');
  url.search = query;
  return env.SPORTS.fetch(new Request(url, { method, redirect: 'manual' }));
}

async function renderPlayer(request, env, episode) {
  const title = pageTitle(env);
  const manifest = await createPlayerManifestUrl(request, env, episode.code);
  const [upstream, css] = await Promise.all([
    serviceRequest(env, '/hls-player/', 'id=selcukbeinsports1&provider=teletv'),
    readStylesheet(request, env, '/vod.css'),
  ]);
  if (!upstream.ok) { await upstream.body?.cancel(); return playerUnavailable(request, 502); }
  // The shared player may create its status badge before the VOD script runs.
  const vodStyle = '<style>.live-badge{display:none!important}' + css + '</style>'
    + (css ? '' : '<link rel="stylesheet" href="/vod.css?v=2">');
  const rewritten = new HTMLRewriter()
    .on('title', { element(node) { node.setInnerContent(title + ' · ' + episode.title); } })
    .on('head', { element(node) { node.append(vodStyle, { html: true }); } })
    .on('body', { element(node) { node.append(VOD_TEMPLATE + '<script src="/vod.js?v=2" defer></script>', { html: true }); } })
    .on('main#hlsPlayer', { element(node) { node.setAttribute('data-manifest', String(manifest)); node.setAttribute('aria-label', title + ' ' + episode.title); node.setAttribute('data-vod', 'true'); } })
    .on('.live-title', { element(node) { node.setInnerContent(title + ' · ' + episode.title); } })
    .on('.frame-loading span:nth-child(2)', { element(node) { node.setInnerContent('Bölüm hazırlanıyor…'); } })
    .transform(upstream);
  const headers = new Headers(rewritten.headers);
  headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('Content-Security-Policy', PLAYER_CSP);
  headers.set('Cache-Control', 'private, no-store');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.delete('Content-Length');
  return new Response(request.method === 'HEAD' ? null : rewritten.body, { status: rewritten.status, headers });
}

const VOD_TEMPLATE = `<template id="vod-controls-template"><div class="vod-timeline"><span class="vod-time" data-vod-current>00:00</span><input id="vod-seek" class="vod-seek" type="range" min="0" max="0" step="0.1" value="0" disabled aria-label="Bölümde ileri veya geri sar"><span class="vod-time" data-vod-duration>--:--</span></div><div class="vod-seek-buttons"><button type="button" class="live-control-button vod-skip" data-vod-skip="-10" disabled aria-label="10 saniye geri" title="10 saniye geri"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 7a8 8 0 1 1-2 9M6 3v5H1"/><text x="12" y="16" text-anchor="middle">10</text></svg></button><button type="button" class="live-control-button vod-skip" data-vod-skip="10" disabled aria-label="10 saniye ileri" title="10 saniye ileri"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 7a8 8 0 1 0 2 9M18 3v5h5"/><text x="12" y="16" text-anchor="middle">10</text></svg></button></div></template>`;

export async function handleSite(request, env = {}) {
  const url = new URL(request.url), path = url.pathname;
  const page = path === '/' || path === '/index.html';
  const player = path === '/yayin/' || path === '/yayin';
  const catalog = path === '/api/episodes';
  if (!page && !player && !catalog && !SITE_ASSETS.has(path) && !PLAYER_ASSETS.has(path)) return null;
  if (!reading(request)) return missing();
  if (SITE_ASSETS.has(path)) {
    if (typeof env?.ASSETS?.fetch !== 'function') return missing();
    const response = await env.ASSETS.fetch(request);
    return response.ok ? response : missing();
  }
  if (PLAYER_ASSETS.has(path)) return serviceRequest(env, path, url.search, request.method);
  try {
    const episodes = metadata(env);
    if (catalog) {
      if (url.search) return missing();
      return new Response(request.method === 'HEAD' ? null : JSON.stringify({ title: pageTitle(env), episodes }), { headers: {
        'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      } });
    }
    const episode = selectedEpisode(url, episodes, page);
    if (!episode) return missing();
    return page ? await renderPage(request, env, episode, episodes) : await renderPlayer(request, env, episode);
  } catch {
    if (player) return playerUnavailable(request, 503);
    return new Response(null, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
}
