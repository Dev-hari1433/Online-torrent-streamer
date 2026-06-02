import fs from 'fs';
import path from 'path';
import type { Instance, Torrent, TorrentFile } from 'webtorrent';
import ffmpeg from 'fluent-ffmpeg';
import { config } from '../config';
import { TorrentFileState, TorrentSessionState } from './types';
import { CacheManager } from './CacheManager';

// Supported extension categories
const PLAYABLE_EXTENSIONS = ['.mp4', '.webm', '.mp3', '.aac', '.wav', '.flac'];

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

  constructor(id: string, input: string | Buffer, client: Instance) {
    this.id = id;
    this.createdAt = new Date();
    this.lastAccessed = new Date();
    this.client = client;
    this.input = input;
    this.downloadPath = path.join(config.CACHE_DIR, this.id);
  }

  /**
   * Initializes the torrent session and waits for metadata to load.
   */
  public initialize(): Promise<void> {
    return new Promise((resolve, reject) => {
      // Ensure the output folder exists
      if (!fs.existsSync(this.downloadPath)) {
        fs.mkdirSync(this.downloadPath, { recursive: true });
      }

      // Add torrent to WebTorrent client
      try {
        this.torrent = this.client.add(this.input, {
          path: this.downloadPath,
        });

        // Set metadata timeout (15 seconds)
        this.metadataTimeout = setTimeout(() => {
          this.cleanupTorrent();
          reject(new Error('Torrent metadata timeout - peer discovery failed or magnet link is inactive'));
        }, 15000);

        this.torrent.on('metadata', () => {
          if (this.metadataTimeout) {
            clearTimeout(this.metadataTimeout);
            this.metadataTimeout = null;
          }
          this.isReady = true;
          this.lastAccessed = new Date();
          this.buildFilesList();
          resolve();
        });

        this.torrent.on('error', (err: any) => {
          if (this.metadataTimeout) {
            clearTimeout(this.metadataTimeout);
            this.metadataTimeout = null;
          }
          this.cleanupTorrent();
          reject(err);
        });

      } catch (err) {
        reject(err);
      }
    });
  }

  /**
   * Builds the structure of files contained within this torrent.
   */
  private buildFilesList(): void {
    if (!this.torrent) return;

    this.filesList = this.torrent.files.map((file: any, idx: number) => {
      const ext = path.extname(file.name).toLowerCase();
      const isPlayable = PLAYABLE_EXTENSIONS.includes(ext);
      const isVideo = this.getMimeType(file.name).startsWith('video/');
      const isAudio = this.getMimeType(file.name).startsWith('audio/');
      const fileId = idx.toString();

      const fileState: TorrentFileState = {
        id: fileId,
        name: file.name,
        size: file.length,
        path: file.path,
        mimeType: this.getMimeType(file.name),
        isPlayable: isPlayable,
      };

      if (isVideo || isAudio) {
        this.probeDuration(file, fileId);
      }

      return fileState;
    });
  }

  /**
   * Probes duration of a media file asynchronously as it buffers.
   */
  private probeDuration(file: any, fileId: string): void {
    const absolutePath = path.join(this.downloadPath, file.path);

    const runProbe = () => {
      if (!fs.existsSync(absolutePath)) return;

      const probeCommand = ffmpeg(absolutePath);
      if (config.FFPROBE_PATH) {
        probeCommand.setFfprobePath(config.FFPROBE_PATH);
      }

      probeCommand.ffprobe((err, metadata) => {
        if (err) {
          // File might not have enough metadata pieces loaded yet. Retry later.
          return;
        }

        const duration = metadata.format.duration;
        if (duration && !isNaN(duration)) {
          const index = this.filesList.findIndex((f) => f.id === fileId);
          if (index !== -1) {
            this.filesList[index].duration = duration;
            console.log(`[TorrentSession] Found duration for ${file.name}: ${duration}s`);
          }
        }
      });
    };

    // Attempt probe at staggered intervals (1s, 4s, 10s, 30s) to catch it as data buffers
    setTimeout(runProbe, 1000);
    setTimeout(runProbe, 4000);
    setTimeout(runProbe, 10000);
    setTimeout(runProbe, 30000);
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
    this.lastAccessed = new Date(); // Update access time when queried

    if (!this.torrent || !this.isReady) {
      return {
        id: this.id,
        name: 'Loading Metadata...',
        infoHash: '',
        size: 0,
        progress: 0,
        downloadSpeed: 0,
        uploadSpeed: 0,
        numPeers: 0,
        downloaded: 0,
        uploaded: 0,
        files: [],
        createdAt: this.createdAt,
        lastAccessed: this.lastAccessed,
        isReady: false,
      };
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
      downloaded: this.torrent.downloaded,
      uploaded: this.torrent.uploaded,
      files: this.filesList,
      createdAt: this.createdAt,
      lastAccessed: this.lastAccessed,
      isReady: true,
    };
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
   * Implements sequential and prioritized piece selection around a specific play head.
   */
  public selectFileForStreaming(fileId: string, startByte: number = 0): void {
    const file = this.getWebTorrentFile(fileId);
    if (!this.torrent || !file) return;

    // Reset previous selection priorities
    this.torrent.deselect(0, this.torrent.pieces.length - 1, 0);

    // Make sure we select the file to download
    file.select();

    // Tiered priority piece selection:
    // 1. Immediate play head (next 5 pieces) -> Priority 3 (Highest)
    // 2. Lookahead buffer (next 6 to 20 pieces) -> Priority 2 (Medium-High)
    // 3. Rest of the file -> Priority 1 (Normal)
    // 4. End piece (metadata/indices) -> Priority 3 (Highest)
    
    const pieceLength = this.torrent.pieceLength;
    const fileOffset = file.path ? (file as any).offset : 0; // File offset in the torrent
    
    // Calculate the start piece index based on the seek byte offset
    const fileSeekOffset = fileOffset + startByte;
    const startPiece = Math.floor(fileSeekOffset / pieceLength);
    const endPiece = Math.floor((fileOffset + file.length - 1) / pieceLength);

    const immediateCount = 5;
    const lookaheadCount = 20;
    
    const immediateEnd = Math.min(startPiece + immediateCount - 1, endPiece);
    const lookaheadEnd = Math.min(startPiece + lookaheadCount - 1, endPiece);

    if (startPiece <= endPiece) {
      // 1. Select immediate play head
      this.torrent.select(startPiece, immediateEnd, 3);
      
      // 2. Select lookahead buffer
      if (immediateEnd < lookaheadEnd) {
        this.torrent.select(immediateEnd + 1, lookaheadEnd, 2);
      }
      
      // 3. Also prioritize the very last piece of the file to load MKV/MP4 indices immediately
      if (endPiece > lookaheadEnd) {
        this.torrent.select(endPiece, endPiece, 3);
      }

      // 4. Select the rest of the file at normal priority
      if (lookaheadEnd < endPiece) {
        const normalEnd = endPiece > lookaheadEnd ? endPiece - 1 : endPiece;
        if (lookaheadEnd + 1 <= normalEnd) {
          this.torrent.select(lookaheadEnd + 1, normalEnd, 1);
        }
      }
    }
  }

  /**
   * Internal cleaner helper
   */
  private cleanupTorrent(): void {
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
    if (this.metadataTimeout) {
      clearTimeout(this.metadataTimeout);
    }

    if (this.torrent) {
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
