/**
 * Mock TorrentSession Harness for Torrent Streamer E2E Test Suite
 * Provides full deterministic simulation of WebTorrent piece prioritization,
 * wire request cancellation, range streaming, and background download coexistence.
 */

const { Readable } = require('stream');
const crypto = require('crypto');

class MockWire {
  constructor(id = 'wire-0') {
    this.id = id;
    this.requests = [];
    this.cancelledRequests = [];
  }

  addRequest(piece, offset = 0, length = 16384) {
    this.requests.push({ piece, offset, length });
  }

  cancel(piece, offset, length) {
    this.cancelledRequests.push({ piece, offset, length, at: Date.now() });
    this.requests = this.requests.filter(
      (r) => !(r.piece === piece && r.offset === offset && r.length === length)
    );
  }
}

class MockTorrentSession {
  constructor(options = {}) {
    this.id = options.id || `mock-session-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    this.createdAt = new Date();
    this.lastAccessed = new Date();
    this.isReady = options.isReady !== undefined ? options.isReady : true;

    // Media properties
    this.fileName = options.fileName || 'matrix_reloaded.mp4';
    this.fileLength = options.fileLength || 100 * 1024 * 1024; // 100MB default
    this.duration = options.duration !== undefined ? options.duration : 7200; // 2 hours default
    this.pieceLength = options.pieceLength || 64 * 1024; // 64KB pieces
    this.totalPieces = Math.ceil(this.fileLength / this.pieceLength);
    this.availability = options.availability || 'partial'; // 'empty' | 'partial' | 'fully_available'

    // Bitfield representation
    this.downloadedPieces = new Set();
    if (this.availability === 'fully_available') {
      for (let i = 0; i < this.totalPieces; i++) this.downloadedPieces.add(i);
    } else if (this.availability === 'partial') {
      // Default partial: first 15-20% downloaded
      const partialCount = Math.floor(this.totalPieces * (options.downloadedRatio || 0.18));
      for (let i = 0; i < partialCount; i++) this.downloadedPieces.add(i);
    }

    // Wires (simulated peers)
    this.wires = (options.wires || [new MockWire('wire-1'), new MockWire('wire-2')]);

    // Scheduler and priority state
    this.activePrioritySelections = [];
    this._critical = [];
    this.backgroundSuspended = false;
    this.backgroundPriority = options.backgroundPriority !== undefined ? options.backgroundPriority : 0; // PROJECT.md F2 specifies 0
    this.lastSelectionAt = 0;
    this.pendingFileId = null;
    this.pendingSeekByte = null;
    this.pendingSelectionRole = 'playback';
    this.seekDebounceTimer = null;
    this.selectionHistory = [];
    this.cancelledHistory = [];
    this.lastExecutedSelection = null;

    // Delivery mode & probe
    this.probeInfo = {
      decision: options.decision || 'direct',
      duration: this.duration,
      width: 1920,
      height: 1080,
      bitrate: Math.floor((this.fileLength * 8) / Math.max(1, this.duration)),
      moovAtEnd: options.moovAtEnd || false,
      reason: 'mock-probe',
    };

    // Playback traces
    this.traces = new Map();
    this.startupMetrics = {
      createdAt: Date.now(),
      streamRequestAt: 0,
      firstByteAt: 0,
      httpFirstByteAt: 0,
    };
  }

  getStats() {
    const progress = this.downloadedPieces.size / Math.max(1, this.totalPieces);
    return {
      id: this.id,
      infoHash: 'mock_infohash_' + this.id.slice(-8),
      name: this.fileName,
      totalSize: this.fileLength,
      progress: Math.min(1, progress),
      downloadSpeed: this.availability === 'fully_available' ? 0 : 5 * 1024 * 1024,
      uploadSpeed: 512 * 1024,
      numPeers: this.wires.length,
      isReady: this.isReady,
      files: [
        {
          id: '0',
          name: this.fileName,
          length: this.fileLength,
          progress: Math.min(1, progress),
          duration: this.duration,
          isMetadataReady: true,
        },
      ],
    };
  }

  getAvailability() {
    return this.availability;
  }

  isFullyAvailable() {
    return this.availability === 'fully_available';
  }

  getCachedMediaInfo(fileId) {
    return this.probeInfo;
  }

  setProbeDecision(fileId, decision, moovAtEnd) {
    this.probeInfo.decision = decision;
    if (moovAtEnd !== undefined) this.probeInfo.moovAtEnd = moovAtEnd;
  }

  getPlaybackState(fileId) {
    return {
      ready: true,
      mode: this.probeInfo.decision,
      bufferedSeconds: 15,
      duration: this.duration,
    };
  }

  getEstimatedBitrate(fileId) {
    return this.probeInfo.bitrate || 2_000_000;
  }

  getWindowPlan(fileId, bufferedSeconds = 0) {
    const bitrate = this.getEstimatedBitrate(fileId);
    return {
      targetSeconds: 8,
      targetBytes: Math.floor((bitrate / 8) * 8),
      targetPieces: Math.max(4, Math.ceil(((bitrate / 8) * 8) / this.pieceLength)),
      bitrate,
      downloadSpeed: 5 * 1024 * 1024,
      throughputRatio: 2.5,
      peers: this.wires.length,
      stability: 'high',
    };
  }

  getOpenEndedRangeSize(fileId, start) {
    return 8 * 1024 * 1024; // 8MB bounded chunk
  }

  getWebTorrentFile(fileId) {
    if (fileId !== '0' && fileId !== this.fileName) return null;
    const self = this;
    return {
      name: this.fileName,
      path: this.fileName,
      length: this.fileLength,
      offset: 0,
      createReadStream(opts = {}) {
        const start = opts.start || 0;
        const end = opts.end !== undefined ? opts.end : self.fileLength - 1;
        const chunkSize = Math.max(0, end - start + 1);

        let bytesSent = 0;
        return new Readable({
          read(size) {
            if (bytesSent >= chunkSize) {
              this.push(null);
              return;
            }
            const toSend = Math.min(size || 65536, chunkSize - bytesSent);
            const buf = Buffer.alloc(toSend);
            // Fill with deterministic byte patterns
            buf.fill(0xAA);
            // Put byte index markers at start of each block
            if (toSend >= 8) {
              buf.writeBigUInt64BE(BigInt(start + bytesSent), 0);
            }
            bytesSent += toSend;
            this.push(buf);
          },
        });
      },
    };
  }

  suspendBackgroundDownload(reason) {
    this.backgroundSuspended = true;
  }

  resumeBackgroundDownload(reason) {
    this.backgroundSuspended = false;
  }

  isBackgroundSuspended() {
    return this.backgroundSuspended;
  }

  cancelObsoleteRequests(previousSelections, keepStart, keepEnd) {
    let cancelled = 0;
    for (const wire of this.wires) {
      for (const req of [...wire.requests]) {
        // Obsolete if outside keep window
        if (req.piece < keepStart || req.piece > keepEnd) {
          wire.cancel(req.piece, req.offset, req.length);
          cancelled++;
        }
      }
    }
    this.cancelledHistory.push({ cancelled, keepStart, keepEnd, at: Date.now() });
    return cancelled;
  }

  selectFileForStreaming(fileId, startByte = 0, role = 'playback') {
    const now = Date.now();
    if (role === 'metadata') {
      this.executePieceSelection(fileId, startByte, role);
      return;
    }

    const elapsed = now - this.lastSelectionAt;
    // 50ms rapid scrub debounce
    if (elapsed >= 50) {
      if (this.seekDebounceTimer) {
        clearTimeout(this.seekDebounceTimer);
        this.seekDebounceTimer = null;
      }
      this.lastSelectionAt = now;
      this.executePieceSelection(fileId, startByte, role);
      return;
    }

    // Debounce rapid calls
    this.pendingFileId = fileId;
    this.pendingSeekByte = startByte;
    this.pendingSelectionRole = role;
    if (this.seekDebounceTimer) clearTimeout(this.seekDebounceTimer);
    this.seekDebounceTimer = setTimeout(() => {
      this.seekDebounceTimer = null;
      const fid = this.pendingFileId;
      const sb = this.pendingSeekByte;
      const r = this.pendingSelectionRole;
      this.pendingFileId = null;
      this.pendingSeekByte = null;
      if (fid !== null && sb !== null) {
        this.lastSelectionAt = Date.now();
        this.executePieceSelection(fid, sb, r);
      }
    }, Math.max(1, 50 - elapsed));
  }

  selectFileForStreamingByTime(fileId, timeSec, role = 'seek') {
    if (!this.duration || this.duration <= 0) {
      // Replicate MEDIA_DURATION_UNAVAILABLE
      return null;
    }
    // Mirror TorrentSession's uncapped file-size/duration seek mapping. The
    // bitrate field is intentionally integer-rounded and is only a heuristic.
    const startByte = Math.round(
      Math.min(this.fileLength - 1, Math.max(0, (timeSec / this.duration) * this.fileLength))
    );
    this.selectFileForStreaming(fileId, startByte, role);

    const startPiece = Math.floor(startByte / this.pieceLength);
    const fileEndPiece = Math.floor((this.fileLength - 1) / this.pieceLength);
    const endPiece = Math.min(startPiece + 2, fileEndPiece);
    let targetPiecesAvailable = true;
    for (let p = startPiece; p <= endPiece; p++) {
      if (!this.downloadedPieces.has(p)) {
        targetPiecesAvailable = false;
        break;
      }
    }

    return { startByte, startPiece, endPiece, targetPiecesAvailable };
  }

  executePieceSelection(fileId, startByte, role) {
    const startPiece = Math.floor(startByte / this.pieceLength);
    const fileEndPiece = Math.floor((this.fileLength - 1) / this.pieceLength);
    const plan = this.getWindowPlan(fileId);
    const windowEnd = Math.min(fileEndPiece, startPiece + plan.targetPieces - 1);
    const immediateEnd = Math.min(windowEnd, startPiece + 2);

    const previous = [...this.activePrioritySelections];
    if (role === 'seek') {
      this.suspendBackgroundDownload('seek target');
      this.cancelObsoleteRequests(previous, startPiece, windowEnd);
      // F4 Purge: remove obsolete critical pieces outside active window
      this._critical = [];
    }

    // Set priority tiering
    if (role === 'seek') {
      this.activePrioritySelections = [
        { role, start: startPiece, end: immediateEnd, priority: 80 },
        { role, start: immediateEnd + 1, end: windowEnd, priority: 70 },
      ];
    } else if (role === 'metadata') {
      this.activePrioritySelections.push({ role, start: startPiece, end: windowEnd, priority: 90 });
    } else {
      this.activePrioritySelections = [
        { role, start: startPiece, end: immediateEnd, priority: 100 },
        { role, start: immediateEnd + 1, end: windowEnd, priority: 70 },
      ];
    }

    // Mark critical pieces
    for (let p = startPiece; p <= immediateEnd; p++) {
      if (!this._critical.includes(p)) this._critical.push(p);
    }

    this.lastExecutedSelection = { fileId, startByte, startPiece, windowEnd, role, at: Date.now() };
    this.selectionHistory.push({ ...this.lastExecutedSelection });
  }

  getSchedulerSnapshot() {
    const outstandingRequests = this.wires.reduce((acc, w) => acc + w.requests.length, 0);
    return {
      background: {
        priority: this.backgroundPriority,
        suspended: this.backgroundSuspended,
        policy: 'suspended during startup/seek/low buffer',
      },
      active: [...this.activePrioritySelections],
      peerPipelines: {
        wires: this.wires.length,
        outstandingRequests,
      },
      criticalPieces: [...this._critical],
    };
  }

  ensurePlaybackTrace(traceId, fileId, userActionAt) {
    let trace = this.traces.get(traceId);
    if (!trace) {
      trace = {
        traceId,
        fileId,
        events: {
          T0_USER_ACTION: userActionAt || Date.now(),
          T1_REQUEST_ACCEPTED: Date.now(),
        },
        telemetry: { currentTime: 0, bufferedSeconds: 0 },
      };
      this.traces.set(traceId, trace);
    }
    return trace;
  }

  recordPlaybackEvent(traceId, fileId, event, clientAt, data) {
    const trace = this.ensurePlaybackTrace(traceId, fileId);
    if (trace) {
      trace.events[event] = clientAt || Date.now();
    }
    return trace;
  }

  updatePlaybackTelemetry(traceId, fileId, telemetry) {
    const trace = this.ensurePlaybackTrace(traceId, fileId);
    if (trace) {
      trace.telemetry = { ...trace.telemetry, ...telemetry };
    }
  }

  getPlaybackTrace(traceId) {
    return this.traces.get(traceId) || null;
  }

  recordStreamRequest() {
    this.startupMetrics.streamRequestAt = Date.now();
  }

  recordHttpFirstByte() {
    this.startupMetrics.httpFirstByteAt = Date.now();
  }
}

module.exports = {
  MockWire,
  MockTorrentSession,
};
