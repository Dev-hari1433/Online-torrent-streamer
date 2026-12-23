import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import type { Instance } from 'webtorrent';
import { config } from '../config';
import { CacheManager } from './CacheManager';
import { TorrentSession } from './TorrentSession';
import { TorrentSessionState } from './types';
import { parseMagnet } from './MagnetHelper';
import { DhtRoutingCache } from './DhtRoutingCache';
import { RedisStore } from '../infra/RedisStore';
import { HlsManager } from '../streaming/HlsJob';
import { SupabaseRepository } from '../infra/SupabaseRepository';

export class TorrentManager {
  private static instance: TorrentManager | null = null;
  private client: Instance | null = null;
  private clientInitPromise: Promise<Instance> | null = null;
  private sessions: Map<string, TorrentSession> = new Map();
  private activeStreamingSessions = new Set<string>();
  private activePeerWires = new Set<any>();
  private dhtStartedAt = 0;
  private dhtReadyAt = 0;
  private dhtRecoveryTimer: NodeJS.Timeout | null = null;
  private dhtRoutingCache = new DhtRoutingCache(path.join(config.CACHE_DIR, '.dht-nodes.json'));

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
   * Starts the process-wide WebTorrent/DHT runtime before the first user
   * request. All torrents reuse this one routing table and connection pool.
   */
  public async warmup(): Promise<void> {
    await Promise.all([this.ensureClient(), RedisStore.warmup()]);
  }

  private async ensureClient(): Promise<Instance> {
    if (this.client) return this.client;
    if (this.clientInitPromise) return this.clientInitPromise;

    this.clientInitPromise = (async () => {
      const webtorrentModule = await (eval('import("webtorrent")') as Promise<any>);
      const WebTorrent = webtorrentModule.default;
      const dhtDisabled = process.env.DISABLE_DHT === '1';
      // Keep multiple independently operated bootstrap routers. On some ISP/DNS
      // paths the historical WebTorrent defaults resolve but never answer UDP,
      // leaving the routing table empty and every magnet stuck at 0 peers.
      // dht.libtorrent.org is first because it is also used by current
      // libtorrent/Transmission clients and is reachable on a non-6881 port.
      const defaultDhtBootstrap = [
        'dht.libtorrent.org:25401',
        'router.bt.ouinet.work:6881',
        'router.bitcomet.com:6881',
        'dht.aelitis.com:6881',
        'dht.transmissionbt.com:6881',
        'router.bittorrent.com:6881',
        'router.utorrent.com:6881',
      ];
      const configuredDhtBootstrap = (process.env.DHT_BOOTSTRAP_NODES || '')
        .split(',')
        .map((node) => node.trim())
        .filter(Boolean);
      const dhtBootstrap = configuredDhtBootstrap.length > 0
        ? configuredDhtBootstrap
        : defaultDhtBootstrap;

      const clientOpts: any = {
        dht: dhtDisabled ? false : {
          // Explicit bootstrap keeps this behavior stable across dependency
          // upgrades and warms one shared routing table for every session.
          bootstrap: dhtBootstrap,
        },
        tracker: { wrtc: false },
        // This is the Node WebTorrent client. It owns native TCP/UDP sockets;
        // the browser only ever receives HTTP byte ranges from Express.
        torrentPort: config.TORRENT_PORT,
        dhtPort: config.DHT_PORT,
        utp: config.TORRENT_UTP,
        maxConns: config.TORRENT_MAX_CONNECTIONS,
        utPex: config.TORRENT_PEX,
        natUpnp: config.TORRENT_UPNP,
        natPmp: config.TORRENT_NATPMP,
        secure: config.TORRENT_PROTOCOL_ENCRYPTION,
        lsd: false,
      };
      this.dhtStartedAt = Date.now();
      const clientInstance = new WebTorrent(clientOpts) as Instance;
      this.client = clientInstance;
      (clientInstance as any).throttleUpload(this.uploadLimit());
      console.log(`[CLIENT_INIT] runtime=node nativeTcpUdp=true persistent=true dht=${!dhtDisabled} tracker=true pex=${config.TORRENT_PEX} protocolEncryption=${config.TORRENT_PROTOCOL_ENCRYPTION} upnp=${config.TORRENT_UPNP} natPmp=${config.TORRENT_NATPMP} requestedTcpPort=${config.TORRENT_PORT || 'dynamic'} requestedDhtPort=${config.DHT_PORT || 'dynamic'} perTorrentMaxConns=${config.TORRENT_MAX_CONNECTIONS} globalMaxConns=${config.TORRENT_GLOBAL_MAX_CONNECTIONS} blockSize=16384 pipeline=${config.TORRENT_PIPELINE_MIN_REQUESTS}-${config.TORRENT_PIPELINE_MAX_REQUESTS} lsd=false`);
      console.log(`[DISCOVERY_STAGE] T_dht_init=0ms bootstrap=${dhtDisabled ? 0 : clientOpts.dht.bootstrap.length} nodes=${dhtDisabled ? 'disabled' : dhtBootstrap.join(',')}`);

      (clientInstance as any).on('listening', () => {
        let dhtUdpPort: number | string = 'disabled';
        try {
          dhtUdpPort = (clientInstance as any).dht?.address?.()?.port ?? 'pending';
        } catch {
          dhtUdpPort = 'unknown';
        }
        console.log(`[TORRENT_LISTENING] runtime=node tcpPort=${(clientInstance as any).torrentPort || 'unknown'} dhtUdpPort=${dhtUdpPort} pex=${config.TORRENT_PEX} upnp=${config.TORRENT_UPNP} natPmp=${config.TORRENT_NATPMP}`);
      });

      try {
        const dht: any = (clientInstance as any).dht;
        if (dht) {
          console.log(`[DHT_CACHE_RESTORE] candidates=${this.dhtRoutingCache.restore(dht)}`);
          dht.on('ready', () => {
            this.dhtReadyAt = Date.now();
            let address = 'unknown';
            let routingNodes: number | string = 'unknown';
            try {
              const bound = dht.address?.();
              address = bound ? `${bound.address || '0.0.0.0'}:${bound.port}` : 'pending';
              routingNodes = typeof dht.nodes?.toArray === 'function'
                ? dht.nodes.toArray().length
                : typeof dht.toArray === 'function'
                  ? dht.toArray().length
                  : 'unknown';
            } catch {}
            console.log(`[DHT_READY] persistent=true elapsedMs=${this.dhtReadyAt - this.dhtStartedAt} udp=${address} routingNodes=${routingNodes}`);
          });
          dht.on('error', (error: any) => console.warn(`[DHT_ERROR] ${error?.message || error}`));
          // The library emits ready even with an empty routing table and its
          // default isolated-node retry can take 15 minutes. Recover promptly
          // using the public lookup API, without replacing the shared client.
          let lookupPending = false;
          let wasEmpty = true;
          let lastSavedAt = 0;
          this.dhtRecoveryTimer = setInterval(() => {
            if (dht.destroyed) return;
            const count = dht.nodes?.count?.() || 0;
            if (count > 0) {
              if (Date.now() - lastSavedAt >= 60000) {
                this.dhtRoutingCache.save(dht);
                lastSavedAt = Date.now();
              }
              if (wasEmpty) {
                console.log(`[DHT_ROUTING_READY] nodes=${count}`);
                for (const session of this.sessions.values()) {
                  if (!session.getStats().numPeers) session.retryDiscovery();
                }
              }
              wasEmpty = false;
              return;
            }
            wasEmpty = true;
            if (lookupPending) return;
            lookupPending = true;
            console.warn('[DHT_REBOOTSTRAP] routingNodes=0 retrying bootstrap lookup');
            try {
              dht.lookup(dht.nodeId, (error: any) => {
                lookupPending = false;
                if (error) console.warn(`[DHT_LOOKUP_FAILED] ${error.message}`);
              });
            } catch (error: any) {
              lookupPending = false;
              console.warn(`[DHT_LOOKUP_FAILED] ${error.message}`);
            }
          }, 15000);
          this.dhtRecoveryTimer.unref();
        } else {
          console.log('[DHT_DISABLED] DHT not available in this runtime');
        }
      } catch {}

      clientInstance.on('error', (error: any) => {
        console.error('[Global WebTorrent client error]', error?.message || error);
      });
      (clientInstance as any).on('warning', (error: any) => console.warn('[Global WebTorrent warning]', error?.message || error));
      return clientInstance;
    })();

    try {
      return await this.clientInitPromise;
    } catch (error) {
      this.client = null;
      throw error;
    } finally {
      this.clientInitPromise = null;
    }
  }

  public getDiscoveryRuntime() {
    const client: any = this.client;
    const routingNodes = client?.dht?.nodes?.count?.() ?? client?.dht?.nodes?.toArray?.().length ?? 0;
    return {
      persistent: true,
      dhtStartedAt: this.dhtStartedAt,
      dhtReadyAt: this.dhtReadyAt,
      dhtReady: routingNodes > 0,
      routingNodes,
      tcpPort: client?.torrentPort || 0,
      utpEnabled: !!client?.utp,
    };
  }

  private setStreamingActive(sessionId: string, active: boolean): void {
    const wasActive = this.activeStreamingSessions.has(sessionId);
    if (wasActive === active) return;
    if (active) this.activeStreamingSessions.add(sessionId);
    else this.activeStreamingSessions.delete(sessionId);
    const limitBytesPerSecond = this.uploadLimit();
    const client: any = this.client;
    if (client?.throttleUpload) client.throttleUpload(limitBytesPerSecond);
    console.log(`[UPLOAD_THROTTLE] activeStreams=${this.activeStreamingSessions.size} limit=${limitBytesPerSecond < 0 ? 'unlimited' : `${limitBytesPerSecond / 1024}KB/s`}`);
  }

  private uploadLimit(): number {
    const kilobytes = this.activeStreamingSessions.size > 0 ? config.STREAMING_UPLOAD_LIMIT_KBPS : config.IDLE_UPLOAD_LIMIT_KBPS;
    return kilobytes < 0 ? -1 : Math.floor(kilobytes * 1024);
  }

  /** Enforce a process-wide connection budget across WebTorrent swarms. */
  private registerPeerWire(sessionId: string, wire: any): boolean {
    for (const activeWire of [...this.activePeerWires]) {
      if (!activeWire || activeWire.destroyed) this.activePeerWires.delete(activeWire);
    }
    if (this.activePeerWires.has(wire)) return true;
    if (this.activePeerWires.size >= config.TORRENT_GLOBAL_MAX_CONNECTIONS) {
      console.warn(`[GLOBAL_PEER_LIMIT] rejected=true session=${sessionId} active=${this.activePeerWires.size} limit=${config.TORRENT_GLOBAL_MAX_CONNECTIONS}`);
      try { wire.destroy?.(); } catch {}
      return false;
    }

    this.activePeerWires.add(wire);
    let removed = false;
    const remove = () => {
      if (removed) return;
      removed = true;
      this.activePeerWires.delete(wire);
    };
    wire.once?.('close', remove);
    wire.once?.('end', remove);
    wire.once?.('error', remove);
    console.log(`[GLOBAL_PEER_POOL] session=${sessionId} active=${this.activePeerWires.size}/${config.TORRENT_GLOBAL_MAX_CONNECTIONS}`);
    return true;
  }

  /**
   * Adds a torrent session from magnet URL or torrent file buffer.
   */
  public async addTorrent(input: string | Buffer, options: { deselect?: boolean } = { deselect: true }): Promise<TorrentSessionState> {
    const client = await this.ensureClient();

    // WebTorrent refuses a second copy of a torrent, so uploading the same
    // .torrent again must reopen the running session.
    if (Buffer.isBuffer(input)) {
      const parsed = await this.parseTorrentFile(input);
      const running = Array.from(this.sessions.values()).find((s) => s.getStats().infoHash?.toLowerCase() === parsed.infoHash);
      if (running?.isReady) return running.getStats();
      if (running) await this.removeTorrent(running.id); // the file has the metadata the magnet lacks
    }

    // Generate a session ID
    const sessionId = randomUUID();
    const sessionOpts = {
      deselect: true,
      ...options,
      onStreamingStateChange: (active: boolean) => this.setStreamingActive(sessionId, active),
      onPeerWire: (wire: any) => this.registerPeerWire(sessionId, wire),
      onMetadataResolved: async (infoHash: string, metadata: Buffer, state: TorrentSessionState) => {
        await Promise.allSettled([
          RedisStore.setTorrentMetadata(infoHash, metadata),
          SupabaseRepository.upsertTorrentCatalog(state),
        ]);
      },
    };
    let session = new TorrentSession(sessionId, input, client, sessionOpts);

    try {
      const isMagnetInput = typeof input === 'string' && input.trim().toLowerCase().startsWith('magnet:');
      // Check if we already have this torrent infoHash running to avoid duplicates (hex + base32)
      if (isMagnetInput) {
        const parsed = parseMagnet(input as string);
        if (parsed.isValid) {
          const infoHash = parsed.infoHash.toLowerCase();
          const existing = Array.from(this.sessions.values()).find(
            (s) => {
              const ih = s.getStats().infoHash?.toLowerCase() || (s as any).discoveryState?.infoHash?.toLowerCase() || '';
              return ih === infoHash;
            }
          );
          if (existing) {
            console.log(`[DEDUP] Returning existing session for infoHash ${infoHash}`);
            return existing.getStats();
          }
          const cachedMetadata = await RedisStore.getTorrentMetadata(infoHash);
          if (cachedMetadata) {
            console.log(`[METADATA_FAST_PATH] infoHash=${infoHash} source=redis`);
            session = new TorrentSession(sessionId, cachedMetadata, client, sessionOpts);
            try {
              await session.initialize();
              this.sessions.set(sessionId, session);
              CacheManager.trackSession(sessionId);
              return session.getStats();
            } catch (error) {
              console.warn(`[METADATA_FAST_PATH_INVALID] infoHash=${infoHash} action=evict-and-discover error=${error instanceof Error ? error.message : error}`);
              try { await session.destroy(); } catch {}
              await RedisStore.deleteTorrentMetadata(infoHash);
              session = new TorrentSession(sessionId, input, client, sessionOpts);
            }
          }
        } else {
          console.log(`[MAGNET_VALIDATION] will be handled by TorrentSession: ${parsed.errorMessage}`);
        }
      }

      // P0: Separate flows — .torrent has metadata, magnet needs discovery
      const isMagnetForInit = isMagnetInput;
      if (isMagnetForInit) {
        // Magnet: return quickly with pending state, discovery continues in background
        // Validate again (already checked, but ensure)
        const parsedCheck = parseMagnet(input as string);
        if (!parsedCheck.isValid) {
          const err: any = new Error(parsedCheck.errorMessage || 'Invalid magnet');
          err.code = parsedCheck.errorCode || 'INVALID_MAGNET';
          err.status = 400;
          throw err;
        }
        this.sessions.set(sessionId, session);
        CacheManager.trackSession(sessionId);
        // Background initialize — don't block HTTP response
        session.initialize().then(() => {
          console.log(`[MAGNET_BG_SUCCESS] id=${sessionId} infoHash=${parsedCheck.infoHash}`);
        }).catch(async (err: any) => {
          console.error(`[MAGNET_BG_FAILED] id=${sessionId} code=${err?.code} msg=${err?.message}`);
          // Keep session for diagnostics for 30s, then clean up if still not ready
          const code = err?.code;
          if (['INVALID_MAGNET'].includes(code)) {
            await session.destroy();
            this.sessions.delete(sessionId);
            CacheManager.removeSessionTracking(sessionId);
          } else {
            // For discovery timeouts, keep session for retry/diagnostics; don't auto-delete immediately
            // Mark discoveryState for client to show retry
            try { (session as any).discoveryState.lastError = err?.message; } catch {}
          }
        });
        // Return pending state immediately (client will poll discovery)
        console.log(`[MAGNET_ACCEPTED_FAST] id=${sessionId} infoHash=${parsedCheck.infoHash} returning pending`);
        return {
          id: sessionId,
          name: `Resolving magnet ${parsedCheck.infoHash.slice(0,8)}...`,
          infoHash: parsedCheck.infoHash,
          size: 0,
          progress: 0,
          downloadSpeed: 0,
          uploadSpeed: 0,
          numPeers: 0,
          downloaded: 0,
          uploaded: 0,
          files: [],
          createdAt: new Date(),
          lastAccessed: new Date(),
          isReady: false,
        } as TorrentSessionState;
      } else {
        // .torrent buffer: metadata immediate, await
        await session.initialize();
        this.sessions.set(sessionId, session);
        CacheManager.trackSession(sessionId);
        return session.getStats();
      }
    } catch (err) {
      try { await session.destroy(); } catch {}
      throw err;
    }
  }

  private async parseTorrentFile(input: Buffer): Promise<{ infoHash: string }> {
    const { default: parseTorrent } = await (eval('import("parse-torrent")') as Promise<any>);
    try {
      return await parseTorrent(input);
    } catch {
      throw Object.assign(new Error('This is not a valid .torrent file'), { status: 400, code: 'INVALID_TORRENT' });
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

  public getSessionDiscovery(id: string): any {
    const s = this.sessions.get(id) as any;
    if(!s) return null;
    return s.discoveryState || null;
  }

  /**
   * Retry discovery without full restart where possible — preserves input, re-announces.
   */
  public async retryDiscovery(id: string): Promise<{ok:boolean, infoHash?:string, stage?:string, tracker?:boolean, dht?:boolean}> {
    const session = this.sessions.get(id);
    if(!session) return {ok:false};
    console.log(`[RETRY_DISCOVERY_REQUESTED] id=${id} infoHash=${session.discoveryState.infoHash}`);
    const result = session.retryDiscovery();
    return { ...result, infoHash: session.discoveryState.infoHash };
  }

  /**
   * Removes a torrent session by ID and deletes its cache folder.
   */
  public async removeTorrent(id: string): Promise<boolean> {
    const session = this.sessions.get(id);
    if (!session) return false;

    await HlsManager.removeForTorrent(id);
    await session.destroy();
    this.sessions.delete(id);
    CacheManager.removeSessionTracking(id);
    await RedisStore.deleteSession(id);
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
        if (this.activeStreamingSessions.has(session.id)) continue; // never cut off a viewer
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

    const currentSize = await CacheManager.getCacheSizeCached();
    console.log(`[Cleanup] Completed. Current cache size: ${(currentSize / (1024 * 1024 * 1024)).toFixed(2)} GB`);
  }

  public async shutdown(): Promise<void> {
    this.dhtRoutingCache.save((this.client as any)?.dht);
    if (this.dhtRecoveryTimer) clearInterval(this.dhtRecoveryTimer);
    this.dhtRecoveryTimer = null;
    console.log('Shutting down WebTorrent client and sessions...');
    const sessionIds = Array.from(this.sessions.keys());
    for (const id of sessionIds) {
      await this.removeTorrent(id);
    }
    this.activeStreamingSessions.clear();
    this.activePeerWires.clear();
    if (!this.client) {
      await RedisStore.close();
      return;
    }
    return new Promise((resolve) => {
      this.client!.destroy(() => {
        this.client = null;
        RedisStore.close().finally(resolve);
      });
    });
  }
}
