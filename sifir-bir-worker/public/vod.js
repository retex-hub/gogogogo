(() => {
  'use strict';
  const stage = document.getElementById('hlsPlayer');
  const template = document.getElementById('vod-controls-template');
  if (!stage || !template) return;
  let activeVideo;
  const lifecycle = new AbortController();
  const options = { signal: lifecycle.signal };

  function formatTime(value) {
    const seconds = Math.max(0, Math.floor(Number.isFinite(value) ? value : 0));
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor(seconds % 3600 / 60);
    return (hours ? hours + ':' + String(minutes).padStart(2, '0') : String(minutes).padStart(2, '0')) + ':' + String(seconds % 60).padStart(2, '0');
  }

  function attach() {
    const video = stage.querySelector('video');
    const bar = stage.querySelector('.live-controls');
    if (!video || !bar || video === activeVideo) return;
    activeVideo = video;
    stage.setAttribute('data-vod', 'true');
    bar.setAttribute('aria-label', 'Bölüm kontrolleri');
    const nodes = template.content.cloneNode(true);
    const timeline = nodes.querySelector('.vod-timeline');
    const seekButtons = nodes.querySelector('.vod-seek-buttons');
    const range = timeline.querySelector('input');
    const current = timeline.querySelector('[data-vod-current]');
    const duration = timeline.querySelector('[data-vod-duration]');
    const skips = [...seekButtons.querySelectorAll('[data-vod-skip]')];
    bar.prepend(timeline);
    const group = bar.querySelector('.live-control-group:not(.live-display-controls)');
    const volume = group?.querySelector('.live-volume-controls');
    if (group) for (const button of skips) group.insertBefore(button, volume || null);
    else bar.append(seekButtons);
    const badge = bar.querySelector('.live-badge');
    if (badge) { badge.hidden = true; badge.setAttribute('aria-hidden', 'true'); }
    const start = stage.querySelector('.live-start');
    if (start) { start.setAttribute('aria-label', 'Bölümü başlat'); start.title = 'Bölümü başlat'; }

    const playable = () => Number.isFinite(video.duration) && video.duration > 0;
    function update() {
      const ready = playable();
      const total = ready ? video.duration : 0;
      const position = Math.min(total, Math.max(0, Number.isFinite(video.currentTime) ? video.currentTime : 0));
      range.disabled = !ready;
      for (const button of skips) button.disabled = !ready;
      range.max = String(total);
      range.value = String(position);
      range.style.setProperty('--progress', total ? (position / total * 100) + '%' : '0%');
      current.textContent = formatTime(position);
      duration.textContent = ready ? formatTime(total) : '--:--';
      range.setAttribute('aria-valuetext', formatTime(position) + ' / ' + (ready ? formatTime(total) : '--:--'));
    }
    function seek(value) {
      if (!playable()) return;
      video.currentTime = Math.min(video.duration, Math.max(0, value));
      stage.classList.remove('live-controls-idle');
      update();
    }
    range.addEventListener('input', () => seek(Number(range.value)), options);
    range.addEventListener('keydown', event => {
      const target = { ArrowLeft: video.currentTime - 10, ArrowRight: video.currentTime + 10, Home: 0, End: video.duration }[event.key];
      if (target === undefined) return;
      event.preventDefault(); event.stopPropagation(); seek(target);
    }, options);
    for (const button of skips) button.addEventListener('click', () => seek(video.currentTime + Number(button.dataset.vodSkip)), options);
    video.tabIndex = 0;
    video.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
      event.preventDefault(); event.stopPropagation(); seek(video.currentTime + (event.key === 'ArrowLeft' ? -10 : 10));
    }, options);
    for (const event of ['loadedmetadata', 'durationchange', 'timeupdate', 'seeking', 'seeked', 'emptied', 'progress']) video.addEventListener(event, update, options);
    update();
  }

  const observer = new MutationObserver(attach);
  observer.observe(stage, { childList: true, subtree: true });
  attach();
  window.addEventListener('pagehide', () => { observer.disconnect(); lifecycle.abort(); }, { once: true });
})();
