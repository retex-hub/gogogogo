// Provider details are supplied by runtime secrets, never by request parameters.
export class ProviderConfigError extends Error {
  constructor(code = 'source_config_invalid') { super(code); this.code = code; }
}

const hostname = value => typeof value === 'string' && value.length <= 253
  && /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(value) && !/^\d+(?:\.\d+){3}$/.test(value)
  && value !== 'localhost' && !/\.(?:localhost|local|internal|lan)$/i.test(value);

function origin(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash
        || url.pathname !== '/' || !hostname(url.hostname)) throw new Error();
    return url.origin;
  } catch { throw new ProviderConfigError(); }
}

export function parseProviderConfig(value) {
  if (typeof value !== 'string' || !value) throw new ProviderConfigError('source_config_required');
  if (value.length > 32768) throw new ProviderConfigError();
  let data;
  try { data = JSON.parse(value); } catch { throw new ProviderConfigError(); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new ProviderConfigError();
  const sourceOrigin = origin(data.sourceOrigin), embedOrigin = origin(data.embedOrigin);
  if (!Array.isArray(data.cdnHosts) || !data.cdnHosts.length || data.cdnHosts.length > 16
      || !data.cdnHosts.every(hostname)) throw new ProviderConfigError();
  if (!data.episodes || typeof data.episodes !== 'object' || Array.isArray(data.episodes)) throw new ProviderConfigError();
  const entries = Object.entries(data.episodes);
  if (!entries.length || entries.length > 100) throw new ProviderConfigError();
  const episodes = Object.create(null);
  for (const [key, item] of entries) {
    if (!/^s\d{2}e\d{2}$/.test(key) || !item || typeof item !== 'object'
        || typeof item.embedPath !== 'string' || !/^\/embed(?:-|\/)[A-Za-z0-9_./-]+$/.test(item.embedPath)
        || /(?:^|\/)\.{1,2}(?:\/|$)/.test(item.embedPath)
        || typeof item.contentDirectory !== 'string'
        || !/^\/hls2\/\d{1,5}\/\d{1,10}\/[A-Za-z0-9_\-]{1,80}\/$/.test(item.contentDirectory)) throw new ProviderConfigError();
    episodes[key] = Object.freeze({ embedUrl: embedOrigin + item.embedPath, contentDirectory: item.contentDirectory });
  }
  const catalog = data.catalog === undefined ? Object.keys(episodes) : data.catalog;
  if (!Array.isArray(catalog) || catalog.length > 100 || !catalog.every(code => typeof code === 'string' && /^s\d{2}e\d{2}$/.test(code))) throw new ProviderConfigError();
  return Object.freeze({ sourceOrigin, embedOrigin, cdnHosts: Object.freeze([...new Set(data.cdnHosts.map(h => h.toLowerCase()))]), catalog: Object.freeze([...new Set(catalog)].sort()),
    episodes: Object.freeze(episodes) });
}
