(() => {
  'use strict';
  const stage = document.getElementById('hlsPlayer');
  const template = document.getElementById('vod-controls-template');
  if (!stage || !template) return;
  let activeBar, activeVideo, lifecycle;

  function formatTime(value) {
    const seconds = Math.max(0, Math.floor(Number.isFinite(value) ? value : 0));
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor(seconds % 3600 / 60);
    return (hours ? hours + ':' + String(minutes).padStart(2, '0') : String(minutes).padStart(2, '0')) + ':' + String(seconds % 60).padStart(2, '0');
  }

  function attach() {
    const video = stage.querySelector('video');
    const bar = stage.querySelector('.live-controls');
    if (!bar || (bar === activeBar && video === activeVideo)) return;
    lifecycle?.abort();
    lifecycle = new AbortController();
    const options = { signal: lifecycle.signal };
    activeBar = bar;
    activeVideo = video;
    bar.setAttribute('aria-label', 'Bölüm kontrolleri');
    if (!bar.querySelector('.vod-timeline')) {
      const nodes = template.content.cloneNode(true);
      bar.prepend(nodes.querySelector('.vod-timeline'));
      const seekButtons = nodes.querySelector('.vod-seek-buttons');
      const group = bar.querySelector('.live-control-group:not(.live-display-controls)');
      const volume = group?.querySelector('.live-volume-controls');
      if (group) {
        for (const button of [...seekButtons.children]) group.insertBefore(button, volume || null);
      } else bar.append(seekButtons);
    }
    const timeline = bar.querySelector('.vod-timeline');
    const range = timeline.querySelector('input');
    const current = timeline.querySelector('[data-vod-current]');
    const duration = timeline.querySelector('[data-vod-duration]');
    const skips = [...bar.querySelectorAll('[data-vod-skip]')];
    bar.querySelector('.live-badge')?.remove();
    const start = stage.querySelector('.live-start');
    if (start) { start.setAttribute('aria-label', 'Bölümü başlat'); start.title = 'Bölümü başlat'; }

    if (!video) return;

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
  window.addEventListener('pagehide', () => { observer.disconnect(); lifecycle?.abort(); }, { once: true });
})();
