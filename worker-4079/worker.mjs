import { getEpisodes } from './episodes.mjs';
import { serveEpisodePlaylist, serveEpisodeMedia, serveResolvedPlaylist } from './playback.mjs';
import { handleSite } from './site.mjs';

const CORS = { 'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS', 'Access-Control-Allow-Headers': 'Range',
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

function empty(status, extraHeaders = {}) {
  return new Response(null, { status, headers: { ...CORS, ...extraHeaders } });
}

function selector(url, media) {
  const keys = [...url.searchParams.keys()];
  if (keys.length !== (media ? 2 : 1) || keys.some(key => !(media ? ['bolum', 'u'] : ['bolum']).includes(key))
      || url.searchParams.getAll('bolum').length !== 1) return null;
  const code = url.searchParams.get('bolum');
  if (!/^s\d{2}e\d{2}$/.test(code || '')) return null;
  if (media) {
    const value = url.searchParams.get('u');
    if (url.searchParams.getAll('u').length !== 1 || !value || value.length > 6000
        || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  }
  return code;
}

export default {
  async fetch(request, env) {
    const page = await handleSite(request, env);
    if (page) return page;
    const url = new URL(request.url);
    if (url.pathname === '/watch.m3u8') return serveResolvedPlaylist(request, env);
    const media = url.pathname === '/media';
    const playlistPath = env?.PLAYLIST_PATH || '/4079.m3u8';
    if ((!media && url.pathname !== playlistPath) || !['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return empty(404);
    const code = selector(url, media);
    if (!code) return empty(404);
    let episodes;
    try { episodes = getEpisodes(env); }
    catch { return empty(503); }
    if (!Object.hasOwn(episodes, code)) return empty(404);
    if (media) {
      try { return await serveEpisodeMedia(request, env); }
      catch { return empty(502); }
    }
    if (request.method === 'OPTIONS') return empty(204);
    if (typeof env?.PLAYBACK_LIMIT?.limit !== 'function') return empty(503);
    let decision;
    try { decision = await env.PLAYBACK_LIMIT.limit({ key: 'playback-' + code }); }
    catch { return empty(503); }
    if (typeof decision?.success !== 'boolean') return empty(503);
    if (!decision.success) return empty(429, { 'Retry-After': '60' });
    try { return await serveEpisodePlaylist(request, env, code); }
    catch { return empty(502); }
  },
};
