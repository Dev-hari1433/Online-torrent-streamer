const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Production tests build TypeScript first; load the emitted implementation so
// these assertions validate exactly what the deployed server will execute.
const { Transcoder } = require('../dist/transcoding/Transcoder');
const { MediaInspector } = require('../dist/transcoding/MediaInspector');

describe('Lossless synchronized FFmpeg remux profile', () => {
  const profile = Transcoder.getLosslessRemuxProfile();

  it('rebuilds timestamps and aligns audio samples to video PTS', () => {
    assert.equal(profile.inputOptions[0], '-fflags +genpts+discardcorrupt');
    assert.ok(profile.outputOptions.includes('-avoid_negative_ts make_zero'));
    assert.ok(profile.outputOptions.includes('-af aresample=async=1000:min_hard_comp=0.020000:first_pts=0,asetpts=N/SR/TB'));
    assert.ok(profile.outputOptions.includes('-copytb 1'));
  });

  it('copies video unchanged and normalizes audio to AAC 192 kbps', () => {
    assert.ok(profile.outputOptions.includes('-c:v copy'));
    assert.ok(profile.outputOptions.includes('-c:a aac'));
    assert.ok(profile.outputOptions.includes('-b:a 192k'));
    assert.equal(profile.format, 'mp4');
  });

  it('contains no video encoder, scaler, CRF, or lossy quality option', () => {
    const args = profile.outputOptions.join(' ');
    assert.doesNotMatch(args, /libx26[45]|_nvenc|\s-crf\s|\s-vf\s|scale=/i);
    assert.ok(profile.outputOptions.includes('-movflags frag_keyframe+empty_moov+default_base_moof'));
  });

  it('supports bounded content offset correction without touching video', () => {
    const delayed = Transcoder.getLosslessRemuxProfile(350).outputOptions.join(' ');
    const advanced = Transcoder.getLosslessRemuxProfile(-250).outputOptions.join(' ');
    const driftCorrected = Transcoder.getLosslessRemuxProfile(0, 0.995).outputOptions.join(' ');
    assert.match(delayed, /adelay=350:all=1/);
    assert.match(advanced, /atrim=start=0\.250/);
    assert.match(driftCorrected, /atempo=0\.99500000/);
    assert.match(delayed, /-c:v copy/);
    assert.doesNotMatch(delayed, /libx26[45]|_nvenc|scale=/i);
  });

  it('uses one keyframe-consistent clock for remux seeks', () => {
    const seekProfile = Transcoder.getLosslessRemuxProfile(0, 1, 214.25);
    assert.ok(seekProfile.inputOptions.includes('-ss 214.25'));
    assert.ok(seekProfile.inputOptions.includes('-noaccurate_seek'));
  });

  it('preserves decoded video frames and emits zero-based synchronized A/V', { timeout: 20_000 }, () => {
    const ffmpegPath = require('ffmpeg-static');
    const ffprobePath = require('ffprobe-static').path;
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lumora-remux-test-'));
    const sourcePath = path.join(tempRoot, 'source.mkv');
    const outputPath = path.join(tempRoot, 'output.mp4');

    const run = (binary, args) => {
      const result = spawnSync(binary, args, { encoding: 'utf8', timeout: 15_000 });
      assert.equal(result.status, 0, result.stderr || `Command failed: ${binary}`);
      return result.stdout;
    };
    const expand = (options) => options.flatMap((entry) => {
      const splitAt = entry.indexOf(' ');
      return splitAt < 0 ? [entry] : [entry.slice(0, splitAt), entry.slice(splitAt + 1)];
    });

    try {
      run(ffmpegPath, [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=24:duration=1',
        '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000:duration=1',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-c:a', 'pcm_s16le', sourcePath,
      ]);

      run(ffmpegPath, [
        '-hide_banner', '-loglevel', 'error', '-y',
        ...expand(profile.inputOptions), '-i', sourcePath,
        ...expand(profile.outputOptions), '-f', profile.format, outputPath,
      ]);

      // Decoded frame hashes must remain identical across the remux. This
      // validates visual losslessness independently of container byte layout
      // and the intentional output timestamp normalization.
      const sourceFrames = run(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-i', sourcePath, '-map', '0:v:0', '-an', '-f', 'framemd5', '-']);
      const outputFrames = run(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-i', outputPath, '-map', '0:v:0', '-an', '-f', 'framemd5', '-']);
      const frameHashes = (text) => text
        .split(/\r?\n/)
        .filter((line) => line && !line.startsWith('#'))
        .map((line) => line.split(',').at(-1).trim());
      assert.deepEqual(frameHashes(outputFrames), frameHashes(sourceFrames), 'Decoded video frame hashes changed during remux');

      const probe = JSON.parse(run(ffprobePath, [
        '-v', 'error', '-show_entries', 'stream=codec_type,codec_name,start_time,width,height',
        '-of', 'json', outputPath,
      ]));
      const video = probe.streams.find((stream) => stream.codec_type === 'video');
      const audio = probe.streams.find((stream) => stream.codec_type === 'audio');
      assert.equal(video.codec_name, 'h264');
      assert.equal(video.width, 160);
      assert.equal(video.height, 90);
      assert.equal(audio.codec_name, 'aac');
      assert.ok(Math.abs(Number(video.start_time || 0) - Number(audio.start_time || 0)) <= 0.05, 'A/V streams do not start together');
      assert.ok(Number(video.start_time || 0) >= 0 && Number(audio.start_time || 0) >= 0, 'Negative timestamps remain');
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('detects and corrects a bounded audio clock-rate mismatch', { timeout: 20_000 }, async () => {
    const ffmpegPath = require('ffmpeg-static');
    const ffprobePath = require('ffprobe-static').path;
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lumora-offset-test-'));
    const sourcePath = path.join(tempRoot, 'drift-source.mkv');
    const outputPath = path.join(tempRoot, 'drift-output.mp4');
    const run = (binary, args) => {
      const result = spawnSync(binary, args, { encoding: 'utf8', timeout: 15_000 });
      assert.equal(result.status, 0, result.stderr || `Command failed: ${binary}`);
      return result;
    };
    const expand = (options) => options.flatMap((entry) => {
      const splitAt = entry.indexOf(' ');
      return splitAt < 0 ? [entry] : [entry.slice(0, splitAt), entry.slice(splitAt + 1)];
    });

    try {
      run(ffmpegPath, [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=25:duration=10',
        '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000:duration=10',
        '-filter_complex', '[1:a]atempo=1.01[a]',
        '-map', '0:v', '-map', '[a]',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', sourcePath,
      ]);

      const inspected = await MediaInspector.probe(sourcePath, '.mkv');
      assert.ok(inspected.recommendedAudioTempo >= 0.985 && inspected.recommendedAudioTempo <= 0.998,
        `Unexpected detected tempo: ${inspected.recommendedAudioTempo}`);
      const offsetProfile = Transcoder.getLosslessRemuxProfile(0, inspected.recommendedAudioTempo);
      run(ffmpegPath, [
        '-hide_banner', '-loglevel', 'error', '-y',
        ...expand(offsetProfile.inputOptions), '-i', sourcePath,
        ...expand(offsetProfile.outputOptions), '-f', offsetProfile.format, outputPath,
      ]);

      const probe = JSON.parse(run(ffprobePath, [
        '-v', 'error', '-show_entries', 'stream=codec_type,start_time,duration', '-of', 'json', outputPath,
      ]).stdout);
      const video = probe.streams.find((stream) => stream.codec_type === 'video');
      const audio = probe.streams.find((stream) => stream.codec_type === 'audio');
      assert.ok(Math.abs(Number(video.duration) - Number(audio.duration)) <= 0.08,
        `Corrected clocks diverge: video=${video.duration}s audio=${audio.duration}s`);
    } finally {
      MediaInspector.clearCache(sourcePath);
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
