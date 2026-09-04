import Redis from 'ioredis';
import { config } from '../config';
import { TorrentSessionState } from '../torrent/types';

type MetricsHandler = (infoHash: string, payload: Record<string, unknown>) => void;

/**
 * One process-wide Redis connection for commands plus a dedicated pub/sub
 * connection. Video bytes never enter Redis; only small .torrent descriptors
 * and ephemeral telemetry are stored here.
 */
export class RedisStore {
  private static command: Redis | null = null;
  private static subscriber: Redis | null = null;
  private static connectPromise: Promise<Redis | null> | null = null;
  private static subscriptionPromise: Promise<void> | null = null;
  private static lastError: string | null = null;

  public static get enabled(): boolean {
    return Boolean(config.REDIS_URL);
  }

  private static createConnection(role: 'command' | 'subscriber'): Redis {
    const connection = new Redis(config.REDIS_URL!, {
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: 2_000,
      retryStrategy: (attempt) => Math.min(attempt * 250, 3_000),
      connectionName: `lumora-${role}`,
    });
    connection.on('error', (error) => {
      this.lastError = error.message;
      console.warn(`[REDIS_${role.toUpperCase()}_ERROR] ${error.message}`);
    });
    connection.on('ready', () => {
      this.lastError = null;
      console.log(`[REDIS_${role.toUpperCase()}_READY] multiplexed=${role === 'command'}`);
    });
    return connection;
  }

  private static async getCommand(): Promise<Redis | null> {
    if (!this.enabled) return null;
    if (this.command?.status === 'ready') return this.command;
    if (this.connectPromise) return this.connectPromise;

    this.connectPromise = (async () => {
      if (!this.command || this.command.status === 'end') {
        this.command = this.createConnection('command');
      }
      if (this.command.status === 'wait') await this.command.connect();
      return this.command.status === 'ready' ? this.command : null;
    })().catch((error) => {
      this.lastError = error instanceof Error ? error.message : String(error);
      console.warn(`[REDIS_UNAVAILABLE] ${this.lastError}`);
      return null;
    }).finally(() => {
      this.connectPromise = null;
    });

    return this.connectPromise;
  }

  public static async warmup(): Promise<void> {
    if (!this.enabled) {
      console.log('[REDIS_DISABLED] REDIS_URL is not configured; using process-local state');
      return;
    }
    const connection = await this.getCommand();
    if (connection) await connection.ping();
  }

  private static metadataKey(infoHash: string): string {
    return `${config.REDIS_KEY_PREFIX}:torrent:meta:${infoHash.toLowerCase()}`;
  }

  private static sessionKey(sessionId: string): string {
    return `${config.REDIS_KEY_PREFIX}:stream:session:${sessionId}`;
  }

  private static metricsChannel(infoHash: string): string {
    return `${config.REDIS_KEY_PREFIX}:swarm:metrics:${infoHash.toLowerCase()}`;
  }

  public static async getTorrentMetadata(infoHash: string): Promise<Buffer | null> {
    const redis = await this.getCommand();
    if (!redis) return null;
    try {
      const value = await redis.getBuffer(this.metadataKey(infoHash));
      if (!value) {
        console.log(`[REDIS_METADATA_MISS] infoHash=${infoHash}`);
        return null;
      }
      if (value.length > config.REDIS_METADATA_MAX_BYTES) {
        console.warn(`[REDIS_METADATA_REJECTED] infoHash=${infoHash} bytes=${value.length} reason=oversized`);
        return null;
      }
      console.log(`[REDIS_METADATA_HIT] infoHash=${infoHash} bytes=${value.length}`);
      return value;
    } catch (error) {
      console.warn(`[REDIS_METADATA_READ_FAILED] infoHash=${infoHash} error=${error instanceof Error ? error.message : error}`);
      return null;
    }
  }

  public static async setTorrentMetadata(infoHash: string, metadata: Buffer): Promise<boolean> {
    if (!Buffer.isBuffer(metadata) || metadata.length === 0 || metadata.length > config.REDIS_METADATA_MAX_BYTES) {
      console.warn(`[REDIS_METADATA_SKIPPED] infoHash=${infoHash} bytes=${metadata?.length || 0} max=${config.REDIS_METADATA_MAX_BYTES}`);
      return false;
    }
    const redis = await this.getCommand();
    if (!redis) return false;
    try {
      await redis.set(this.metadataKey(infoHash), metadata, 'EX', config.REDIS_METADATA_TTL_SECONDS);
      console.log(`[REDIS_METADATA_CACHED] infoHash=${infoHash} bytes=${metadata.length} ttl=${config.REDIS_METADATA_TTL_SECONDS}s`);
      return true;
    } catch (error) {
      console.warn(`[REDIS_METADATA_WRITE_FAILED] infoHash=${infoHash} error=${error instanceof Error ? error.message : error}`);
      return false;
    }
  }

  public static async deleteTorrentMetadata(infoHash: string): Promise<void> {
    const redis = await this.getCommand();
    if (!redis) return;
    try {
      await redis.del(this.metadataKey(infoHash));
    } catch (error) {
      console.warn(`[REDIS_METADATA_DELETE_FAILED] infoHash=${infoHash} error=${error instanceof Error ? error.message : error}`);
    }
  }

  public static async writeSessionBatch(sessions: TorrentSessionState[]): Promise<void> {
    const redis = await this.getCommand();
    if (!redis || sessions.length === 0) return;
    const pipeline = redis.pipeline();
    for (const session of sessions) {
      const key = this.sessionKey(session.id);
      pipeline.hset(
        key,
        'id', session.id,
        'infoHash', session.infoHash || '',
        'name', session.name,
        'progress', String(session.progress),
        'downloadSpeed', String(session.downloadSpeed),
        'uploadSpeed', String(session.uploadSpeed),
        'numPeers', String(session.numPeers),
        'bufferedPercent', String(session.bufferedPercent ?? 0),
        'updatedAt', new Date().toISOString(),
      );
      pipeline.expire(key, config.REDIS_SESSION_TTL_SECONDS);
    }
    try {
      await pipeline.exec();
    } catch (error) {
      console.warn(`[REDIS_SESSION_BATCH_FAILED] count=${sessions.length} error=${error instanceof Error ? error.message : error}`);
    }
  }

  public static async deleteSession(sessionId: string): Promise<void> {
    const redis = await this.getCommand();
    if (!redis) return;
    try {
      await redis.del(this.sessionKey(sessionId));
    } catch (error) {
      console.warn(`[REDIS_SESSION_DELETE_FAILED] session=${sessionId} error=${error instanceof Error ? error.message : error}`);
    }
  }

  public static async publishMetrics(infoHash: string, payload: Record<string, unknown>): Promise<void> {
    const redis = await this.getCommand();
    if (!redis || !infoHash) return;
    try {
      await redis.publish(this.metricsChannel(infoHash), JSON.stringify(payload));
    } catch (error) {
      console.warn(`[REDIS_METRICS_PUBLISH_FAILED] infoHash=${infoHash} error=${error instanceof Error ? error.message : error}`);
    }
  }

  public static async subscribeMetrics(handler: MetricsHandler): Promise<void> {
    if (!this.enabled || this.subscriptionPromise) return this.subscriptionPromise || Promise.resolve();
    this.subscriptionPromise = (async () => {
      this.subscriber = this.createConnection('subscriber');
      await this.subscriber.connect();
      this.subscriber.on('pmessage', (_pattern, channel, raw) => {
        const prefix = `${config.REDIS_KEY_PREFIX}:swarm:metrics:`;
        if (!channel.startsWith(prefix)) return;
        try {
          handler(channel.slice(prefix.length), JSON.parse(raw) as Record<string, unknown>);
        } catch (error) {
          console.warn(`[REDIS_METRICS_MESSAGE_INVALID] ${error instanceof Error ? error.message : error}`);
        }
      });
      await this.subscriber.psubscribe(`${config.REDIS_KEY_PREFIX}:swarm:metrics:*`);
    })().catch((error) => {
      console.warn(`[REDIS_METRICS_SUBSCRIBE_FAILED] ${error instanceof Error ? error.message : error}`);
      this.subscriptionPromise = null;
    });
    return this.subscriptionPromise;
  }

  public static health(): { enabled: boolean; connected: boolean; lastError: string | null } {
    return { enabled: this.enabled, connected: this.command?.status === 'ready', lastError: this.lastError };
  }

  public static async close(): Promise<void> {
    const connections = [this.subscriber, this.command].filter((value): value is Redis => Boolean(value));
    this.subscriber = null;
    this.command = null;
    this.connectPromise = null;
    this.subscriptionPromise = null;
    await Promise.allSettled(connections.map(async (connection) => {
      if (connection.status === 'ready') await connection.quit();
      else connection.disconnect();
    }));
  }
}
