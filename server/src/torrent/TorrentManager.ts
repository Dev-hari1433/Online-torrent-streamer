import fs from 'fs';
import path from 'path';
import type { Instance } from 'webtorrent';
import { v4 as uuidv4 } from 'uuid';
import { config } from '../config';
import { CacheManager } from './CacheManager';
import { TorrentSession } from './TorrentSession';
import { TorrentSessionState } from './types';

export class TorrentManager {
  private static instance: TorrentManager | null = null;
  private client: Instance | null = null;
  private sessions: Map<string, TorrentSession> = new Map();

  private constructor() {
    CacheManager.ensureCacheDir();
  }

  /**
   * Singleton accessor.
   */
  public static getInstance(): TorrentManager {
    if (!this.instance) {
      this.instance = new TorrentManager();
    }
    return this.instance;
  }

  /**
   * Adds a torrent session from magnet URL or torrent file buffer.
   */
  public async addTorrent(input: string | Buffer): Promise<TorrentSessionState> {
    if (!this.client) {
      const webtorrentModule = await (eval('import("webtorrent")') as Promise<any>);
      const WebTorrent = webtorrentModule.default;
      const clientInstance = new WebTorrent();

      // Setup global error listener to prevent uncaught process crashes
      clientInstance.on('error', (err: any) => {
        console.error('Global WebTorrent client error:', err);
      });
      this.client = clientInstance;
    }

    // Generate a session ID
    const sessionId = uuidv4();
    const session = new TorrentSession(sessionId, input, this.client!);

    try {
      // Check if we already have this torrent infoHash running to avoid duplicates
      if (typeof input === 'string' && input.startsWith('magnet:')) {
        // Extract infohash from magnet if possible
        const match = input.match(/btih:([a-fA-F0-9]{40})/i);
        if (match) {
          const infoHash = match[1].toLowerCase();
          const existing = Array.from(this.sessions.values()).find(
            (s) => s.getStats().infoHash.toLowerCase() === infoHash
          );
          if (existing) {
            console.log(`Returning existing session for infoHash ${infoHash}`);
            return existing.getStats();
          }
        }
      }

      await session.initialize();
      this.sessions.set(sessionId, session);
      return session.getStats();
    } catch (err) {
      await session.destroy();
      throw err;
    }
  }

  /**
   * Retrieves a specific session by ID.
   */
  public getSession(id: string): TorrentSession | undefined {
    const session = this.sessions.get(id);
    if (session) {
      session.lastAccessed = new Date(); // Update access time on retrieval
    }
    return session;
  }

  /**
   * Removes a torrent session by ID and deletes its cache folder.
   */
  public async removeTorrent(id: string): Promise<boolean> {
    const session = this.sessions.get(id);
    if (!session) return false;

    await session.destroy();
    this.sessions.delete(id);
    console.log(`Successfully removed torrent session ${id}`);
    return true;
  }

  /**
   * Gets statistics for all active sessions.
   */
  public getAllSessions(): TorrentSessionState[] {
    return Array.from(this.sessions.values()).map((s) => s.getStats());
  }

  /**
   * Periodically triggered cleanup routine.
   * 1. Evicts sessions older than TORRENT_TTL_HOURS.
   * 2. Evicts LRU sessions if total cache size exceeds MAX_CACHE_SIZE_GB.
   * 3. Deletes orphaned cache directories.
   */
  public async performCleanup(): Promise<void> {
    console.log('[Cleanup] Starting cache and session audit...');

    // 1. Evict sessions exceeding TTL (Time To Live)
    const now = Date.now();
    const ttlMs = config.TORRENT_TTL_HOURS * 60 * 60 * 1000;
    const expiredSessions: string[] = [];

    for (const [id, session] of this.sessions.entries()) {
      const inactiveDuration = now - session.lastAccessed.getTime();
      if (inactiveDuration > ttlMs) {
        console.log(`[Cleanup] Session ${id} expired (Inactive for ${inactiveDuration / 3600000} hours)`);
        expiredSessions.push(id);
      }
    }

    for (const id of expiredSessions) {
      await this.removeTorrent(id);
    }

    // 2. LRU eviction if cache limit is exceeded
    let isExceeded = await CacheManager.checkCacheLimitExceeded();
    if (isExceeded) {
      console.log(`[Cleanup] Cache size limit of ${config.MAX_CACHE_SIZE_GB}GB exceeded. Evicting LRU sessions...`);
      
      // Sort sessions by last accessed time (oldest first)
      const sortedSessions = Array.from(this.sessions.values()).sort(
        (a, b) => a.lastAccessed.getTime() - b.lastAccessed.getTime()
      );

      for (const session of sortedSessions) {
        if (!isExceeded) break;
        console.log(`[Cleanup] Evicting oldest session: ${session.id} (${session.getStats().name})`);
        await this.removeTorrent(session.id);
        isExceeded = await CacheManager.checkCacheLimitExceeded();
      }
    }

    // 3. Clean up orphan folders in the cache directory (folders without active sessions)
    try {
      const cacheDirContents = await fs.promises.readdir(config.CACHE_DIR);
      for (const entry of cacheDirContents) {
        const entryPath = path.join(config.CACHE_DIR, entry);
        const stats = await fs.promises.stat(entryPath);
        
        if (stats.isDirectory()) {
          // If folder name (which is the session ID) is not in our sessions map, delete it
          if (!this.sessions.has(entry)) {
            console.log(`[Cleanup] Deleting orphaned cache folder: ${entryPath}`);
            await CacheManager.deletePath(entryPath);
          }
        }
      }
    } catch (err) {
      console.error('[Cleanup] Error during orphan files sweep:', err);
    }

    const currentSize = await CacheManager.getCacheSize();
    console.log(`[Cleanup] Completed. Current cache size: ${(currentSize / (1024 * 1024 * 1024)).toFixed(2)} GB`);
  }

  public async shutdown(): Promise<void> {
    console.log('Shutting down WebTorrent client and sessions...');
    const sessionIds = Array.from(this.sessions.keys());
    for (const id of sessionIds) {
      await this.removeTorrent(id);
    }
    if (!this.client) {
      return;
    }
    return new Promise((resolve) => {
      this.client!.destroy(() => {
        resolve();
      });
    });
  }
}
