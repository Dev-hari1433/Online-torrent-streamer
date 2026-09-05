// Bounded, in-memory public-swarm diagnostic. Never selects payload pieces.
// node scripts/swarm-smoke.cjs [infoHash] [tcp|utp] [0|1]
const { setTimeout: delay } = require('node:timers/promises');

(async () => {
  const [{ default: WebTorrent }, { default: MemoryStore }, { default: parseTorrent }] = await Promise.all([
    import('webtorrent'), import('memory-chunk-store'), import('parse-torrent'),
  ]);
  let hash = process.argv[2];
  let announce = ['https://tracker.opentrackr.org/announce', 'udp://tracker.opentrackr.org:1337/announce'];
  if (hash?.endsWith('.torrent')) {
    const parsed = await parseTorrent(require('node:fs').readFileSync(hash));
    hash = parsed.infoHash;
    announce.push(...parsed.announce);
  }
  if (!hash || hash === 'ubuntu') {
    const response = await fetch('https://releases.ubuntu.com/24.04/ubuntu-24.04.4-desktop-amd64.iso.torrent', { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`Official torrent fetch: ${response.status}`);
    const parsed = await parseTorrent(Buffer.from(await response.arrayBuffer()));
    hash = parsed.infoHash;
    announce.push(...parsed.announce);
  }
  if (!/^[a-f0-9]{40}$/i.test(hash)) throw new Error('Expected a 40-character infoHash');
  const started = Date.now();
  const client = new WebTorrent({
    dht: { bootstrap: ['dht.libtorrent.org:25401', 'router.bt.ouinet.work:6881', 'router.bitcomet.com:6881', 'dht.aelitis.com:6881'] },
    tracker: { wrtc: false }, lsd: false, natUpnp: false, natPmp: false,
    maxConns: 80, utp: process.argv[3] === 'utp', secure: Number(process.argv[4] ?? 1),
  });
  const failures = {};
  let candidates = 0, handshakes = 0, metadataMs = null;
  const torrent = client.add(`magnet:?xt=urn:btih:${hash}`, { deselect: true, store: MemoryStore, announce });
  const register = torrent._registerPeer;
  torrent._registerPeer = function(peer) {
    const destroy = peer.destroy;
    peer.destroy = function(error) {
      if (!this.destroyed && error) {
        const reason = error.code || error.message;
        failures[reason] = (failures[reason] || 0) + 1;
      }
      return destroy.call(this, error);
    };
    return register.call(this, peer);
  };
  torrent.on('peer', () => candidates++);
  torrent.on('wire', () => handshakes++);
  torrent.on('metadata', () => { metadataMs = Date.now() - started; });
  torrent.on('warning', e => { const k = e.cause?.code || e.message; failures[k] = (failures[k] || 0) + 1; });
  const snapshot = () => ({ hash, elapsedMs: Date.now() - started, utp: client.utp, secure: client.secure,
    dhtNodes: client.dht.nodes.count(), candidates, handshakes, metadataMs,
    connected: torrent.numPeers, pending: torrent._numPending, queued: torrent._numQueued,
    downloaded: torrent.downloaded, failures });
  try {
    for (let i = 0; i < 9 && metadataMs === null; i++) {
      await delay(5000);
      console.log(JSON.stringify(snapshot()));
    }
  } finally {
    console.log('RESULT', JSON.stringify(snapshot()));
    await Promise.race([new Promise(r => client.destroy(r)), delay(3000)]);
  }
  process.exit(metadataMs !== null ? 0 : 2);
})().catch(error => { console.error(error); process.exit(1); });
