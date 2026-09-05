import os from 'os';

function endpoint(address: string): { host: string; port: number } | null {
  try {
    const url = new URL(`tcp://${address}`);
    return { host: url.hostname.replace(/^\[|\]$/g, '').replace(/^::ffff:/, ''), port: Number(url.port) };
  } catch { return null; }
}

/** Reject our own listening endpoint before opening a socket or scheduling retries. */
export function installPeerAddressGuard(torrent: any, client: any): void {
  if (typeof torrent._validAddr !== 'function') return;
  const localHosts = new Set(['127.0.0.1', '::1', '0.0.0.0', '::']);
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const entry of addresses || []) {
      const parsed = endpoint(`${entry.family === 'IPv6' ? `[${entry.address}]` : entry.address}:1`);
      if (parsed) localHosts.add(parsed.host);
    }
  }
  const validAddress = torrent._validAddr.bind(torrent);
  torrent._validAddr = (address: string) => {
    const parsed = endpoint(address);
    if (parsed && parsed.port === client.torrentPort && localHosts.has(parsed.host)) return false;
    return validAddress(address);
  };
  // WebTorrent 3's Peer.onHandshake checks swarm.peerId, while Torrent itself
  // only stores client.peerId. Supplying it makes the native pre-wire self
  // handshake check effective, including NAT hairpin addresses.
  torrent.peerId = client.peerId;
}
