import { randomUUID } from 'crypto';
import { IncomingMessage, Server as HttpServer } from 'http';
import WebSocket, { RawData, WebSocketServer } from 'ws';
import { CacheManager } from '../torrent/CacheManager';
import { TorrentManager } from '../torrent/TorrentManager';
import { RedisStore } from '../infra/RedisStore';
import { config } from '../config';

type LiveSocket = WebSocket & { isAlive?: boolean };
interface ClientMessage { type?: 'subscribe' | 'unsubscribe'; torrentId?: string; infoHash?: string }

/** Native WebSocket telemetry with infoHash rooms and Redis fan-out. */
export class SocketServer {
  private static instance: SocketServer | null = null;
  private readonly instanceId = randomUUID();
  private wss: WebSocketServer | null = null;
  private broadcastTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private broadcasting = false;
  private dashboardClients = new Set<LiveSocket>();
  private rooms = new Map<string, Set<LiveSocket>>();
  private subscriptions = new WeakMap<LiveSocket, Set<string>>();

  private constructor() {}

  public static getInstance(): SocketServer {
    if (!this.instance) this.instance = new SocketServer();
    return this.instance;
  }

  public initialize(server: HttpServer): void {
    if (this.wss) return;
    this.wss = new WebSocketServer({
      server,
      path: config.WS_PATH,
      perMessageDeflate: false,
      maxPayload: 16 * 1024,
    });
    this.wss.on('connection', (socket: LiveSocket, request: IncomingMessage) => {
      socket.isAlive = true;
      this.dashboardClients.add(socket);
      this.subscriptions.set(socket, new Set());
      socket.on('pong', () => { socket.isAlive = true; });
      socket.on('message', (raw) => this.handleMessage(socket, raw));
      socket.on('close', () => this.removeClient(socket));
      socket.on('error', (error) => console.warn(`[WS_CLIENT_ERROR] ${error.message}`));

      const query = new URL(request.url || config.WS_PATH, 'http://localhost').searchParams;
      const initialHash = query.get('infoHash');
      const initialTorrentId = query.get('torrentId');
      if (initialHash || initialTorrentId) this.subscribe(socket, initialHash || undefined, initialTorrentId || undefined);
      void this.sendDashboard(socket);
      console.log(`[WS_CONNECTED] clients=${this.wss?.clients.size || 0}`);
    });
    this.wss.on('error', (error) => console.error(`[WS_SERVER_ERROR] ${error.message}`));
    this.startTimers();
    void RedisStore.subscribeMetrics((infoHash, payload) => {
      if (payload.origin === this.instanceId) return;
      this.sendRoom(infoHash, payload);
    });
    console.log(`[WS_READY] path=${config.WS_PATH} interval=${config.WS_BROADCAST_INTERVAL_MS}ms rooms=infoHash`);
  }

  private handleMessage(socket: LiveSocket, raw: RawData): void {
    let message: ClientMessage;
    try {
      message = JSON.parse(raw.toString()) as ClientMessage;
    } catch {
      this.send(socket, { type: 'error', code: 'INVALID_MESSAGE', message: 'Expected a JSON message.' });
      return;
    }
    if (message.type === 'subscribe') this.subscribe(socket, message.infoHash, message.torrentId);
    else if (message.type === 'unsubscribe') this.unsubscribe(socket, message.infoHash, message.torrentId);
  }

  private resolveInfoHash(infoHash?: string, torrentId?: string): string | null {
    if (infoHash && /^[a-f0-9]{40}$/i.test(infoHash)) return infoHash.toLowerCase();
    if (torrentId && /^[0-9a-f-]{36}$/i.test(torrentId)) {
      return TorrentManager.getInstance().getSession(torrentId)?.getStats().infoHash?.toLowerCase() || null;
    }
    return null;
  }

  private subscribe(socket: LiveSocket, infoHash?: string, torrentId?: string): void {
    const resolved = this.resolveInfoHash(infoHash, torrentId);
    if (!resolved) {
      this.send(socket, { type: 'error', code: 'UNKNOWN_STREAM', message: 'The stream room is not available yet.' });
      return;
    }
    let room = this.rooms.get(resolved);
    if (!room) {
      room = new Set();
      this.rooms.set(resolved, room);
    }
    room.add(socket);
    this.subscriptions.get(socket)?.add(resolved);
    this.send(socket, { type: 'subscribed', infoHash: resolved, torrentId });
  }

  private unsubscribe(socket: LiveSocket, infoHash?: string, torrentId?: string): void {
    const resolved = this.resolveInfoHash(infoHash, torrentId);
    if (!resolved) return;
    const room = this.rooms.get(resolved);
    room?.delete(socket);
    if (room?.size === 0) this.rooms.delete(resolved);
    this.subscriptions.get(socket)?.delete(resolved);
  }

  private removeClient(socket: LiveSocket): void {
    this.dashboardClients.delete(socket);
    for (const infoHash of this.subscriptions.get(socket) || []) {
      const room = this.rooms.get(infoHash);
      room?.delete(socket);
      if (room?.size === 0) this.rooms.delete(infoHash);
    }
    this.subscriptions.delete(socket);
  }

  private compactSessions(sessions: any[]): any[] {
    return sessions.map((session) => ({
      id: session.id,
      name: session.name,
      infoHash: session.infoHash,
      size: session.size,
      progress: session.progress,
      downloadSpeed: session.downloadSpeed,
      uploadSpeed: session.uploadSpeed,
      numPeers: session.numPeers,
      bufferedPercent: session.bufferedPercent || 0,
      peerHealth: session.peerHealth,
      downloaded: session.downloaded,
      uploaded: session.uploaded,
      isReady: session.isReady,
      filesCount: session.files?.length || 0,
    }));
  }

  private async dashboardPayload(sessions = TorrentManager.getInstance().getAllSessions()): Promise<Record<string, unknown>> {
    const cacheSize = await CacheManager.getCacheSizeCached();
    const limitBytes = config.MAX_CACHE_SIZE_GB * 1024 * 1024 * 1024;
    return {
      type: 'stats',
      sessions: this.compactSessions(sessions),
      cache: {
        usedBytes: cacheSize,
        limitBytes,
        percentage: limitBytes > 0 ? Number(((cacheSize / limitBytes) * 100).toFixed(2)) : 0,
      },
      timestamp: new Date().toISOString(),
    };
  }

  private async sendDashboard(socket: LiveSocket): Promise<void> {
    try {
      this.send(socket, await this.dashboardPayload());
    } catch (error) {
      console.warn(`[WS_INITIAL_STATS_FAILED] ${error instanceof Error ? error.message : error}`);
    }
  }

  private send(socket: LiveSocket, payload: unknown): void {
    if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 1024 * 1024) return;
    socket.send(JSON.stringify(payload));
  }

  private sendRoom(infoHash: string, payload: unknown): void {
    for (const socket of this.rooms.get(infoHash.toLowerCase()) || []) this.send(socket, payload);
  }

  private startTimers(): void {
    this.broadcastTimer = setInterval(() => void this.broadcast(), config.WS_BROADCAST_INTERVAL_MS);
    this.broadcastTimer.unref?.();
    this.heartbeatTimer = setInterval(() => {
      for (const socket of this.wss?.clients || []) {
        const liveSocket = socket as LiveSocket;
        if (liveSocket.isAlive === false) {
          liveSocket.terminate();
          continue;
        }
        liveSocket.isAlive = false;
        liveSocket.ping();
      }
    }, 30_000);
    this.heartbeatTimer.unref?.();
  }

  private async broadcast(): Promise<void> {
    if (this.broadcasting) return;
    // Building stats walks every piece and peer; skip it when nobody listens.
    if (this.dashboardClients.size === 0 && !config.REDIS_URL) return;
    this.broadcasting = true;
    try {
      const sessions = TorrentManager.getInstance().getAllSessions();
      await RedisStore.writeSessionBatch(sessions);
      if (this.dashboardClients.size > 0) {
        const payload = await this.dashboardPayload(sessions);
        for (const socket of this.dashboardClients) this.send(socket, payload);
      }

      const timestamp = new Date().toISOString();
      await Promise.allSettled(sessions.filter((session) => session.infoHash).map(async (session) => {
        const payload = {
          type: 'player-stats',
          origin: this.instanceId,
          infoHash: session.infoHash.toLowerCase(),
          torrentId: session.id,
          session,
          timestamp,
        };
        this.sendRoom(session.infoHash, payload);
        await RedisStore.publishMetrics(session.infoHash, payload);
      }));
    } catch (error) {
      console.warn(`[WS_BROADCAST_FAILED] ${error instanceof Error ? error.message : error}`);
    } finally {
      this.broadcasting = false;
    }
  }

  public close(): void {
    if (this.broadcastTimer) clearInterval(this.broadcastTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.broadcastTimer = null;
    this.heartbeatTimer = null;
    for (const client of this.wss?.clients || []) client.close(1001, 'Server shutting down');
    this.wss?.close();
    this.wss = null;
    this.dashboardClients.clear();
    this.rooms.clear();
  }
}
