const encoder = new TextEncoder();
const context = encoder.encode('playback-ticket-v1');
const MAX_TICKET = 6000;
let cachedSecret, cachedKey;

export class PlaybackTicketError extends Error {
  constructor(code, status = 404) { super(code); this.code = code; this.status = status; }
}

export function requirePlaybackSecret(env) {
  if (typeof env?.PLAYBACK_SECRET !== 'string' || !/^[a-fA-F0-9]{64}$/.test(env.PLAYBACK_SECRET)) {
    throw new PlaybackTicketError('playback_not_configured', 503);
  }
}

async function keyFor(env) {
  requirePlaybackSecret(env);
  if (cachedSecret !== env.PLAYBACK_SECRET) {
    cachedSecret = env.PLAYBACK_SECRET;
    const bytes = Uint8Array.from(cachedSecret.match(/../g), part => parseInt(part, 16));
    cachedKey = crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
  }
  return cachedKey;
}

function encode(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decode(value) {
  if (typeof value !== 'string' || value.length < 40 || value.length > MAX_TICKET || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new PlaybackTicketError('playback_ticket_invalid');
  }
  try {
    const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4));
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
    if (bytes.length <= 28 || encode(bytes) !== value) throw new Error();
    return bytes;
  } catch { throw new PlaybackTicketError('playback_ticket_invalid'); }
}

function checked(value, now) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype
      || Object.keys(value).sort().join(',') !== 'c,e,k,u,v' || value.v !== 1
      || !['entry', 'media'].includes(value.k) || typeof value.c !== 'string' || !/^s\d{2}e\d{2}$/.test(value.c)
      || typeof value.u !== 'string' || !value.u || value.u.length > 4096
      || !Number.isInteger(value.e) || value.e <= now || value.e > now + (value.k === 'entry' ? 180 : 7200) + 30) {
    throw new PlaybackTicketError('playback_ticket_invalid');
  }
  return value;
}

export async function sealPlaybackTicket(value, env, { now = Math.floor(Date.now() / 1000) } = {}) {
  const key = await keyFor(env);
  checked(value, now);
  const text = encoder.encode(JSON.stringify(value));
  if (text.byteLength > 4400) throw new PlaybackTicketError('playback_ticket_invalid');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: context }, key, text));
  const bytes = new Uint8Array(iv.length + ciphertext.length);
  bytes.set(iv); bytes.set(ciphertext, iv.length);
  const token = encode(bytes);
  if (token.length > MAX_TICKET) throw new PlaybackTicketError('playback_ticket_invalid');
  return token;
}

export async function openPlaybackTicket(token, env, { now = Math.floor(Date.now() / 1000) } = {}) {
  const key = await keyFor(env);
  const bytes = decode(token);
  try {
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData: context }, key, bytes.subarray(12));
    return checked(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)), now);
  } catch { throw new PlaybackTicketError('playback_ticket_invalid'); }
}
