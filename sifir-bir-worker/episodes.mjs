import { parseProviderConfig } from '../source-check/provider-config.mjs';

let cachedValue, cachedConfig;

export function sourceConfig(env = {}) {
  const value = env?.SOURCE_CONFIG;
  if (typeof value === 'string' && value === cachedValue && cachedConfig) return cachedConfig;
  const config = parseProviderConfig(value);
  cachedValue = value; cachedConfig = config;
  return config;
}

export function getEpisodes(env = {}) {
  return sourceConfig(env).episodes;
}
