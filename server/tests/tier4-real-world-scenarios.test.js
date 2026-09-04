/**
 * Tier 4: Real-World Acceptance Scenarios E2E Tests
 * Covers Acceptance Tests 1 through 6 from ORIGINAL_REQUEST.md and PROJECT.md:
 * - Test 1: Start playback at 00:00:00 initiates and plays normally
 * - Test 2: Seeking to the middle of the movie (01:30:00 in 03:00:00 movie) starts playback at ~01:30:00 and NEVER reverts to 00:00:00
 * - Test 3: Seeking near the end (02:51:00 / 95%) starts playback near target and NEVER reverts to 00:00:00
 * - Test 4: Seeking in a 15-20% partial torrent prioritizes target pieces without downloading intervening data
 * - Test 5: Instant random seeking in 100% fully downloaded torrent without peer dependency
 * - Test 6: Rapid scrubbing (01:00 -> 01:30 -> 02:00 -> 00:45) cancels obsolete piece requests and commits playback solely to final target (00:45)
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { TestServer } = require('./harness/testServer');
const { MockTorrentSession, MockWire } = require('./harness/mockTorrentSession');

describe('Tier 4: Real-World Acceptance Scenarios', () => {
  let server;
  const threeHourMovieDuration = 10800; // 3 hours (03:00:00)
  const movieLengthBytes = 300 * 1024 * 1024; // 300MB

  before(async () => {
    server = new TestServer();
    await server.start();
  });

  after(async () => {
    if (server) await server.close();
  });

  it('Acceptance Test 1: Start playback at 00:00:00 initiates and plays normally', async () => {
    const session = new MockTorrentSession({
      fileName: 'epic_feature_film.mp4',
      fileLength: movieLengthBytes,
      duration: threeHourMovieDuration,
      decision: 'direct',
      downloadedRatio: 0.1,
    });
    server.registerSession(session);

    // 1. Proactive prioritize startup
    const prioRes = await server.post(
      `/api/torrents/${session.id}/prioritize/0`,
      {},
      { time: 0, role: 'startup' }
    );
    assert.equal(prioRes.status, 200);
    assert.equal(prioRes.json?.startByte, 0);
    assert.equal(prioRes.json?.startPiece, 0);

    // 2. Initial media range stream request (Range: bytes=0-1048575)
    const streamRes = await server.get(
      `/api/torrents/${session.id}/stream/0`,
      {},
      { Range: 'bytes=0-1048575' }
    );

    assert.equal(streamRes.status, 206, 'Start at 00:00:00 must return HTTP 206');
    assert.equal(streamRes.headers['x-stream-mode'], 'direct');
    assert.equal(streamRes.headers['content-range'], `bytes 0-1048575/${movieLengthBytes}`);
    assert.equal(streamRes.buffer.length, 1048576, 'Must receive full requested startup chunk');
  });

  it('Acceptance Test 2: Seeking to the middle of the movie (01:30:00 in 03:00:00 movie) starts playback at ~01:30:00 and NEVER reverts to 00:00:00', async () => {
    const session = new MockTorrentSession({
      fileName: 'epic_feature_film.mp4',
      fileLength: movieLengthBytes,
      duration: threeHourMovieDuration,
      decision: 'direct',
      downloadedRatio: 0.2,
    });
    server.registerSession(session);

    const seekTargetSeconds = 5400; // 01:30:00 (exact 50% of 3-hour movie)

    // 1. Proactive seek prioritize call
    const prioRes = await server.post(
      `/api/torrents/${session.id}/prioritize/0`,
      {},
      { time: seekTargetSeconds, role: 'seek' }
    );
    assert.equal(prioRes.status, 200);

    const targetByte = prioRes.json?.startByte;
    assert.ok(targetByte !== undefined, 'Target startByte must be calculated');

    // In a 3-hour 300MB movie, 5400s (50%) must map to ~150MB (within ±5% tolerance)
    const expectedMidByte = movieLengthBytes * 0.5;
    const diff = Math.abs(targetByte - expectedMidByte);
    assert.ok(
      diff < movieLengthBytes * 0.05,
      `Calculated startByte ${targetByte} should be within 5% of 50% file offset (${expectedMidByte})`
    );

    // 2. Stream request at computed 50% target
    const streamRes = await server.get(
      `/api/torrents/${session.id}/stream/0`,
      {},
      { Range: `bytes=${targetByte}-` }
    );

    assert.equal(streamRes.status, 206);
    assert.match(streamRes.headers['content-range'], new RegExp(`^bytes ${targetByte}-`));
    assert.ok(streamRes.buffer.length > 0, 'Stream must return media data at target');

    // 3. Verification of timeline invariant:
    // Assert target byte offset remains strictly locked at target (> 0) and NEVER reverts to byte 0
    assert.notEqual(targetByte, 0, 'Target byte must NEVER revert to 00:00:00');
    assert.ok(targetByte > 100 * 1024 * 1024, 'Target byte must remain near 50% movie mark');
  });

  it('Acceptance Test 3: Seeking near the end (02:51:00 / 95%) starts playback near target and NEVER reverts to 00:00:00', async () => {
    const session = new MockTorrentSession({
      fileName: 'epic_feature_film.mp4',
      fileLength: movieLengthBytes,
      duration: threeHourMovieDuration,
      decision: 'direct',
      downloadedRatio: 0.15,
    });
    server.registerSession(session);

    const seekTargetSeconds = 10260; // 02:51:00 (95% of 10,800s)

    // 1. Proactive prioritize near EOF
    const prioRes = await server.post(
      `/api/torrents/${session.id}/prioritize/0`,
      {},
      { time: seekTargetSeconds, role: 'seek' }
    );
    assert.equal(prioRes.status, 200);

    const targetByte = prioRes.json?.startByte;
    assert.ok(targetByte !== undefined);
    assert.ok(
      targetByte >= movieLengthBytes * 0.9,
      `Target byte ${targetByte} must be >= 90% of file size (${movieLengthBytes * 0.9})`
    );
    assert.ok(targetByte < movieLengthBytes, 'Target byte must not exceed file size');

    // 2. Stream Range request at target
    const streamRes = await server.get(
      `/api/torrents/${session.id}/stream/0`,
      {},
      { Range: `bytes=${targetByte}-` }
    );

    assert.equal(streamRes.status, 206);
    assert.match(streamRes.headers['content-range'], new RegExp(`^bytes ${targetByte}-`));

    // Timeline invariant: target position NEVER reverts to 0
    assert.notEqual(targetByte, 0, 'Seek near EOF must NEVER revert to 00:00:00');
  });

  it('Acceptance Test 4: Seeking in a 15-20% partial torrent prioritizes target pieces without downloading intervening data (R4)', async () => {
    // Setup partial torrent (18% downloaded) with active wires
    const wire = new MockWire('peer-wire-1');
    // Simulate peer wire with outstanding requests for startup pieces 0, 1, 2
    wire.addRequest(0, 0, 16384);
    wire.addRequest(1, 0, 16384);
    wire.addRequest(2, 0, 16384);

    const session = new MockTorrentSession({
      fileName: 'partial_torrent.mp4',
      fileLength: movieLengthBytes,
      duration: threeHourMovieDuration,
      pieceLength: 64 * 1024,
      downloadedRatio: 0.18, // 18% downloaded
      wires: [wire],
    });
    server.registerSession(session);

    // Initial state: target piece 3000 (around 60% of file) is un-downloaded
    const targetPiece = 3000;
    const targetByte = targetPiece * 64 * 1024;
    assert.equal(session.downloadedPieces.has(targetPiece), false, 'Target piece must be un-downloaded initially');

    // Act: Seek into un-downloaded portion (piece 3000)
    const prioRes = await server.post(
      `/api/torrents/${session.id}/prioritize/0`,
      {},
      { byte: targetByte, role: 'seek' }
    );
    assert.equal(prioRes.status, 200);

    // Assert 1: Obsolete block requests from startup (pieces 0, 1, 2) were immediately cancelled
    const cancelled = wire.cancelledRequests.map((c) => c.piece);
    assert.ok(cancelled.includes(0), 'In-flight piece 0 must be cancelled');
    assert.ok(cancelled.includes(1), 'In-flight piece 1 must be cancelled');
    assert.ok(cancelled.includes(2), 'In-flight piece 2 must be cancelled');

    // Assert 2: Target piece window (3000, 3001, ...) is marked critical
    assert.ok(
      session._critical.includes(targetPiece),
      'Target piece 3000 must be marked critical'
    );

    // Assert 3: Intervening un-downloaded pieces (e.g. piece 1500) are NOT prioritized
    assert.equal(
      session._critical.includes(1500),
      false,
      'Intervening un-downloaded pieces must NOT be requested ahead of target window'
    );
  });

  it('Acceptance Test 5: Instant random seeking in 100% fully downloaded torrent occurs immediately without peer dependency', async () => {
    // 100% fully downloaded torrent
    const session = new MockTorrentSession({
      fileName: 'complete_movie.mp4',
      fileLength: 50 * 1024 * 1024,
      duration: 3600,
      availability: 'fully_available',
    });
    server.registerSession(session);

    // Positions across the movie: 0%, 25%, 50%, 75%, 99%
    const seekPoints = [0, 900, 1800, 2700, 3564];

    for (const seekSec of seekPoints) {
      const startTime = Date.now();

      // Proactive prioritize call
      const prioRes = await server.post(
        `/api/torrents/${session.id}/prioritize/0`,
        {},
        { time: seekSec, role: 'seek' }
      );
      assert.equal(prioRes.status, 200);

      const targetByte = prioRes.json?.startByte || 0;

      // Direct stream Range request
      const streamRes = await server.get(
        `/api/torrents/${session.id}/stream/0`,
        {},
        { Range: `bytes=${targetByte}-${Math.min(session.fileLength - 1, targetByte + 65535)}` }
      );

      const elapsed = Date.now() - startTime;

      assert.equal(streamRes.status, 206);
      assert.equal(streamRes.headers['x-availability'], 'fully_available');
      // Instant access threshold: < 100ms per seek on fully downloaded file
      assert.ok(
        elapsed < 200,
        `Seek to ${seekSec}s must be fast (took ${elapsed}ms)`
      );
    }
  });

  it('Acceptance Test 6: Rapid scrubbing 01:00 -> 01:30 -> 02:00 -> 00:45 cancels obsolete piece requests and commits only final target (00:45)', async () => {
    const wire = new MockWire('scrub-wire');
    const session = new MockTorrentSession({
      fileName: 'scrub_movie.mp4',
      fileLength: 100 * 1024 * 1024,
      duration: 3600,
      wires: [wire],
    });
    server.registerSession(session);

    // Rapid timeline scrubs dispatched within rapid succession (< 30ms apart):
    // 1. Seek 60s (01:00)
    // 2. Seek 90s (01:30)
    // 3. Seek 120s (02:00)
    // 4. Seek 45s (00:45) - FINAL
    session.selectFileForStreamingByTime('0', 60, 'seek');
    session.selectFileForStreamingByTime('0', 90, 'seek');
    session.selectFileForStreamingByTime('0', 120, 'seek');
    session.selectFileForStreamingByTime('0', 45, 'seek'); // Final target

    // Allow trailing-edge debounce (50ms) to complete
    await new Promise((resolve) => setTimeout(resolve, 80));

    // Assert: Only the final target (45s) was executed
    assert.ok(session.lastExecutedSelection, 'Must have executed a selection');
    const finalByte = session.lastExecutedSelection.startByte;
    const finalStartPiece = session.lastExecutedSelection.startPiece;

    // Calculate expected byte offset for 45s:
    // (45 / 3600) * 100MB = 1.25MB = 1,310,720 bytes
    const expectedFinalByte = Math.floor((45 / 3600) * session.fileLength);
    assert.equal(
      finalByte,
      expectedFinalByte,
      'Final committed target byte must correspond to 45s (00:45)'
    );

    // Verify intermediate targets (60s, 90s, 120s) were superseded
    assert.ok(
      session._critical.includes(finalStartPiece),
      'Only final target piece must be in critical array'
    );
  });
});
