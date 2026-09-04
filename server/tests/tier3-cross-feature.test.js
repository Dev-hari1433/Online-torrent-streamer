/**
 * Tier 3: Cross-Feature Combinations E2E Tests
 * Covers multi-component interaction and subsystem coordination:
 * - Seeking while background downloading (R5, F5: background suspension)
 * - Wire request cancellation across peer connections on seek (R4, F3)
 * - Critical pieces array purge on seek (F4)
 * - Stream mode transitions (direct to transcode upon quality ladder selection)
 * - Rapid scrubbing debounce and cancellation cascades (F12)
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { TestServer } = require('./harness/testServer');
const { MockTorrentSession, MockWire } = require('./harness/mockTorrentSession');

describe('Tier 3: Cross-Feature Combinations', () => {
  let server;

  before(async () => {
    server = new TestServer();
    await server.start();
  });

  after(async () => {
    if (server) await server.close();
  });

  it('T3.1: Seeking while background downloading suspends background download (R5, F5)', async () => {
    const session = new MockTorrentSession({
      fileName: 'background_coexistence.mp4',
      fileLength: 100 * 1024 * 1024,
      duration: 3600,
      downloadedRatio: 0.1,
    });
    server.registerSession(session);

    // Initial state: background download is active (not suspended)
    assert.equal(session.isBackgroundSuspended(), false);

    // Act: Issue seek request via HTTP prioritize endpoint
    const res = await server.post(
      `/api/torrents/${session.id}/prioritize/0`,
      {},
      { time: 1800, role: 'seek' }
    );
    assert.equal(res.status, 200);

    // Assert: Background download is suspended to give 100% wire bandwidth to seek
    assert.equal(
      session.isBackgroundSuspended(),
      true,
      'Background download must be suspended when seek occurs'
    );
  });

  it('T3.2: Wire request cancellation cancels in-flight blocks outside seek window (R4, F3)', async () => {
    // Setup wires with in-flight block requests
    const wire1 = new MockWire('wire-alpha');
    const wire2 = new MockWire('wire-beta');

    // Add in-flight requests for pieces 0, 1, 2 (initial startup playback)
    wire1.addRequest(0, 0, 16384);
    wire1.addRequest(1, 0, 16384);
    wire2.addRequest(2, 0, 16384);
    // Add in-flight request for piece 50 (future target)
    wire2.addRequest(50, 0, 16384);

    const session = new MockTorrentSession({
      fileName: 'cancellation_test.mp4',
      fileLength: 100 * 1024 * 1024,
      duration: 3600,
      pieceLength: 64 * 1024,
      wires: [wire1, wire2],
    });
    server.registerSession(session);

    // Act: Seek to piece 50 (time corresponding to piece 50)
    // byte = 50 * 64KB = 3,276,800
    const targetByte = 50 * 64 * 1024;
    const res = await server.post(
      `/api/torrents/${session.id}/prioritize/0`,
      {},
      { byte: targetByte, role: 'seek' }
    );
    assert.equal(res.status, 200);

    // Assert: Obsolete requests for pieces 0, 1, 2 were cancelled
    const wire1CancelledPieces = wire1.cancelledRequests.map((c) => c.piece);
    const wire2CancelledPieces = wire2.cancelledRequests.map((c) => c.piece);

    assert.ok(wire1CancelledPieces.includes(0), 'Wire 1 must cancel piece 0 request');
    assert.ok(wire1CancelledPieces.includes(1), 'Wire 1 must cancel piece 1 request');
    assert.ok(wire2CancelledPieces.includes(2), 'Wire 2 must cancel piece 2 request');

    // In-flight request for piece 50 (inside seek target window) must NOT be cancelled
    assert.equal(
      wire2CancelledPieces.includes(50),
      false,
      'Piece 50 is inside seek window and must NOT be cancelled'
    );
  });

  it('T3.3: Critical pieces array purges stale critical pieces on seek (F4)', async () => {
    const session = new MockTorrentSession({
      fileName: 'critical_purge_test.mp4',
      fileLength: 80 * 1024 * 1024,
      duration: 2400,
      pieceLength: 64 * 1024,
    });
    server.registerSession(session);

    // 1. Initial startup selection marks pieces 0, 1, 2 critical
    session.executePieceSelection('0', 0, 'startup');
    assert.ok(session._critical.includes(0));
    assert.ok(session._critical.includes(1));

    // 2. Seek to piece 30 (byte = 30 * 64KB = 1,966,080)
    const targetByte = 30 * 64 * 1024;
    await server.post(
      `/api/torrents/${session.id}/prioritize/0`,
      {},
      { byte: targetByte, role: 'seek' }
    );

    // PROJECT.md F4 requirement: Stale critical pieces (0, 1) must be purged,
    // and only the active seek window pieces (30, 31, ...) remain marked critical
    assert.equal(
      session._critical.includes(0),
      false,
      'Piece 0 must be purged from critical array upon seek'
    );
    assert.equal(
      session._critical.includes(1),
      false,
      'Piece 1 must be purged from critical array upon seek'
    );
    assert.ok(
      session._critical.includes(30),
      'Piece 30 must be marked critical in active seek window'
    );
  });

  it('T3.4: Requested downscale is ignored so source video remains lossless', async () => {
    const session = new MockTorrentSession({
      fileName: 'source_1080p.mp4',
      fileLength: 100 * 1024 * 1024,
      duration: 3600,
      decision: 'direct',
    });
    // Set probe with 1080p height
    session.probeInfo.height = 1080;
    server.registerSession(session);

    // Act: Request stream with height=720 (quality ladder step down from 1080p) and startTime=120
    const res = await server.head(
      `/api/torrents/${session.id}/stream/0`,
      { height: 720, startTime: 120 }
    );

    // A Range-capable direct source stays direct; scaling would require lossy
    // video re-encoding and is intentionally disabled.
    assert.equal(res.status, 206);
    assert.equal(
      res.headers['x-stream-mode'],
      'direct',
      'Quality step-down must not activate a video encoder'
    );
  });

  it('T3.5: Rapid scrubbing debounce prevents duplicate redundant piece requests (F12)', async () => {
    const session = new MockTorrentSession({
      fileName: 'rapid_scrub_combo.mp4',
      fileLength: 100 * 1024 * 1024,
      duration: 7200,
    });
    server.registerSession(session);

    // Issue 3 rapid seeks within 10ms intervals
    session.selectFileForStreaming('0', 10 * 1024 * 1024, 'seek');
    session.selectFileForStreaming('0', 20 * 1024 * 1024, 'seek');
    session.selectFileForStreaming('0', 30 * 1024 * 1024, 'seek');

    // Wait 70ms for trailing-edge debounce to fire
    await new Promise((resolve) => setTimeout(resolve, 70));

    // Assert: Only the final target (30MB) was executed
    assert.ok(session.lastExecutedSelection, 'Must have executed a selection');
    assert.equal(
      session.lastExecutedSelection.startByte,
      30 * 1024 * 1024,
      'Only the final rapid scrub target must be executed'
    );
  });
});
