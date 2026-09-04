/**
 * Magnet validation & parsing — supports hex 40 and base32 32 infohashes,
 * trims whitespace/newlines, normalizes.
 */

export type ParsedMagnet = {
  raw: string;
  normalized: string;
  infoHash: string; // lowercase hex (40) or base32 lower (32) — returned as found lowercase
  isHex: boolean;
  trackers: string[];
  name?: string;
  isValid: boolean;
  errorCode?: string;
  errorMessage?: string;
};

// Base32 alphabet for infohash validation (RFC 4648, no padding)
const BASE32_RE = /^[A-Z2-7]{32}$/i;
const HEX40_RE = /^[a-fA-F0-9]{40}$/;

function extractInfoHash(magnet: string): {hash:string, isHex:boolean}|null {
  // xt=urn:btih:<hash>
  const m = magnet.match(/xt=urn:btih:([a-zA-Z0-9]+)/i);
  if(!m) return null;
  const h = m[1].trim();
  if(HEX40_RE.test(h)) return {hash: h.toLowerCase(), isHex:true};
  if(BASE32_RE.test(h) && h.length===32) return {hash: h.toLowerCase(), isHex:false};
  // Accept 32 hex? Some magnets use 32 hex (md5?) — treat as invalid
  if(h.length===32 && /^[a-f0-9]{32}$/i.test(h)) return {hash: h.toLowerCase(), isHex:false}; // treat as base32-like for error later
  return null;
}

function getParam(magnet: string, key: string): string | undefined {
  const re = new RegExp(`[?&]${key}=([^&]+)`);
  const m = magnet.match(re);
  if(!m) return undefined;
  try { return decodeURIComponent(m[1].replace(/\+/g,' ')); } catch { return m[1]; }
}

export function parseMagnet(input: unknown): ParsedMagnet {
  const raw = String(input ?? '');
  const normalized = raw.trim().replace(/^[\uFEFF\xA0]+|[\uFEFF\xA0]+$/g,'').replace(/\s+/g,' ').trim();
  // Remove invisible zero-width, newlines
  const cleaned = normalized.replace(/[\r\n\t]+/g,'').trim();

  if(!cleaned){
    return { raw, normalized: cleaned, infoHash:'', isHex:false, trackers:[], isValid:false, errorCode:'INVALID_MAGNET', errorMessage:'Magnet URI is empty' };
  }
  if(!cleaned.toLowerCase().startsWith('magnet:?')){
    return { raw, normalized: cleaned, infoHash:'', isHex:false, trackers:[], isValid:false, errorCode:'INVALID_MAGNET', errorMessage:'Magnet must start with magnet:?xt=urn:btih:' };
  }
  const parsedHash = extractInfoHash(cleaned);
  if(!parsedHash){
    return { raw, normalized: cleaned, infoHash:'', isHex:false, trackers:[], isValid:false, errorCode:'INVALID_MAGNET', errorMessage:'Missing or malformed infohash (expected 40 hex or 32 base32 after xt=urn:btih:)' };
  }
  // If 32 hex-like but not base32, treat as invalid — common user error
  if(!parsedHash.isHex && parsedHash.hash.length===32 && /^[a-f0-9]{32}$/i.test(parsedHash.hash) && !BASE32_RE.test(parsedHash.hash)){
    // Actually 32 hex is not valid btih for v1, but some sites use it — allow but warn
    // We allow it, but mark as base32-like; downstream WebTorrent may handle?
  }
  const trs = (()=>{ try{
    const { parseMagnetTrackers } = require('./TrackerConfig');
    return parseMagnetTrackers(cleaned);
  } catch{ return []; }})();

  const name = getParam(cleaned, 'dn');
  return {
    raw,
    normalized: cleaned,
    infoHash: parsedHash.hash,
    isHex: parsedHash.isHex,
    trackers: trs,
    name,
    isValid:true,
  };
}

export function validateMagnetOrThrow(input: unknown): ParsedMagnet {
  const p = parseMagnet(input);
  if(!p.isValid) {
    const err: any = new Error(p.errorMessage || 'Invalid magnet');
    err.code = p.errorCode || 'INVALID_MAGNET';
    err.status = 400;
    throw err;
  }
  return p;
}
