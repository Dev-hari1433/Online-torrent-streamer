// Public Ubuntu metadata only. The backend deselects non-video files, so this
// must not request any ISO pieces. Never use a user's descriptor for this check.
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const base = process.env.TEST_SERVER_URL || 'http://127.0.0.1:5000';
(async () => {
  const { default: parseTorrent } = await import('parse-torrent');
  const descriptor = await fetch('https://releases.ubuntu.com/24.04/ubuntu-24.04.4-desktop-amd64.iso.torrent', { signal: AbortSignal.timeout(15000) });
  assert.equal(descriptor.ok, true);
  const meta = await parseTorrent(Buffer.from(await descriptor.arrayBuffer()));
  const magnet = `magnet:?xt=urn:btih:${meta.infoHash}` + meta.announce.map(t => `&tr=${encodeURIComponent(t)}`).join('');
  const api = async (url, options = {}) => {
    const response = await fetch(`${base}${url}`, { ...options, signal: AbortSignal.timeout(options.method === 'DELETE' ? 30000 : 10000) });
    assert.equal(response.ok, true, `${url}: HTTP ${response.status}`);
    return response;
  };
  let id;
  const started = Date.now();
  try {
    const added = await (await api('/api/torrents/magnet', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ magnetUrl: magnet }) })).json();
    id = added.torrentId;
    while (Date.now() - started < 45000) {
      const state = await (await api(`/api/torrents/${id}`)).json();
      if (state.isReady) {
        assert.equal(state.downloaded, 0, 'Unexpected ISO payload download');
        console.log('PUBLIC_METADATA_PASS', JSON.stringify({ infoHash: meta.infoHash, metadataMs: Date.now() - started, peers: state.numPeers, payloadBytes: state.downloaded, discovery: (await (await api('/health')).json()).discovery }));
        return;
      }
      await delay(1000);
    }
    throw new Error('Public swarm metadata did not resolve in 45 seconds');
  } finally {
    if (id) await api(`/api/torrents/${id}`, { method: 'DELETE' });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
