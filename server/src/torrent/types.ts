export type PlaybackState = 'METADATA_LOADING'|'METADATA_READY'|'PARTIALLY_AVAILABLE'|'FULLY_AVAILABLE'|'PLAYBACK_READY'|'PLAYING'|'BUFFERING'|'SEEKING'|'ERROR';
export type Availability = 'fully_available'|'partial'|'unknown';
export type PlaybackMode = 'direct'|'remux'|'transcode';

export interface TorrentFileState {
  id: string;
  name: string;
  size: number;
  path: string;
  mimeType: string;
  isPlayable: boolean;
  duration?: number;
  // Extended media metadata (populated asynchronously via MediaInspector)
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
  // Playback orchestration
  playbackMode?: PlaybackMode;
  availability?: Availability;
  isMetadataReady?: boolean;
  probeReason?: string;
}

export interface TorrentSessionState {
  id: string;
  name: string;
  infoHash: string;
  size: number;
  progress: number;
  downloadSpeed: number;
  uploadSpeed: number;
  numPeers: number;
  bufferedPercent?: number;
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
  files: TorrentFileState[];
  createdAt: Date;
  lastAccessed: Date;
  isReady: boolean;
}

export interface SubtitleTrack {
  id: string;
  name: string;
  language: string;
  path: string;
  fileId: string;
}
