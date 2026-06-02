export interface TorrentFileState {
  id: string;
  name: string;
  size: number;
  path: string;
  mimeType: string;
  isPlayable: boolean;
  duration?: number;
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
