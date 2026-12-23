const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const { WindowedPieceStore } = require('../dist/torrent/WindowedPieceStore');
const { createTorrentReadStream } = require('../dist/streaming/TorrentReadStream');
const { Fmp4Segmenter } = require('../dist/streaming/Fmp4Segmenter');
const { HlsJob } = require('../dist/streaming/HlsJob');
const { config } = require('../dist/config');

const MB = 1024 * 1024;

describe('Windowed piece store', () => {
  it('stays within budget, hands evicted pieces back and keeps protected ones', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumora-store-'));
    const missing = [];
    const torrent = { destroyed: false, done: true, _reservations: [], _markUnverified: (index) => missing.push(index) };
    const store = new WindowedPieceStore(1024, { path: dir, torrent, maxBytes: 4096, getProtectedRanges: () => [{ start: 0, end: 0 }] });
    const put = (index) => new Promise((resolve, reject) => store.put(index, Buffer.alloc(1024, index), (error) => error ? reject(error) : resolve()));
    const get = (index, opts) => new Promise((resolve, reject) => store.get(index, opts, (error, buf) => error ? reject(error) : resolve(buf)));
    const realNow = Date.now;
    try {
      for (let i = 0; i < 4; i++) { await put(i); await delay(2); }
      await delay(5);
      assert.deepEqual(await get(2, { offset: 10, length: 5 }), Buffer.alloc(5, 2));
      await put(4);
      await delay(20);
      assert.deepEqual(missing, [], 'recently used pieces may still be read');
      Date.now = () => realNow() + 60_000;
      await put(5);
      await delay(20);
      assert.equal(store.bytes, 4096);
      assert.deepEqual(missing, [1, 3], 'oldest unprotected pieces go first; piece 2 was read later');
      assert.equal(torrent.done, false);
      await assert.rejects(get(1, null));
      assert.equal((await get(0, null)).length, 1024);
    } finally {
      Date.now = realNow;
      await new Promise((resolve) => store.destroy(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Raw torrent reader', () => {
  const makeFile = (data, steps) => ({
    [Symbol.asyncIterator]: ({ start, end }) => {
      steps.push([start, end]);
      let at = start;
      return {
        next: async () => {
          if (at > end) return { done: true };
          const value = data.subarray(at, Math.min(end + 1, at + 3 * MB));
          at += value.length;
          return { value, done: false };
        },
        destroy() { steps.destroyed = true; },
      };
    },
  });

  it('delivers the complete range in bounded steps', async () => {
    // Regression: responses used to stop after 8-16 MB, which FFmpeg took for
    // the end of the film.
    const data = Buffer.alloc(20 * MB + 123, 7);
    data.writeUInt32BE(0xdeadbeef, data.length - 4);
    const steps = [];
    const chunks = [];
    for await (const chunk of createTorrentReadStream(makeFile(data, steps), 100, data.length - 1)) chunks.push(chunk);
    assert.ok(Buffer.concat(chunks).equals(data.subarray(100)));
    assert.equal(steps.length, 3);
    assert.ok(steps.every(([start, end]) => end - start < 8 * MB));
  });

  it('releases the torrent selection when the reader leaves', async () => {
    const steps = [];
    const stream = createTorrentReadStream(makeFile(Buffer.alloc(20 * MB), steps), 0, 20 * MB - 1);
    await new Promise((resolve) => stream.once('data', resolve));
    stream.destroy();
    await delay(10);
    assert.equal(steps.destroyed, true);
  });
});

describe('Lossless HLS', () => {
  const ffmpeg = config.FFMPEG_PATH;
  const hasFfmpeg = spawnSync(ffmpeg, ['-version']).status === 0;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumora-hls-'));
  const source = path.join(dir, 'source.mkv');
  if (hasFfmpeg) {
    spawnSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=24:duration=40', '-f', 'lavfi', '-i', 'sine=duration=40',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '120', '-keyint_min', '120', '-sc_threshold', '0', '-bf', '2', '-c:a', 'ac3', source]);
  }
  process.once('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

  it('segments add up to the full duration and open quickly', { skip: !hasFfmpeg }, async () => {
    const segments = [];
    let init = null;
    const segmenter = new Fmp4Segmenter((data) => { init = data; }, (segment) => segments.push(segment));
    const child = spawn(ffmpeg, ['-v', 'error', '-i', source, '-c:v', 'copy', '-c:a', 'aac', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '1000000', '-f', 'mp4', '-']);
    // Odd chunk sizes: boxes must survive being split anywhere.
    for await (const chunk of child.stdout) for (let i = 0; i < chunk.length; i += 777) segmenter.write(chunk.subarray(i, i + 777));
    segmenter.end();
    assert.equal(init.toString('latin1', 4, 8), 'ftyp');
    const total = segments.reduce((sum, segment) => sum + segment.duration, 0);
    assert.ok(Math.abs(total - 40) < 0.1, `total ${total}`);
    assert.ok(segments[0].duration < 2, 'first segment must not wait for a 5 s keyframe interval');
  });

  it('starts a seek at the real keyframe, in sync, with every frame intact', { skip: !hasFfmpeg }, async () => {
    const job = new HlsJob({ torrentId: 'unit-test', fileId: '0', viewer: 'v', input: source, time: 23, audioTrack: 0, audioDelayMs: 0, inspect: async () => ({ videoCodec: 'h264', audioTracks: [{ codec: 'ac3' }] }) });
    try {
      void job.start();
      await job.waitFor(() => job.state === 'ended' || job.state === 'failed', 15_000);
      assert.equal(job.state, 'ended', job.error);
      assert.ok(job.startTime <= 20 && job.startTime > 19.8, `start ${job.startTime}`);
      assert.match(job.playlist(), /#EXT-X-ENDLIST/);
      const files = ['init.mp4', ...[...job.playlist().matchAll(/^\d+\.m4s$/gm)].map(([name]) => name)].map((name) => job.resolveFile(name));
      const output = path.join(dir, 'seek.mp4');
      fs.writeFileSync(output, Buffer.concat(files.map((file) => fs.readFileSync(file))));
      const frames = (input, ...args) => spawnSync(ffmpeg, ['-v', 'error', ...args, '-i', input, '-map', '0:v', '-f', 'framemd5', '-'], { encoding: 'utf8' })
        .stdout.split('\n').filter((line) => line && !line.startsWith('#')).map((line) => line.split(',').at(-1).trim());
      assert.deepEqual(frames(output), frames(source, '-ss', '20'));
      const probe = JSON.parse(spawnSync(config.FFPROBE_PATH, ['-v', 'error', '-show_streams', '-of', 'json', output], { encoding: 'utf8' }).stdout);
      const [video, audio] = ['video', 'audio'].map((type) => probe.streams.find((stream) => stream.codec_type === type));
      const audioFilmTime = job.startTime + Number(audio.start_time);
      const videoFilmTime = job.startTime + Number(video.start_time);
      assert.ok(Math.abs(videoFilmTime - 20) < 0.05, `video at ${videoFilmTime}`);
      assert.ok(Math.abs(audioFilmTime - 20) < 0.2, `audio at ${audioFilmTime}`);
    } finally {
      await job.destroy();
      fs.rmSync(path.join(config.CACHE_DIR, 'unit-test'), { recursive: true, force: true });
    }
  });
});
