import { parseMagnetTrackers } from './TrackerConfig';

export type ParsedMagnet = {
  raw: string;
  normalized: string;
  infoHash: string; // Canonical 40-character hexadecimal BTIH.
  isHex: boolean; // Whether the original value was hexadecimal.
  trackers: string[];
  name?: string;
  isValid: boolean;
  errorCode?: string;
  errorMessage?: string;
};

function decodeHash(value: string): { hash: string; isHex: boolean } | null {
  if (/^[a-f0-9]{40}$/i.test(value)) return { hash: value.toLowerCase(), isHex: true };
  if (!/^[a-z2-7]{32}$/i.test(value)) return null;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bytes: number[] = [];
  let bits = 0, acc = 0;
  for (const char of value.toUpperCase()) {
    acc = (acc << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((acc >>> bits) & 255);
      acc &= (1 << bits) - 1;
    }
  }
  return { hash: Buffer.from(bytes).toString('hex'), isHex: false };
}

/** Preserve tr/x.pe/xs/ws parameters while normalizing BTIH for cache/dedup. */
export function parseMagnet(input: unknown): ParsedMagnet {
  const raw = typeof input === 'string' ? input : '';
  const cleaned = raw.trim().replace(/[\u200B-\u200D\uFEFF\r\n\t]/g, '');
  const invalid = (message: string): ParsedMagnet => ({
    raw, normalized: cleaned, infoHash: '', isHex: false, trackers: [],
    isValid: false, errorCode: 'INVALID_MAGNET', errorMessage: message,
  });
  if (!/^magnet:\?/i.test(cleaned)) return invalid('Expected a magnet:? URI');
  const params = new URLSearchParams(cleaned.slice(cleaned.indexOf('?') + 1));
  const topic = params.getAll('xt').find(value => /^urn:btih:/i.test(value));
  const hash = topic ? decodeHash(topic.slice(9)) : null;
  if (!hash) return invalid('Missing or malformed BTIH: expected 40 hex or 32 base32 characters');
  const topics = params.getAll('xt');
  params.delete('xt');
  params.append('xt', `urn:btih:${hash.hash}`);
  for (const extra of topics) if (!/^urn:btih:/i.test(extra)) params.append('xt', extra);
  // magnet-uri (used by WebTorrent) decodes tr/xs but expects literal colons
  // in xt and x.pe. Accept escaped user input, then emit its supported form.
  const normalized = `magnet:?${Array.from(params, ([key, value]) => {
    let encoded = encodeURIComponent(value);
    if (key === 'xt' || key === 'x.pe') encoded = encoded.replace(/%3A/gi, ':').replace(/%5B/gi, '[').replace(/%5D/gi, ']');
    return `${encodeURIComponent(key)}=${encoded}`;
  }).join('&')}`;
  return {
    raw, normalized, infoHash: hash.hash, isHex: hash.isHex,
    trackers: parseMagnetTrackers(normalized), name: params.get('dn') || undefined, isValid: true,
  };
}

export function validateMagnetOrThrow(input: unknown): ParsedMagnet {
  const parsed = parseMagnet(input);
  if (!parsed.isValid) {
    const error: any = new Error(parsed.errorMessage);
    error.code = 'INVALID_MAGNET';
    error.status = 400;
    throw error;
  }
  return parsed;
}
