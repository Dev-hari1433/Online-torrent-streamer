const { it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { bencode } = require('./fixtures/syntheticMedia');

const port = 5937;
const base = `http://127.0.0.1:${port}`;

function torrent(pieces, files) {
  const pieceLength = 1024 * 1024;
  const video = pieces * pieceLength - files * 1000;
  return Buffer.from(bencode({
    announce: 'http://127.0.0.1:1/announce',
    info: {
      files: [
        ...Array.from({ length: files }, (_, i) => ({ length: 1000, path: ['frames', `${i}.png`] })),
        { length: video, path: ['film.mkv'] },
      ],
      name: 'Large',
      'piece length': pieceLength,
      pieces: crypto.randomBytes(20 * pieces),
    },
  }));
}

const upload = (data) => {
  const form = new FormData();
  form.append('torrent', new Blob([data]), 'large.torrent');
  return fetch(`${base}/api/torrents/upload`, { method: 'POST', body: form, signal: AbortSignal.timeout(20_000) });
};

// Regression: an 8 MB .torrent exhausted the heap and took the server down, and
// one with many files blocked it for minutes.
it('accepts torrents with hundreds of thousands of pieces in a small heap', { timeout: 60_000 }, async () => {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'lumora-large-'));
  const server = spawn('node', ['--max-old-space-size=256', 'dist/index.js'], {
    cwd: path.join(__dirname, '..'),
    stdio: 'ignore',
    env: { ...process.env, PORT: port, CACHE_DIR: cache, DISABLE_DHT: '1', TORRENT_TRACKERS: 'http://127.0.0.1:1/announce', TORRENT_CACHE_WINDOW_MB: '768', MAX_TORRENT_SIZE_MB: '9' },
  });
  try {
    for (let i = 0; i < 100; i++) { try { await fetch(`${base}/health`); break; } catch { await delay(100); } }
    const response = await upload(torrent(300_000, 20_000));
    assert.equal(response.status, 201);
    const { torrentId } = await response.json();
    const state = await (await fetch(`${base}/api/torrents/${torrentId}`)).json();
    assert.deepEqual(state.files.map((file) => file.name), ['film.mkv'], 'only playable files are listed');
    assert.equal(state.files[0].id, '20000', 'file ids still match the torrent');

    const tooLarge = await upload(Buffer.alloc(9.5 * 1024 * 1024));
    assert.equal(tooLarge.status, 413);
    assert.equal((await tooLarge.json()).code, 'TORRENT_TOO_LARGE');
    assert.equal(server.exitCode, null, 'server is still running');
  } finally {
    server.kill('SIGKILL');
    fs.rmSync(cache, { recursive: true, force: true });
  }
});
