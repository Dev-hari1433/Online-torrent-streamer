import fs from 'fs';
import path from 'path';
import { config } from '../config';

export class CacheManager {
  // Incremental accounting — avoids per-second full walk (P0-04)
  private static perSession: Map<string, number> = new Map();
  private static cachedTotal: number = 0;
  private static lastScanAt: number = 0;
  private static readonly CACHE_TTL_MS = 5000;
  private static initialized = false;

  /**
   * Ensures the root cache directory exists.
   */
  public static ensureCacheDir(): void {
    if (!fs.existsSync(config.CACHE_DIR)) {
      fs.mkdirSync(config.CACHE_DIR, { recursive: true });
    }
  }

  // --- Incremental helpers ---
  public static trackSession(id: string): void {
    if (!this.perSession.has(id)) {
      this.perSession.set(id, 0);
    }
  }

  public static updateSessionSize(id: string, bytes: number): void {
    const prev = this.perSession.get(id) || 0;
    this.perSession.set(id, bytes);
    this.cachedTotal += bytes - prev;
    if (this.cachedTotal < 0) this.cachedTotal = 0;
  }

  public static removeSessionTracking(id: string): void {
    const size = this.perSession.get(id) || 0;
    this.perSession.delete(id);
    this.cachedTotal -= size;
    if (this.cachedTotal < 0) this.cachedTotal = 0;
  }

  // Invalidate cache to force rescan
  public static invalidateCache(): void {
    this.lastScanAt = 0;
  }

  /**
   * Recursively calculates the size of a directory in bytes.
   */
  public static async getDirectorySize(dirPath: string): Promise<number> {
    try {
      const stats = await fs.promises.stat(dirPath);
      if (!stats.isDirectory()) {
        return stats.size;
      }

      const files = await fs.promises.readdir(dirPath);
      let totalSize = 0;

      for (const file of files) {
        const filePath = path.join(dirPath, file);
        totalSize += await this.getDirectorySize(filePath);
      }

      return totalSize;
    } catch (error) {
      // If folder doesn't exist, size is 0
      return 0;
    }
  }

  /**
   * Get total size of the cache directory (full walk - use sparingly).
   */
  public static async getCacheSize(): Promise<number> {
    this.ensureCacheDir();
    const size = await this.getDirectorySize(config.CACHE_DIR);
    // Sync incremental cache with ground truth
    this.cachedTotal = size;
    this.lastScanAt = Date.now();
    this.initialized = true;
    return size;
  }

  /**
   * Fast cached size — returns incremental value if fresh, otherwise debounced scan.
   */
  public static async getCacheSizeCached(): Promise<number> {
    const now = Date.now();
    if (this.initialized && now - this.lastScanAt < this.CACHE_TTL_MS) {
      return this.cachedTotal;
    }
    // Lightweight scan: sum per-session directories via stat only once per session
    try {
      this.ensureCacheDir();
      const entries = await fs.promises.readdir(config.CACHE_DIR);
      let total = 0;
      const nextMap = new Map<string, number>();
      for (const entry of entries) {
        const entryPath = path.join(config.CACHE_DIR, entry);
        try {
          const s = await fs.promises.stat(entryPath);
          if (s.isDirectory()) {
            // Use cached per-session if exists and not dirty, else estimate via single stat of dir? We still need recursive for accuracy but debounced.
            // For incremental mode, we reuse cachedTotal if initialized; else do one full walk then cache.
            if (this.perSession.has(entry)) {
              total += this.perSession.get(entry)!;
              nextMap.set(entry, this.perSession.get(entry)!);
            } else {
              // Unknown session (orphan or restart) — measure it once
              const sz = await this.getDirectorySize(entryPath);
              total += sz;
              nextMap.set(entry, sz);
            }
          } else {
            total += s.size;
          }
        } catch {}
      }
      // Merge known sessions not on disk (still downloading)
      for (const [id, sz] of this.perSession.entries()) {
        if (!nextMap.has(id)) {
          total += sz;
          nextMap.set(id, sz);
        }
      }
      this.cachedTotal = total;
      this.perSession = nextMap;
      this.lastScanAt = now;
      this.initialized = true;
      return total;
    } catch {
      return this.cachedTotal;
    }
  }

  /**
   * Recursively deletes a directory or file. Uses fs.rm when available for speed.
   */
  public static async deletePath(targetPath: string): Promise<void> {
    try {
      // Node 14.14+ fast path
      if ((fs.promises as any).rm) {
        await (fs.promises as any).rm(targetPath, { recursive: true, force: true });
        return;
      }
      const stats = await fs.promises.stat(targetPath);
      if (stats.isDirectory()) {
        const files = await fs.promises.readdir(targetPath);
        for (const file of files) {
          await this.deletePath(path.join(targetPath, file));
        }
        await fs.promises.rmdir(targetPath);
      } else {
        await fs.promises.unlink(targetPath);
      }
    } catch (error) {
      // Ignore if not found
    }
  }

  /**
   * Get free space of the system or calculate limit check.
   * Uses cached size to avoid full walk every call.
   */
  public static async checkCacheLimitExceeded(): Promise<boolean> {
    const currentSize = await this.getCacheSizeCached();
    const limitBytes = config.MAX_CACHE_SIZE_GB * 1024 * 1024 * 1024;
    return currentSize > limitBytes;
  }

  public static async checkCacheLimitExceededAccurate(): Promise<boolean> {
    const currentSize = await this.getCacheSize();
    const limitBytes = config.MAX_CACHE_SIZE_GB * 1024 * 1024 * 1024;
    return currentSize > limitBytes;
  }
}
