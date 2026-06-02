export interface TorrentFile {
  id: string;
  name: string;
  size: number;
  path: string;
  mimeType: string;
  isPlayable: boolean;
  duration?: number;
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
