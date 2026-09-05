// Real tracker -> native peer -> production API -> FFmpeg integration test.
// Only generated test media is used. Total fixture size is bounded to a few MB.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const base = process.env.TEST_SERVER_URL || 'http://127.0.0.1:5000';
const keep = process.argv.includes('--keep');

(async () => {
  const [{ default: WebTorrent }, { Server: Tracker }] = await Promise.all([import('webtorrent'), import('bittorrent-tracker')]);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lumora-native-playback-'));
  const tracker = new Tracker({ http: true, udp: false, ws: false });
  await new Promise(resolve => tracker.listen(0, '127.0.0.1', resolve));
  const announce = `http://127.0.0.1:${tracker.http.address().port}/announce`;
  const seed = new WebTorrent({ dht: false, tracker: { wrtc: false }, lsd: false, utp: false, natUpnp: false, natPmp: false });
  const sessions = [], results = [];
  const ffmpeg = require('ffmpeg-static');
  const ffprobe = require('ffprobe-static').path;
  const run = (binary, args) => {
    const r = spawnSync(binary, args, { encoding: 'utf8', timeout: 20000, windowsHide: true });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const api = async (url, options = {}) => {
    const r = await fetch(`${base}${url}`, { ...options, signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`${url}: ${r.status} ${await r.text()}`);
    return r;
  };
  try {
    for (const ext of ['mp4', 'mkv']) {
      const file = path.join(root, `Lumora-generated-playback.${ext}`);
      run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=8',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=8',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '25', '-bf', '0',
        '-c:a', ext === 'mkv' ? 'pcm_s16le' : 'aac', ...(ext === 'mp4' ? ['-movflags', '+faststart'] : []), file]);
      const torrent = await new Promise(resolve => seed.seed(file, { announce: [announce], private: true }, resolve));
      const start = Date.now();
      let added;
      if (ext === 'mp4') {
        const form = new FormData();
        form.append('torrent', new Blob([torrent.torrentFile]), 'generated.torrent');
        added = await (await api('/api/torrents/upload', { method: 'POST', body: form })).json();
      } else {
        // x.pe makes the local test independent of internet tracker availability;
        // metadata still comes from an actual native TCP ut_metadata exchange.
        const magnet = `${torrent.magnetURI}&x.pe=127.0.0.1:${seed.torrentPort}`;
        added = await (await api('/api/torrents/magnet', { method: 'POST',
          headers: { 'content-type': 'application/json' }, body: JSON.stringify({ magnetUrl: magnet }) })).json();
      }
      sessions.push(added.torrentId);
      let state;
      for (let i = 0; i < 60; i++) {
        state = await (await api(`/api/torrents/${added.torrentId}`)).json();
        if (state.isReady) break;
        await delay(500);
      }
      assert.equal(state.isReady, true, 'Metadata did not arrive');
      const metadataMs = Date.now() - start;
      const response = await api(`/api/torrents/${added.torrentId}/stream/0`, ext === 'mp4' ? { headers: { range: 'bytes=0-65535' } } : {});
      const reader = response.body.getReader();
      const first = await reader.read();
      assert.ok(first.value?.length, 'No HTTP media bytes');
      const firstByteMs = Date.now() - start;
      const chunks = [Buffer.from(first.value)];
      while (true) {
        const item = await reader.read();
        if (item.done) break;
        chunks.push(Buffer.from(item.value));
      }
      const body = Buffer.concat(chunks);
      if (ext === 'mp4') {
        assert.equal(response.status, 206);
        assert.equal(body.length, 65536);
        assert.deepEqual(body, fs.readFileSync(file).subarray(0, 65536));
      } else {
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('accept-ranges'), 'none');
        const output = path.join(root, 'remux.mp4');
        fs.writeFileSync(output, body);
        const probe = JSON.parse(run(ffprobe, ['-v', 'error', '-show_streams', '-of', 'json', output]));
        const video = probe.streams.find(s => s.codec_type === 'video');
        const audio = probe.streams.find(s => s.codec_type === 'audio');
        assert.equal(video.codec_name, 'h264');
        assert.equal(audio.codec_name, 'aac');
        assert.ok(Math.abs(Number(video.start_time) - Number(audio.start_time)) < 0.08, 'A/V start differs');
        const hashes = p => run(ffmpeg, ['-v', 'error', '-i', p, '-map', '0:v:0', '-an', '-f', 'framemd5', '-'])
          .split(/\r?\n/).filter(line => line && !line.startsWith('#')).map(line => line.split(',').at(-1).trim());
        assert.deepEqual(hashes(output), hashes(file), 'Remux changed decoded video frames');
      }
      state = await (await api(`/api/torrents/${added.torrentId}`)).json();
      assert.ok(state.downloaded > 0, 'No actual torrent pieces downloaded');
      results.push({ input: ext === 'mp4' ? 'torrent-upload' : 'magnet', torrentId: added.torrentId,
        infoHash: torrent.infoHash, metadataMs, firstByteMs, status: response.status,
        bytes: body.length, verifiedDownload: state.downloaded, losslessVerified: true });
      console.log(JSON.stringify(results.at(-1)));
    }
    console.log('PLAYBACK_SMOKE_PASS', JSON.stringify({ results, keptForBrowser: keep }));
  } finally {
    if (!keep) for (const id of sessions) await api(`/api/torrents/${id}`, { method: 'DELETE' }).catch(() => {});
    await Promise.race([new Promise(resolve => seed.destroy(resolve)), delay(3000)]);
    await new Promise(resolve => tracker.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
