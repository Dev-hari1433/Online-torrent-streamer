import fs from 'fs';
import path from 'path';
import type { Instance, Torrent, TorrentFile } from 'webtorrent';
import { config } from '../config';
import { TorrentFileState, TorrentSessionState } from './types';
import { CacheManager } from './CacheManager';
import { MediaInspector } from '../transcoding/MediaInspector';
import { parseMagnet } from './MagnetHelper';
import { getFallbackTrackers, mergeTrackers } from './TrackerConfig';
import { installPeerAddressGuard } from './PeerAddressGuard';
import { tuneTorrentEngine } from './EngineTuning';
import { PieceRange, WindowedPieceStore } from './WindowedPieceStore';

// Supported extension categories — used only for file listing badge; true playability via MediaInspector probe
const PLAYABLE_EXTENSIONS = ['.mp4', '.webm', '.mp3', '.aac', '.wav', '.flac'];
// Keep sets for future ext checks (used via probe decision now)
const _REMUXABLE_CONTAINERS = new Set(['.mkv', '.mov', '.avi', '.ts', '.flv', '.m4v']);
void _REMUXABLE_CONTAINERS;
const _TAIL_NEEDED_CONTAINERS = new Set(['.avi']); // AVI idx1 at tail; mp4/mov decided via probe
void _TAIL_NEEDED_CONTAINERS;
type SelectionRole = 'startup' | 'playback' | 'seek' | 'buffer' | 'metadata';

type PlaybackTraceEvent =
  | 'T0_USER_ACTION'
  | 'T1_REQUEST_ACCEPTED'
  | 'T2_TORRENT_SESSION_CREATED'
  | 'T3_TORRENT_METADATA_READY'
  | 'T4_VIDEO_FILE_SELECTED'
  | 'T5_PLAYBACK_DATA_REQUESTED'
  | 'T6_FIRST_REQUIRED_PIECE_REQUESTED'
  | 'T7_FIRST_REQUIRED_PIECE_RECEIVED'
  | 'T8_STREAM_ENDPOINT_OPENED'
  | 'T9_FIRST_HTTP_BYTE'
  | 'T10_VIDEO_METADATA_AVAILABLE'
  | 'T11_CANPLAY'
  | 'T12_PLAYING'
  | 'T13_FIRST_FRAME';

interface PlaybackTelemetry {
  currentTime: number;
  requestedSeekTime: number | null;
  bufferedSeconds: number;
  mediaBitrate: number;
  duration: number;
  paused: boolean;
  seeking: boolean;
  rebuffers: number;
  updatedAt: number;
}

interface PlaybackTrace {
  traceId: string;
  fileId: string;
  events: Partial<Record<PlaybackTraceEvent, number>>;
  telemetry: PlaybackTelemetry;
  firstPiece?: number;
  firstPieceEnd?: number;
  rootBottleneck?: string;
  timeLostMs?: number;
  completedAt?: number;
}

interface TorrentSessionOptions {
  deselect?: boolean;
  onStreamingStateChange?: (active: boolean) => void;
  onPeerWire?: (wire: any) => boolean;
  onMetadataResolved?: (infoHash: string, metadata: Buffer, state: TorrentSessionState) => void | Promise<void>;
}

export class TorrentSession {
  public readonly id: string;
  public readonly createdAt: Date;
  public lastAccessed: Date;
  public isReady: boolean = false;
  
  private torrent: Torrent | null = null;
  private client: Instance;
  private input: string | Buffer;
  private downloadPath: string;
  private metadataTimeout: NodeJS.Timeout | null = null;
  private filesList: TorrentFileState[] = [];
  // Adaptive scheduling state
  private seekDebounceTimer: NodeJS.Timeout | null = null;
  private startupTimer: NodeJS.Timeout | null = null;
  private hasActiveSeek = false;
  private lastSeekAt = 0;
  private pendingSeekByte: number | null = null;
  private pendingFileId: string | null = null;
  private pendingSelectionRole: SelectionRole = 'playback';
  private lastExecutedSelection: { fileId: string; startPiece: number; windowEnd: number; at: number; role: SelectionRole } | null = null;
  private activePrioritySelections: Array<{ role: SelectionRole; start: number; end: number; priority: number }> = [];
  private lastProbeDecision: Map<string, {decision: string, moovAtEnd?: boolean}> = new Map();
  private downloadListenerAttached = false;
  private trackerDiagnosticsAttached = false;
  private discoveredAddresses = new Set<string>();
  private lastSpeedLogAt = 0;
  private lastProgressAt = 0;
  private sequentialReaders = 0;
  private swarmHealthTimer: NodeJS.Timeout | null = null;
  private wireConnectedAt = new WeakMap<any, number>();
  private lastObservedDownloaded = 0;
  private lastVerifiedDownloadAt = Date.now();
  private lastSwarmRecoveryAt = 0;
  private lastStalePeerEvictionAt = 0;
  private swarmRecoveryAttempts = 0;
  private mediaProbes: Map<string, any> = new Map(); // fileId -> MediaProbe
  private mediaProbePromises: Map<string, Promise<any>> = new Map();
  private playbackTraces: Map<string, PlaybackTrace> = new Map();
  private activeTraceByFile: Map<string, string> = new Map();
  private backgroundSuspended = true;
  private backgroundResumeTimer: NodeJS.Timeout | null = null;
  private streamingLeaseTimer: NodeJS.Timeout | null = null;
  private primaryVideoFileId: string | null = null;
  private lastBufferScheduleByFile: Map<string, { at: number; targetTime: number }> = new Map();
  // Startup performance metrics — never block playback, just measure
  private startupMetrics = {
    createdAt: Date.now(),
    metadataAt: 0,
    fileSelectedAt: 0,
    probeStartedAt: 0,
    probeEndedAt: 0,
    firstPieceRequestedAt: 0,
    firstPieceAt: 0,
    firstByteAt: 0,
    streamRequestAt: 0,
    httpFirstByteAt: 0,
    peerCountAtMeta: 0,
  };
  // Discovery state — for P0 magnet reliability
  public discoveryState: {
    stage: string;
    infoHash: string;
    trackersParsed: number;
    trackersMerged: number;
    trackersAnnounced: number;
    dhtEnabled: boolean;
    peersDiscovered: number;
    peersConnected: number;
    metadataReceived: boolean;
    elapsedMs: number;
    trackerWarnings: number;
    dhtAnnounces: number;
    timings: {
      dhtInitMs?: number;
      trackerAnnouncedMs?: number;
      metadataResolvedMs?: number;
    };
    failedStage?: string;
    lastError?: string;
  } = {
    stage: 'IDLE',
    infoHash: '',
    trackersParsed: 0,
    trackersMerged: 0,
    trackersAnnounced: 0,
    dhtEnabled: false,
    peersDiscovered: 0,
    peersConnected: 0,
    metadataReceived: false,
    elapsedMs: 0,
    trackerWarnings: 0,
    dhtAnnounces: 0,
    timings: {},
  };
  private discoveryTimer: NodeJS.Timeout | null = null;
  private discoveryStartAt: number = 0;
  private options: TorrentSessionOptions;

  constructor(id: string, input: string | Buffer, client: Instance, options: TorrentSessionOptions = { deselect: true }) {
    this.id = id;
    this.createdAt = new Date();
    this.lastAccessed = new Date();
    this.client = client;
    this.input = input;
    this.downloadPath = path.join(config.CACHE_DIR, this.id);
    this.options = { deselect: true, ...options };
  }

  private emptyTelemetry(): PlaybackTelemetry {
    return {
      currentTime: 0,
      requestedSeekTime: null,
      bufferedSeconds: 0,
      mediaBitrate: 0,
      duration: 0,
      paused: true,
      seeking: false,
      rebuffers: 0,
      updatedAt: Date.now(),
    };
  }

  public ensurePlaybackTrace(traceId: string, fileId: string, userActionAt?: number): PlaybackTrace | null {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(traceId)) return null;
    let trace = this.playbackTraces.get(traceId);
    if (!trace) {
      const now = Date.now();
      const safeActionAt = Number.isFinite(userActionAt) && Math.abs(now - Number(userActionAt)) < 60 * 60 * 1000
        ? Number(userActionAt)
        : now;
      trace = {
        traceId,
        fileId,
        events: {
          T0_USER_ACTION: safeActionAt,
          T1_REQUEST_ACCEPTED: now,
          T2_TORRENT_SESSION_CREATED: this.startupMetrics.createdAt,
          ...(this.startupMetrics.metadataAt ? { T3_TORRENT_METADATA_READY: this.startupMetrics.metadataAt } : {}),
          T4_VIDEO_FILE_SELECTED: now,
        },
        telemetry: this.emptyTelemetry(),
      };
      this.playbackTraces.set(traceId, trace);
      this.activeTraceByFile.set(fileId, traceId);
      this.markStreamingActivity(true);
      this.suspendBackgroundDownload('playback attempt started');
      if (this.backgroundResumeTimer) clearTimeout(this.backgroundResumeTimer);
      this.backgroundResumeTimer = setTimeout(() => this.resumeBackgroundDownload('startup safety timer'), 20000);
      if (this.backgroundResumeTimer?.unref) this.backgroundResumeTimer.unref();
      while (this.playbackTraces.size > 20) {
        const oldest = this.playbackTraces.keys().next().value;
        if (oldest) this.playbackTraces.delete(oldest);
        else break;
      }
      console.log(`[PERF_TRACE] trace=${traceId} T0_USER_ACTION=${safeActionAt} T1_REQUEST_ACCEPTED=${now} file=${fileId}`);
    }
    return trace;
  }

  public recordPlaybackEvent(traceId: string, fileId: string, event: PlaybackTraceEvent, clientAt?: number, data?: Record<string, any>): any {
    const trace = this.ensurePlaybackTrace(traceId, fileId, data?.userActionAt);
    if (!trace) return null;
    const now = Date.now();
    const eventAt = Number.isFinite(clientAt) && Math.abs(now - Number(clientAt)) < 60 * 60 * 1000
      ? Number(clientAt)
      : now;
    const isNewEvent = !trace.events[event];
    if (isNewEvent) trace.events[event] = eventAt;
    if (data) this.updatePlaybackTelemetry(traceId, fileId, data, false);
    if (isNewEvent) console.log(`[PERF_TRACE] trace=${traceId} ${event}=${trace.events[event]} file=${fileId}`);

    if (event === 'T13_FIRST_FRAME' && isNewEvent) {
      trace.completedAt = eventAt;
      const summary = this.getPlaybackTrace(traceId);
      console.log(`[TTFF] trace=${traceId} ttffMs=${summary?.ttffMs} bottleneck=${summary?.rootBottleneck} timeLostMs=${summary?.timeLostMs}`);
      // Rich probing is deliberately moved out of the critical path. Once a real
      // frame exists it is safe to gather codec/track details in the background.
      setTimeout(() => this.ensureMediaInfo(fileId).catch(() => {}), 0);
      // The seek index of an MKV sits at its end. Fetch it now that playback
      // runs, or the viewer's first seek has to wait for it.
      const file = this.getWebTorrentFile(fileId);
      if (file && /\.(mkv|webm)$/i.test(file.name) && !this.isFullyAvailable()) {
        // Small, and above the video window: that window rolls forward and would
        // otherwise keep outranking the index for as long as the film plays.
        const indexBytes = 768 * 1024;
        this.executePieceSelection(fileId, Math.max(0, file.length - indexBytes), 'metadata', indexBytes, 110);
      }
      if (this.backgroundResumeTimer) clearTimeout(this.backgroundResumeTimer);
      this.backgroundResumeTimer = setTimeout(() => this.resumeBackgroundDownload('post-first-frame safety timer'), 12000);
      if (this.backgroundResumeTimer?.unref) this.backgroundResumeTimer.unref();
    }
    return this.getPlaybackTrace(traceId);
  }

  public updatePlaybackTelemetry(traceId: string, fileId: string, data: Record<string, any>, reschedule = true): void {
    const trace = this.ensurePlaybackTrace(traceId, fileId, data?.userActionAt);
    if (!trace) return;
    const numeric = (value: any, fallback: number) => Number.isFinite(Number(value)) ? Number(value) : fallback;
    trace.telemetry = {
      currentTime: Math.max(0, numeric(data.currentTime, trace.telemetry.currentTime)),
      requestedSeekTime: data.requestedSeekTime === null || data.requestedSeekTime === undefined
        ? trace.telemetry.requestedSeekTime
        : Math.max(0, numeric(data.requestedSeekTime, trace.telemetry.requestedSeekTime || 0)),
      bufferedSeconds: Math.max(0, numeric(data.bufferedSeconds, trace.telemetry.bufferedSeconds)),
      mediaBitrate: Math.max(0, numeric(data.mediaBitrate, trace.telemetry.mediaBitrate)),
      duration: Math.max(0, numeric(data.duration, trace.telemetry.duration)),
      paused: typeof data.paused === 'boolean' ? data.paused : trace.telemetry.paused,
      seeking: typeof data.seeking === 'boolean' ? data.seeking : trace.telemetry.seeking,
      rebuffers: Math.max(0, numeric(data.rebuffers, trace.telemetry.rebuffers)),
      updatedAt: Date.now(),
    };

    // Keep the global upload throttle leased while playback telemetry is live.
    // A user pause after the first frame releases it; startup/buffering keeps it.
    const activelyStreaming = !trace.telemetry.paused || !trace.events.T13_FIRST_FRAME || trace.telemetry.seeking;
    this.markStreamingActivity(activelyStreaming);

    if (trace.telemetry.duration > 0) {
      const idx = this.filesList.findIndex(file => file.id === fileId);
      if (idx >= 0 && !this.filesList[idx].duration) {
        this.filesList[idx] = {
          ...this.filesList[idx],
          duration: trace.telemetry.duration,
          bitrate: this.filesList[idx].size > 0 ? (this.filesList[idx].size * 8) / trace.telemetry.duration : this.filesList[idx].bitrate,
          isMetadataReady: true,
        };
        console.log(`[BROWSER_MEDIA_METADATA] file=${this.filesList[idx].name} duration=${trace.telemetry.duration}s`);
      }
    }

    const lowWatermark = config.PLAYBACK_BACKGROUND_PAUSE_SECONDS;
    const highWatermark = Math.max(lowWatermark + 1, config.PLAYBACK_BACKGROUND_RESUME_SECONDS);
    if (trace.telemetry.seeking || trace.telemetry.bufferedSeconds <= lowWatermark) {
      this.suspendBackgroundDownload(trace.telemetry.seeking ? 'seek recovery' : 'low playback buffer');
    } else if (!trace.telemetry.paused && trace.telemetry.bufferedSeconds >= highWatermark) {
      this.resumeBackgroundDownload('healthy playback buffer');
    }

    // While FFmpeg reads the source, the window follows its exact byte position
    // (see trackSequentialRead); a time-based estimate would only disturb it.
    if (reschedule && this.sequentialReaders === 0 && !trace.telemetry.paused && !trace.telemetry.seeking && trace.telemetry.duration > 0) {
      const nextTime = Math.min(trace.telemetry.duration - 0.1, trace.telemetry.currentTime + trace.telemetry.bufferedSeconds);
      const previous = this.lastBufferScheduleByFile.get(fileId);
      const now = Date.now();
      // Browser telemetry arrives every second. Re-selecting an effectively
      // identical window that often only churns WebTorrent's selection list.
      if (!previous || now - previous.at >= 2500 || Math.abs(nextTime - previous.targetTime) >= 3) {
        this.lastBufferScheduleByFile.set(fileId, { at: now, targetTime: nextTime });
        this.selectFileForStreamingByTime(fileId, Math.max(0, nextTime), 'buffer');
      }
    }
  }

  public getPlaybackTrace(traceId: string): any {
    const trace = this.playbackTraces.get(traceId);
    if (!trace) return null;
    const event = (name: PlaybackTraceEvent) => trace.events[name] || 0;
    const positiveDelta = (from: PlaybackTraceEvent, to: PlaybackTraceEvent) => {
      const a = event(from); const b = event(to);
      return a && b && b >= a ? b - a : null;
    };
    const t = this.torrent as any;
    const peers = Math.max(0, t?.numPeers || 0);
    const dlSpeed = Math.max(0, t?.downloadSpeed || 0);
    const probeMs = this.startupMetrics.probeEndedAt && this.startupMetrics.probeStartedAt
      ? this.startupMetrics.probeEndedAt - this.startupMetrics.probeStartedAt
      : null;
    // Full P0 Phase-2 classification A..L. Segments without direct timestamps
    // are inferred from swarm/scheduler state so every slow attempt names a root cause.
    const segments = [
      { name: 'A. Magnet metadata discovery slow', value: positiveDelta('T0_USER_ACTION', 'T3_TORRENT_METADATA_READY') },
      { name: 'D. First playback piece acquisition slow', value: positiveDelta('T6_FIRST_REQUIRED_PIECE_REQUESTED', 'T7_FIRST_REQUIRED_PIECE_RECEIVED') },
      { name: 'G. HTTP streaming delay', value: positiveDelta('T8_STREAM_ENDPOINT_OPENED', 'T9_FIRST_HTTP_BYTE') },
      { name: 'H. Browser waits for MP4 metadata', value: positiveDelta('T9_FIRST_HTTP_BYTE', 'T10_VIDEO_METADATA_AVAILABLE') },
      { name: 'L. Player buffering policy too conservative', value: positiveDelta('T10_VIDEO_METADATA_AVAILABLE', 'T13_FIRST_FRAME') },
    ].filter(segment => segment.value !== null) as Array<{name: string; value: number}>;
    // Heuristic inferred segments (no extra timestamps needed, based on live swarm):
    // B peer discovery slow, C poor swarm, E wrong pieces, F background competition,
    // I/J probe/transcode blocking, K range mapping.
    const inferred: Array<{name: string; value: number}> = [];
    const metaMs = positiveDelta('T0_USER_ACTION', 'T3_TORRENT_METADATA_READY');
    if (metaMs !== null && metaMs > 8000 && peers <= 1) {
      inferred.push({ name: 'B. Torrent peer discovery slow', value: Math.round(metaMs * 0.7) });
    }
    if ((peers === 0 || dlSpeed < 50 * 1024) && positiveDelta('T6_FIRST_REQUIRED_PIECE_REQUESTED', 'T7_FIRST_REQUIRED_PIECE_RECEIVED') !== null) {
      const pieceMs = positiveDelta('T6_FIRST_REQUIRED_PIECE_REQUESTED', 'T7_FIRST_REQUIRED_PIECE_RECEIVED') || 0;
      if (pieceMs > 5000) inferred.push({ name: 'C. No peers / poor swarm availability', value: pieceMs });
    }
    if (probeMs !== null && probeMs > 1500) {
      inferred.push({ name: 'I. FFprobe blocking', value: probeMs });
    }
    if (!this.backgroundSuspended && dlSpeed > 0 && (trace.telemetry.bufferedSeconds || 0) < 3) {
      inferred.push({ name: 'F. Background download competing with playback', value: 1500 });
    }
    const all = [...segments, ...inferred];
    const bottleneck = all.sort((a, b) => b.value - a.value)[0];
    trace.rootBottleneck = bottleneck?.name || 'INCOMPLETE_TRACE';
    trace.timeLostMs = bottleneck?.value || 0;
    // Evidence string for FINAL REPORT FORMAT requirement.
    const evidence = `peers=${peers} dl=${Math.round(dlSpeed / 1024)}KB/s probeMs=${probeMs ?? 'n/a'} bg=${this.backgroundSuspended ? 'suspended' : 'active'} buf=${(trace.telemetry.bufferedSeconds || 0).toFixed(1)}s`;
    return {
      ...trace,
      ttffMs: positiveDelta('T0_USER_ACTION', 'T13_FIRST_FRAME'),
      metadataTimeMs: positiveDelta('T0_USER_ACTION', 'T3_TORRENT_METADATA_READY') || 0,
      firstPieceTimeMs: positiveDelta('T6_FIRST_REQUIRED_PIECE_REQUESTED', 'T7_FIRST_REQUIRED_PIECE_RECEIVED'),
      firstByteTimeMs: positiveDelta('T8_STREAM_ENDPOINT_OPENED', 'T9_FIRST_HTTP_BYTE'),
      playerInitializationMs: positiveDelta('T9_FIRST_HTTP_BYTE', 'T13_FIRST_FRAME'),
      bufferTimeMs: positiveDelta('T10_VIDEO_METADATA_AVAILABLE', 'T12_PLAYING'),
      rootBottleneck: trace.rootBottleneck,
      timeLostMs: trace.timeLostMs,
      evidence,
      categories: all,
    };
  }

  public getPlaybackTraces(): any[] {
    return Array.from(this.playbackTraces.keys()).map(traceId => this.getPlaybackTrace(traceId));
  }

  /**
   * Initializes the torrent session and waits for metadata to load.
   * P0: Robust magnet ingestion with multiple discovery mechanisms, state-aware timeout, and structured logging.
   * .torrent buffer: metadata already available — resolves immediately, but the
   * embedded tracker list is merged with fallback trackers (unless private) so
   * a .torrent with dead trackers can still find peers. Previously buffers were
   * added with zero fallback trackers, which stranded torrents at 0 peers.
   * Magnet: validates, merges fallback trackers, enables DHT, tracks stages.
   */
  public initialize(): Promise<void> {
    return new Promise((resolve, reject) => {
    if (!fs.existsSync(this.downloadPath)) {
      fs.mkdirSync(this.downloadPath, { recursive: true });
    }
    const isMagnet = typeof this.input === 'string' && (this.input as string).trim().toLowerCase().startsWith('magnet:');
    let addOpts: any = {
      path: this.downloadPath,
      deselect: this.options.deselect !== false,
      storeCacheSlots: config.TORRENT_MEMORY_PIECES,
    };
    if (config.TORRENT_CACHE_WINDOW_MB > 0) {
      addOpts.store = WindowedPieceStore;
      addOpts.storeOpts = {
        maxBytes: config.TORRENT_CACHE_WINDOW_MB * 1024 * 1024,
        getProtectedRanges: () => this.getProtectedPieces(),
        onSizeChange: (bytes: number) => CacheManager.updateSessionSize(this.id, bytes),
      };
    }
    let parsed: any = null;

    console.log(`[MAGNET_SUBMITTED] id=${this.id} type=${isMagnet ? 'magnet' : 'torrent-buffer'} size=${typeof this.input === 'string' ? (this.input as string).length : (this.input as Buffer).length}`);

    if (isMagnet) {
        const rawMagnet = this.input as string;
        parsed = parseMagnet(rawMagnet);
        console.log(`[MAGNET_VALIDATED] infoHash=${parsed.infoHash} isHex=${parsed.isHex} trackersParsed=${parsed.trackers.length} name=${parsed.name || 'N/A'}`);
        if (!parsed.isValid) {
          const err: any = new Error(parsed.errorMessage || 'Invalid magnet');
          err.code = parsed.errorCode || 'INVALID_MAGNET';
          err.status = 400;
          console.log(`[INVALID_MAGNET] ${parsed.errorMessage}`);
          reject(err);
          return;
        }
        this.discoveryState.infoHash = parsed.infoHash;
        this.discoveryState.trackersParsed = parsed.trackers.length;
        const fallback = getFallbackTrackers();
        // Required tier-1 fallbacks are merged into every public torrent, even
        // when the magnet already contains trackers. This covers stale lists
        // without discarding torrent-specific announces.
        const merged = mergeTrackers(parsed.trackers, fallback);
        this.discoveryState.trackersMerged = merged.length;
        this.discoveryState.stage = 'MAGNET_PARSED';
        console.log(`[TRACKERS_PARSED] count=${parsed.trackers.length} merged=${merged.length} fallbackInjected=${fallback.length}`);
        if (merged.length < parsed.trackers.length + fallback.length) {
          console.log(`[TRACKERS_SKIPPED] unsupportedOrDuplicate=${parsed.trackers.length + fallback.length - merged.length} websocketWebRtcEnabled=${process.env.ENABLE_WEBRTC_TRACKERS === '1' || process.env.ENABLE_WEBRTC_TRACKERS === 'true'}`);
        }
        console.log(`[TRACKERS_MERGED] ${merged.slice(0,5).join(', ')}${merged.length>5 ? ' ...' : ''}`);
        addOpts.announce = merged;
        // Ensure magnet is normalized (trimmed) to avoid WebTorrent parsing issues
        this.input = parsed.normalized as any;
        console.log(`[INFOHASH_PARSED] ${parsed.infoHash}`);
      } else {
        // .torrent buffer: metadata is embedded so discovery is fast, but peer
        // discovery still needs trackers. Previously buffers were added with NO
        // fallback trackers, so a .torrent with dead/empty trackers stranded at
        // 0 peers forever. Merge fallbacks here (WebTorrent concats + dedups
        // them with the embedded announce list on add) unless private.
        const buf = this.input as Buffer;
        let isPrivate = false;
        try {
          if (Buffer.isBuffer(buf)) isPrivate = buf.includes(Buffer.from('7:privatei1e'));
        } catch {}
        if (isPrivate) {
          console.log(`[TORRENT_BUFFER] private torrent detected — using embedded trackers only (no fallback merge, DHT restricted)`);
          this.discoveryState.stage = 'TORRENT_BUFFER_PRIVATE';
        } else {
          const fallback = getFallbackTrackers();
          addOpts.announce = fallback;
          this.discoveryState.trackersMerged = fallback.length;
          console.log(`[TORRENT_BUFFER] merged ${fallback.length} fallback trackers for peer discovery`);
          this.discoveryState.stage = 'TORRENT_BUFFER';
        }
        this.discoveryState.infoHash = 'buffer';
      }

      this.discoveryStartAt = Date.now();
      // Detect the already-running, process-wide DHT instance. The manager
      // warms it at application boot; a torrent never creates a fresh DHT.
      const dhtEnabled = !!(this.client as any).dht;
      this.discoveryState.dhtEnabled = !!dhtEnabled;
      this.discoveryState.timings.dhtInitMs = Date.now() - this.discoveryStartAt;
      console.log(`[DHT_STARTED] enabled=${dhtEnabled} clientId=${this.id}`);
      if (dhtEnabled) console.log(`[DHT_LOOKUP_STARTED] infoHash=${this.discoveryState.infoHash}`);
      console.log(`[DISCOVERY_STAGE] T_dht_init=${this.discoveryState.timings.dhtInitMs}ms persistent=true`);
      console.log(`[TRACKER_ANNOUNCE_STARTED] count=${this.discoveryState.trackersMerged || 0}`);

      try {
        this.discoveryState.stage = isMagnet ? 'DISCOVERING_PEERS' : 'AWAITING_METADATA';
        this.discoveryState.elapsedMs = 0;

        this.torrent = this.client.add(this.input as any, addOpts as any);
        const torrentAny: any = this.torrent;
        installPeerAddressGuard(torrentAny, this.client);
        tuneTorrentEngine(torrentAny, this.client);
        this.configureTorrentWirePipeline(torrentAny);
        // 'peer' means an accepted candidate. 'wire' means the handshake
        // completed; conflating these hid hundreds of failed connections as
        // "trackers returned nothing" in the UI.
        torrentAny.on('peer', (peer: any) => {
          const address = typeof peer === 'string' ? peer : peer?.id;
          if (!address || this.discoveredAddresses.has(address) || this.discoveredAddresses.size >= 10000) return;
          this.discoveredAddresses.add(address);
          this.discoveryState.peersDiscovered = this.discoveredAddresses.size;
        });

        console.log(`[TORRENT_SESSION_CREATED] id=${this.id} infoHash=${torrentAny.infoHash || parsed?.infoHash || 'pending'} name=${torrentAny.name || 'unknown'}`);
        console.log(`[PEX_STATUS] enabled=${config.TORRENT_PEX && !torrentAny.private} configured=${config.TORRENT_PEX} private=${!!torrentAny.private}`);
        this.attachDiscoveryDiagnostics(torrentAny);
        torrentAny.once?.('infoHash', () => this.attachDiscoveryDiagnostics(torrentAny));
        try {
          const announceList: string[] = torrentAny.announce || [];
          if (!isMagnet) {
            // Embedded list is only known after add for buffers — record it now.
            this.discoveryState.trackersParsed = announceList.length;
            this.discoveryState.trackersMerged = announceList.length;
            if (torrentAny.infoHash) this.discoveryState.infoHash = torrentAny.infoHash;
          }
          console.log(`[TRACKERS_ACTIVE] count=${announceList.length} private=${!!torrentAny.private} ${announceList.slice(0, 5).join(', ')}${announceList.length > 5 ? ' ...' : ''}`);
          if (announceList.length === 0) console.warn(`[TRACKERS_EMPTY] no trackers for torrent ${torrentAny.infoHash} — peer discovery relies on DHT only`);
        } catch {}

        // State-aware timeout stages: 0-10s discovering, 10-30s widening
        // discovery, then keep searching until the configured 45s deadline.
        const timeoutMs = config.METADATA_TIMEOUT_MS;
        const stageTimers: NodeJS.Timeout[] = [];

        const updateStage = () => {
          const elapsed = Date.now() - this.discoveryStartAt;
          this.discoveryState.elapsedMs = elapsed;
          if (elapsed < 10000) this.discoveryState.stage = 'DISCOVERING_PEERS';
          else if (elapsed < 30000) this.discoveryState.stage = 'SEARCHING_ADDITIONAL_SOURCES';
          else if (elapsed < timeoutMs) this.discoveryState.stage = 'STILL_SEARCHING';
          else this.discoveryState.stage = 'TIMEOUT';
        };

        const interval = setInterval(updateStage, 2000);
        stageTimers.push(interval as any);

        // Per-tracker logging (WebTorrent 'wire' for peers, 'warning' for tracker)
        torrentAny.on('wire', (wire: any, addr: string) => {
          // WebTorrent normally rejects its own peer id before this event. Keep
          // a defensive guard because NAT hairpinning and overlapping dev
          // processes can otherwise produce a convincing but useless "1 peer".
          if (wire?.peerId && wire.peerId === (this.client as any)?.peerId) {
            console.warn(`[SELF_PEER_REJECTED] peer=${addr || wire.remoteAddress || 'unknown'}`);
            try { wire.destroy?.(); } catch {}
            return;
          }
          if (this.options.onPeerWire && !this.options.onPeerWire(wire)) return;
          this.wireConnectedAt.set(wire, Date.now());
          this.tunePeerWire(torrentAny, wire, addr);
          this.discoveryState.peersConnected = torrentAny.numPeers ?? this.discoveryState.peersDiscovered;
          console.log(`[PEER_DISCOVERED] peer=${addr || wire.remoteAddress || 'unknown'} totalDiscovered=${this.discoveryState.peersDiscovered} connected=${this.discoveryState.peersConnected}`);
          console.log(`[PEERS_CONNECTED] ${this.discoveryState.peersConnected}`);
          if (this.discoveryState.peersConnected === 1) console.log(`[METADATA_REQUEST_SENT] first peer connected, requesting metadata`);
          wire.once?.('unchoke', () => {
            try { torrentAny._update?.(); } catch {}
            console.log(`[PEER_UNCHOKED] peer=${addr || wire.remoteAddress || 'unknown'} connected=${torrentAny.numPeers || 0} downloadSpeed=${Math.round((torrentAny.downloadSpeed || 0) / 1024)}KB/s pipelineTarget=${config.TORRENT_PIPELINE_MIN_REQUESTS}-${config.TORRENT_PIPELINE_MAX_REQUESTS}`);
          });
          wire.once?.('close', () => {
            queueMicrotask(() => {
              this.discoveryState.peersConnected = Math.max(0, torrentAny.numPeers || 0);
            });
          });
        });

        // WebTorrent may emit 'trackerAnnounce' or 'warning' for tracker status
        torrentAny.on('warning', (err: any) => {
          this.discoveryState.trackerWarnings++;
          const message = err?.message || String(err);
          const tracker = this.extractTrackerUrl(message);
          const status = /timed?\s*out|timeout/i.test(message) ? 'timed_out' : 'failed';
          if (tracker) {
            console.warn(`[TRACKER_STATUS] status=${status} tracker=${tracker} connectedPeers=${torrentAny.numPeers || 0} error=${message}`);
          } else {
            console.warn(`[DISCOVERY_WARNING] connectedPeers=${torrentAny.numPeers || 0} error=${message}`);
          }
        });
        torrentAny.on('trackerAnnounce', () => {
          this.discoveryState.trackersAnnounced++;
          if (this.discoveryState.timings.trackerAnnouncedMs === undefined) {
            this.discoveryState.timings.trackerAnnouncedMs = Date.now() - this.discoveryStartAt;
            console.log(`[DISCOVERY_STAGE] T_tracker_announced=${this.discoveryState.timings.trackerAnnouncedMs}ms`);
          }
          console.log(`[TRACKER_ANNOUNCE_SUCCEEDED] total=${this.discoveryState.trackersAnnounced}`);
        });
        torrentAny.on('dhtAnnounce', () => {
          this.discoveryState.dhtAnnounces++;
          console.log(`[DHT_ANNOUNCE_COMPLETED] total=${this.discoveryState.dhtAnnounces}`);
        });

        this.torrent.on('metadata', () => {
          if (this.metadataTimeout) {
            clearTimeout(this.metadataTimeout);
            this.metadataTimeout = null;
          }
          stageTimers.forEach(clearInterval);
          // Uploads are checked by file size. A magnet link reveals its size only
          // here: 20 bytes of hash per piece make up nearly all of a .torrent.
          const metadataBytes = (torrentAny.pieces?.length || 0) * 20;
          if (metadataBytes > config.MAX_TORRENT_SIZE_MB * 1024 * 1024) {
            const tooLarge: any = new Error('This torrent is too large for this server. Try one that contains only the film.');
            tooLarge.code = 'TORRENT_TOO_LARGE';
            tooLarge.status = 413;
            this.discoveryState.stage = 'TORRENT_TOO_LARGE';
            this.discoveryState.lastError = tooLarge.message;
            this.cleanupTorrent();
            reject(tooLarge);
            return;
          }
          if (this.discoveryTimer) { clearInterval(this.discoveryTimer); this.discoveryTimer = null; }
          this.isReady = true;
          // Buffers do not always expose infoHash synchronously from client.add().
          // Replace the temporary "buffer" marker as soon as metadata is parsed
          // so retries, diagnostics, Redis keys and the UI all use the real hash.
          if (torrentAny.infoHash) this.discoveryState.infoHash = torrentAny.infoHash;
          this.discoveryState.dhtEnabled = !!(this.client as any).dht && !torrentAny.private;
          this.discoveryState.trackersMerged = torrentAny.announce?.length || 0;
          this.lastAccessed = new Date();
          this.startupMetrics.metadataAt = Date.now();
          this.startupMetrics.peerCountAtMeta = torrentAny.numPeers ?? 0;
          this.discoveryState.metadataReceived = true;
          this.discoveryState.stage = 'METADATA_RECEIVED';
          this.discoveryState.failedStage = undefined;
          this.discoveryState.lastError = undefined;
          this.discoveryState.elapsedMs = Date.now() - this.discoveryStartAt;
          this.discoveryState.timings.metadataResolvedMs = this.discoveryState.elapsedMs;
          for (const trace of this.playbackTraces.values()) {
            if (!trace.events.T3_TORRENT_METADATA_READY) trace.events.T3_TORRENT_METADATA_READY = this.startupMetrics.metadataAt;
          }
          console.log(`[METADATA_RECEIVED] files=${torrentAny.files?.length ?? 0} elapsed=${(this.discoveryState.elapsedMs/1000).toFixed(1)}s peers=${this.discoveryState.peersConnected}`);
          console.log(`[DISCOVERY_STAGE] T_metadata_resolved=${this.discoveryState.timings.metadataResolvedMs}ms`);
          console.log(`[STARTUP] metadata resolved in ${(this.startupMetrics.metadataAt - this.startupMetrics.createdAt)/1000}s peers=${this.startupMetrics.peerCountAtMeta}`);
          this.buildFilesList();
          this.configurePrimaryVideoSelection();
          this.attachDownloadAccounting();
          this.startSwarmHealthWatchdog();
          const metadata = torrentAny.torrentFile;
          if (metadata && this.options.onMetadataResolved) {
            const metadataBuffer = Buffer.isBuffer(metadata) ? metadata : Buffer.from(metadata);
            Promise.resolve(this.options.onMetadataResolved(torrentAny.infoHash, metadataBuffer, this.getStats()))
              .catch((error) => console.warn(`[METADATA_PERSIST_FAILED] infoHash=${torrentAny.infoHash} error=${error instanceof Error ? error.message : error}`));
          }
          this.startupTimer = setTimeout(() => this.prioritizeStartup(), 50);
          // Zero-peer watchdog: metadata without peers means tracker/DHT
          // discovery failed. Re-announce once after 25s; if still nothing,
          // mark a clear swarm-health error instead of silent 0% forever.
          const watchdog = setTimeout(() => {
            try {
              if (this.isReady && !this.isFullyAvailable()
                && (torrentAny.numPeers || 0) === 0) {
                console.warn(`[SWARM_WARNING] id=${this.id} zero peers 25s after metadata — re-announcing trackers+DHT`);
                this.retryDiscovery();
                const retryTimer = setTimeout(() => {
                  try {
                    if (!torrentAny.destroyed && (torrentAny.numPeers || 0) === 0) {
                      const found = this.discoveryState.peersDiscovered;
                      this.discoveryState.failedStage = found > 0 ? 'PEER_CONNECTION' : 'PEER_DISCOVERY';
                      this.discoveryState.lastError = found > 0
                        ? `${found} peer addresses found, but none has completed a usable connection. Discovery is continuing.`
                        : 'No peer addresses returned yet. Discovery is continuing; this torrent may have no active seeders.';
                      console.warn(`[SWARM_UNAVAILABLE] id=${this.id} infoHash=${torrentAny.infoHash} candidates=${found}`);
                    }
                  } catch {}
                }, 30000);
                if (retryTimer?.unref) retryTimer.unref();
              }
            } catch {}
          }, 25000);
          if (watchdog?.unref) watchdog.unref();
          resolve();
        });

        this.torrent.on('error', (err: any) => {
          stageTimers.forEach(clearInterval);
          if (this.metadataTimeout) {
            clearTimeout(this.metadataTimeout);
            this.metadataTimeout = null;
          }
          this.discoveryState.lastError = err?.message || String(err);
          this.discoveryState.stage = 'ERROR';
          console.error(`[METADATA_ERROR] ${err?.message || err} code=${err?.code || 'unknown'}`);
          this.cleanupTorrent();
          reject(err);
        });

        // Distinguish .torrent immediate vs magnet discovery timeout
        if (!isMagnet) {
          // .torrent: if metadata already available, WebTorrent may emit quickly; use short 10s timeout
          this.metadataTimeout = setTimeout(() => {
            stageTimers.forEach(clearInterval);
            this.discoveryState.stage = 'METADATA_NOT_AVAILABLE';
            console.error(`[METADATA_NOT_AVAILABLE] .torrent buffer failed to yield metadata after 10s`);
            this.cleanupTorrent();
            const err: any = new Error('Failed to parse .torrent file — metadata not available');
            err.code = 'METADATA_NOT_AVAILABLE';
            err.status = 400;
            reject(err);
          }, 10000);
        } else {
          // Magnet: state-aware 45s default, but provide progressive logs, not one generic timeout
          this.metadataTimeout = setTimeout(() => {
            stageTimers.forEach(clearInterval);
            const elapsed = (Date.now() - this.discoveryStartAt)/1000;
            this.discoveryState.elapsedMs = Math.round(elapsed * 1000);
            const peers = this.discoveryState.peersConnected;
            const discovered = this.discoveryState.peersDiscovered;
            let code = 'TEMPORARY_DISCOVERY_TIMEOUT';
            let msg = `Discovery still in progress after ${elapsed.toFixed(1)}s (peers discovered ${discovered}, connected ${peers}). The swarm may be slow or require longer. Try Retry.`;
            if (discovered === 0 && peers === 0) {
              code = 'PEER_DISCOVERY_TIMEOUT';
              msg = `No peers discovered yet after ${elapsed.toFixed(1)}s. Discovery remains active; verify tracker/DHT reachability and retry announce. Trackers tried ${this.discoveryState.trackersMerged}.`;
            } else if (discovered>0 && peers===0) {
              code = 'PEERS_FOUND_BUT_UNREACHABLE';
              msg = `${discovered} peer addresses found, but none connected after ${elapsed.toFixed(1)}s. Native TCP/UDP discovery is continuing; the peers may be offline or unreachable.`;
            } else if (peers>0) {
              code = 'METADATA_NOT_AVAILABLE';
              msg = `Peers connected (${peers}) but metadata not retrieved after ${elapsed.toFixed(1)}s — peers may not have metadata or are slow.`;
            }
            const failedStage = discovered === 0 ? 'PEER_DISCOVERY' : peers === 0 ? 'PEER_CONNECTION' : 'METADATA_RETRIEVAL';
            console.error(`[DISCOVERY_TIMEOUT] FAILED_STAGE=${failedStage} code=${code} ${msg}`);
            this.discoveryState.stage = code;
            this.discoveryState.failedStage = failedStage;
            this.discoveryState.lastError = msg;
            this.metadataTimeout = null;
            // Keep discovery alive. Late peers can still provide metadata and the
            // Retry action can reannounce without recreating or losing the session.
            const err: any = new Error(msg);
            err.code = code;
            err.status = 503;
            err.discoveryState = { ...this.discoveryState };
            reject(err);
          }, timeoutMs);
          console.log(`[METADATA_REQUESTED] timeout=${timeoutMs}ms stage=DISCOVERING_PEERS`);
        }

      } catch (err: any) {
        console.error(`[TORRENT_ADD_ERROR] ${err?.message || err}`);
        reject(err);
      }
    });
  }

  public retryDiscovery(): { ok: boolean; tracker: boolean; dht: boolean; stage: string } {
    const torrentAny: any = this.torrent;
    if (!torrentAny || torrentAny.destroyed) {
      return { ok: false, tracker: false, dht: false, stage: 'SESSION_NOT_ACTIVE' };
    }
    const { tracker, dht } = this.performDiscoveryRecovery('manual retry');
    if (!this.isReady) this.discoveryStartAt = Date.now();
    this.discoveryState.stage = this.isReady ? 'RECOVERING_SWARM' : 'RETRYING_DISCOVERY';
    this.discoveryState.failedStage = undefined;
    this.discoveryState.lastError = undefined;
    if (!this.isReady) this.discoveryState.elapsedMs = 0;
    console.log(`[RETRY_DISCOVERY] id=${this.id} trackerReannounce=${tracker} dhtReannounce=${dht}`);
    return { ok: tracker || dht, tracker, dht, stage: this.discoveryState.stage };
  }

  /** Re-announce an existing swarm, including sessions whose metadata is ready. */
  private performDiscoveryRecovery(reason: string): { tracker: boolean; dht: boolean } {
    const torrentAny: any = this.torrent;
    const discovery: any = torrentAny?.discovery;
    let tracker = false;
    let dht = false;
    try {
      if (discovery?.tracker?.update) {
        discovery.tracker.update();
        tracker = true;
      } else if (discovery?.tracker?.start) {
        discovery.tracker.start();
        tracker = true;
      }
    } catch (error: any) {
      console.warn(`[RETRY_TRACKER_FAILED] ${error?.message || error}`);
    }
    try {
      if (!torrentAny?.private && discovery?.dht && typeof discovery?._dhtAnnounce === 'function') {
        discovery._dhtAnnounce();
        dht = true;
      }
    } catch (error: any) {
      console.warn(`[RETRY_DHT_FAILED] ${error?.message || error}`);
    }
    try {
      torrentAny?._updateInterest?.();
      torrentAny?._update?.();
      torrentAny?._drain?.();
    } catch {}
    this.lastSwarmRecoveryAt = Date.now();
    this.swarmRecoveryAttempts++;
    console.log(`[SWARM_RECOVERY] reason=${reason} attempt=${this.swarmRecoveryAttempts} tracker=${tracker} dht=${dht} connected=${torrentAny?.numPeers || 0}`);
    return { tracker, dht };
  }

  /**
   * Builds the structure of files contained within this torrent.
   * Populates extended metadata stub and triggers background probes immediately.
   */
  private buildFilesList(): void {
    if (!this.torrent) return;

    // Progress walks every piece, so ask once rather than once per file.
    const availability = this.getAvailability();
    this.filesList = this.torrent.files.map((file: any, idx: number) => {
      const ext = path.extname(file.name).toLowerCase();
      const isPlayable = PLAYABLE_EXTENSIONS.includes(ext);
      const mime = this.getMimeType(file.name);
      const fileId = idx.toString();

      const fileState: TorrentFileState = {
        id: fileId,
        name: file.name,
        size: file.length,
        path: file.path,
        mimeType: mime,
        isPlayable: isPlayable,
        availability,
        isMetadataReady: false,
        playbackMode: ['.mp4', '.webm', '.mp3', '.aac', '.wav', '.flac'].includes(ext)
          ? 'direct'
          : 'remux',
      };

      return fileState;
    });
    // Image dumps and archives can hold tens of thousands of files. The list is
    // sent with every status update, so keep only what can be played.
    if (this.filesList.length > 500) {
      this.filesList = this.filesList.filter((file) => /^(video|audio|text)\//.test(file.mimeType));
    }
    // After filesList built, log detection time
    const primary = this.filesList.filter(f=>f.mimeType.startsWith('video/')).sort((a,b)=>b.size-a.size)[0];
    if(primary) {
      this.startupMetrics.fileSelectedAt = Date.now();
      console.log(`[STARTUP] video detected: ${primary.name} size=${(primary.size/1024/1024).toFixed(1)}MB isPlayable=${primary.isPlayable} in ${(this.startupMetrics.fileSelectedAt-this.startupMetrics.metadataAt)}ms`);
    }
  }

  /**
   * WebTorrent is added with `deselect: true`, but explicitly clearing every
   * file here protects the invariant if the engine/defaults change. Only
   * bounded selections inside the largest video are added by the scheduler;
   * attachments, samples, subtitles, and other files never consume bandwidth.
   */
  private configurePrimaryVideoSelection(): void {
    if (!this.torrent) return;
    const torrentAny: any = this.torrent;
    const videos = this.filesList
      .filter(file => file.mimeType.startsWith('video/'))
      .sort((a, b) => b.size - a.size);
    this.primaryVideoFileId = videos[0]?.id || null;
    try {
      const lastPiece = (torrentAny.pieces?.length || 1) - 1;
      if (lastPiece >= 0) torrentAny.deselect(0, lastPiece);
      this.backgroundSuspended = true;
      console.log(`[FILE_SELECTION] deselectedAll=true primaryVideo=${this.primaryVideoFileId ?? 'none'} nonVideoSelected=false`);
    } catch (error: any) {
      console.warn(`[FILE_SELECTION] failed to enforce primary-only selection: ${error?.message || error}`);
    }
  }

  // Playback-first: prioritize a bounded 2%-equivalent head plus container
  // metadata in parallel. Percentage ranges are capped so a 13GB file does not
  // turn "fast start" into hundreds of megabytes of pre-download.
  private prioritizeStartup(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (!this.torrent || this.filesList.length === 0) return;
    if (
      this.hasActiveSeek ||
      this.activePrioritySelections.some(s => s.role === 'seek') ||
      this.pendingSelectionRole === 'seek' ||
      (this.lastExecutedSelection as any)?.role === 'seek'
    ) {
      console.log(`[STARTUP] Skipping startup window: active seek already in progress`);
      return;
    }
    const primary = this.filesList.filter(f=>f.mimeType.startsWith('video/')).sort((a,b)=>b.size-a.size)[0];
    if(!primary) return;
    const fid = primary.id;
    const megabyte = 1024 * 1024;
    const headBytes = Math.min(30 * megabyte, Math.max(10 * megabyte, Math.ceil(primary.size * 0.02)));
    console.log(`[STARTUP] prioritizing primary=${primary.name} size=${(primary.size/1024/1024/1024).toFixed(2)}GB headBytes=${headBytes}`);
    try { this.selectFileForStreaming(fid, 0, 'startup'); } catch{}
    try {
      const ext = path.extname(primary.name).toLowerCase();
      if (['.mp4', '.mov', '.m4v'].includes(ext) && primary.size > 16 * 1024 * 1024) {
        const tailBytes = Math.min(32 * megabyte, Math.max(4 * megabyte, Math.ceil(primary.size * 0.02)));
        const tailStart = Math.max(0, primary.size - tailBytes);
        console.log(`[STARTUP] MP4 index candidate tail=${tailStart}-${primary.size - 1} bytes=${tailBytes} priority=90`);
        this.executePieceSelection(fid, tailStart, 'metadata', tailBytes);
      } else if (ext === '.mkv') {
        console.log(`[STARTUP] MKV EBML/Tracks/first Cluster covered by first ${Math.min(headBytes, 10 * megabyte)} bytes`);
      }
    } catch {}
  }

  public async ensureMediaInfo(fileId: string): Promise<any> {
    const cached = this.mediaProbes.get(fileId);
    if (cached) return cached;
    const inFlight = this.mediaProbePromises.get(fileId);
    if (inFlight) return inFlight;
    const work = (async () => {
      const file = this.getWebTorrentFile(fileId);
      if (!file) return null;
      const absolutePath = path.join(this.downloadPath, (file as any).path);
      // Sparse torrent files report their final logical size before the pieces exist.
      // ffprobe on that path reads holes as zeroes; probing the local raw endpoint
      // instead makes ffprobe issue real byte ranges that the torrent can prioritize.
      const probeInput = this.isFullyAvailable() && fs.existsSync(absolutePath)
        ? absolutePath
        : `http://127.0.0.1:${config.PORT}/api/torrents/${this.id}/stream/${fileId}?raw=true&probe=true`;
      if (!this.startupMetrics.probeStartedAt) this.startupMetrics.probeStartedAt = Date.now();
      const probeStartedAt = Date.now();
      // The inspector enforces its own deadline, so a swarm without peers
      // cannot hold this promise forever.
      const result = await MediaInspector.probe(probeInput, path.extname(file.name)).catch(()=>null as any);
      // A failed probe is a guess from the file extension. Remembering it would
      // leave the title without a duration (and so without seeking) for good.
      const probe = result?.reason?.startsWith('probe failed') ? null : result;
      const probeEndedAt = Date.now();
      if (!this.startupMetrics.probeEndedAt) this.startupMetrics.probeEndedAt = probeEndedAt;
      console.log(`[MEDIA_PROBE] file=${file.name} input=${this.isFullyAvailable() ? 'filesystem' : 'range-stream'} elapsedMs=${probeEndedAt-probeStartedAt} success=${!!probe?.duration}`);
      if (probe) {
        this.updateFileWithProbe(fileId, probe);
        this.setProbeDecision(fileId, probe.decision, probe.moovAtEnd);
        this.mediaProbes.set(fileId, probe);
        return probe;
      }
      return null;
    })();
    this.mediaProbePromises.set(fileId, work);
    try {
      return await work;
    } finally {
      this.mediaProbePromises.delete(fileId);
    }
  }

  public getCachedMediaInfo(fileId: string): any {
    return this.mediaProbes.get(fileId) || null;
  }

  private updateFileWithProbe(fileId: string, probe: any): void {
    const idx = this.filesList.findIndex(f=>f.id===fileId);
    if (idx===-1) return;
    const f = this.filesList[idx];
    const hadDuration = !!f.duration;
    // Merge probe fields
    this.filesList[idx] = {
      ...f,
      duration: probe.duration || f.duration,
      container: probe.container,
      videoCodec: probe.videoCodec,
      audioCodec: probe.audioCodec,
      width: probe.width,
      height: probe.height,
      fps: probe.fps,
      bitrate: probe.bitrate || probe.totalBitrate,
      audioChannels: probe.audioChannels,
      hasVideo: probe.hasVideo,
      hasAudio: probe.hasAudio,
      playbackMode: probe.decision,
      availability: this.getAvailability(),
      isMetadataReady: !!probe.duration,
      probeReason: probe.reason,
    };
    if (!hadDuration && probe.duration) {
      console.log(`[TorrentSession] Metadata ready for ${f.name}: ${probe.duration}s ${probe.width}x${probe.height} ${probe.videoCodec}/${probe.audioCodec} decision=${probe.decision}`);
    }
  }

  /**
   * WebTorrent already uses the BitTorrent-standard 16KiB block size. Its
   * default request queue is speed-derived and starts at only two blocks,
   * which under-fills high-bandwidth/high-latency peers. Clamp only the speed
   * value used while its internal scheduler computes queue depth, preserving
   * real throughput metrics everywhere else.
   */
  private configureTorrentWirePipeline(torrentAny: any): void {
    if (!torrentAny || torrentAny.__lumoraPipelineConfigured || typeof torrentAny._updateWire !== 'function') return;
    const blockSize = 16 * 1024;
    const minRequests = Math.min(config.TORRENT_PIPELINE_MIN_REQUESTS, config.TORRENT_PIPELINE_MAX_REQUESTS);
    const maxRequests = Math.max(config.TORRENT_PIPELINE_MIN_REQUESTS, config.TORRENT_PIPELINE_MAX_REQUESTS);
    // WebTorrent's queue formula is 2 + ceil(bytesPerSecond / blockSize).
    const minSchedulerSpeed = Math.max(blockSize, (minRequests - 2) * blockSize);
    const maxSchedulerSpeed = Math.max(minSchedulerSpeed, (maxRequests - 2) * blockSize);
    const originalUpdateWire = torrentAny._updateWire;

    torrentAny._updateWire = function tunedUpdateWire(wire: any): any {
      if (!wire || wire.type === 'webSeed' || typeof wire.downloadSpeed !== 'function') {
        return originalUpdateWire.call(this, wire);
      }
      const realDownloadSpeed = wire.downloadSpeed;
      wire.downloadSpeed = function pipelineDownloadSpeed(): number {
        const measured = Math.max(0, Number(realDownloadSpeed.call(wire)) || 0);
        return Math.min(maxSchedulerSpeed, Math.max(minSchedulerSpeed, measured));
      };
      try {
        return originalUpdateWire.call(this, wire);
      } finally {
        wire.downloadSpeed = realDownloadSpeed;
      }
    };
    torrentAny.__lumoraPipelineConfigured = true;
    console.log(`[WIRE_PIPELINE] blockSize=${blockSize} requestDepth=${minRequests}-${maxRequests} mode=adaptive-clamped`);
  }

  /** Apply the per-socket controls available to Node without mutating the OS. */
  private tunePeerWire(torrentAny: any, wire: any, addr: string): void {
    let peer: any = null;
    try {
      peer = addr ? torrentAny?._peers?.get?.(addr) : null;
      if (!peer && torrentAny?._peers?.values) {
        peer = [...torrentAny._peers.values()].find((candidate: any) => candidate?.wire === wire);
      }
    } catch {}

    const socket = peer?.conn;
    let noDelay = false;
    let keepAlive = false;
    try {
      if (typeof socket?.setNoDelay === 'function') {
        socket.setNoDelay(true);
        noDelay = true;
      }
      if (typeof socket?.setKeepAlive === 'function') {
        socket.setKeepAlive(true, 30_000);
        keepAlive = true;
      }
    } catch {}
    console.log(`[WIRE_TUNING] peer=${addr || wire?.remoteAddress || 'unknown'} transport=${wire?.type || 'unknown'} tcpNoDelay=${noDelay} keepAlive=${keepAlive} tcpFastOpen=os-managed blockSize=16384 pipeline=${config.TORRENT_PIPELINE_MIN_REQUESTS}-${config.TORRENT_PIPELINE_MAX_REQUESTS}`);
  }

  /**
   * Attach to torrent-discovery's native Node tracker client. WebTorrent's
   * public `trackerAnnounce` event intentionally omits the announce URL and
   * scrape counts, so listening here is necessary for useful operations logs.
   */
  private attachDiscoveryDiagnostics(torrentAny: any, attempt = 0): void {
    if (this.trackerDiagnosticsAttached || torrentAny?.destroyed) return;

    const discovery = torrentAny?.discovery;
    if (!discovery) {
      // Discovery can be created on the next turn while the shared TCP listener
      // finishes binding. Retry briefly without keeping Node alive.
      if (attempt < 6) {
        const retry = setTimeout(() => this.attachDiscoveryDiagnostics(torrentAny, attempt + 1), 50 * (attempt + 1));
        retry.unref?.();
      }
      return;
    }

    this.trackerDiagnosticsAttached = true;
    discovery.on?.('peer', (peer: any, source: string) => {
      const address = typeof peer === 'string'
        ? peer
        : `${peer?.host || peer?.address || 'unknown'}:${peer?.port || 'unknown'}`;
      console.log(`[PEER_CANDIDATE] source=${source || 'unknown'} address=${address} connectedPeers=${torrentAny.numPeers || 0}`);
    });

    const trackerClient = discovery.tracker;
    if (!trackerClient) {
      console.log(`[TRACKER_STATUS] status=disabled private=${!!torrentAny.private} connectedPeers=${torrentAny.numPeers || 0}`);
      return;
    }

    trackerClient.on?.('update', (response: any) => {
      const tracker = response?.announce || 'unknown';
      const seeders = Number.isFinite(response?.complete) ? response.complete : 'unknown';
      const leechers = Number.isFinite(response?.incomplete) ? response.incomplete : 'unknown';
      console.log(`[TRACKER_STATUS] status=success tracker=${tracker} seeders=${seeders} leechers=${leechers} connectedPeers=${torrentAny.numPeers || 0}`);
    });
  }

  private extractTrackerUrl(message: string): string | null {
    const match = message.match(/(?:udp|https?|wss?):\/\/[^\s)\]]+/i);
    return match ? match[0].replace(/[.,;]+$/, '') : null;
  }

  private attachDownloadAccounting(): void {
    if (this.downloadListenerAttached || !this.torrent) return;
    this.downloadListenerAttached = true;
    try {
      // `torrent.downloaded` walks every piece. Reading it for each 16 KB block
      // costs millions of iterations per second on a large torrent.
      const recordVerifiedProgress = () => {
        const downloaded = Math.max(0, Number(this.torrent?.downloaded) || 0);
        if (downloaded <= this.lastObservedDownloaded) return;
        this.lastObservedDownloaded = downloaded;
        this.lastVerifiedDownloadAt = Date.now();
        if (this.discoveryState.stage === 'RECOVERING_SWARM') {
          this.discoveryState.stage = 'METADATA_RECEIVED';
        }
      };
      (this.torrent as any).on('verified', () => {
        this.lastVerifiedDownloadAt = Date.now();
        this.recordAvailablePlaybackPieces();
      });
      this.torrent.on('download', (bytes: number) => {
        const progressAt = Date.now();
        if (progressAt - this.lastProgressAt < 250) return;
        this.lastProgressAt = progressAt;
        recordVerifiedProgress();
        this.recordAvailablePlaybackPieces();
        if(!this.startupMetrics.firstPieceAt && this.torrent && this.torrent.downloaded > 0){
          this.startupMetrics.firstPieceAt = Date.now();
          console.log(`[STARTUP] first piece in ${(this.startupMetrics.firstPieceAt - this.startupMetrics.metadataAt)/1000}s`);
        }
        if(!this.startupMetrics.firstByteAt && this.torrent && this.torrent.downloaded > 32*1024){
          this.startupMetrics.firstByteAt = Date.now();
          console.log(`[STARTUP] first 32KB in ${(this.startupMetrics.firstByteAt - this.startupMetrics.metadataAt)/1000}s`);
        }
        CacheManager.updateSessionSize(this.id, this.lastObservedDownloaded);
        const now = Date.now();
        if (this.torrent && now - this.lastSpeedLogAt >= 5000) {
          this.lastSpeedLogAt = now;
          console.log(`[DOWNLOAD_ACTIVE] chunkBytes=${bytes || 0} connectedPeers=${(this.torrent as any).numPeers || 0} speed=${Math.round((this.torrent.downloadSpeed || 0) / 1024)}KB/s downloaded=${this.torrent.downloaded}`);
        }
      });
      (this.torrent as any).on('wire', (wire:any)=>{ console.log(`[PEER] new wire ${wire.remoteAddress || 'unknown'} total=${(this.torrent as any).numPeers}`); });
    } catch {}
  }

  private wireHasSelectedPiece(wire: any): boolean {
    if (!wire?.peerPieces?.get || !this.torrent) return false;
    const bitfield: any = (this.torrent as any).bitfield;
    for (const selection of this.activePrioritySelections) {
      for (let piece = selection.start; piece <= selection.end; piece++) {
        try {
          if (!bitfield?.get?.(piece) && wire.peerPieces.get(piece)) return true;
        } catch {
          break;
        }
      }
    }
    return false;
  }

  /** A connection counts as playback-ready only when it is unchoked and owns a selected piece. */
  public getPeerHealth(): NonNullable<TorrentSessionState['peerHealth']> {
    const torrentAny: any = this.torrent;
    const wires: any[] = (torrentAny?.wires || []).filter((wire: any) => wire && !wire.destroyed);
    let unchoked = 0;
    let useful = 0;
    let ready = 0;
    let pendingRequests = 0;
    for (const wire of wires) {
      const isUnchoked = wire.peerChoking === false;
      const hasSelectedPiece = this.wireHasSelectedPiece(wire);
      if (isUnchoked) unchoked++;
      if (hasSelectedPiece) useful++;
      if (isUnchoked && hasSelectedPiece) ready++;
      pendingRequests += Array.isArray(wire.requests) ? wire.requests.length : 0;
    }

    let status: NonNullable<TorrentSessionState['peerHealth']>['status'] = 'IDLE';
    if (!this.isReady) status = 'METADATA_LOADING';
    else if (this.isFullyAvailable()) status = 'IDLE';
    else if (wires.length === 0) status = 'SEARCHING_PEERS';
    else if (useful === 0) status = 'PEERS_MISSING_WINDOW';
    else if (unchoked === 0) status = 'WAITING_FOR_UNCHOKE';
    else if (ready > 0 && Math.max(0, Number(torrentAny?.downloadSpeed) || 0) >= 16 * 1024) status = 'DOWNLOADING';
    else if (pendingRequests > 0) status = 'REQUESTING';

    return {
      connected: wires.length,
      unchoked,
      useful,
      ready,
      pendingRequests,
      stalledForMs: this.isFullyAvailable() ? 0 : Math.max(0, Date.now() - this.lastVerifiedDownloadAt),
      recoveryAttempts: this.swarmRecoveryAttempts,
      status,
    };
  }

  /**
   * Re-announces a metadata-ready torrent when the selected playback window is
   * stalled. Choked/non-useful wires are rotated only after a longer grace
   * period; this preserves healthy peers while preventing two dead wires from
   * masquerading forever as a working swarm.
   */
  private startSwarmHealthWatchdog(): void {
    if (this.swarmHealthTimer) clearInterval(this.swarmHealthTimer);
    const torrentAny: any = this.torrent;
    this.lastObservedDownloaded = Math.max(0, Number(torrentAny?.downloaded) || 0);
    this.lastVerifiedDownloadAt = Date.now();
    this.swarmHealthTimer = setInterval(() => {
      const activeTorrent: any = this.torrent;
      if (!activeTorrent || activeTorrent.destroyed || !this.isReady || this.isFullyAvailable()) return;
      if (this.activePrioritySelections.length === 0) return;

      const now = Date.now();
      const downloaded = Math.max(0, Number(activeTorrent.downloaded) || 0);
      if (downloaded > this.lastObservedDownloaded) {
        this.lastObservedDownloaded = downloaded;
        this.lastVerifiedDownloadAt = now;
        if (this.discoveryState.stage === 'RECOVERING_SWARM') this.discoveryState.stage = 'METADATA_RECEIVED';
        return;
      }

      const health = this.getPeerHealth();
      this.discoveryState.peersConnected = health.connected;
      if (health.stalledForMs < config.SWARM_STALL_REANNOUNCE_MS) return;

      try {
        activeTorrent._updateInterest?.();
        activeTorrent._update?.();
      } catch {}

      if (now - this.lastSwarmRecoveryAt >= config.SWARM_STALL_REANNOUNCE_MS) {
        this.discoveryState.stage = 'RECOVERING_SWARM';
        this.performDiscoveryRecovery(`no verified pieces for ${Math.round(health.stalledForMs / 1000)}s; status=${health.status}`);
      }

      if (health.stalledForMs < config.SWARM_STALL_PEER_EVICT_MS
        || health.ready > 0
        || now - this.lastStalePeerEvictionAt < config.SWARM_STALL_PEER_EVICT_MS) return;

      let evicted = 0;
      for (const wire of [...(activeTorrent.wires || [])]) {
        const connectedAt = this.wireConnectedAt.get(wire) || this.lastVerifiedDownloadAt;
        const oldEnough = now - connectedAt >= config.SWARM_STALL_PEER_EVICT_MS;
        const hasSelectedPiece = this.wireHasSelectedPiece(wire);
        if (oldEnough && (wire.peerChoking !== false || !hasSelectedPiece)) {
          try {
            wire.destroy?.();
            evicted++;
          } catch {}
        }
      }
      if (evicted > 0) {
        this.lastStalePeerEvictionAt = now;
        console.warn(`[STALE_PEERS_ROTATED] id=${this.id} evicted=${evicted} previousConnected=${health.connected} status=${health.status}`);
        const retry = setTimeout(() => this.performDiscoveryRecovery('stale peers rotated'), 250);
        retry.unref?.();
      }
    }, 5000);
    this.swarmHealthTimer.unref?.();
  }

  private recordAvailablePlaybackPieces(): void {
    const bitfield: any = (this.torrent as any)?.bitfield;
    if (!bitfield?.get) return;
    for (const trace of this.playbackTraces.values()) {
      if (trace.events.T7_FIRST_REQUIRED_PIECE_RECEIVED || trace.firstPiece === undefined) continue;
      if (bitfield.get(trace.firstPiece)) {
        this.recordPlaybackEvent(trace.traceId, trace.fileId, 'T7_FIRST_REQUIRED_PIECE_RECEIVED');
      }
    }
  }

  public getStartupMetrics(): any {
    const metrics = {
      ...this.startupMetrics,
      elapsedMeta: this.startupMetrics.metadataAt ? (this.startupMetrics.metadataAt - this.startupMetrics.createdAt)/1000 : null,
      elapsedFirstPiece: this.startupMetrics.firstPieceAt ? (this.startupMetrics.firstPieceAt - this.startupMetrics.metadataAt)/1000 : null,
      torrentInitializationMs: this.startupMetrics.metadataAt ? this.startupMetrics.metadataAt - this.startupMetrics.createdAt : null,
      metadataDiscoveryMs: this.startupMetrics.metadataAt ? this.startupMetrics.metadataAt - this.startupMetrics.createdAt : null,
      videoSelectionMs: this.startupMetrics.fileSelectedAt ? this.startupMetrics.fileSelectedAt - this.startupMetrics.metadataAt : null,
      mediaProbeMs: this.startupMetrics.probeEndedAt && this.startupMetrics.probeStartedAt ? this.startupMetrics.probeEndedAt - this.startupMetrics.probeStartedAt : null,
      firstPieceAcquisitionMs: this.startupMetrics.firstPieceAt && this.startupMetrics.firstPieceRequestedAt ? this.startupMetrics.firstPieceAt - this.startupMetrics.firstPieceRequestedAt : null,
      httpStreamMs: this.startupMetrics.httpFirstByteAt && this.startupMetrics.streamRequestAt && this.startupMetrics.httpFirstByteAt >= this.startupMetrics.streamRequestAt
        ? this.startupMetrics.httpFirstByteAt - this.startupMetrics.streamRequestAt
        : null,
      uptime: (Date.now() - this.startupMetrics.createdAt)/1000,
      playbackTraces: this.getPlaybackTraces(),
    };
    return metrics;
  }

  public recordStreamRequest(): void {
    if (!this.startupMetrics.streamRequestAt) this.startupMetrics.streamRequestAt = Date.now();
  }

  public recordHttpFirstByte(): void {
    if (!this.startupMetrics.httpFirstByteAt) {
      this.startupMetrics.httpFirstByteAt = Date.now();
      const profile = this.getStartupMetrics();
      console.log(`[STARTUP_PROFILE] Torrent initialization=${profile.torrentInitializationMs}ms Metadata discovery=${profile.metadataDiscoveryMs}ms Media probing=${profile.mediaProbeMs ?? 'pending'}ms First piece acquisition=${profile.firstPieceAcquisitionMs ?? 'pending'}ms HTTP stream=${profile.httpStreamMs}ms`);
    }
  }

  // Called after file probe to influence tail priority
  public setProbeDecision(fileId: string, decision: string, moovAtEnd?: boolean): void {
    this.lastProbeDecision.set(fileId, { decision, moovAtEnd });
  }

  public getAvailability(): 'fully_available'|'partial'|'unknown' {
    if (!this.torrent || !this.isReady) return 'unknown';
    try {
      const p = (this.torrent as any).progress ?? 0;
      if (p >= 0.999 || this.torrent.progress >= 99.9) return 'fully_available';
      if ((this.torrent as any).done) return 'fully_available';
    } catch {}
    return 'partial';
  }

  public isFullyAvailable(): boolean {
    return this.getAvailability() === 'fully_available';
  }

  public getPlaybackState(fileId: string): string {
    if (!this.isReady) return 'METADATA_LOADING';
    const f = this.filesList.find(x=>x.id===fileId);
    if (!f) return 'ERROR';
    if (!f.isMetadataReady) return 'METADATA_LOADING';
    const avail = this.getAvailability();
    if (avail === 'fully_available') return 'FULLY_AVAILABLE';
    if (f.duration) return 'PARTIALLY_AVAILABLE';
    return 'METADATA_READY';
  }

  // Time → byte → piece mapping for proactive seek (used by /prioritize endpoint)
  // Does NOT assume linear mapping for VBR; uses duration/size estimate as fallback but logs warning.
  public selectFileForStreamingByTime(fileId: string, timeSec: number, role: SelectionRole = 'seek'): {startByte:number, startPiece:number, endPiece:number, targetPiecesAvailable:boolean}|null {
    const file = this.getWebTorrentFile(fileId);
    if (!this.torrent || !file) return null;
    const fState = this.filesList.find(x=>x.id===fileId);
    const duration = fState?.duration || this.mediaProbes.get(fileId)?.duration;
    let startByte = 0;
    if (duration && duration>0) {
      // Use the actual file-size/duration ratio here. getEstimatedBitrate() is
      // capped for buffer heuristics and would map high-bitrate large-file seeks
      // to the wrong byte region.
      const avgBitrate = file.length / duration; // B/s
      startByte = Math.round(Math.min(file.length - 1, Math.max(0, (timeSec / duration) * file.length)));
      // Log mapping for debugging
      console.log(`[SEEK_TIME_MAP] file=${file.name} requestedTime=${timeSec.toFixed(2)}s duration=${duration.toFixed(2)}s avgBitrate=${Math.round(avgBitrate)}B/s => startByte=${startByte} (${(startByte/file.length*100).toFixed(1)}%)`);
    } else if (timeSec > 0) {
      // Never invent a duration. A fake one-hour mapping is exactly how a timeline
      // target can become unrelated bytes from the source media.
      console.error(`[SEEK_FAILED] FAILED_STAGE=MEDIA_DURATION_UNAVAILABLE file=${file.name} requestedTime=${timeSec}`);
      return null;
    }
    this.selectFileForStreaming(fileId, startByte, role);
    const pieceLength = this.torrent.pieceLength;
    const fileOffset = (file as any).offset ?? 0;
    const startPiece = Math.floor((fileOffset + startByte)/pieceLength);
    const fileEndPiece = Math.floor((fileOffset + file.length -1)/pieceLength);
    const endPiece = Math.min(startPiece + 2, fileEndPiece);
    const bitfield: any = (this.torrent as any).bitfield;
    let targetPiecesAvailable = true;
    for (let piece = startPiece; piece <= endPiece; piece++) {
      if (!bitfield?.get?.(piece)) { targetPiecesAvailable = false; break; }
    }
    console.log(`[TORRENT_SELECTION] time=${timeSec}s startByte=${startByte} requiredPieces=${startPiece}-${endPiece} fileEndPiece=${fileEndPiece} available=${targetPiecesAvailable} pieceLength=${pieceLength}`);
    return {startByte, startPiece, endPiece, targetPiecesAvailable};
  }

  private getActiveTelemetry(fileId: string): PlaybackTelemetry | null {
    const traceId = this.activeTraceByFile.get(fileId);
    return traceId ? this.playbackTraces.get(traceId)?.telemetry || null : null;
  }

  public getWindowPlan(fileId: string, bufferedSeconds?: number): {
    targetSeconds: number;
    targetBytes: number;
    targetPieces: number;
    bitrate: number;
    downloadSpeed: number;
    throughputRatio: number;
    peers: number;
    stability: 'high'|'medium'|'low';
  } {
    const telemetry = this.getActiveTelemetry(fileId);
    const bitrate = Math.max(200_000, telemetry?.mediaBitrate || this.getEstimatedBitrate(fileId));
    const bytesPerSecond = bitrate / 8;
    const downloadSpeed = Math.max(0, this.torrent?.downloadSpeed || 0);
    const peers = Math.max(0, this.torrent?.numPeers || 0);
    const throughputRatio = downloadSpeed / Math.max(1, bytesPerSecond);
    const knownBuffer = bufferedSeconds ?? telemetry?.bufferedSeconds ?? 0;

    let targetSeconds: number;
    let stability: 'high'|'medium'|'low';
    if (peers >= 2 && throughputRatio >= 4) {
      targetSeconds = 3;
      stability = 'high';
    } else if (peers >= 1 && throughputRatio >= 2) {
      targetSeconds = 5;
      stability = 'high';
    } else if (peers >= 1 && throughputRatio >= 1.25) {
      targetSeconds = 8;
      stability = 'medium';
    } else if (throughputRatio >= 0.8) {
      targetSeconds = 14;
      stability = 'medium';
    } else {
      targetSeconds = 24;
      stability = 'low';
    }
    // Once the browser has a healthy buffer, keep a smaller high-priority
    // rolling window and allow low-priority background completion to resume.
    if (knownBuffer >= targetSeconds) targetSeconds = Math.max(3, Math.ceil(targetSeconds * 0.6));

    const pieceLength = Math.max(16 * 1024, this.torrent?.pieceLength || 256 * 1024);
    // P0.4 for 100Mbps wifi + 4K: allow up to 16MB startup window so a
    // 20Mbps 4K stream gets ~6s buffer in one pipelined fetch instead of
    // stalling on 2MB micro-windows. Lower bound keeps tiny files efficient.
    const targetBytes = Math.max(
      pieceLength * 2,
      Math.min(16 * 1024 * 1024, Math.ceil(bytesPerSecond * targetSeconds)),
    );
    const targetPieces = Math.max(2, Math.ceil(targetBytes / pieceLength));
    return { targetSeconds, targetBytes, targetPieces, bitrate, downloadSpeed, throughputRatio, peers, stability };
  }

  public getOpenEndedRangeSize(fileId: string, startByte: number): number {
    const plan = this.getWindowPlan(fileId);
    const configuredMaximum = Math.max(256 * 1024, Math.floor(config.STREAM_CHUNK_SIZE_MB * 1024 * 1024));
    const remaining = Math.max(1, (this.getWebTorrentFile(fileId)?.length || 1) - startByte);
    // Serve the full adaptive window: browsers on fast wifi sustain higher
    // throughput with fewer, larger 206 responses instead of 2MB micro-chunks.
    return Math.min(remaining, Math.max(configuredMaximum, plan.targetBytes));
  }

  /** Refreshes a short lease on the process-wide upload throttle. */
  public markStreamingActivity(active = true): void {
    if (this.streamingLeaseTimer) {
      clearTimeout(this.streamingLeaseTimer);
      this.streamingLeaseTimer = null;
    }
    this.options.onStreamingStateChange?.(active);
    if (active) {
      this.streamingLeaseTimer = setTimeout(() => {
        this.streamingLeaseTimer = null;
        this.options.onStreamingStateChange?.(false);
      }, 15000);
      if (this.streamingLeaseTimer?.unref) this.streamingLeaseTimer.unref();
    }
  }

  private suspendBackgroundDownload(reason: string): void {
    if (!this.torrent || this.backgroundSuspended || this.isFullyAvailable()) return;
    const torrentAny: any = this.torrent;
    const lastPiece = (torrentAny.pieces?.length || 1) - 1;
    if (lastPiece < 0) return;
    try {
      torrentAny.deselect(0, lastPiece);
      this.backgroundSuspended = true;
      console.log(`[BACKGROUND_PRIORITY] suspended=true reason=${reason} activePriority=playback-first`);
      // Cancel obsolete in-flight requests that are outside the active playback priority window
      this.cancelObsoleteRequestsForPlayback();
    } catch (error: any) {
      console.warn(`[BACKGROUND_PRIORITY] suspend failed: ${error?.message || error}`);
    }
  }

  private isBufferHealthyForBackground(): boolean {
    if (this.isFullyAvailable()) return true;
    let sawRecentPlayback = false;
    for (const traceId of this.activeTraceByFile.values()) {
      const trace = this.playbackTraces.get(traceId);
      if (!trace?.telemetry || Date.now() - (trace.telemetry.updatedAt || 0) > 30000) continue;
      sawRecentPlayback = true;
      if (trace.telemetry.paused
        || trace.telemetry.seeking
        || (trace.telemetry.bufferedSeconds || 0) < config.PLAYBACK_BACKGROUND_RESUME_SECONDS) {
        return false;
      }
    }
    return sawRecentPlayback;
  }

  private selectPrimaryVideoBackground(torrentAny: any): boolean {
    const file = this.primaryVideoFileId !== null ? this.getWebTorrentFile(this.primaryVideoFileId) : null;
    if (!file || !this.torrent) return false;
    // Downloading a whole film into a window smaller than it would evict and
    // re-download forever; the rolling read-ahead covers playback instead.
    const budget = config.TORRENT_CACHE_WINDOW_MB * 1024 * 1024;
    if (budget > 0 && file.length > budget * 0.8) return false;
    const pieceLength = this.torrent.pieceLength;
    const fileOffset = (file as any).offset ?? 0;
    const startPiece = Math.floor(fileOffset / pieceLength);
    const endPiece = Math.floor((fileOffset + file.length - 1) / pieceLength);
    torrentAny.select(startPiece, endPiece, 0);
    console.log(`[BACKGROUND_SELECTION] primaryOnly=true file=${file.name} pieces=${startPiece}-${endPiece}`);
    return true;
  }

  public promoteBackgroundSelection(): void {
    if (!this.torrent) return;
    const torrentAny: any = this.torrent;
    const lastPiece = (torrentAny.pieces?.length || 1) - 1;
    if (lastPiece < 0) return;

    if (this.isBufferHealthyForBackground()) {
      try {
        // Must register with priority 0 (never positive number like 10) so WebTorrent's
        // shufflePriority (which checks `&& priority` truthiness) never swaps the whole-torrent
        // background selection ahead of active playback priority windows.
        try { torrentAny.deselect(0, lastPiece); } catch {}
        if (!this.selectPrimaryVideoBackground(torrentAny)) return;
        this.backgroundSuspended = false;
        console.log(`[BACKGROUND_PRIORITY] suspended=false reason=buffer>=${config.PLAYBACK_BACKGROUND_RESUME_SECONDS}s backgroundPriority=0`);
      } catch (error: any) {
        console.warn(`[BACKGROUND_PRIORITY] promotion failed: ${error?.message || error}`);
      }
    } else {
      this.backgroundSuspended = true;
    }
  }

  private resumeBackgroundDownload(reason: string): void {
    if (!this.torrent || !this.backgroundSuspended) return;
    if (this.isFullyAvailable()) {
      this.backgroundSuspended = false;
      return;
    }
    if (!this.isBufferHealthyForBackground()) {
      console.log(`[BACKGROUND_PRIORITY] resume deferred: buffer below high watermark (reason=${reason})`);
      return;
    }
    const torrentAny: any = this.torrent;
    const lastPiece = (torrentAny.pieces?.length || 1) - 1;
    if (lastPiece < 0) return;
    try {
      try { torrentAny.deselect(0, lastPiece); } catch {}
      if (!this.selectPrimaryVideoBackground(torrentAny)) return;
      this.backgroundSuspended = false;
      console.log(`[BACKGROUND_PRIORITY] suspended=false reason=${reason} buffer>=${config.PLAYBACK_BACKGROUND_RESUME_SECONDS}s backgroundPriority=0`);
    } catch (error: any) {
      console.warn(`[BACKGROUND_PRIORITY] resume failed: ${error?.message || error}`);
    }
  }

  /**
   * Estimate bitrate from probe or fallback 6 Mbps. Used for adaptive lookahead.
   */
  private getEstimatedBitrate(fileId: string): number {
    const telemetry = this.getActiveTelemetry(fileId);
    if (telemetry?.mediaBitrate) return Math.max(200_000, Math.min(100_000_000, telemetry.mediaBitrate));
    const f = this.filesList.find(x => x.id === fileId);
    // duration -> bitrate = size/duration ; fallback 6 Mbps = 750KB/s
    if (f && f.duration && f.size && f.duration > 0) {
      return Math.max(200_000, Math.min(20_000_000, (f.size * 8) / f.duration)); // bits per sec
    }
    // Try mediaProbe cache
    const probe = this.mediaProbes.get(fileId) as any;
    if (probe?.bitrate) return Math.max(200_000, Math.min(20_000_000, probe.bitrate));
    if (probe?.totalBitrate) return Math.max(200_000, Math.min(20_000_000, probe.totalBitrate));
    return 6_000_000;
  }

  /**
   * Helper to fetch correct content-type
   */
  private getMimeType(fileName: string): string {
    const ext = path.extname(fileName).toLowerCase();
    if (ext === '.mkv') return 'video/x-matroska';
    if (ext === '.avi') return 'video/x-msvideo';
    if (ext === '.mov') return 'video/quicktime';
    if (ext === '.ts') return 'video/mp2t';
    if (ext === '.flv') return 'video/x-flv';
    if (ext === '.mp4') return 'video/mp4';
    if (ext === '.webm') return 'video/webm';
    if (ext === '.mp3') return 'audio/mpeg';
    if (ext === '.aac') return 'audio/aac';
    if (ext === '.wav') return 'audio/wav';
    if (ext === '.flac') return 'audio/flac';
    if (ext === '.srt') return 'text/srt';
    if (ext === '.vtt') return 'text/vtt';
    if (ext === '.ass') return 'text/ass';
    return 'application/octet-stream';
  }

  /**
   * Returns current statistics of the torrent session.
   */
  public getStats(): TorrentSessionState {
    if (!this.torrent || !this.isReady) {
      const pendingName = this.discoveryState.infoHash
        ? `Resolving magnet ${this.discoveryState.infoHash.slice(0, 8)}...`
        : 'Loading Metadata...';
      return {
        id: this.id,
        name: pendingName,
        infoHash: this.discoveryState.infoHash,
        size: 0,
        progress: 0,
        downloadSpeed: 0,
        uploadSpeed: 0,
        numPeers: 0,
        bufferedPercent: 0,
        downloaded: 0,
        uploaded: 0,
        files: [],
        createdAt: this.createdAt,
        lastAccessed: this.lastAccessed,
        isReady: false,
      };
    }

    // Refresh per-file availability if torrent progressed to fully available
    const avail = this.getAvailability();
    let files = this.filesList;
    if (avail === 'fully_available') {
      // Update cached availability lazily
      let needsUpdate = files.some(f=>f.availability !== 'fully_available');
      if (needsUpdate) {
        files = files.map(f=> ({...f, availability: 'fully_available' as const}));
        // Persist back
        this.filesList = files as any;
      }
    }

    return {
      id: this.id,
      name: this.torrent.name,
      infoHash: this.torrent.infoHash,
      size: this.torrent.length,
      progress: Math.round(this.torrent.progress * 10000) / 100, // 0-100 formatted
      downloadSpeed: this.torrent.downloadSpeed,
      uploadSpeed: this.torrent.uploadSpeed,
      numPeers: this.torrent.numPeers,
      bufferedPercent: this.getBufferedPercent(),
      peerHealth: this.getPeerHealth(),
      downloaded: this.torrent.downloaded,
      uploaded: this.torrent.uploaded,
      files: files,
      createdAt: this.createdAt,
      lastAccessed: this.lastAccessed,
      isReady: true,
    };
  }

  /** Buffer safety expressed against the 60-second resume watermark. */
  public getBufferedPercent(): number {
    let bufferedSeconds = 0;
    for (const traceId of this.activeTraceByFile.values()) {
      const telemetry = this.playbackTraces.get(traceId)?.telemetry;
      if (telemetry && Date.now() - telemetry.updatedAt < 30_000) {
        bufferedSeconds = Math.max(bufferedSeconds, telemetry.bufferedSeconds || 0);
      }
    }
    return Math.round(Math.min(100, (bufferedSeconds / config.PLAYBACK_BACKGROUND_RESUME_SECONDS) * 10000)) / 100;
  }

  /**
   * Retrieves a WebTorrent file object by its index ID.
   */
  public getWebTorrentFile(fileId: string): TorrentFile | null {
    if (!this.torrent) return null;
    const idx = parseInt(fileId, 10);
    if (isNaN(idx) || idx < 0 || idx >= this.torrent.files.length) {
      return null;
    }
    return this.torrent.files[idx];
  }

  /**
   * Implements adaptive piece scheduling.
   * window adapts to downloadSpeed / estimatedBitrate and container/moov needs.
   * P0 ultra-fast: 50ms debounce (was 120ms) + metadata bypass so moov-tail
   * prefetch runs in parallel with the head window instead of being coalesced.
   */
  public selectFileForStreaming(fileId: string, startByte: number = 0, role: SelectionRole = 'playback'): void {
    const safeStartByte = Math.max(0, isNaN(startByte) ? 0 : Math.floor(startByte));
    const now = Date.now();
    // Metadata (moov tail) complements rather than replaces the head window —
    // never debounce it behind playback selections on the fast path.
    if (role === 'metadata') {
      this.executePieceSelection(fileId, safeStartByte, role);
      return;
    }

    // Role === 'seek': Disarm startup timer immediately, record seek active,
    // and execute on leading edge immediately. Only debounce rapid repeated seeks within 50ms (scrubbing).
    if (role === 'seek') {
      if (this.startupTimer) {
        clearTimeout(this.startupTimer);
        this.startupTimer = null;
      }
      this.hasActiveSeek = true;

      const elapsed = now - this.lastSeekAt;
      if (elapsed >= 50) {
        if (this.seekDebounceTimer) clearTimeout(this.seekDebounceTimer);
        this.seekDebounceTimer = null;
        this.pendingFileId = null;
        this.pendingSeekByte = null;
        this.lastSeekAt = now;
        this.executePieceSelection(fileId, safeStartByte, 'seek');
        return;
      }

      // Repeated seek within 50ms: trailing edge debounce for scrubbing bursts
      this.pendingFileId = fileId;
      this.pendingSeekByte = safeStartByte;
      this.pendingSelectionRole = 'seek';
      if (this.seekDebounceTimer) clearTimeout(this.seekDebounceTimer);
      this.seekDebounceTimer = setTimeout(() => {
        this.seekDebounceTimer = null;
        const fid = this.pendingFileId;
        const sb = this.pendingSeekByte;
        const pendingRole = this.pendingSelectionRole;
        this.pendingFileId = null;
        this.pendingSeekByte = null;
        if (fid !== null && sb !== null) {
          this.lastSeekAt = Date.now();
          this.executePieceSelection(fid, sb, pendingRole);
        }
      }, Math.max(1, 50 - elapsed));
      return;
    }

    // Initial playback and startup selections must never be delayed behind routine telemetry buffer events
    if (role === 'playback' || role === 'startup') {
      this.executePieceSelection(fileId, safeStartByte, role);
      return;
    }

    // Routine buffer lookahead updates
    this.executePieceSelection(fileId, safeStartByte, role);
  }

  /** Pieces the windowed cache must keep: read-ahead plus container indexes. */
  private getProtectedPieces(): PieceRange[] {
    const ranges: PieceRange[] = this.activePrioritySelections.map(({ start, end }) => ({ start, end }));
    const last = this.lastExecutedSelection;
    const file = this.getWebTorrentFile(last?.fileId ?? this.primaryVideoFileId ?? '');
    if (!file || !this.torrent) return ranges;
    const { pieceLength } = this.torrent;
    const offset = (file as any).offset ?? 0;
    const piece = (byte: number) => Math.floor((offset + Math.min(file.length - 1, Math.max(0, byte))) / pieceLength);
    if (last) ranges.push({ start: Math.max(0, last.startPiece - 1), end: last.windowEnd });
    // Every seek re-reads the header and the index (MKV cues, MP4 moov).
    ranges.push({ start: piece(0), end: piece(4 * 1024 * 1024) });
    ranges.push({ start: piece(file.length - 8 * 1024 * 1024), end: piece(file.length - 1) });
    return ranges;
  }

  /**
   * Lets a sequential reader (FFmpeg) steer the download window by its real
   * position. Time-to-byte estimates can be tens of MB off in films with an
   * uneven bitrate; the reader knows the exact spot. Header and index lookups
   * are ignored.
   */
  public trackSequentialRead(fileId: string, start: number): { advance: (position: number) => void; close: () => void } {
    const length = this.getWebTorrentFile(fileId)?.length || 0;
    const edge = 4 * 1024 * 1024;
    const isLookup = start < edge || start > length - edge;
    let open = false;
    return {
      advance: (position) => {
        if (isLookup && position - start < edge) return;
        if (!open) { open = true; this.sequentialReaders++; }
        this.selectFileForStreaming(fileId, position, 'buffer');
      },
      close: () => {
        if (open) { open = false; this.sequentialReaders--; }
      },
    };
  }

  private clearPrioritySelections(role?: SelectionRole): void {
    if (!this.torrent) return;
    const torrentAny: any = this.torrent;
    const keep: typeof this.activePrioritySelections = [];
    for (const selection of this.activePrioritySelections) {
      if (!role || selection.role === role) {
        try { torrentAny._deselect(selection.start, selection.end, true); } catch {}
      } else {
        keep.push(selection);
      }
    }
    this.activePrioritySelections = keep;
  }

  /** Replace the old playhead window while retaining independent container metadata ranges. */
  private clearPlaybackPrioritySelections(): void {
    if (!this.torrent) return;
    const torrentAny: any = this.torrent;
    const keep: typeof this.activePrioritySelections = [];
    for (const selection of this.activePrioritySelections) {
      if (selection.role === 'metadata') {
        keep.push(selection);
      } else {
        try { torrentAny._deselect(selection.start, selection.end, true); } catch {}
      }
    }
    this.activePrioritySelections = keep;
  }

  private addPrioritySelection(role: SelectionRole, start: number, end: number, priority: number): void {
    if (!this.torrent || start > end) return;
    const torrentAny: any = this.torrent;
    torrentAny._select(start, end, priority, undefined, true);
    this.activePrioritySelections.push({ role, start, end, priority });
  }

  public getSchedulerSnapshot(): any {
    const torrentAny: any = this.torrent;
    const outstandingRequests = (torrentAny?.wires || []).reduce((total: number, wire: any) => total + (wire.requests?.length || 0), 0);
    return {
      background: {
        priority: 0,
        suspended: this.backgroundSuspended,
        policy: 'suspended during startup/seek/low buffer; restored after healthy buffer',
      },
      active: this.activePrioritySelections
        .map(selection => ({ ...selection }))
        .sort((a, b) => b.priority - a.priority || a.start - b.start),
      peerPipelines: {
        wires: torrentAny?.wires?.length || 0,
        outstandingRequests,
      },
    };
  }

  /**
   * Cancels in-flight block requests on all connected wires whose piece index
   * falls outside the keep window [keepStart, keepEnd].
   * Unconditionally cancels requests regardless of whether they originated
   * from playback, FileIterator streams, or background downloading.
   */
  private cancelObsoleteRequests(keepStart: number, keepEnd: number): number {
    const torrentAny: any = this.torrent;
    if (!torrentAny) return 0;
    let cancelled = 0;
    for (const wire of torrentAny.wires || []) {
      if (!wire || !Array.isArray(wire.requests)) continue;
      for (const request of [...wire.requests]) {
        if (!request) continue;
        const isContainerMetadata = this.activePrioritySelections.some(selection =>
          selection.role === 'metadata' && request.piece >= selection.start && request.piece <= selection.end
        );
        if (!isContainerMetadata && (request.piece < keepStart || request.piece > keepEnd)) {
          try {
            wire.cancel(request.piece, request.offset, request.length);
            cancelled++;
          } catch (err: any) {
            // Suppress wire cancellation errors (e.g. wire closed)
          }
        }
      }
    }
    if (cancelled > 0) {
      console.log(`[PIECE_CANCEL] cancelled=${cancelled} targetWindow=${keepStart}-${keepEnd}`);
      try {
        if (typeof torrentAny._update === 'function') {
          torrentAny._update();
        }
      } catch {}
    }
    return cancelled;
  }

  /**
   * Helper to cancel obsolete requests outside the current active playback window.
   */
  private cancelObsoleteRequestsForPlayback(): number {
    if (this.activePrioritySelections.length > 0) {
      const playbackSelections = this.activePrioritySelections.filter(s => s.role !== 'metadata' && s.priority > 0);
      const selections = playbackSelections.length > 0 ? playbackSelections : this.activePrioritySelections;
      const minPiece = Math.min(...selections.map(s => s.start));
      const maxPiece = Math.max(...selections.map(s => s.end));
      return this.cancelObsoleteRequests(minPiece, maxPiece);
    }
    if (this.lastExecutedSelection) {
      return this.cancelObsoleteRequests(this.lastExecutedSelection.startPiece, this.lastExecutedSelection.windowEnd);
    }
    return 0;
  }

  private executePieceSelection(fileId: string, startByte: number, role: SelectionRole, windowBytesOverride?: number, metadataPriority = 90): void {
    const file = this.getWebTorrentFile(fileId);
    if (!this.torrent || !file) return;
    if (!this.startupMetrics.firstPieceRequestedAt) this.startupMetrics.firstPieceRequestedAt = Date.now();

    const safeStartByte = Math.max(0, isNaN(startByte) ? 0 : Math.floor(startByte));
    const pieceLength = this.torrent.pieceLength;
    const fileOffset = (file as any).offset ?? 0;
    const fileSeekOffset = fileOffset + safeStartByte;
    const startPiece = Math.floor(fileSeekOffset / pieceLength);
    const endPiece = Math.floor((fileOffset + file.length - 1) / pieceLength);
    if (startPiece > endPiece || startPiece < 0 || isNaN(startPiece)) return;
    const plan = this.getWindowPlan(fileId);
    const megabyte = 1024 * 1024;
    // Strict playback window: the first 25MB is critical, 25-60MB is high,
    // and no remaining torrent pieces are selected until browser telemetry
    // confirms that the safety buffer is healthy.
    const criticalAheadBytes = role === 'metadata'
      ? Math.max(pieceLength, windowBytesOverride || plan.targetBytes)
      : Math.max(pieceLength, Math.floor(config.PLAYBACK_CRITICAL_WINDOW_MB * megabyte));
    const totalAheadBytes = role === 'metadata'
      ? criticalAheadBytes
      : Math.max(criticalAheadBytes, Math.floor(config.PLAYBACK_HIGH_WINDOW_MB * megabyte));
    // An index range rarely starts on a piece boundary; counting pieces from its
    // start would miss the final one, which is where the index often lives.
    const metadataEnd = Math.min(endPiece, Math.floor((fileSeekOffset + criticalAheadBytes - 1) / pieceLength));
    const immediateEnd = role === 'metadata' ? metadataEnd : Math.min(endPiece, startPiece + Math.max(1, Math.ceil(criticalAheadBytes / pieceLength)) - 1);
    const windowEnd = role === 'metadata' ? metadataEnd : Math.min(endPiece, startPiece + Math.max(1, Math.ceil(totalAheadBytes / pieceLength)) - 1);
    // Idle read-ahead: only reached once every block of the window above is
    // already requested, so it uses spare bandwidth and never delays playback.
    const cacheBudget = config.TORRENT_CACHE_WINDOW_MB * megabyte;
    const prefetchBytes = Math.min(
      config.PLAYBACK_PREFETCH_WINDOW_MB * megabyte,
      cacheBudget > 0 ? Math.max(0, cacheBudget * 0.6 - totalAheadBytes) : Infinity,
    );
    const prefetchEnd = role === 'metadata' ? windowEnd : Math.min(endPiece, windowEnd + Math.floor(prefetchBytes / pieceLength));
    // P0: Duplicate suppression — server auto-startup + client prioritize(0)
    // arrive ~50ms apart for the identical window. Re-clearing + re-selecting
    // the same pieces only churns WebTorrent's selection list and delays T6.
    // Metadata tail uses its own role path and is never deduped against head.
    // Explicit seeks (role === 'seek') must never be suppressed.
    if (role !== 'metadata' && role !== 'seek' && this.lastExecutedSelection
      && this.lastExecutedSelection.fileId === fileId
      && Math.abs(this.lastExecutedSelection.startPiece - startPiece) <= 1
      && this.lastExecutedSelection.windowEnd === windowEnd
      && Date.now() - this.lastExecutedSelection.at < 2000) {
      const activeTraceId = this.activeTraceByFile.get(fileId);
      const existing = activeTraceId ? this.playbackTraces.get(activeTraceId) : null;
      if (existing && !existing.events.T6_FIRST_REQUIRED_PIECE_REQUESTED) {
        existing.events.T6_FIRST_REQUIRED_PIECE_REQUESTED = Date.now();
        existing.firstPiece = startPiece;
        existing.firstPieceEnd = windowEnd;
        this.recordAvailablePlaybackPieces();
      }
      console.log(`[SCHEDULER] dedup role=${role} pieces=${startPiece}-${windowEnd} (already selected)`);
      return;
    }
    if (role === 'metadata') this.clearPrioritySelections('metadata');
    else this.clearPlaybackPrioritySelections();
    // A rolling advance keeps its in-flight requests: they are the next pieces.
    const cancelled = role === 'metadata' || role === 'buffer' ? 0 : this.cancelObsoleteRequests(startPiece, windowEnd);

    const activeTraceId = this.activeTraceByFile.get(fileId);
    const trace = activeTraceId ? this.playbackTraces.get(activeTraceId) : null;
    if (trace && !trace.events.T6_FIRST_REQUIRED_PIECE_REQUESTED) {
      trace.events.T6_FIRST_REQUIRED_PIECE_REQUESTED = Date.now();
      trace.firstPiece = startPiece;
      trace.firstPieceEnd = windowEnd;
      console.log(`[PERF_TRACE] trace=${trace.traceId} T6_FIRST_REQUIRED_PIECE_REQUESTED=${trace.events.T6_FIRST_REQUIRED_PIECE_REQUESTED} pieces=${startPiece}-${windowEnd}`);
      // A startup piece may already be in cache. Record that as a zero-wait
      // acquisition instead of waiting until the HTTP stream happens to read it.
      this.recordAvailablePlaybackPieces();
    }

    // Fully available optimization: keep trace semantics, skip torrent scheduling.
    if (this.isFullyAvailable()) {
      console.log(`[Scheduler] FULLY_AVAILABLE file=${file.name} startByte=${startByte} — skip piece scheduling`);
      return;
    }

    if (role === 'startup' || role === 'playback' || role === 'seek') {
      this.suspendBackgroundDownload(role === 'seek' ? 'seek target' : 'strict playhead window');
    }

    if (role === 'metadata') {
      this.addPrioritySelection(role, startPiece, windowEnd, metadataPriority);
    } else if (role === 'seek') {
      // Tier 1: Immediate target seek window (priority: 100, critical)
      this.addPrioritySelection(role, startPiece, immediateEnd, 100);
      // Tier 2: Adaptive buffer lookahead window (priority: 70)
      if (immediateEnd < windowEnd) this.addPrioritySelection(role, immediateEnd + 1, windowEnd, 70);
    } else {
      // Tier 1: Immediate playback/startup window (priority: 100, critical)
      this.addPrioritySelection(role, startPiece, immediateEnd, 100);
      // Tier 2: 25-60MB high-priority window (priority: 70)
      if (immediateEnd < windowEnd) this.addPrioritySelection(role, immediateEnd + 1, windowEnd, 70);
    }

    // Priority 0 matters: WebTorrent shuffles selections with a truthy priority.
    if (prefetchEnd > windowEnd) this.addPrioritySelection(role, windowEnd + 1, prefetchEnd, 0);

    // WebTorrent distributes outstanding block requests across all unchoked wires.
    // Mark several critical pieces at once so acquisition is pipelined rather than
    // waiting for one whole piece before the next becomes eligible.
    // Triple the critical dispatch fan-out over the old 8/16-piece baseline.
    const baselinePieces = plan.peers >= 4 && plan.throughputRatio >= 2 ? 16 : 8;
    const parallelPieceCount = baselinePieces * config.PLAYBACK_CRITICAL_REQUEST_MULTIPLIER;
    const parallelEnd = Math.min(immediateEnd, startPiece + parallelPieceCount - 1);

    // Purge WebTorrent _critical piece leaks so startup pieces (0..15) or prior seek targets
    // do not remain critical forever.
    if (role !== 'metadata') {
      try {
        (this.torrent as any)._critical = [];
      } catch {}
    }

    try {
      (this.torrent as any).critical(startPiece, parallelEnd);
      // Immediately trigger wire update to dispatch requests for new critical pieces
      if (typeof (this.torrent as any)._update === 'function') {
        (this.torrent as any)._update();
      }
    } catch (err: any) {
      console.warn(`[SCHEDULER] critical piece update failed: ${err?.message || err}`);
    }

    if (role !== 'metadata') {
      this.lastExecutedSelection = { fileId, startPiece, windowEnd, at: Date.now(), role };
    }

    const offsetEnd = Math.min(file.length - 1, safeStartByte + totalAheadBytes - 1);
    console.log(`[SCHEDULER] role=${role} time=${trace?.telemetry.currentTime ?? 'unknown'}s mediaRange=${safeStartByte}-${offsetEnd} fileOffset=${fileOffset} torrentPieces=${startPiece}-${windowEnd} criticalThroughPiece=${immediateEnd} parallelCritical=${startPiece}-${parallelEnd} criticalMultiplier=${config.PLAYBACK_CRITICAL_REQUEST_MULTIPLIER} cancelled=${cancelled} priorities=${this.activePrioritySelections.map(s=>`${s.start}-${s.end}@${s.priority}`).join(',')} background=${this.backgroundSuspended?'suspended':'priority0'} dl=${Math.round(plan.downloadSpeed/1024)}KB/s bitrate=${(plan.bitrate/1e6).toFixed(2)}Mbps ratio=${plan.throughputRatio.toFixed(2)} peers=${plan.peers} stability=${plan.stability} criticalAhead=${criticalAheadBytes}B lookahead=${totalAheadBytes}B`);
  }

  /**
   * Internal cleaner helper
   */
  private cleanupTorrent(): void {
    this.markStreamingActivity(false);
    if (this.swarmHealthTimer) {
      clearInterval(this.swarmHealthTimer);
      this.swarmHealthTimer = null;
    }
    if (this.torrent) {
      try {
        this.torrent.destroy();
      } catch (err) {
        // Suppress destroy errors
      }
      this.torrent = null;
    }
  }

  /**
   * Completely destroys the session, cleans up WebTorrent, and deletes download folder.
   */
  public async destroy(): Promise<void> {
    // UI deletion, TTL cleanup and shutdown can race. WebTorrent does not call
    // a second destroy callback, so all callers must share one completion.
    if (!this.destroyPromise) this.destroyPromise = this.destroyInternal();
    return this.destroyPromise;
  }

  private destroyPromise: Promise<void> | null = null;

  private async destroyInternal(): Promise<void> {
    if (this.metadataTimeout) {
      clearTimeout(this.metadataTimeout);
    }
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.seekDebounceTimer) {
      clearTimeout(this.seekDebounceTimer);
      this.seekDebounceTimer = null;
    }
    if (this.backgroundResumeTimer) {
      clearTimeout(this.backgroundResumeTimer);
      this.backgroundResumeTimer = null;
    }
    if (this.swarmHealthTimer) {
      clearInterval(this.swarmHealthTimer);
      this.swarmHealthTimer = null;
    }
    this.markStreamingActivity(false);
    this.clearPrioritySelections();
    this.lastBufferScheduleByFile.clear();

    if (this.torrent && !(this.torrent as any).destroyed) {
      return new Promise<void>((resolve) => {
        this.torrent?.destroy(async () => {
          this.torrent = null;
          await CacheManager.deletePath(this.downloadPath);
          resolve();
        });
      });
    } else {
      await CacheManager.deletePath(this.downloadPath);
    }
  }
}
