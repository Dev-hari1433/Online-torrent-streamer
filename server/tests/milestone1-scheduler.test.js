/**
 * Milestone 1 Unit & Integration Test Suite
 * Tests real TorrentSession and TorrentManager behavior:
 * 1. deselect: true passed to client.add
 * 2. WebTorrent shufflePriority inversion fix (priority strictly 0 for background)
 * 3. Comprehensive wire request cancellation on seek (all in-flight requests outside window cancelled)
 * 4. WebTorrent _critical piece leak purge & _update trigger
 * 5. Exclusive 30 MB playback scheduling plus high/low watermarking
 */

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');

// Load compiled TorrentSession and TorrentManager from dist
const { TorrentSession } = require('../dist/torrent/TorrentSession');
const { TorrentManager } = require('../dist/torrent/TorrentManager');

function createMockWire(id = 'wire-1') {
  return {
    id,
    remoteAddress: '127.0.0.1:5000',
    requests: [],
    cancelled: [],
    cancel(piece, offset, length) {
      this.cancelled.push({ piece, offset, length });
      this.requests = this.requests.filter(
        r => !(r.piece === piece && r.offset === offset && r.length === length)
      );
    },
  };
}

function createMockTorrent() {
  const torrent = new EventEmitter();
  torrent.infoHash = '0123456789abcdef0123456789abcdef01234567';
  torrent.name = 'test_movie.mp4';
  torrent.length = 100 * 1024 * 1024; // 100MB
  torrent.pieceLength = 256 * 1024; // 256KB
  const pieceCount = Math.ceil(torrent.length / torrent.pieceLength);
  torrent.pieces = Array.from({ length: pieceCount }, () => ({}));
  torrent.downloadSpeed = 2 * 1024 * 1024; // 2 MB/s
  torrent.uploadSpeed = 100 * 1024;
  torrent.numPeers = 5;
  torrent.downloaded = 0;
  torrent.uploaded = 0;
  torrent.progress = 0;
  torrent.wires = [createMockWire('wire-1'), createMockWire('wire-2')];
  torrent._critical = [];
  torrent.selectedRanges = [];
  torrent.deselectedRanges = [];
  torrent.updateCalls = 0;
  const tracker = new EventEmitter();
  tracker.updateCalls = 0;
  tracker.update = function () { tracker.updateCalls++; };
  torrent.discovery = {
    tracker,
    dht: {},
    dhtAnnounceCalls: 0,
    _dhtAnnounce() { this.dhtAnnounceCalls++; },
  };

  torrent.bitfield = {
    get(i) {
      return i < 10; // First 10 pieces downloaded
    },
  };

  torrent.files = [
    {
      name: 'test_movie.mp4',
      path: 'test_movie.mp4',
      length: torrent.length,
      offset: 0,
      done: false,
    },
  ];

  torrent.select = function (start, end, priority) {
    torrent.selectedRanges.push({ start, end, priority });
  };
  torrent._select = function (start, end, priority, notify, isStream) {
    torrent.selectedRanges.push({ start, end, priority, isStream });
  };
  torrent.deselect = function (start, end) {
    torrent.deselectedRanges.push({ start, end });
  };
  torrent._deselect = function (start, end, isStream) {
    torrent.deselectedRanges.push({ start, end, isStream });
  };
  torrent.critical = function (start, end) {
    for (let i = start; i <= end; i++) {
      torrent._critical[i] = true;
    }
  };
  torrent._update = function () {
    torrent.updateCalls++;
  };

  return torrent;
}

function createMockClient(torrent) {
  return {
    addCalls: [],
    add(input, opts) {
      this.addCalls.push({ input, opts });
      setTimeout(() => {
        torrent.emit('metadata');
      }, 10);
      return torrent;
    },
  };
}

describe('Milestone 1: WebTorrent Piece Scheduler & Priority Coexistence', () => {
  it('Task 1.1: deselect: true is passed when adding torrents to prevent eager 0..N download', async () => {
    const torrent = createMockTorrent();
    const client = createMockClient(torrent);
    const session = new TorrentSession('test-sess-1', 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567', client);

    await session.initialize();

    assert.equal(client.addCalls.length, 1, 'client.add must be called exactly once');
    assert.equal(client.addCalls[0].opts.deselect, true, 'addOpts.deselect must be strictly true');
  });

  it('Task 1.2: healthy-buffer background selection registers the primary video at priority 0', async () => {
    const torrent = createMockTorrent();
    const client = createMockClient(torrent);
    const session = new TorrentSession('test-sess-2', 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567', client);

    await session.initialize();

    const traceId = 'test-background-selection';
    session.ensurePlaybackTrace(traceId, '0');
    session.updatePlaybackTelemetry(traceId, '0', {
      currentTime: 10,
      bufferedSeconds: 61,
      duration: 7200,
      paused: false,
      seeking: false,
    }, false);

    // Directly test promoteBackgroundSelection when the >60s buffer gate is satisfied
    session.promoteBackgroundSelection();

    // Snapshot verifies background priority config is 0 and backgroundSuspended is false
    const snapshot = session.getSchedulerSnapshot();
    assert.equal(snapshot.background.priority, 0, 'Background priority must be strictly 0');
    assert.equal(snapshot.background.suspended, false, 'backgroundSuspended must be false when buffer health is satisfied');

    // Background selection must be priority 0
    const bgSelect = torrent.selectedRanges.find(r => r.start === 0 && r.end === torrent.pieces.length - 1 && r.priority === 0);
    assert.ok(bgSelect, 'Primary-video background selection should be registered');
    assert.equal(bgSelect.priority, 0, 'Primary-video background download must be priority 0 (never positive)');
  });

  it('Task 2: Comprehensive in-flight request cancellation on seek outside target window', async () => {
    const torrent = createMockTorrent();
    const client = createMockClient(torrent);
    const session = new TorrentSession('test-sess-3', 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567', client);

    await session.initialize();

    // Populate in-flight requests on wires:
    // Wires have requests from startup (pieces 0, 1), background (piece 150), and target window (pieces 200, 201)
    torrent.wires[0].requests = [
      { piece: 0, offset: 0, length: 16384 },
      { piece: 1, offset: 16384, length: 16384 },
      { piece: 150, offset: 0, length: 16384 },
      { piece: 200, offset: 0, length: 16384 },
      { piece: 201, offset: 0, length: 16384 },
    ];
    torrent.wires[1].requests = [
      { piece: 2, offset: 0, length: 16384 },
      { piece: 180, offset: 0, length: 16384 },
      { piece: 202, offset: 0, length: 16384 },
    ];

    // Seek to piece 200 (startByte = 200 * pieceLength = 52428800)
    const seekByte = 200 * torrent.pieceLength;
    session.selectFileForStreaming('0', seekByte, 'seek');

    // Wires 0 and 1 must have cancelled obsolete requests (pieces 0, 1, 150, 2, 180)
    const wire0CancelledPieces = torrent.wires[0].cancelled.map(c => c.piece);
    const wire1CancelledPieces = torrent.wires[1].cancelled.map(c => c.piece);

    assert.ok(wire0CancelledPieces.includes(0), 'Wire 0 must cancel piece 0');
    assert.ok(wire0CancelledPieces.includes(1), 'Wire 0 must cancel piece 1');
    assert.ok(wire0CancelledPieces.includes(150), 'Wire 0 must cancel background piece 150');
    assert.ok(!wire0CancelledPieces.includes(200), 'Wire 0 must NOT cancel target piece 200');
    assert.ok(!wire0CancelledPieces.includes(201), 'Wire 0 must NOT cancel target piece 201');

    assert.ok(wire1CancelledPieces.includes(2), 'Wire 1 must cancel piece 2');
    assert.ok(wire1CancelledPieces.includes(180), 'Wire 1 must cancel piece 180');
    assert.ok(!wire1CancelledPieces.includes(202), 'Wire 1 must NOT cancel target piece 202');
  });

  it('Task 3: Purges _critical array on seek and immediately triggers wire _update', async () => {
    const torrent = createMockTorrent();
    const client = createMockClient(torrent);
    const session = new TorrentSession('test-sess-4', 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567', client);

    await session.initialize();

    // Simulate stale startup critical pieces
    torrent._critical[0] = true;
    torrent._critical[1] = true;
    torrent._critical[2] = true;
    torrent._critical[15] = true;

    const initialUpdateCalls = torrent.updateCalls;

    // Seek to piece 100
    const seekByte = 100 * torrent.pieceLength;
    session.selectFileForStreaming('0', seekByte, 'seek');

    // Stale startup pieces must be purged
    assert.equal(torrent._critical[0], undefined, 'Piece 0 must no longer be marked critical');
    assert.equal(torrent._critical[1], undefined, 'Piece 1 must no longer be marked critical');
    assert.equal(torrent._critical[2], undefined, 'Piece 2 must no longer be marked critical');
    assert.equal(torrent._critical[15], undefined, 'Piece 15 must no longer be marked critical');

    // Seek target piece 100 must be marked critical
    assert.equal(torrent._critical[100], true, 'Target seek piece 100 must be marked critical');

    // torrent._update must have been called to trigger wire pipelines
    assert.ok(torrent.updateCalls > initialUpdateCalls, 'torrent._update must be invoked immediately on seek');
  });

  it('Task 4: Exclusive playback window & high/low watermark throttling', async () => {
    const torrent = createMockTorrent();
    const client = createMockClient(torrent);
    const session = new TorrentSession('test-sess-5', 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567', client);

    await session.initialize();

    // Clear prior selectedRanges from initialize
    torrent.selectedRanges = [];

    // Perform seek to piece 50
    const seekByte = 50 * torrent.pieceLength;
    session.selectFileForStreaming('0', seekByte, 'seek');

    // Tier 1: Target seek window must have priority 100
    const tier1 = torrent.selectedRanges.find(r => r.start === 50 && r.priority === 100);
    assert.ok(tier1, 'Tier 1 seek target window must have priority: 100');

    // No second lookahead tier while playback is below the safety watermark:
    // 100% of piece concurrency stays in the strict 30 MB window.
    const tier2 = torrent.selectedRanges.find(r => r.start > 50 && r.priority === 70);
    assert.equal(tier2, undefined, 'No priority-70 selection may extend beyond the exclusive playback window');

    // Telemetry: Create active playback trace
    const traceId = 'test-trace-watermark';
    session.ensurePlaybackTrace(traceId, '0');

    // Test Low Watermark Throttling: bufferedSeconds = 1s (< low watermark)
    session.updatePlaybackTelemetry(traceId, '0', {
      currentTime: 10,
      bufferedSeconds: 1.0,
      duration: 7200,
      paused: false,
      seeking: false,
    });

    assert.equal(session.getSchedulerSnapshot().background.suspended, true, 'Background download must be suspended when buffer < low watermark');

    // Test High Watermark Activation: bufferedSeconds > 60s
    session.updatePlaybackTelemetry(traceId, '0', {
      currentTime: 10,
      bufferedSeconds: 61.0,
      duration: 7200,
      paused: false,
      seeking: false,
    });

    assert.equal(session.getSchedulerSnapshot().background.suspended, false, 'Background download must be active when buffer >= high watermark');

    // Test Seek Suspend: seeking = true must immediately suspend background
    session.updatePlaybackTelemetry(traceId, '0', {
      currentTime: 10,
      bufferedSeconds: 61.0,
      duration: 7200,
      paused: false,
      seeking: true,
    });

    assert.equal(session.getSchedulerSnapshot().background.suspended, true, 'Background download must suspend immediately upon seek');
  });

  it('Task 5: retry discovery re-announces tracker and DHT after metadata is already ready', async () => {
    const torrent = createMockTorrent();
    const client = createMockClient(torrent);
    const session = new TorrentSession('test-sess-ready-retry', 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567', client);

    await session.initialize();
    assert.equal(session.isReady, true);

    const result = session.retryDiscovery();
    assert.equal(result.ok, true);
    assert.equal(result.tracker, true);
    assert.equal(result.dht, true);
    assert.equal(result.stage, 'RECOVERING_SWARM');
    assert.equal(torrent.discovery.tracker.updateCalls, 1, 'Ready torrent must re-announce trackers');
    assert.equal(torrent.discovery.dhtAnnounceCalls, 1, 'Ready torrent must re-announce DHT');
  });

  it('Task 6: peer health does not mislabel choked wires as playback-ready peers', async () => {
    const torrent = createMockTorrent();
    for (const wire of torrent.wires) {
      wire.peerChoking = true;
      wire.peerPieces = { get: () => true };
    }
    const client = createMockClient(torrent);
    const session = new TorrentSession('test-sess-peer-health', 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567', client);

    await session.initialize();
    session.selectFileForStreaming('0', 0, 'playback');

    const health = session.getPeerHealth();
    assert.equal(health.connected, 2);
    assert.equal(health.useful, 2);
    assert.equal(health.unchoked, 0);
    assert.equal(health.ready, 0);
    assert.equal(health.status, 'WAITING_FOR_UNCHOKE');
  });

  it('never re-announces private torrents to DHT', async () => {
    const torrent = createMockTorrent();
    torrent.private = true;
    const session = new TorrentSession('private-retry', 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567', createMockClient(torrent));
    await session.initialize();
    const result = session.retryDiscovery();
    assert.equal(result.dht, false);
    assert.equal(torrent.discovery.dhtAnnounceCalls, 0);
  });

  it('fully cached torrents do not report a peer-search failure', async () => {
    const torrent = createMockTorrent();
    torrent.done = true;
    torrent.progress = 1;
    torrent.downloaded = torrent.length;
    torrent.wires = [];
    const session = new TorrentSession('cached-status', 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567', createMockClient(torrent));
    await session.initialize();
    assert.equal(session.getPeerHealth().status, 'IDLE');
    assert.equal(session.getPeerHealth().stalledForMs, 0);
  });
});
