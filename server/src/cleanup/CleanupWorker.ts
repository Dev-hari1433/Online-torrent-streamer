import { TorrentManager } from '../torrent/TorrentManager';

export class CleanupWorker {
  private static intervalId: NodeJS.Timeout | null = null;
  
  // Default cleanup interval: 10 minutes
  private static readonly CLEANUP_INTERVAL_MS = 10 * 60 * 1000;

  /**
   * Starts the background cleanup job.
   */
  public static start(): void {
    if (this.intervalId) return;

    console.log('[CleanupWorker] Initialized background worker. Scheduling tasks every 10 minutes...');
    
    // Run an initial sweep immediately at startup
    setTimeout(() => {
      this.runSweep();
    }, 5000);

    // Schedule periodic sweeps
    this.intervalId = setInterval(() => {
      this.runSweep();
    }, this.CLEANUP_INTERVAL_MS);
  }

  /**
   * Triggers the TorrentManager cleanup sweep.
   */
  private static async runSweep(): Promise<void> {
    try {
      const manager = TorrentManager.getInstance();
      await manager.performCleanup();
    } catch (err) {
      console.error('[CleanupWorker] Error occurred during periodic sweep:', err);
    }
  }

  /**
   * Stops the background worker.
   */
  public static stop(): void {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
      console.log('[CleanupWorker] Stopped background worker.');
    }
  }
}
