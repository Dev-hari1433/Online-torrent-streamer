/**
 * Milestone 1 Challenger 2 Empirical Test Suite
 *
 * Empirical verification of WebTorrent Scheduler & Coexistence (Milestone 1):
 * 1. Multi-tier background coexistence & watermarking:
 *    - High watermark activation (bufferedSeconds >= 60 seconds)
 *    - Low watermark suspension (bufferedSeconds <= 30 seconds)
 *    - Hysteresis band stability (buffer between thresholds prevents flapping)
 *    - Active seek immediate suspension (seeking: true)
 *    - Paused playback suppression of background download
 *    - In-flight request cancellation on background suspension (preserves active window)
 * 2. Rapid back-and-forth seeking (5 seeks in 200ms):
 *    - Rapid scrubbing debounce: intermediate points coalesced, final target committed
 *    - Wire request queues flushed outside final window
 *    - Stale _critical entries purged; only final target remains critical
 *    - No wire deadlock (torrent._update() triggered, target pieces preserved)
 *    - Zero unhandled promise rejections
 * 3. Boundary & edge-case seeks:
 *    - Boundary: Piece 0 (startByte = 0)
 *    - Boundary: Last piece - 1
 *    - Boundary: Last piece / EOF (file.length - 1)
 *    - Out-of-range High: startByte >= file.length returns cleanly without error
 *    - Non-existent fileId: returns cleanly without error
 *    - Empty file (length 0): returns cleanly without error
 * 4. Adversarial Edge Cases & Confirmed Vulnerabilities:
 *    - 4.1: Synchronous negative startByte (startByte < 0) violates WebTorrent selection bounds
 *    - 4.2: Asynchronous debounced NaN seek attempts invalid piece selection in timer queue
 *    - 4.3: Metadata startup race: 50ms prioritizeStartup timer stomping on early seek
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');

const { TorrentSession } = require('../dist/torrent/TorrentSession');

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

function createRealisticMockTorrent(opts = {}) {
  const torrent = new EventEmitter();
  torrent.infoHash = opts.infoHash || '0123456789abcdef0123456789abcdef01234567';
  torrent.name = opts.name || 'test_stream.mp4';
  torrent.length = opts.length ?? 100 * 1024 * 1024; // 100MB
  torrent.pieceLength = opts.pieceLength ?? 256 * 1024; // 256KB
  const pieceCount = Math.ceil(torrent.length / torrent.pieceLength);
  torrent.pieces = Array.from({ length: pieceCount }, () => ({}));
  torrent.downloadSpeed = opts.downloadSpeed ?? 2 * 1024 * 1024; // 2 MB/s
  torrent.uploadSpeed = 100 * 1024;
  torrent.numPeers = opts.numPeers ?? 5;
  torrent.downloaded = 0;
  torrent.uploaded = 0;
  torrent.progress = 0;
  torrent.wires = opts.wires || [createMockWire('wire-1'), createMockWire('wire-2')];
  torrent._critical = [];
  torrent.selectedRanges = [];
  torrent.deselectedRanges = [];
  torrent.updateCalls = 0;
  torrent.invalidSelectionError = null;

  torrent.bitfield = {
    get(i) {
      return i < 5;
    },
  };

  torrent.files = opts.files || [
    {
      name: torrent.name,
      path: torrent.name,
      length: torrent.length,
      offset: 0,
      done: false,
    },
  ];

  // Enforce WebTorrent's exact validation rules from webtorrent/lib/torrent.js:1241
  torrent._select = function (start, end, priority, notify, isStream) {
    if (start < 0 || end < start || torrent.pieces.length <= end || isNaN(start) || isNaN(end)) {
      const err = new Error(`invalid selection ${start} : ${end}`);
      torrent.invalidSelectionError = err;
      if (!opts.recordInvalidSelectionOnly) {
        throw err;
      }
      return;
    }
    torrent.selectedRanges.push({ start, end, priority, isStream });
  };
  torrent.select = function (start, end, priority) {
    torrent._select(start, end, priority, undefined, false);
  };
  torrent._deselect = function (start, end, isStream) {
    torrent.deselectedRanges.push({ start, end, isStream });
  };
  torrent.deselect = function (start, end) {
    torrent._deselect(start, end, false);
  };
  torrent.critical = function (start, end) {
    for (let i = start; i <= end; i++) {
      if (i >= 0 && i < torrent.pieces.length) {
        torrent._critical[i] = true;
      }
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
      }, 5);
      return torrent;
    },
  };
}

describe('Challenger 2: WebTorrent Scheduler & Coexistence Verification', () => {

  describe('Part 1: Watermarking & Hysteresis Transitions', () => {
    it('1.1: High watermark activates background download and low watermark suspends it', async () => {
      const torrent = createRealisticMockTorrent();
      const client = createMockClient(torrent);
      const session = new TorrentSession('sess-wm-1', 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567', client);
      await session.initialize();
      await new Promise(r => setTimeout(r, 120)); // let startup selection settle

      const traceId = 'trace-wm-1';
      session.ensurePlaybackTrace(traceId, '0');

      // 1. High Watermark Activation: buffer exceeds 60 seconds
      session.updatePlaybackTelemetry(traceId, '0', {
        currentTime: 20,
        bufferedSeconds: 61.0,
        mediaBitrate: 6_000_000,
        duration: 7200,
        paused: false,
        seeking: false,
      });

      assert.equal(session.getSchedulerSnapshot().background.suspended, false, 'Background download should be active after exceeding high watermark');
      assert.equal(session.getSchedulerSnapshot().background.priority, 0, 'Background priority must strictly be 0');

      // 2. Low Watermark Suspension: buffer drops below 30 seconds
      session.updatePlaybackTelemetry(traceId, '0', {
        currentTime: 30,
        bufferedSeconds: 1.0,
        mediaBitrate: 6_000_000,
        duration: 7200,
        paused: false,
        seeking: false,
      });

      assert.equal(session.getSchedulerSnapshot().background.suspended, true, 'Background download MUST suspend when buffer drops below low watermark');
    });

    it('1.2: Hysteresis band maintains current state between low and high watermarks (prevents flapping)', async () => {
      const torrent = createRealisticMockTorrent();
      const client = createMockClient(torrent);
      const session = new TorrentSession('sess-wm-2', 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567', client);
      await session.initialize();
      await new Promise(r => setTimeout(r, 120));

      const traceId = 'trace-wm-2';
      session.ensurePlaybackTrace(traceId, '0');

      // Low = 30s, High = 60s. Hysteresis band is (30s .. 60s).

      // Initially suspended
      assert.equal(session.getSchedulerSnapshot().background.suspended, true, 'Initially suspended');

      // In hysteresis band (45s) while suspended: should STAY suspended
      session.updatePlaybackTelemetry(traceId, '0', {
        currentTime: 10,
        bufferedSeconds: 45,
        mediaBitrate: 6_000_000,
        duration: 7200,
        paused: false,
        seeking: false,
      });
      assert.equal(session.getSchedulerSnapshot().background.suspended, true, 'Should stay suspended in hysteresis band before reaching high watermark');

      // Exceed high watermark (61s): should RESUME
      session.updatePlaybackTelemetry(traceId, '0', {
        currentTime: 15,
        bufferedSeconds: 61,
        mediaBitrate: 6_000_000,
        duration: 7200,
        paused: false,
        seeking: false,
      });
      assert.equal(session.getSchedulerSnapshot().background.suspended, false, 'Should activate once high watermark is reached');

      // Buffer drops into hysteresis band (45s): should STAY ACTIVE
      session.updatePlaybackTelemetry(traceId, '0', {
        currentTime: 20,
        bufferedSeconds: 45,
        mediaBitrate: 6_000_000,
        duration: 7200,
        paused: false,
        seeking: false,
      });
      assert.equal(session.getSchedulerSnapshot().background.suspended, false, 'Should stay active in hysteresis band after high watermark');

      // Buffer drops below low watermark (29s): should SUSPEND
      session.updatePlaybackTelemetry(traceId, '0', {
        currentTime: 25,
        bufferedSeconds: 29,
        mediaBitrate: 6_000_000,
        duration: 7200,
        paused: false,
        seeking: false,
      });
      assert.equal(session.getSchedulerSnapshot().background.suspended, true, 'Should suspend when buffer drops below low watermark');
    });

    it('1.3: Background download immediately suspends on seeking: true, even with abundant buffer', async () => {
      const torrent = createRealisticMockTorrent();
      const client = createMockClient(torrent);
      const session = new TorrentSession('sess-wm-3', 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567', client);
      await session.initialize();
      await new Promise(r => setTimeout(r, 120));

      const traceId = 'trace-wm-3';
      session.ensurePlaybackTrace(traceId, '0');

      // Establish active background download above the 60s high watermark
      session.updatePlaybackTelemetry(traceId, '0', {
        currentTime: 100,
        bufferedSeconds: 61,
        mediaBitrate: 6_000_000,
        duration: 7200,
        paused: false,
        seeking: false,
      });
      assert.equal(session.getSchedulerSnapshot().background.suspended, false);

      // Seek initiated
      session.updatePlaybackTelemetry(traceId, '0', {
        currentTime: 500,
        bufferedSeconds: 61,
        mediaBitrate: 6_000_000,
        duration: 7200,
        paused: false,
        seeking: true,
      });

      assert.equal(session.getSchedulerSnapshot().background.suspended, true, 'Must suspend background downloading immediately during active seek');
    });

    it('1.4: Background download does not resume when paused: true, even if buffer is healthy', async () => {
      const torrent = createRealisticMockTorrent();
      const client = createMockClient(torrent);
      const session = new TorrentSession('sess-wm-4', 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567', client);
      await session.initialize();
      await new Promise(r => setTimeout(r, 120));

      const traceId = 'trace-wm-4';
      session.ensurePlaybackTrace(traceId, '0');

      // Paused playback with an otherwise healthy 65s buffer
      session.updatePlaybackTelemetry(traceId, '0', {
        currentTime: 50,
        bufferedSeconds: 65,
        mediaBitrate: 6_000_000,
        duration: 7200,
        paused: true,
        seeking: false,
      });

      // A delayed safety timer takes this same promotion path.
      session.promoteBackgroundSelection();

      assert.equal(session.getSchedulerSnapshot().background.suspended, true, 'Must not resume background download while playback is paused');
    });

    it('1.5: Suspending background download cancels in-flight background requests while preserving playback requests', async () => {
      const torrent = createRealisticMockTorrent({ length: 500 * 1024 * 1024 });
      const client = createMockClient(torrent);
      const session = new TorrentSession('sess-wm-5', 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567', client);
      await session.initialize();
      await new Promise(r => setTimeout(r, 120)); // startup pieces 0..14 settled

      // 1. Resume background download after crossing the configured 60s gate
      const traceId = 'trace-wm-5';
      session.ensurePlaybackTrace(traceId, '0');
      session.updatePlaybackTelemetry(traceId, '0', {
        currentTime: 20,
        bufferedSeconds: 61,
        mediaBitrate: 6_000_000,
        duration: 7200,
        paused: false,
        seeking: false,
      });
      assert.equal(session.getSchedulerSnapshot().background.suspended, false);

      // 2. Keep requests from the current strict playhead window; 500/750 are
      // speculative background. Old startup pieces behind the playhead are no
      // longer protected by design.
      const activeWindow = session.getSchedulerSnapshot().active.find(s => s.role === 'buffer' && s.priority === 100);
      assert.ok(activeWindow, 'Current critical playhead window must exist');
      const activePiece0 = activeWindow.start;
      const activePiece1 = Math.min(activeWindow.end, activeWindow.start + 1);
      torrent.wires[0].requests = [
        { piece: activePiece0, offset: 0, length: 16384 },
        { piece: 500, offset: 0, length: 16384 },
      ];
      torrent.wires[1].requests = [
        { piece: activePiece1, offset: 0, length: 16384 },
        { piece: 750, offset: 0, length: 16384 },
      ];

      // 3. Suspend background download
      session.suspendBackgroundDownload('test suspend');
      assert.equal(session.getSchedulerSnapshot().background.suspended, true);

      // 4. Background requests must be cancelled; active playback pieces preserved.
      const wire0Cancelled = torrent.wires[0].cancelled.map(c => c.piece);
      const wire1Cancelled = torrent.wires[1].cancelled.map(c => c.piece);

      assert.ok(wire0Cancelled.includes(500), 'Wire 0 should cancel background piece 500');
      assert.ok(wire1Cancelled.includes(750), 'Wire 1 should cancel background piece 750');
      assert.ok(!wire0Cancelled.includes(activePiece0), 'Wire 0 must NOT cancel the active playhead piece');
      assert.ok(!wire1Cancelled.includes(activePiece1), 'Wire 1 must NOT cancel the active playhead piece');
    });
  });

  describe('Part 2: Rapid Back-and-Forth Seeking (Scrubbing)', () => {
    it('2.1: Rapid 5 seeks within 200ms settles on final seek target without crash or wire deadlock', async () => {
      const torrent = createRealisticMockTorrent();
      const client = createMockClient(torrent);
      const session = new TorrentSession('sess-rapid-1', 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567', client);
      await session.initialize();
      await new Promise(r => setTimeout(r, 120)); // allow startup selection to complete

      let unhandledError = null;
      const errorHandler = (err) => { unhandledError = err; };
      process.on('unhandledRejection', errorHandler);

      try {
        const pieceLen = torrent.pieceLength; // 256KB
        const seekTargets = [
          { piece: 20, byte: 20 * pieceLen },    // Seek 1: Piece 20
          { piece: 300, byte: 300 * pieceLen },  // Seek 2: Piece 300
          { piece: 50, byte: 50 * pieceLen },    // Seek 3: Piece 50
          { piece: 250, byte: 250 * pieceLen },  // Seek 4: Piece 250
          { piece: 120, byte: 120 * pieceLen },  // Seek 5: Piece 120 (Final Target)
        ];

        // Pre-populate wires with obsolete requests
        torrent.wires[0].requests = [
          { piece: 20, offset: 0, length: 16384 },
          { piece: 50, offset: 0, length: 16384 },
        ];
        torrent.wires[1].requests = [
          { piece: 250, offset: 0, length: 16384 },
          { piece: 300, offset: 0, length: 16384 },
        ];

        // Dispatch 5 seeks with 30ms spacing (total 120ms < 200ms)
        for (let i = 0; i < seekTargets.length; i++) {
          session.selectFileForStreaming('0', seekTargets[i].byte, 'seek');
          await new Promise(resolve => setTimeout(resolve, 30));
        }

        // Allow trailing edge debounce to settle (50ms debounce)
        await new Promise(resolve => setTimeout(resolve, 80));

        assert.equal(unhandledError, null, 'No unhandled rejections during rapid scrubbing');

        // Check WebTorrent _critical array: final target piece 120 MUST be critical, previous targets purged
        assert.equal(torrent._critical[20], undefined, 'Stale seek 1 piece 20 must NOT be critical');
        assert.equal(torrent._critical[300], undefined, 'Stale seek 2 piece 300 must NOT be critical');
        assert.equal(torrent._critical[50], undefined, 'Stale seek 3 piece 50 must NOT be critical');
        assert.equal(torrent._critical[250], undefined, 'Stale seek 4 piece 250 must NOT be critical');
        assert.equal(torrent._critical[120], true, 'Final seek target piece 120 MUST be marked critical');

        // Check active priority selections: must start at piece 120
        const activeTiers = session.getSchedulerSnapshot().active;
        const tier1 = activeTiers.find(s => s.role === 'seek' && s.priority === 100);
        assert.ok(tier1, 'Tier 1 priority 100 selection must exist');
        assert.equal(tier1.start, 120, 'Tier 1 selection start must be piece 120');

        // Wires must have cancelled obsolete requests
        const wire0Cancelled = torrent.wires[0].cancelled.map(c => c.piece);
        const wire1Cancelled = torrent.wires[1].cancelled.map(c => c.piece);
        assert.ok(wire0Cancelled.includes(20) || wire1Cancelled.includes(20), 'Piece 20 must have been cancelled');
        // Piece 300 is still ahead of final piece 120 and inside the 100MB
        // medium-priority window, so only data behind the playhead is obsolete.

        // Wire update was triggered so pipeline does not deadlock
        assert.ok(torrent.updateCalls >= 1, 'torrent._update must be called to prevent wire request deadlock');
      } finally {
        process.removeListener('unhandledRejection', errorHandler);
      }
    });

    it('2.2: Extreme rapid scrubbing (5 synchronous seeks in 5ms) cleanly coalesces and commits final seek', async () => {
      const torrent = createRealisticMockTorrent();
      const client = createMockClient(torrent);
      const session = new TorrentSession('sess-rapid-2', 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567', client);
      await session.initialize();
      await new Promise(r => setTimeout(r, 120)); // let startup settle

      const pieceLen = torrent.pieceLength;
      // Seek 5 times synchronously within a few milliseconds
      session.selectFileForStreaming('0', 10 * pieceLen, 'seek');
      session.selectFileForStreaming('0', 40 * pieceLen, 'seek');
      session.selectFileForStreaming('0', 80 * pieceLen, 'seek');
      session.selectFileForStreaming('0', 150 * pieceLen, 'seek');
      session.selectFileForStreaming('0', 220 * pieceLen, 'seek'); // Final target!

      // Wait for trailing debounce (50ms debounce window)
      await new Promise(resolve => setTimeout(resolve, 100));

      // Final target piece 220 must be critical
      assert.equal(torrent._critical[220], true, 'Piece 220 must be critical');
      assert.equal(torrent._critical[10], undefined, 'Intermediate piece 10 must NOT be critical');
      assert.equal(torrent._critical[40], undefined, 'Intermediate piece 40 must NOT be critical');
      assert.equal(torrent._critical[80], undefined, 'Intermediate piece 80 must NOT be critical');
      assert.equal(torrent._critical[150], undefined, 'Intermediate piece 150 must NOT be critical');
    });

    it('2.3: Rapid seeking via selectFileForStreamingByTime commits without error', async () => {
      const torrent = createRealisticMockTorrent();
      const client = createMockClient(torrent);
      const session = new TorrentSession('sess-rapid-3', 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567', client);
      await session.initialize();
      await new Promise(r => setTimeout(r, 120));

      // Register file duration
      session.updatePlaybackTelemetry('trace-duration', '0', {
        currentTime: 0,
        bufferedSeconds: 10,
        mediaBitrate: 6_000_000,
        duration: 3600,
        paused: false,
        seeking: false,
      });

      // Rapid seeks by timestamp
      const timestamps = [60, 1800, 300, 3000, 900];
      for (const timeSec of timestamps) {
        const res = session.selectFileForStreamingByTime('0', timeSec, 'seek');
        assert.ok(res, `Result for time ${timeSec} should not be null`);
        assert.ok(res.startByte >= 0 && res.startByte < torrent.length, `startByte ${res.startByte} should be within file length`);
        await new Promise(resolve => setTimeout(resolve, 25));
      }

      await new Promise(resolve => setTimeout(resolve, 80));

      const snap = session.getSchedulerSnapshot();
      assert.equal(snap.background.suspended, true, 'Background must remain suspended after seek');
      assert.ok(snap.active.length > 0, 'Active priority selection must exist');
    });
  });

  describe('Part 3: Boundary & Edge Case Seeks', () => {
    it('3.1: Boundary seek at Piece 0 (startByte = 0)', async () => {
      const torrent = createRealisticMockTorrent();
      const client = createMockClient(torrent);
      const session = new TorrentSession('sess-edge-0', 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567', client);
      await session.initialize();
      await new Promise(r => setTimeout(r, 120)); // wait past startup timer

      torrent.wires[0].requests = [
        { piece: 0, offset: 0, length: 16384 },
        { piece: 100, offset: 0, length: 16384 },
      ];

      session.selectFileForStreaming('0', 0, 'seek');

      // Piece 0 must be Tier 1 critical
      assert.equal(torrent._critical[0], true, 'Piece 0 must be marked critical');

      // Piece 100 is ahead and inside the high-priority 30MB window, so both stay.
      const cancelled = torrent.wires[0].cancelled.map(c => c.piece);
      assert.ok(!cancelled.includes(100), 'Ahead-of-playhead piece 100 must remain requested');
      assert.ok(!cancelled.includes(0), 'Piece 0 must NOT be cancelled');

      const tier1 = session.getSchedulerSnapshot().active.find(s => s.priority === 100);
      assert.equal(tier1.start, 0, 'Tier 1 start must be 0');
    });

    it('3.2: Boundary seek at Last Piece - 1', async () => {
      const torrent = createRealisticMockTorrent();
      const client = createMockClient(torrent);
      const session = new TorrentSession('sess-edge-last-1', 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567', client);
      await session.initialize();
      await new Promise(r => setTimeout(r, 120));

      const lastPieceIndex = torrent.pieces.length - 1; // 399
      const targetPiece = lastPieceIndex - 1; // 398
      const targetByte = targetPiece * torrent.pieceLength;

      session.selectFileForStreaming('0', targetByte, 'seek');

      assert.equal(torrent._critical[targetPiece], true, `Piece ${targetPiece} must be marked critical`);

      const active = session.getSchedulerSnapshot().active;
      for (const sel of active) {
        assert.ok(sel.start <= lastPieceIndex, `Selection start ${sel.start} must be <= ${lastPieceIndex}`);
        assert.ok(sel.end <= lastPieceIndex, `Selection end ${sel.end} must be <= ${lastPieceIndex}`);
      }
    });

    it('3.3: Boundary seek at Last Piece (file.length - 1 / EOF)', async () => {
      const torrent = createRealisticMockTorrent();
      const client = createMockClient(torrent);
      const session = new TorrentSession('sess-edge-eof', 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567', client);
      await session.initialize();
      await new Promise(r => setTimeout(r, 120));

      const lastPieceIndex = torrent.pieces.length - 1; // 399
      const eofByte = torrent.length - 1;

      session.selectFileForStreaming('0', eofByte, 'seek');

      assert.equal(torrent._critical[lastPieceIndex], true, `Last piece ${lastPieceIndex} must be marked critical`);

      const tier1 = session.getSchedulerSnapshot().active.find(s => s.priority === 100);
      assert.equal(tier1.start, lastPieceIndex);
      assert.equal(tier1.end, lastPieceIndex);
    });

    it('3.4: Out-of-range High seek (startByte >= file.length) returns cleanly without error', async () => {
      const torrent = createRealisticMockTorrent();
      const client = createMockClient(torrent);
      const session = new TorrentSession('sess-edge-high', 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567', client);
      await session.initialize();
      await new Promise(r => setTimeout(r, 120));

      assert.doesNotThrow(() => {
        session.selectFileForStreaming('0', torrent.length, 'seek');
      }, 'Seeking at file.length should return early without throwing');

      assert.doesNotThrow(() => {
        session.selectFileForStreaming('0', torrent.length + 10 * 1024 * 1024, 'seek');
      }, 'Seeking beyond file.length should return early without throwing');
    });

    it('3.5: Non-existent fileId returns cleanly without crashing', async () => {
      const torrent = createRealisticMockTorrent();
      const client = createMockClient(torrent);
      const session = new TorrentSession('sess-edge-invalid-file', 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567', client);
      await session.initialize();
      await new Promise(r => setTimeout(r, 120));

      assert.doesNotThrow(() => {
        session.selectFileForStreaming('999', 0, 'seek');
        session.selectFileForStreaming('-1', 0, 'seek');
        session.selectFileForStreaming('nonexistent', 0, 'seek');
      });
    });

    it('3.6: Empty file (length 0) returns cleanly without crashing', async () => {
      const emptyFileTorrent = createRealisticMockTorrent({
        length: 0,
        files: [{ name: 'empty.txt', path: 'empty.txt', length: 0, offset: 0, done: true }],
      });
      const client = createMockClient(emptyFileTorrent);
      const session = new TorrentSession('sess-edge-empty', 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567', client);
      await session.initialize();
      await new Promise(r => setTimeout(r, 120));

      assert.doesNotThrow(() => {
        session.selectFileForStreaming('0', 0, 'seek');
      });
    });
  });

  describe('Part 4: Adversarial Edge Cases & Remediated Vulnerabilities', () => {
    it('4.1: [REMEDIATED] Synchronous negative startByte (startByte < 0) is clamped safely to 0', async () => {
      const torrent = createRealisticMockTorrent();
      const client = createMockClient(torrent);
      const session = new TorrentSession('sess-vuln-neg', 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567', client);
      await session.initialize();
      await new Promise(r => setTimeout(r, 120));

      // Negative startByte is safely clamped to 0 without throwing an invalid selection exception
      assert.doesNotThrow(() => {
        session.selectFileForStreaming('0', -1024, 'seek');
      });
      assert.equal(torrent._critical[0], true, 'Clamped negative seek safely targets piece 0');
    });

    it('4.2: [REMEDIATED] Asynchronous debounced NaN seek is clamped safely without invalid selection error', async () => {
      const torrent = createRealisticMockTorrent({ recordInvalidSelectionOnly: true });
      const client = createMockClient(torrent);
      const session = new TorrentSession('sess-vuln-nan', 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567', client);
      await session.initialize();
      await new Promise(r => setTimeout(r, 120));

      // First call executes synchronously
      session.selectFileForStreaming('0', 10 * torrent.pieceLength, 'seek');

      // Immediate second call with NaN is safely clamped
      session.selectFileForStreaming('0', NaN, 'seek');

      // Wait for debounce timer (50ms) to fire in setTimeout
      await new Promise(r => setTimeout(r, 80));

      // Verify that no invalid selection was recorded
      assert.equal(torrent.invalidSelectionError, null, 'NaN seek safely clamped to 0 without invalid selection error');
    });

    it('4.3: [REMEDIATED] Startup window timer does not overwrite early seeks', async () => {
      const torrent = createRealisticMockTorrent();
      const client = createMockClient(torrent);
      const session = new TorrentSession('sess-vuln-startup-race', 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567', client);

      // Initialize session, but DO NOT wait for the 50ms prioritizeStartup timer
      await session.initialize();

      // Immediately issue a seek to piece 150 before prioritizeStartup fires
      const pieceLen = torrent.pieceLength;
      session.selectFileForStreaming('0', 150 * pieceLen, 'seek');

      // Now wait 80ms for prioritizeStartup (setTimeout 50ms) to fire
      await new Promise(r => setTimeout(r, 80));

      // Verify prioritizeStartup did NOT reset critical array back to piece 0
      const piece0IsCritical = torrent._critical[0] === true;
      assert.equal(piece0IsCritical, false, 'prioritizeStartup must not stomp on active seek');
      assert.equal(torrent._critical[150], true, 'Seek target piece 150 must remain critical');
    });
  });
});
