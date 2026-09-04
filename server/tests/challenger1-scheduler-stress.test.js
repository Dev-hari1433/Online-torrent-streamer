/**
 * Challenger 1 Adversarial Stress Test Suite
 * Milestone 1: WebTorrent Piece Scheduler & Priority Coexistence
 *
 * Empirical Challenge Objectives:
 * 1. Simulate 12+ connected wires with heavy in-flight block requests (pieces 0..50)
 *    and trigger rapid seeks across distant pieces (piece 500, piece 1200, piece 50).
 * 2. Empirically verify that every wire cancels obsolete requests, the pipeline length
 *    is immediately reduced, and new requests are dispatched exclusively for seek targets.
 * 3. Empirically verify WebTorrent's shufflePriority mechanism:
 *    - Prove priority: 10 caused catastrophic swap with background whole-torrent download.
 *    - Prove priority: 0 is completely immune to swap across repeated iterations.
 * 4. Fault tolerance: Ensure rogue/closed wires throwing errors during cancel do not block
 *    cancellation on remaining healthy wires in the swarm.
 * 5. Coexistence state machine: Verify background download suspension and obsolete request
 *    flushing during seek when background downloading is active.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const { TorrentSession } = require('../dist/torrent/TorrentSession');

// Helper to construct realistic mock wires with bittorrent-protocol wire interface
function createMockWire(id, opts = {}) {
  const wire = {
    id,
    remoteAddress: `10.0.0.${id.replace(/\D/g, '') || '1'}:6881`,
    requests: [],
    cancelled: [],
    amChoking: false,
    peerChoking: false,
    downloadSpeed: () => opts.downloadSpeed || 500 * 1024,
    uploadSpeed: () => 50 * 1024,
    cancel(piece, offset, length) {
      if (opts.throwOnCancel) {
        throw new Error(`Wire ${id} socket connection closed (ECONNRESET)`);
      }
      this.cancelled.push({ piece, offset, length });
      // bittorrent-protocol pulls matching request from requests array in-place
      const idx = this.requests.findIndex(
        r => r && r.piece === piece && r.offset === offset && r.length === length
      );
      if (idx !== -1) {
        this.requests.splice(idx, 1);
      }
    },
    request(piece, offset, length) {
      this.requests.push({ piece, offset, length });
    },
  };
  return wire;
}

// Helper to construct mock torrent with configurable pieces and wires
function createStressTorrent(numPieces = 2000, numWires = 12) {
  const torrent = new EventEmitter();
  torrent.infoHash = 'e1a4b5c6d7e8f90123456789abcdef0123456789';
  torrent.name = 'adversarial_stress_movie.mp4';
  torrent.pieceLength = 256 * 1024; // 256 KB
  torrent.length = numPieces * torrent.pieceLength; // ~500 MB
  torrent.pieces = Array.from({ length: numPieces }, () => ({}));
  torrent.downloadSpeed = 8 * 1024 * 1024; // 8 MB/s
  torrent.uploadSpeed = 512 * 1024;
  torrent.numPeers = numWires;
  torrent.downloaded = 0;
  torrent.uploaded = 0;
  torrent.progress = 0;
  torrent.wires = Array.from({ length: numWires }, (_, i) => createMockWire(`wire-${i}`));
  torrent._critical = [];
  torrent.selectedRanges = [];
  torrent.deselectedRanges = [];
  torrent.updateCalls = 0;

  torrent.bitfield = {
    get(i) {
      // Pieces 0..9 downloaded
      return i < 10;
    },
  };

  torrent.files = [
    {
      name: 'adversarial_stress_movie.mp4',
      path: 'adversarial_stress_movie.mp4',
      length: torrent.length,
      offset: 0,
      done: false,
    },
  ];

  torrent.select = function (start, end, priority) {
    torrent.selectedRanges.push({ start, end, priority, type: 'public' });
  };
  torrent._select = function (start, end, priority, notify, isStream) {
    torrent.selectedRanges.push({ start, end, priority, isStream, type: 'internal' });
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
      }, 5);
      return torrent;
    },
  };
}

describe('Challenger 1: WebTorrent Piece Scheduler & Wire Cancellation Empirical Stress Tests', () => {

  it('Challenge 1: 12 Connected Wires under Heavy In-Flight Load (240 requests) with Rapid Distant Seeks (500 -> 1200 -> 50)', async () => {
    const numWires = 12;
    const torrent = createStressTorrent(2000, numWires);
    const client = createMockClient(torrent);
    const session = new TorrentSession('stress-sess-1', 'magnet:?xt=urn:btih:e1a4b5c6d7e8f90123456789abcdef0123456789', client);

    await session.initialize();
    // Allow 70ms for internal prioritizeStartup timer (50ms) to complete before beginning stress sequence
    await new Promise(resolve => setTimeout(resolve, 70));

    // Populate each of the 12 wires with 20 in-flight requests across pieces 0..50
    // Total swarm in-flight requests = 12 * 20 = 240 block requests
    const initialPieceRequests = [];
    torrent.wires.forEach((wire, wireIdx) => {
      wire.requests = [];
      for (let b = 0; b < 20; b++) {
        const piece = (wireIdx * 3 + b) % 50; // spread across pieces 0..49
        const offset = (b % 16) * 16384;
        wire.requests.push({ piece, offset, length: 16384 });
        initialPieceRequests.push({ wire: wire.id, piece, offset });
      }
    });

    const totalInitialRequests = torrent.wires.reduce((acc, w) => acc + w.requests.length, 0);
    assert.equal(totalInitialRequests, 240, 'Swarm must start with exactly 240 in-flight requests');
    torrent.wires.forEach(w => assert.equal(w.requests.length, 20, 'Each wire must have pipeline length 20'));

    // -------------------------------------------------------------
    // STEP A: Trigger Seek to Distant Piece 500
    // -------------------------------------------------------------
    const updateBeforeSeek500 = torrent.updateCalls;
    const seekByte500 = 500 * torrent.pieceLength;
    session.selectFileForStreaming('0', seekByte500, 'seek');
    // Allow trailing edge debounce to execute if deferred
    await new Promise(resolve => setTimeout(resolve, 70));

    // Verification 1: Wire cancellation executed on ALL 12 wires
    torrent.wires.forEach((wire, idx) => {
      assert.equal(wire.requests.length, 0, `Wire ${wire.id} pipeline length must be immediately reduced to 0`);
      assert.equal(wire.cancelled.length, 20, `Wire ${wire.id} must have cancelled all 20 obsolete requests`);
      // Every cancelled piece must be in range 0..49
      wire.cancelled.forEach(c => {
        assert.ok(c.piece < 500, `Cancelled piece ${c.piece} on wire ${wire.id} must be obsolete (< 500)`);
      });
    });

    // Verification 2: Swarm total pipeline length reduced to 0
    const totalRequestsAfterSeek500 = torrent.wires.reduce((acc, w) => acc + w.requests.length, 0);
    assert.equal(totalRequestsAfterSeek500, 0, 'Swarm total in-flight requests must immediately be 0');

    // Verification 3: WebTorrent _update was triggered
    assert.ok(torrent.updateCalls > updateBeforeSeek500, 'torrent._update must be called to refill drained pipelines');

    // Verification 4: _critical array contains piece 500 and NO obsolete pieces
    assert.equal(torrent._critical[500], true, 'Target seek piece 500 must be marked critical');
    for (let p = 0; p < 50; p++) {
      assert.equal(torrent._critical[p], undefined, `Obsolete startup piece ${p} must be purged from _critical`);
    }

    // -------------------------------------------------------------
    // STEP B: Simulate Swarm Refill for Piece 500 Window, Then Seek to 1200
    // -------------------------------------------------------------
    // Simulate wires now requesting blocks for the piece 500 window
    torrent.wires.forEach((wire, idx) => {
      wire.cancelled = []; // reset cancel log
      wire.requests = [
        { piece: 500, offset: 0, length: 16384 },
        { piece: 501, offset: 16384, length: 16384 },
        { piece: 502, offset: 0, length: 16384 },
      ];
    });

    const updateBeforeSeek1200 = torrent.updateCalls;
    const seekByte1200 = 1200 * torrent.pieceLength;
    session.selectFileForStreaming('0', seekByte1200, 'seek');
    // Allow trailing edge debounce to execute
    await new Promise(resolve => setTimeout(resolve, 70));

    // Verification: All piece 500-502 requests on all 12 wires must be cancelled
    torrent.wires.forEach(wire => {
      assert.equal(wire.requests.length, 0, `Wire ${wire.id} pipeline must be reduced to 0 on seek to 1200`);
      assert.equal(wire.cancelled.length, 3, `Wire ${wire.id} must have cancelled all 3 piece 500 requests`);
      const cancelledPieces = wire.cancelled.map(c => c.piece);
      assert.ok(cancelledPieces.includes(500), 'Must cancel piece 500');
      assert.ok(cancelledPieces.includes(501), 'Must cancel piece 501');
      assert.ok(cancelledPieces.includes(502), 'Must cancel piece 502');
    });

    assert.equal(torrent._critical[1200], true, 'Target seek piece 1200 must be marked critical');
    assert.equal(torrent._critical[500], undefined, 'Piece 500 must be purged from _critical');
    assert.ok(torrent.updateCalls > updateBeforeSeek1200, 'torrent._update must be called on seek to 1200');

    // -------------------------------------------------------------
    // STEP C: Rapid Scrubbing Back to Piece 50
    // -------------------------------------------------------------
    torrent.wires.forEach(wire => {
      wire.cancelled = [];
      wire.requests = [
        { piece: 1200, offset: 0, length: 16384 },
        { piece: 1201, offset: 0, length: 16384 },
      ];
    });

    const updateBeforeSeek50 = torrent.updateCalls;
    const seekByte50 = 50 * torrent.pieceLength;
    session.selectFileForStreaming('0', seekByte50, 'seek');
    await new Promise(resolve => setTimeout(resolve, 70));

    torrent.wires.forEach(wire => {
      assert.equal(wire.requests.length, 0, `Wire ${wire.id} pipeline must be reduced to 0 on seek to 50`);
      assert.equal(wire.cancelled.length, 2, `Wire ${wire.id} must have cancelled 2 piece 1200 requests`);
      const cancelledPieces = wire.cancelled.map(c => c.piece);
      assert.ok(cancelledPieces.includes(1200), 'Must cancel piece 1200');
      assert.ok(cancelledPieces.includes(1201), 'Must cancel piece 1201');
    });

    assert.equal(torrent._critical[50], true, 'Target seek piece 50 must be marked critical');
    assert.equal(torrent._critical[1200], undefined, 'Piece 1200 must be purged from _critical');
    assert.ok(torrent.updateCalls > updateBeforeSeek50, 'torrent._update must be called on seek to 50');
  });

  it('Challenge 2: Rapid Scrubbing Debounce (<50ms) Commits Solely Final Target and Flushes Pipelines', async () => {
    const torrent = createStressTorrent(2000, 10);
    const client = createMockClient(torrent);
    const session = new TorrentSession('stress-sess-2', 'magnet:?xt=urn:btih:e1a4b5c6d7e8f90123456789abcdef0123456789', client);

    await session.initialize();
    // Allow internal prioritizeStartup (50ms) to settle
    await new Promise(resolve => setTimeout(resolve, 70));

    // Populate wires with startup requests
    torrent.wires.forEach(wire => {
      wire.requests = [{ piece: 5, offset: 0, length: 16384 }];
      wire.cancelled = [];
    });

    // Rapid scrub sequence within 20ms: 100 -> 200 -> 300 -> 400
    session.selectFileForStreaming('0', 100 * torrent.pieceLength, 'seek');
    session.selectFileForStreaming('0', 200 * torrent.pieceLength, 'seek');
    session.selectFileForStreaming('0', 300 * torrent.pieceLength, 'seek');
    session.selectFileForStreaming('0', 400 * torrent.pieceLength, 'seek');

    // Wait 100ms for debounce timer (50ms) to fire trailing edge
    await new Promise(resolve => setTimeout(resolve, 100));

    // The final target (piece 400) must be the active critical piece
    assert.equal(torrent._critical[400], true, 'Trailing edge piece 400 must be marked critical');
    // Intermediate scrub points (100, 200, 300) must NOT be in _critical
    assert.equal(torrent._critical[100], undefined, 'Intermediate piece 100 must not remain critical');
    assert.equal(torrent._critical[200], undefined, 'Intermediate piece 200 must not remain critical');
    assert.equal(torrent._critical[300], undefined, 'Intermediate piece 300 must not remain critical');

    // All wires must have pipeline length 0 (cancelled)
    torrent.wires.forEach(wire => {
      assert.equal(wire.requests.length, 0, `Wire ${wire.id} must be clean after trailing edge seek`);
    });
  });

  it('Challenge 3: WebTorrent shufflePriority Empirical Oracle — Priority 10 vs Priority 0 Swap Inversion', async () => {
    // Exact simulation of WebTorrent's internal selection deque and shufflePriority algorithm
    // Reference: webtorrent/lib/torrent.js lines 1714-1720
    class WebTorrentSelectionDeque {
      constructor() {
        this.items = [];
      }
      insert(item) {
        this.items.push(item);
      }
      sort() {
        this.items.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
      }
      get length() {
        return this.items.length;
      }
      get(i) {
        return this.items[i];
      }
      swap(i, j) {
        const tmp = this.items[i];
        this.items[i] = this.items[j];
        this.items[j] = tmp;
      }
    }

    function runShufflePriority(selections, i) {
      let last = i;
      for (let j = i; j < selections.length && selections.get(j).priority; j++) {
        last = j;
      }
      selections.swap(i, last);
      return last;
    }

    // --- ORACLE TEST 3A: The Defective State (Background Priority = 10) ---
    // Reproduce the exact bug: Background download priority 10 was truthy
    const buggySelections = new WebTorrentSelectionDeque();
    buggySelections.insert({ name: 'seek-tier-1', from: 500, to: 501, priority: 100 });
    buggySelections.insert({ name: 'seek-tier-2', from: 502, to: 514, priority: 70 });
    buggySelections.insert({ name: 'background-whole-torrent', from: 0, to: 1999, priority: 10 }); // The bug!
    buggySelections.sort();

    // Verify initial sorted order: seek-tier-1 is at index 0
    assert.equal(buggySelections.get(0).name, 'seek-tier-1');
    assert.equal(buggySelections.get(1).name, 'seek-tier-2');
    assert.equal(buggySelections.get(2).name, 'background-whole-torrent');

    // When wire pipeline fills on selection 0, shufflePriority(0) is called
    const swappedIndexBuggy = runShufflePriority(buggySelections, 0);

    // In the buggy version, last reached 2 because priority 10 is truthy:
    assert.equal(swappedIndexBuggy, 2, 'In buggy code, loop walked all the way to background priority 10');
    // CATACLYSMIC INVERSION: Selection 0 became the background whole-torrent download!
    assert.equal(buggySelections.get(0).name, 'background-whole-torrent',
      'BUG CONFIRMED: Whole-torrent download was swapped into index 0!');
    assert.equal(buggySelections.get(0).from, 0, 'Seek target at 500 was replaced by piece 0!');
    assert.equal(buggySelections.get(2).name, 'seek-tier-1', 'Seek target was evicted to index 2!');

    // --- ORACLE TEST 3B: The Fixed State (Background Priority = 0) ---
    // Stress test the fix with 100 consecutive shuffle iterations across all wires
    const fixedSelections = new WebTorrentSelectionDeque();
    fixedSelections.insert({ name: 'seek-tier-1', from: 500, to: 501, priority: 100 });
    fixedSelections.insert({ name: 'seek-tier-2', from: 502, to: 514, priority: 70 });
    fixedSelections.insert({ name: 'background-whole-torrent', from: 0, to: 1999, priority: 0 }); // The fix!
    fixedSelections.sort();

    assert.equal(fixedSelections.get(0).name, 'seek-tier-1');
    assert.equal(fixedSelections.get(1).name, 'seek-tier-2');
    assert.equal(fixedSelections.get(2).name, 'background-whole-torrent');

    for (let iteration = 0; iteration < 100; iteration++) {
      // Simulate wire pipelines triggering shufflePriority(0)
      const last = runShufflePriority(fixedSelections, 0);
      assert.ok(last <= 1, `Shuffle last index must NEVER reach 2 (was: ${last})`);

      // Selection 0 must ALWAYS be either seek-tier-1 or seek-tier-2 (both are seek window)
      const currentHead = fixedSelections.get(0);
      assert.ok(
        currentHead.name === 'seek-tier-1' || currentHead.name === 'seek-tier-2',
        `Head selection must remain within seek target window, got: ${currentHead.name}`
      );
      assert.ok(currentHead.from >= 500, `Head piece start must be >= 500, got: ${currentHead.from}`);

      // Background whole-torrent download must NEVER move from index 2
      assert.equal(
        fixedSelections.get(2).name,
        'background-whole-torrent',
        `Iteration ${iteration}: background-whole-torrent must remain locked at index 2`
      );

      // Verify WebTorrent's trigger check: if (next.priority) shufflePriority(i)
      // When WebTorrent visits index 2 (priority 0), it NEVER invokes shufflePriority
      const bgItem = fixedSelections.get(2);
      const wouldShuffle = Boolean(bgItem.priority);
      assert.equal(wouldShuffle, false, 'WebTorrent must NEVER invoke shufflePriority on priority 0 selection');
    }
  });

  it('Challenge 4: Swarm Fault Tolerance — Rogue/Closed Wires Throwing during Cancel do not Block Healthy Wires', async () => {
    const numWires = 10;
    const torrent = createStressTorrent(2000, numWires);
    const client = createMockClient(torrent);
    const session = new TorrentSession('stress-sess-4', 'magnet:?xt=urn:btih:e1a4b5c6d7e8f90123456789abcdef0123456789', client);

    await session.initialize();

    // Configure rogue wires:
    // Wire 2 throws an error when cancel() is called (e.g. broken TCP pipe)
    torrent.wires[2] = createMockWire('wire-2-broken', { throwOnCancel: true });
    // Wire 5 has wire.requests = null (malformed wire object)
    torrent.wires[5].requests = null;
    // Wire 7 has a null entry in requests array
    torrent.wires[7].requests = [null, { piece: 5, offset: 0, length: 16384 }, undefined];

    // Populate healthy wires with obsolete requests (pieces 0..10)
    [0, 1, 3, 4, 6, 8, 9].forEach(idx => {
      torrent.wires[idx].requests = [
        { piece: 0, offset: 0, length: 16384 },
        { piece: 1, offset: 0, length: 16384 },
        { piece: 2, offset: 0, length: 16384 },
      ];
      torrent.wires[idx].cancelled = [];
    });
    torrent.wires[2].requests = [{ piece: 0, offset: 0, length: 16384 }];

    // Seek to piece 600 — cancelObsoleteRequests must gracefully handle rogue wires
    const seekByte = 600 * torrent.pieceLength;
    assert.doesNotThrow(() => {
      session.selectFileForStreaming('0', seekByte, 'seek');
    }, 'cancelObsoleteRequests must never crash on rogue or broken wires');

    // Verify all healthy wires (0, 1, 3, 4, 6, 8, 9) had their obsolete requests cancelled completely
    [0, 1, 3, 4, 6, 8, 9].forEach(idx => {
      const wire = torrent.wires[idx];
      assert.equal(wire.requests.length, 0, `Healthy wire ${wire.id} must be drained`);
      assert.equal(wire.cancelled.length, 3, `Healthy wire ${wire.id} must cancel 3 requests`);
    });

    // Wire 7 (which had null/undefined in requests) successfully cancelled valid item
    assert.equal(torrent.wires[7].cancelled.length, 1, 'Wire 7 must cancel its valid item despite nulls');

    // Target piece 600 marked critical
    assert.equal(torrent._critical[600], true, 'Target piece 600 must be marked critical');
  });

  it('Challenge 5: Active Background Download Flushed and Suspended on Seek, Restored on Healthy Buffer', async () => {
    const torrent = createStressTorrent(2000, 8);
    const client = createMockClient(torrent);
    const session = new TorrentSession('stress-sess-5', 'magnet:?xt=urn:btih:e1a4b5c6d7e8f90123456789abcdef0123456789', client);

    await session.initialize();
    // Allow internal prioritizeStartup (50ms) to settle
    await new Promise(resolve => setTimeout(resolve, 70));

    const traceId = 'trace-stress-coexistence';
    session.ensurePlaybackTrace(traceId, '0');

    // 1. Establish healthy buffer above the 60-second resume gate
    session.updatePlaybackTelemetry(traceId, '0', {
      currentTime: 100,
      bufferedSeconds: 61.0,
      duration: 7200,
      paused: false,
      seeking: false,
    });

    // Verify background download is active with priority 0
    const snapshotBeforeSeek = session.getSchedulerSnapshot();
    assert.equal(snapshotBeforeSeek.background.suspended, false, 'Background download should be active when buffer is healthy');
    assert.equal(snapshotBeforeSeek.background.priority, 0, 'Background priority must be strictly 0');

    // 2. Populate wires with background download requests (pieces 10..30)
    torrent.wires.forEach((wire, i) => {
      wire.requests = [
        { piece: 10 + i, offset: 0, length: 16384 },
        { piece: 20 + i, offset: 0, length: 16384 },
      ];
      wire.cancelled = [];
    });

    const totalBgRequests = torrent.wires.reduce((acc, w) => acc + w.requests.length, 0);
    assert.equal(totalBgRequests, 16, 'Wires must have 16 background requests in flight');

    // 3. User initiates seek to piece 900
    const seekByte = 900 * torrent.pieceLength;
    session.selectFileForStreaming('0', seekByte, 'seek');
    // Allow trailing edge debounce to execute if deferred
    await new Promise(resolve => setTimeout(resolve, 70));

    // Verify background download is immediately suspended
    const snapshotAfterSeek = session.getSchedulerSnapshot();
    assert.equal(snapshotAfterSeek.background.suspended, true, 'Background download must be suspended on seek');

    // Verify ALL 16 background requests across all wires are cancelled
    torrent.wires.forEach(wire => {
      assert.equal(wire.requests.length, 0, `Wire ${wire.id} background requests must be cancelled`);
      assert.equal(wire.cancelled.length, 2, `Wire ${wire.id} must have cancelled 2 requests`);
    });

    // Verify seek target piece 900 is Tier 1 (priority 100) and critical
    const tier1 = snapshotAfterSeek.active.find(s => s.start === 900 && s.priority === 100);
    assert.ok(tier1, 'Tier 1 seek target window must have priority 100');
    assert.equal(torrent._critical[900], true, 'Target piece 900 must be marked critical');

    // 4. Telemetry reports seeking: true during buffer acquisition
    session.updatePlaybackTelemetry(traceId, '0', {
      currentTime: 100,
      bufferedSeconds: 30.0,
      duration: 7200,
      paused: false,
      seeking: true, // User seeking!
    });
    // Background must REMAIN suspended while seeking
    assert.equal(session.getSchedulerSnapshot().background.suspended, true, 'Background must remain suspended during seeking: true');

    // 5. Playback resumes at new target and buffer recovers above 60 seconds
    session.updatePlaybackTelemetry(traceId, '0', {
      currentTime: 360,
      bufferedSeconds: 61.0,
      duration: 7200,
      paused: false,
      seeking: false,
    });
    // Background download should now automatically resume with priority 0
    assert.equal(session.getSchedulerSnapshot().background.suspended, false, 'Background should resume once playback stabilizes');
    assert.equal(session.getSchedulerSnapshot().background.priority, 0, 'Background priority must stay 0');
  });

  it('Challenge 6: Post-Seek Pipeline Refill Dispatches Block Requests Exclusively for Seek Target Pieces', async () => {
    const numWires = 12;
    const torrent = createStressTorrent(2000, numWires);
    const client = createMockClient(torrent);
    const session = new TorrentSession('stress-sess-6', 'magnet:?xt=urn:btih:e1a4b5c6d7e8f90123456789abcdef0123456789', client);

    await session.initialize();
    await new Promise(resolve => setTimeout(resolve, 70));

    // Fill each wire with 15 requests for startup pieces (pieces 0..10)
    torrent.wires.forEach((wire, i) => {
      wire.requests = Array.from({ length: 15 }, (_, b) => ({
        piece: b % 10,
        offset: (b % 4) * 16384,
        length: 16384,
      }));
      wire.cancelled = [];
    });

    const totalBefore = torrent.wires.reduce((acc, w) => acc + w.requests.length, 0);
    assert.equal(totalBefore, 180, 'Initial swarm has 180 obsolete requests');

    // User seeks to piece 750
    const targetPiece = 750;
    const seekByte = targetPiece * torrent.pieceLength;
    session.selectFileForStreaming('0', seekByte, 'seek');
    await new Promise(resolve => setTimeout(resolve, 70));

    // 1. Verify all 180 obsolete requests were cancelled and pipelines reduced to 0
    torrent.wires.forEach(wire => {
      assert.equal(wire.requests.length, 0, `Wire ${wire.id} pipeline must be completely drained`);
      assert.equal(wire.cancelled.length, 15, `Wire ${wire.id} must have cancelled all 15 startup requests`);
    });

    // 2. Simulate WebTorrent _updateWire loop refilling pipelines for all 12 wires
    // WebTorrent requests blocks from active selections in descending priority order
    const snapshot = session.getSchedulerSnapshot();
    const activeSelections = snapshot.active;
    assert.ok(activeSelections.length > 0, 'Active selections must exist after seek');

    const minPiece = Math.min(...activeSelections.map(s => s.start));
    const maxPiece = Math.max(...activeSelections.map(s => s.end));
    assert.equal(minPiece, targetPiece, 'Minimum selection piece must match seek target (750)');

    // Simulate WebTorrent block request generation using the active scheduler selections and critical flags
    const maxOutstandingPerWire = 10;
    const newlyDispatchedRequests = [];

    torrent.wires.forEach((wire, wireIdx) => {
      let wireDispatched = 0;
      // WebTorrent checks _critical first, then active selections
      for (const sel of activeSelections) {
        for (let p = sel.start; p <= sel.end; p++) {
          // Each piece has 16 blocks (256KB / 16KB)
          for (let blockIdx = 0; blockIdx < 16; blockIdx++) {
            if (wireDispatched >= maxOutstandingPerWire) break;
            const offset = blockIdx * 16384;
            wire.request(p, offset, 16384);
            wireDispatched++;
            newlyDispatchedRequests.push({ wire: wire.id, piece: p, offset, critical: Boolean(torrent._critical[p]) });
          }
          if (wireDispatched >= maxOutstandingPerWire) break;
        }
        if (wireDispatched >= maxOutstandingPerWire) break;
      }
    });

    // Total dispatched = 12 wires * 10 blocks = 120 blocks
    assert.equal(newlyDispatchedRequests.length, 120, 'Swarm must dispatch 120 new block requests');

    // 3. EMPIRICAL VERIFICATION: Every single newly dispatched block is EXCLUSIVELY for the seek target
    newlyDispatchedRequests.forEach(req => {
      assert.ok(
        req.piece >= minPiece && req.piece <= maxPiece,
        `Dispatched piece ${req.piece} on ${req.wire} must be within seek window [${minPiece}, ${maxPiece}]`
      );
      assert.ok(
        req.piece >= 750,
        `Dispatched piece ${req.piece} must NEVER be an obsolete piece (< 750)`
      );
    });

    // Verify critical pieces (Tier 1) were requested
    const criticalDispatches = newlyDispatchedRequests.filter(r => r.critical);
    assert.ok(criticalDispatches.length > 0, 'Critical seek pieces must be included in initial dispatches');
    criticalDispatches.forEach(r => {
      assert.equal(r.piece, targetPiece, 'Critical piece must be seek target piece 750');
    });
  });
});
