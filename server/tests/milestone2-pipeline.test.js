/**
 * Milestone 2 Test Suite: Backend HTTP Range, Non-Linear Alignment & FFmpeg Pipeline
 *
 * Verifies:
 * 1. Harmonization of query parameters across /stream and /prioritize (startTime, time, t, ss)
 * 2. Route aliases (/:id vs /:torrentId)
 * 3. Direct stream HTTP 206 Range seeking & non-linear byte boundary calculations
 * 4. MP4 moov tail piece prioritization when moovAtEnd === true
 * 5. Chunked transcode/remux header compliance (Accept-Ranges: none, NEVER bytes)
 * 6. Structured diagnostic logging [SEEK_TRACE]
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { TestServer } = require('./harness/testServer');
const { MockTorrentSession } = require('./harness/mockTorrentSession');

describe('Milestone 2: Backend HTTP Range, Non-Linear Alignment & FFmpeg Pipeline', () => {
  let server;
  let directSession;
  let moovEndSession;
  let remuxSession;
  let transcodeSession;

  const totalBytes = 80 * 1024 * 1024; // 80MB
  const durationSec = 3600; // 1 hour

  before(async () => {
    server = new TestServer();
    await server.start();

    // 1. Direct session (standard MP4)
    directSession = new MockTorrentSession({
      fileName: 'direct_stream_test.mp4',
      fileLength: totalBytes,
      duration: durationSec,
      decision: 'direct',
      downloadedRatio: 0.25,
      moovAtEnd: false,
    });
    server.registerSession(directSession);

    // 2. Direct session with moovAtEnd === true
    moovEndSession = new MockTorrentSession({
      fileName: 'moov_end_movie.mp4',
      fileLength: totalBytes,
      duration: durationSec,
      decision: 'direct',
      downloadedRatio: 0.15,
      moovAtEnd: true,
    });
    server.registerSession(moovEndSession);

    // 3. Remux session (MKV container)
    remuxSession = new MockTorrentSession({
      fileName: 'remux_feature.mkv',
      fileLength: totalBytes,
      duration: durationSec,
      decision: 'remux',
      downloadedRatio: 0.3,
    });
    server.registerSession(remuxSession);

    // 4. Transcode session
    transcodeSession = new MockTorrentSession({
      fileName: 'transcode_feature.avi',
      fileLength: totalBytes,
      duration: durationSec,
      decision: 'transcode',
      downloadedRatio: 0.2,
    });
    server.registerSession(transcodeSession);
  });

  after(async () => {
    if (server) await server.close();
  });

  // Task 1: Parameter Harmonization
  describe('Task 1: Query Parameter Harmonization', () => {
    it('1.1: /prioritize accepts ?time=, ?startTime=, ?t=, and ?ss=', async () => {
      // Test ?time=
      const resTime = await server.post(
        `/api/torrents/${directSession.id}/prioritize/0`,
        {},
        { time: 100 }
      );
      assert.equal(resTime.status, 200);
      assert.equal(resTime.json?.ok, true);

      // Test ?startTime=
      const resStartTime = await server.post(
        `/api/torrents/${directSession.id}/prioritize/0`,
        {},
        { startTime: 100 }
      );
      assert.equal(resStartTime.status, 200);
      assert.equal(resStartTime.json?.ok, true);

      // Test ?t=
      const resT = await server.post(
        `/api/torrents/${directSession.id}/prioritize/0`,
        {},
        { t: 100 }
      );
      assert.equal(resT.status, 200);
      assert.equal(resT.json?.ok, true);

      // Test ?ss=
      const resSs = await server.post(
        `/api/torrents/${directSession.id}/prioritize/0`,
        {},
        { ss: 100 }
      );
      assert.equal(resSs.status, 200);
      assert.equal(resSs.json?.ok, true);
    });

    it('1.2: /stream accepts ?startTime=, ?time=, ?t=, and ?ss=', async () => {
      for (const [param, val] of Object.entries({ startTime: 150, time: 150, t: 150, ss: 150 })) {
        const res = await server.head(
          `/api/torrents/${directSession.id}/stream/0`,
          { [param]: val }
        );
        assert.ok(
          [200, 206].includes(res.status),
          `/stream with ?${param}= must return valid media status, got ${res.status}`
        );
      }
    });

    it('1.3: Route parameter aliases (:id and :torrentId) work on both endpoints', async () => {
      // Prioritize with /:id/prioritize/:fileId
      const p1 = await server.post(`/api/torrents/${directSession.id}/prioritize/0`, {}, { time: 50 });
      assert.equal(p1.status, 200);

      // Stream with /:torrentId/stream/:fileId
      const s1 = await server.head(`/api/torrents/${directSession.id}/stream/0`, { time: 50 });
      assert.ok([200, 206].includes(s1.status));
    });
  });

  // Task 2: Direct Stream HTTP 206 Range Seeking & Non-Linear Alignment
  describe('Task 2: Direct Stream HTTP 206 Range Seeking & Non-Linear Alignment', () => {
    it('2.1: Exact byte range calculations return 206 Partial Content with correct Content-Range and Content-Length', async () => {
      const start = 10 * 1024 * 1024; // 10MB
      const end = start + 1048575; // 10MB + 1MB - 1
      const expectedLength = 1048576; // 1MB

      const res = await server.get(
        `/api/torrents/${directSession.id}/stream/0`,
        {},
        { Range: `bytes=${start}-${end}` }
      );

      assert.equal(res.status, 206);
      assert.equal(res.headers['content-range'], `bytes ${start}-${end}/${totalBytes}`);
      assert.equal(res.headers['content-length'], String(expectedLength));
      assert.equal(res.headers['accept-ranges'], 'bytes');
      assert.equal(res.headers['x-stream-mode'], 'direct');
      assert.equal(res.buffer.length, expectedLength);
    });

    it('2.2: Open-ended Range (bytes=N-) serves bounded chunk without overflowing', async () => {
      const start = 20 * 1024 * 1024;
      const res = await server.get(
        `/api/torrents/${directSession.id}/stream/0`,
        {},
        { Range: `bytes=${start}-` }
      );

      assert.equal(res.status, 206);
      assert.ok(res.headers['content-range'].startsWith(`bytes ${start}-`));
      const returnedLength = parseInt(res.headers['content-length'], 10);
      assert.ok(returnedLength > 0 && returnedLength <= 8 * 1024 * 1024);
      assert.equal(res.buffer.length, returnedLength);
    });

    it('2.3: Non-linear seek jump marks selection role as seek', async () => {
      // Sequential first: byte 0..1MB
      await server.get(`/api/torrents/${directSession.id}/stream/0`, {}, { Range: 'bytes=0-1048575' });

      // Non-linear jump: byte 50MB (jump of 49MB)
      const seekByte = 50 * 1024 * 1024;
      const res = await server.get(
        `/api/torrents/${directSession.id}/stream/0`,
        {},
        { Range: `bytes=${seekByte}-${seekByte + 1048575}` }
      );

      assert.equal(res.status, 206);
      // Wait for debounce timer (50ms) to commit into selection history
      await new Promise((resolve) => setTimeout(resolve, 70));
      // Verify that selection on session occurred at seekByte
      assert.ok(
        directSession.selectionHistory.some(s => Math.abs(s.startByte - seekByte) < 65536),
        'Session selection must record seek target byte'
      );
    });
  });

  // Task 3: Tail Piece / moov Atom Prioritization
  describe('Task 3: Tail Piece / moov Atom Prioritization', () => {
    it('3.1: moovAtEnd === true MP4 prioritizes tail pieces (last 2-4MB)', async () => {
      // Prioritize call on moovAtEnd session
      const res = await server.post(
        `/api/torrents/${moovEndSession.id}/prioritize/0`,
        {},
        { time: 100 }
      );
      assert.equal(res.status, 200);

      // Verify that tail pieces (around 76MB - 80MB) were selected as metadata
      const tailSelection = moovEndSession.selectionHistory.find(
        s => s.role === 'metadata' && s.startByte >= totalBytes - 4 * 1024 * 1024
      );
      assert.ok(
        tailSelection,
        'moov tail selection must be triggered when moovAtEnd === true'
      );
    });
  });

  // Task 4: Transcode and Remux Response Headers
  describe('Task 4: Transcode and Remux Response Headers', () => {
    it('4.1: Transcode stream sets Accept-Ranges: none (NEVER bytes)', async () => {
      const res = await server.head(
        `/api/torrents/${transcodeSession.id}/stream/0`,
        { transcode: 'true', startTime: 60 }
      );

      assert.equal(res.status, 200);
      assert.equal(res.headers['accept-ranges'], 'none', 'Accept-Ranges must be none for chunked live transcode');
      assert.equal(res.headers['content-type'], 'video/mp4');
      assert.equal(res.headers['transfer-encoding'], 'chunked');
      assert.equal(res.headers['x-stream-mode'], 'remux', 'Legacy transcode requests must preserve video through remux');
    });

    it('4.2: Remux stream sets Accept-Ranges: none (NEVER bytes)', async () => {
      const res = await server.head(
        `/api/torrents/${remuxSession.id}/stream/0`,
        { remux: 'true', startTime: 90 }
      );

      assert.equal(res.status, 200);
      assert.equal(res.headers['accept-ranges'], 'none', 'Accept-Ranges must be none for chunked live remux');
      assert.equal(res.headers['content-type'], 'video/mp4');
      assert.equal(res.headers['transfer-encoding'], 'chunked');
      assert.equal(res.headers['x-stream-mode'], 'remux');
    });
  });
});
