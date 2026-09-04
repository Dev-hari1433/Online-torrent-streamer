/**
 * Central fallback tracker list — deduplicated, validated.
 * Used when magnet has few/no trackers or trackers fail.
 * Supports ws, wss, http, https, udp.
 * Configurable via env TORRENT_TRACKERS (comma-separated).
 */

export const DEFAULT_TRACKERS: string[] = [
  // Lean, verified set (Sept 2026): every entry here was chosen for actual
  // reachability. Dead trackers (openbittorrent, coppersurfer,
  // leechers-paradise, rarbg hosts, acgnxtracker) were removed — announcing to
  // 20 trackers at once only multiplies hung sockets, warnings, and the risk
  // of tripping per-process connection burst limiters, without adding peers.
  // WebSocket trackers (work behind NAT, Docker, browsers)
  'wss://tracker.openwebtorrent.com',
  'wss://tracker.btorrent.xyz',
  'wss://tracker.fastcast.nz',
  // opentrackr: verified reachable over https/http/udp from this environment
  'https://tracker.opentrackr.org/announce',
  'http://tracker.opentrackr.org:1337/announce',
  'udp://tracker.opentrackr.org:1337/announce',
  // Supplementary public trackers
  'udp://open.stealth.si:80/announce',
  'udp://explodie.org:6969/announce',
  'udp://tracker.cyberia.is:6969/announce',
  'udp://tracker.torrent.eu.org:451/announce',
];

export function supportsWebSocketTrackers(): boolean {
  // bittorrent-tracker's ws/wss transport returns WebRTC peers. The Node server
  // deliberately runs with wrtc=false unless an operator supplies a compatible
  // WebRTC implementation and explicitly enables it.
  return process.env.ENABLE_WEBRTC_TRACKERS === '1' || process.env.ENABLE_WEBRTC_TRACKERS === 'true';
}

export function isTrackerSupportedInRuntime(url: string): boolean {
  if (!isValidTracker(url)) return false;
  const protocol = new URL(url).protocol;
  if (protocol === 'ws:' || protocol === 'wss:') return supportsWebSocketTrackers();
  return true;
}

export function getFallbackTrackers(): string[] {
  const env = process.env.TORRENT_TRACKERS;
  if (env) {
    return env.split(',').map(s=>s.trim()).filter(s=> s.length>0 && isTrackerSupportedInRuntime(s));
  }
  return DEFAULT_TRACKERS.filter(isTrackerSupportedInRuntime);
}

export function isValidTracker(url: string): boolean {
  try {
    const u = new URL(url);
    return ['http:','https:','udp:','ws:','wss:'].includes(u.protocol);
  } catch { return false; }
}

export function deduplicateTrackers(list: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for(const t of list){
    const norm = t.trim().replace(/\/+$/,'');
    const key = norm.toLowerCase();
    if(!seen.has(key) && isValidTracker(norm)){
      seen.add(key);
      out.push(norm);
    }
  }
  return out;
}

export function parseMagnetTrackers(magnet: string): string[] {
  try {
    const trs: string[] = [];
    const regex = /[?&]tr=([^&]+)/g;
    let m: RegExpExecArray | null;
    while((m = regex.exec(magnet)) !== null){
      try { trs.push(decodeURIComponent(m[1])); } catch { trs.push(m[1]); }
    }
    return deduplicateTrackers(trs);
  } catch { return []; }
}

export function mergeTrackers(magnetTrackers: string[], fallback: string[] = getFallbackTrackers()): string[] {
  return deduplicateTrackers([...magnetTrackers, ...fallback]).filter(isTrackerSupportedInRuntime);
}
