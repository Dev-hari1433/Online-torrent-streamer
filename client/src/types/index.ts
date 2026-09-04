export interface TorrentFile {
  id: string;
  name: string;
  size: number;
  path: string;
  mimeType: string;
  isPlayable: boolean;
  duration?: number;
  container?: string;
  videoCodec?: string;
  audioCodec?: string;
  width?: number;
  height?: number;
  fps?: number;
  bitrate?: number;
  audioChannels?: number;
  hasVideo?: boolean;
  hasAudio?: boolean;
  playbackMode?: 'direct'|'remux'|'transcode';
  availability?: 'fully_available'|'partial'|'unknown';
  isMetadataReady?: boolean;
  probeReason?: string;
}

export interface QualityOption {
  label: string; // e.g. "1080p" or "Auto"
  height: number;
  width?: number;
  bitrate?: number;
  url: string;
  isSource?: boolean;
  isAuto?: boolean;
}

export interface PlaybackConfig {
  torrentId: string;
  fileId: string;
  fileName: string;
  size: number;
  duration: number | null;
  container?: string;
  videoCodec?: string;
  audioCodec?: string;
  width?: number;
  height?: number;
  fps?: number;
  bitrate?: number;
  totalBitrate?: number;
  videoBitrate?: number;
  audioBitrate?: number;
  audioSync?: {
    videoStartTime?: number;
    audioStartTime?: number;
    videoDuration?: number;
    audioDuration?: number;
    observedAudioLeadMs: number;
    recommendedAudioTempo: number;
    continuousCorrectionSamplesPerSecond: number;
  };
  audioChannels?: number;
  isHDR?: boolean;
  hasVideo: boolean;
  hasAudio: boolean;
  availability: 'fully_available'|'partial'|'unknown';
  playbackMode: 'direct'|'remux'|'transcode';
  playbackState: string;
  progress: number;
  downloadSpeed: number;
  numPeers: number;
  bufferedPercent?: number;
  qualities: QualityOption[];
  sourceQuality: QualityOption | null;
  subtitles: SubtitleTrack[];
  audioTracks: Array<{index:number; language:string; codec?:string; channels?:number; title:string}>;
  subtitleStreams?: any[];
  probe?: any;
  fileState?: TorrentFile;
  startupMetrics?: any;
  trace?: any;
}

export interface TorrentSession {
  id: string;
  name: string;
  infoHash: string;
  size: number;
  progress: number;
  downloadSpeed: number;
  uploadSpeed: number;
  numPeers: number;
  peerHealth?: {
    connected: number;
    unchoked: number;
    useful: number;
    ready: number;
    pendingRequests: number;
    stalledForMs: number;
    recoveryAttempts: number;
    status: 'METADATA_LOADING'|'SEARCHING_PEERS'|'WAITING_FOR_UNCHOKE'|'PEERS_MISSING_WINDOW'|'REQUESTING'|'DOWNLOADING'|'IDLE';
  };
  downloaded: number;
  uploaded: number;
  files: TorrentFile[];
  createdAt: string;
  lastAccessed: string;
  isReady: boolean;
}

export interface CacheState {
  usedBytes: number;
  limitBytes: number;
  percentage: number;
}

export interface SubtitleTrack {
  id: string;
  name: string;
  language: string;
  fileId: string;
}

export interface LiveStatsPayload {
  sessions: TorrentSession[];
  cache: CacheState;
  timestamp: string;
}
