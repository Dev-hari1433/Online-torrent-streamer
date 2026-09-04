import { Server as HttpServer } from 'http';
import { Server } from 'socket.io';
import { TorrentManager } from '../torrent/TorrentManager';
import { CacheManager } from '../torrent/CacheManager';
import { config } from '../config';

export class SocketServer {
  private static instance: SocketServer | null = null;
  private io: Server | null = null;
  private intervalId: NodeJS.Timeout | null = null;

  private constructor() {}

  /**
   * Singleton accessor.
   */
  public static getInstance(): SocketServer {
    if (!this.instance) {
      this.instance = new SocketServer();
    }
    return this.instance;
  }

  /**
   * Initializes the Socket.IO server.
   */
  public initialize(server: HttpServer): void {
    if (this.io) return;

    this.io = new Server(server, {
      cors: {
        origin: config.CLIENT_URL,
        methods: ['GET', 'POST'],
        credentials: true,
      },
    });

    console.log(`WebSocket server initialized, listening for client connections...`);

    this.io.on('connection', (socket) => {
      console.log(`[Socket] Client connected: ${socket.id}`);

      // Push initial stats immediately to the connecting client
      this.sendStatsToSocket(socket);

      socket.on('join-player', (torrentId: string) => {
        if (typeof torrentId === 'string' && /^[0-9a-f-]{36}$/i.test(torrentId)) {
          socket.join(`player:${torrentId}`);
          console.log(`[Socket] ${socket.id} joined player:${torrentId}`);
        }
      });
      socket.on('leave-player', (torrentId: string) => {
        socket.leave(`player:${torrentId}`);
      });

      socket.on('disconnect', () => {
        console.log(`[Socket] Client disconnected: ${socket.id}`);
      });
    });

    // Start broadcasting stats every second
    this.startBroadcastInterval();
  }

  // Compact session for global list (no files[])
  private compactSessions(sessions: any[]) {
    return sessions.map(s => ({
      id: s.id,
      name: s.name,
      infoHash: s.infoHash,
      size: s.size,
      progress: s.progress,
      downloadSpeed: s.downloadSpeed,
      uploadSpeed: s.uploadSpeed,
      numPeers: s.numPeers,
      downloaded: s.downloaded,
      uploaded: s.uploaded,
      isReady: s.isReady,
      filesCount: s.files?.length ?? 0,
    }));
  }

  /**
   * Sends stats directly to a single socket (compact).
   */
  private async sendStatsToSocket(socket: any): Promise<void> {
    try {
      const manager = TorrentManager.getInstance();
      const sessions = manager.getAllSessions();
      const cacheSize = await CacheManager.getCacheSizeCached();
      const limitBytes = config.MAX_CACHE_SIZE_GB * 1024 * 1024 * 1024;

      socket.emit('stats', {
        sessions: this.compactSessions(sessions),
        sessionsFull: sessions, // compat: full for old clients until upgraded
        cache: {
          usedBytes: cacheSize,
          limitBytes: limitBytes,
          percentage: Number(((cacheSize / limitBytes) * 100).toFixed(2)),
        },
        timestamp: new Date().toISOString(),
      });
      // Also send per-player detailed if joined rooms
      for (const room of socket.rooms) {
        if (typeof room === 'string' && room.startsWith('player:')) {
          const tid = room.slice(7);
          const sess = sessions.find((s:any)=>s.id===tid);
          if (sess) socket.emit('player-stats', { torrentId: tid, session: sess, timestamp: new Date().toISOString() });
        }
      }
    } catch (err) {
      console.error('[Socket] Error sending individual stats:', err);
    }
  }

  /**
   * Broadcasts stats to all connected clients (compact + player rooms).
   */
  private startBroadcastInterval(): void {
    if (this.intervalId) {
      clearInterval(this.intervalId);
    }

    this.intervalId = setInterval(async () => {
      if (!this.io || this.io.engine.clientsCount === 0) {
        return; // Don't compute/broadcast if no users are connected
      }

      try {
        const manager = TorrentManager.getInstance();
        const sessions = manager.getAllSessions();
        const cacheSize = await CacheManager.getCacheSizeCached();
        const limitBytes = config.MAX_CACHE_SIZE_GB * 1024 * 1024 * 1024;
        const compact = this.compactSessions(sessions);
        const payload = {
          sessions: compact,
          sessionsFull: sessions, // keep compat
          cache: {
            usedBytes: cacheSize,
            limitBytes: limitBytes,
            percentage: Number(((cacheSize / limitBytes) * 100).toFixed(2)),
          },
          timestamp: new Date().toISOString(),
        };
        this.io!.emit('stats', payload);

        // Per-player rooms: emit full session only to subscribed clients (reduces payload for others)
        for (const sess of sessions) {
          const room = `player:${sess.id}`;
          const roomSet = this.io!.sockets.adapter.rooms.get(room);
          if (roomSet && roomSet.size > 0) {
            this.io!.to(room).emit('player-stats', { torrentId: sess.id, session: sess, timestamp: payload.timestamp });
          }
        }
      } catch (err) {
        console.error('[Socket] Error broadcasting live stats:', err);
      }
    }, 1000);
  }

  /**
   * Cleans up the Socket.IO server on shutdown.
   */
  public close(): void {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    if (this.io) {
      this.io.close();
      this.io = null;
    }
  }
}
