const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { parseMagnet } = require('../dist/torrent/MagnetHelper');
const { installPeerAddressGuard } = require('../dist/torrent/PeerAddressGuard');
const { TorrentSession } = require('../dist/torrent/TorrentSession');
const { CacheManager } = require('../dist/torrent/CacheManager');

test('concurrent session removal shares one engine destroy callback', async () => {
  const session = new TorrentSession('destroy-race', Buffer.alloc(0), {});
  let calls = 0;
  session.torrent = { destroyed: false, deselect() {}, destroy(callback) {
    if (this.destroyed) return;
    this.destroyed = true;
    calls++;
    setTimeout(callback, 5);
  } };
  const original = CacheManager.deletePath;
  CacheManager.deletePath = async () => {};
  try {
    await Promise.all([session.destroy(), session.destroy()]);
    assert.equal(calls, 1);
    await session.destroy();
    assert.equal(calls, 1);
  } finally { CacheManager.deletePath = original; }
});

test('base32 and escaped BTIH identify the same torrent and retain explicit peers', async () => {
  const hex = '0000000000000000000000000000000000000001';
  const b32 = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB';
  const magnet = parseMagnet(`magnet:?xt=urn%3Abtih%3A${b32}&x.pe=127.0.0.1%3A6882&dn=Test+Video`);
  assert.equal(magnet.infoHash, hex);
  assert.equal(parseMagnet(magnet.normalized).infoHash, hex);
  assert.equal(new URL(magnet.normalized).searchParams.get('x.pe'), '127.0.0.1:6882');
  assert.equal(magnet.name, 'Test Video');
  const { default: parseTorrent } = await import('parse-torrent');
  const actualEngineInput = await parseTorrent(magnet.normalized);
  assert.equal(actualEngineInput.infoHash, hex);
  assert.deepEqual(actualEngineInput.peerAddresses, ['127.0.0.1:6882']);
  assert.equal(parseMagnet('magnet:?xt=urn:btih:01234567890123456789012345678901ab').isValid, false);
});

test('self endpoint guard preserves real loopback seeders on different ports', () => {
  const torrent = { _validAddr: () => true };
  installPeerAddressGuard(torrent, { torrentPort: 6881, peerId: 'test-peer' });
  assert.equal(torrent._validAddr('[::1]:6881'), false);
  assert.equal(torrent._validAddr('127.0.0.1:6881'), false);
  assert.equal(torrent._validAddr('127.0.0.1:6882'), true);
  assert.equal(torrent._validAddr('192.0.2.1:6881'), true);
  assert.equal(torrent.peerId, 'test-peer');
});

test('duplicate backend exits before starting torrent or cache workers', { timeout: 10000 }, async () => {
  const listener = http.createServer();
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'lumora-startup-test-'));
  await new Promise(resolve => listener.listen(0, resolve));
  try {
    const child = spawn(process.execPath, ['dist/index.js'], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, PORT: String(listener.address().port), CACHE_DIR: cache },
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    const deadline = setTimeout(() => child.kill(), 7000);
    const code = await new Promise(resolve => child.on('exit', resolve));
    clearTimeout(deadline);
    assert.equal(code, 1, output);
    assert.match(output, /SERVER_START_FAILED.*EADDRINUSE/);
    assert.doesNotMatch(output, /CLIENT_INIT|CleanupWorker.*Initialized/);
  } finally {
    await new Promise(resolve => listener.close(resolve));
    fs.rmSync(cache, { recursive: true, force: true });
  }
});
