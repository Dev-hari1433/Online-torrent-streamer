/**
 * Adjusts one WebTorrent torrent for streaming on small machines. All hooks are
 * optional so library upgrades or test doubles without them keep working.
 */
export function tuneTorrentEngine(torrent: any, client: any): void {
  // Every session starts in a new, empty folder. Checking for existing data
  // would create a job and an error per piece: hundreds of MB for a torrent
  // with several hundred thousand pieces.
  if (typeof torrent._verifyPieces === 'function') {
    torrent._verifyPieces = (cb: (err: Error | null) => void) => queueMicrotask(() => cb(null));
  }

  // Counts how rare each piece is, for "rarest first". Streaming requests
  // pieces in order, so skip pieces x peers work whenever a peer joins.
  torrent.once?.('metadata', () => {
    if (torrent._rarityMap) torrent._rarityMap.recalculate = () => {};
  });

  // Encrypted handshakes are expensive, but some peers insist on them. With
  // encryption off, try plain first and encrypted on the reconnect.
  if (!client.secure && typeof torrent._addPeer === 'function') {
    const addPeer = torrent._addPeer;
    const tried = new Set<string>();
    torrent._addPeer = function addPeerWithFallback(peer: any, ...rest: any[]) {
      const repeat = typeof peer === 'string' && tried.has(peer);
      if (typeof peer === 'string' && tried.size < 5000) tried.add(peer);
      if (!repeat || this._peers?.has?.(peer)) return addPeer.call(this, peer, ...rest);
      client.secure = 1;
      try { return addPeer.call(this, peer, ...rest); } finally { client.secure = 0; }
    };
  }
}
