import fs from 'fs';
import path from 'path';
import { config } from '../config';

export class CacheManager {
  /**
   * Ensures the root cache directory exists.
   */
  public static ensureCacheDir(): void {
    if (!fs.existsSync(config.CACHE_DIR)) {
      fs.mkdirSync(config.CACHE_DIR, { recursive: true });
    }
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
   * Get total size of the cache directory.
   */
  public static async getCacheSize(): Promise<number> {
    this.ensureCacheDir();
    return this.getDirectorySize(config.CACHE_DIR);
  }

  /**
   * Recursively deletes a directory or file.
   */
  public static async deletePath(targetPath: string): Promise<void> {
    try {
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
   * Since our limit is configured by environment, we will check against MAX_CACHE_SIZE_GB.
   */
  public static async checkCacheLimitExceeded(): Promise<boolean> {
    const currentSize = await this.getCacheSize();
    const limitBytes = config.MAX_CACHE_SIZE_GB * 1024 * 1024 * 1024;
    return currentSize > limitBytes;
  }
}
