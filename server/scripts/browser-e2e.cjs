// Full journey in a real browser: seeder -> server -> HLS/ranges -> <video>.
// Uses only generated media. Needs `playwright`, ffmpeg, a built server
// (server/dist) and a same-origin client export (client/out); see README.
const { chromium } = require('playwright');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const serverDir = path.join(__dirname, '..');
const port = Number(process.env.E2E_PORT || 5613);
const base = `http://127.0.0.1:${port}`;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lumora-e2e-'));
const shots = process.env.E2E_SCREENSHOTS;
const only = process.argv[2]; // mkv | mp4 | ac3mp4

function ffmpeg(...args) {
  const run = spawnSync(process.env.FFMPEG_PATH || 'ffmpeg', ['-v', 'error', '-y', ...args], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
}
function makeMedia() {
  const source = ['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=24:duration=120,noise=alls=12:allf=t',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=120', '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=120'];
  const video = ['-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '6M', '-maxrate', '6M', '-bufsize', '6M', '-bf', '2', '-g', '96', '-sc_threshold', '0', '-pix_fmt', 'yuv420p'];
  const folder = path.join(root, 'Film');
  fs.mkdirSync(folder);
  const mkv = path.join(folder, 'film.mkv');
  ffmpeg(...source, '-map', '0', '-map', '1', '-map', '2', ...video, '-c:a', 'ac3', '-metadata:s:a:0', 'language=eng', '-metadata:s:a:1', 'language=tam', mkv);
  const stamp = (s) => `00:0${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  fs.writeFileSync(path.join(folder, 'film.en.srt'), Array.from({ length: 119 }, (_, s) => `${s + 1}\n${stamp(s)},000 --> ${stamp(s)},999\nSUB ${s}\n`).join('\n'));
  ffmpeg('-i', mkv, '-map', '0:v', '-map', '0:a:0', '-c:v', 'copy', '-c:a', 'aac', path.join(root, 'plain.mp4')); // index at the end
  ffmpeg('-i', mkv, '-map', '0:v', '-map', '0:a:0', '-c', 'copy', path.join(root, 'ac3.mp4'));
  return { mkv: folder, mp4: path.join(root, 'plain.mp4'), ac3mp4: path.join(root, 'ac3.mp4') };
}

(async () => {
  const media = makeMedia();
  const [{ default: WebTorrent }, { Server: Tracker }] = await Promise.all([import('webtorrent'), import('bittorrent-tracker')]);
  const tracker = new Tracker({ http: true, udp: false, ws: false });
  await new Promise((resolve) => tracker.listen(0, '127.0.0.1', resolve));
  const announce = [`http://127.0.0.1:${tracker.http.address().port}/announce`];
  // 20 Mbit/s swarm for a 6 Mbit/s film.
  const seeder = new WebTorrent({ dht: false, lsd: false, utp: false, natUpnp: false, natPmp: false, uploadLimit: 2.5e6 });
  const seed = (input) => new Promise((resolve) => seeder.seed(input, { announce }, resolve));

  const cache = path.join(root, 'cache');
  const log = fs.openSync(process.env.E2E_LOG || path.join(root, 'server.log'), 'w');
  const server = spawn('node', ['dist/index.js'], {
    cwd: serverDir,
    stdio: ['ignore', log, log],
    env: { ...process.env, PORT: port, CACHE_DIR: cache, STATIC_DIR: path.join(serverDir, '../client/out'), DISABLE_DHT: '1', TORRENT_TRACKERS: announce[0],
      // Smaller than the 95 MB film, so eviction is exercised for real.
      TORRENT_CACHE_WINDOW_MB: '48', PLAYBACK_CRITICAL_WINDOW_MB: '16', PLAYBACK_HIGH_WINDOW_MB: '16', HLS_LEAD_SECONDS: '40', HLS_BACK_SECONDS: '10', HLS_MAX_BUFFER_MB: '64' },
  });
  const crashed = new Promise((_, reject) => server.once('exit', () => reject(new Error('Server exited: is the port taken?'))));
  crashed.catch(() => {});
  process.once('exit', () => server.kill('SIGKILL'));
  let browser;
  let peakRss = 0;
  const memory = setInterval(() => {
    try { peakRss = Math.max(peakRss, Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${server.pid}/status`, 'utf8'))[1]) / 1024); } catch {}
  }, 500);
  const results = {};
  try {
    for (let i = 0; i < 80; i++) { try { await fetch(`${base}/health`); break; } catch { await Promise.race([delay(100), crashed]); } }
    await Promise.race([delay(300), crashed]);
    browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });

    const journey = async (name, open, check) => {
      if (only && only !== name) return;
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      const problems = [];
      page.on('pageerror', (error) => problems.push(error.message));
      page.on('response', (r) => { if (r.status() >= 400) problems.push(`${r.status()} ${r.url()}`); });
      await page.goto(base);
      const torrent = await seed(media[name]);
      const started = Date.now();
      await open(page, torrent);
      await page.waitForSelector('video', { timeout: 30000 });
      const state = () => page.evaluate(() => {
        const v = document.querySelector('video');
        const slider = [...document.querySelectorAll('input[type=range]')].find((input) => Number(input.max) > 10);
        const q = v.getVideoPlaybackQuality();
        return { time: v.currentTime, film: Number(slider?.value), max: Number(slider?.max), paused: v.paused, ready: v.readyState, ended: v.ended,
          frames: q.totalVideoFrames, dropped: q.droppedVideoFrames, audio: v.webkitAudioDecodedByteCount, src: v.src.slice(0, 5),
          cue: [...v.textTracks].flatMap((t) => [...(t.activeCues || [])].map((c) => c.text))[0], error: document.body.innerText.includes('Playback stopped') };
      });
      const until = async (what, predicate, ms = 25000) => {
        const end = Date.now() + ms;
        let last;
        while (Date.now() < end) { last = await state(); if (predicate(last)) return last; await delay(100); }
        throw new Error(`${name}: timed out waiting for ${what}: ${JSON.stringify(last)} ${problems.join(' | ')}`);
      };
      const seek = async (target) => {
        const at = Date.now();
        await page.evaluate((value) => {
          const slider = [...document.querySelectorAll('input[type=range]')].find((input) => Number(input.max) > 10);
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(slider, String(value));
          slider.dispatchEvent(new Event('input', { bubbles: true }));
        }, target);
        await delay(250);
        const frames = (await state()).frames;
        await until(`playback after seek to ${target}`, (s) => !s.paused && s.ready >= 3 && s.film >= target - 0.5 && s.film < target + 8 && s.frames !== frames);
        return Date.now() - at - 250;
      };
      /** Plays for a while and returns how long the picture stood still. */
      const watch = async (seconds) => {
        const wall = Date.now(); const from = (await state()).time;
        await delay(seconds * 1000);
        const to = await state();
        return Math.max(0, (Date.now() - wall) / 1000 - (to.time - from));
      };
      try {
        await until('first frame', (s) => s.frames > 2 && s.time > 0.1, 40000);
        const report = { startMs: Date.now() - started };
        await check({ page, state, until, seek, watch, report });
        report.final = await state();
        assert.equal(report.final.error, false);
        report.problems = problems;
        results[name] = report;
        console.log(name, JSON.stringify(report));
      } finally {
        if (shots) await page.screenshot({ path: path.join(shots, `${name}.png`) });
        await page.close();
      }
    };

    const paste = async (page, torrent) => {
      await page.fill('input[placeholder^="magnet"]', `${torrent.magnetURI}&x.pe=127.0.0.1:${seeder.torrentPort}`);
      await page.click('button:has-text("Stream")');
    };
    const upload = (page, torrent) => page.setInputFiles('input[type=file]', { name: 'film.torrent', mimeType: 'application/x-bittorrent', buffer: Buffer.from(torrent.torrentFile) });

    await journey('mkv', paste, async ({ page, state, until, seek, watch, report }) => {
      await until('full duration', (s) => Math.abs(s.max - 120) < 1);
      report.stalledSeconds = await watch(Number(process.env.E2E_WATCH || 6));
      assert.ok(report.stalledSeconds < 0.6, `stalled ${report.stalledSeconds}s during normal playback`);
      await page.evaluate(() => { document.querySelector('video').textTracks[0].mode = 'showing'; });
      await page.click('button[title="CC"]', { force: true });
      if (process.env.E2E_WATCH) return; // endurance run only
      report.seekForwardMs = await seek(81);
      const synced = await until('subtitle after seek', (s) => s.cue && s.ready >= 3);
      assert.ok(Math.abs(Number(synced.cue.split(' ')[1]) + 0.5 - synced.film) < 1.3, `subtitle ${synced.cue} at ${synced.film}`);
      if (shots) await page.screenshot({ path: path.join(shots, 'mkv-seek81.png') });
      report.seekBackMs = await seek(20);
      // The remuxer dying must not end the film.
      const reopened = page.waitForResponse((r) => r.request().method() === 'POST' && /\/hls\/\d+\?/.test(r.url()), { timeout: 15000 });
      reopened.catch(() => {});
      execFileSync('pkill', ['-9', '-P', String(server.pid), 'ffmpeg']);
      const crashAt = (await state()).film;
      await reopened;
      const back = await until('recovery after a remuxer crash', (s) => !s.paused && s.ready >= 3 && s.film > crashAt + 2);
      assert.ok(back.film < crashAt + 15, 'recovery must resume at the same position');
      report.seekNearEndMs = await seek(100);
      await until('end of the film', (s) => s.film > 118.5, 35000);
      report.cacheMB = Math.round(Number(execFileSync('du', ['-sm', cache]).toString().split('\t')[0]));
      assert.ok(report.cacheMB < 48 + 64 + 20, `cache grew to ${report.cacheMB} MB`);
    });
    await journey('mp4', upload, async ({ until, seek, watch, report }) => {
      const s = await until('direct playback', (x) => Math.abs(x.max - 120) < 1);
      assert.equal(s.src, 'http:');
      report.stalledSeconds = await watch(5);
      assert.ok(report.stalledSeconds < 0.6);
      report.seekForwardMs = await seek(70);
      report.seekBackMs = await seek(5);
    });
    await journey('ac3mp4', upload, async ({ until, watch, report }) => {
      const s = await until('switch to decodable audio', (x) => x.src !== 'http:' && x.audio > 0 && x.time > 0.5 && !x.paused && x.ready >= 3);
      assert.equal(s.src, 'blob:');
      report.stalledSeconds = await watch(4);
    });
    results.peakServerMB = Math.round(peakRss);
    console.log('BROWSER_E2E_PASS', JSON.stringify({ peakServerMB: results.peakServerMB }));
  } finally {
    clearInterval(memory);
    await browser?.close();
    server.kill('SIGTERM');
    await Promise.race([new Promise((resolve) => server.once('exit', resolve)), delay(4000)]);
    await Promise.race([new Promise((resolve) => seeder.destroy(resolve)), delay(2000)]);
    tracker.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
