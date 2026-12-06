(() => {
  'use strict';
  const player = document.getElementById('player');
  const stage = document.getElementById('stage');
  const status = document.getElementById('status');
  const spinner = document.getElementById('spinner');
  const unavailable = document.getElementById('unavailable-message');
  const season = document.getElementById('season-select');
  const links = [...document.querySelectorAll('[data-episode-link]')];
  const { pageTitle, brandTitle } = document.body.dataset;
  let episode = document.body.dataset.episode;
  let frame, timeout;
  const states = { loading: 'Bölüm hazırlanıyor…', ready: 'Bölüm hazır', playing: 'Oynatılıyor', error: 'Bölüm bağlantısı kurulamadı' };

  function displayState(state) {
    player.dataset.state = state;
    status.textContent = states[state];
    spinner.hidden = state !== 'loading';
    unavailable.hidden = state !== 'error';
    if (frame) frame.hidden = state === 'error';
  }
  function expandPlayer(expanded) {
    player.classList.toggle('is-fullscreen', expanded);
    document.body.classList.toggle('player-expanded', expanded);
  }
  function stopTimer() { clearTimeout(timeout); }
  function awaitPlayer() {
    stopTimer(); displayState('loading');
    const current = frame;
    timeout = setTimeout(() => { if (frame === current) displayState('error'); }, 25000);
  }
  function stopPlayer() {
    stopTimer(); const old = frame; frame = null; old?.remove(); expandPlayer(false);
  }
  function filterSeason(value) {
    season.value = String(value);
    for (const row of document.querySelectorAll('#episodes-list > li')) row.hidden = row.dataset.season !== String(value);
  }
  function startPlayer(code) {
    const selected = links.find(link => link.dataset.episodeLink === code);
    if (!selected) return;
    stopPlayer(); episode = code;
    document.body.dataset.episode = code;
    const title = selected.dataset.title;
    filterSeason(Number(code.slice(1, 3)));
    document.getElementById('current-episode').textContent = title;
    document.title = [pageTitle, title, brandTitle].filter(Boolean).join(' · ');
    for (const link of links) {
      if (link === selected) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    const next = document.createElement('iframe');
    next.title = pageTitle + ' · ' + title + ' oynatıcısı';
    next.allow = 'autoplay; fullscreen; picture-in-picture';
    next.allowFullscreen = true;
    next.addEventListener('error', () => { if (frame === next) { stopTimer(); displayState('error'); } });
    next.addEventListener('load', () => {
      if (frame === next && next.contentDocument?.body?.hasAttribute('data-player-unavailable')) {
        stopTimer();
        displayState('error');
      }
    });
    next.src = '/yayin/?' + new URLSearchParams({ bolum: code });
    frame = next;
    stage.insertBefore(next, document.getElementById('stage-action'));
    awaitPlayer();
  }
  window.addEventListener('message', event => {
    if (!frame || event.origin !== location.origin || event.source !== frame.contentWindow || event.data?.type !== 'bf-tv-hls') return;
    const { state, expanded } = event.data;
    if (state === 'fullscreen' && typeof expanded === 'boolean') expandPlayer(expanded);
    else if (state === 'loading') awaitPlayer();
    else if (['ready', 'playing', 'error', 'denied'].includes(state)) { stopTimer(); displayState(state === 'denied' ? 'error' : state); }
  });
  document.getElementById('episodes-list').addEventListener('click', event => {
    const link = event.target.closest('[data-episode-link]');
    if (!link) return;
    event.preventDefault(); history.pushState(null, '', link.href); startPlayer(link.dataset.episodeLink);
  });
  season.addEventListener('change', () => {
    filterSeason(season.value);
    const first = links.find(link => Number(link.dataset.episodeLink.slice(1, 3)) === Number(season.value));
    if (first) { history.pushState(null, '', first.href); startPlayer(first.dataset.episodeLink); }
  });
  document.getElementById('retry').addEventListener('click', () => startPlayer(episode));
  document.addEventListener('keydown', event => { if (event.key === 'Escape') expandPlayer(false); });
  window.addEventListener('popstate', () => startPlayer(new URLSearchParams(location.search).get('bolum') || links[0]?.dataset.episodeLink));
  window.addEventListener('pagehide', event => { if (!event.persisted) stopPlayer(); });
  startPlayer(episode);
})();
