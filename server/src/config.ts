import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { z } from 'zod';

// Load .env file
dotenv.config();

let defaultFfmpegPath = 'ffmpeg';
let defaultFfprobePath = 'ffprobe';

try {
  const ffmpegStatic = require('ffmpeg-static');
  // The package reports a path even when its install script never downloaded
  // the binary (`npm ci --ignore-scripts`), so check before trusting it.
  if (ffmpegStatic && fs.existsSync(ffmpegStatic)) {
    defaultFfmpegPath = ffmpegStatic;
  }
} catch (e) {
  // Ignore and fallback
}

try {
  const ffprobeStatic = require('ffprobe-static');
  if (ffprobeStatic?.path && fs.existsSync(ffprobeStatic.path)) {
    defaultFfprobePath = ffprobeStatic.path;
  }
} catch (e) {
  // Ignore and fallback
}

const configSchema = z.object({
  PORT: z.coerce.number().default(5000),
  CLIENT_URL: z.string().default('http://localhost:5173'),
  WS_PATH: z.string().default('/ws'),
  WS_BROADCAST_INTERVAL_MS: z.coerce.number().int().min(250).max(5000).default(500),
  REDIS_URL: z.string().url().optional(),
  REDIS_KEY_PREFIX: z.string().regex(/^[a-z0-9:_-]+$/i).default('lumora'),
  REDIS_METADATA_TTL_SECONDS: z.coerce.number().int().positive().default(7 * 24 * 60 * 60),
  REDIS_SESSION_TTL_SECONDS: z.coerce.number().int().min(30).default(120),
  REDIS_METADATA_MAX_BYTES: z.coerce.number().int().min(1024).default(2 * 1024 * 1024),
  SUPABASE_URL: z.string().url().optional(),
  SUPABASE_SECRET_KEY: z.string().min(1).optional(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1).optional(),
  MAX_CACHE_SIZE_GB: z.coerce.number().positive().default(20),
  TORRENT_TTL_HOURS: z.coerce.number().default(12),
  MAX_TORRENT_SIZE_MB: z.coerce.number().default(50),
  CACHE_DIR: z.string().default('./cache'),
  FFMPEG_PATH: z.string().default(defaultFfmpegPath),
  FFPROBE_PATH: z.string().default(defaultFfprobePath),
  TORRENT_TRACKERS: z.string().optional(),
  // 0 asks the OS for an available port. Operators that have forwarded a
  // fixed router port can set both values explicitly (for example 6881).
  TORRENT_PORT: z.coerce.number().int().min(0).max(65535).default(0),
  DHT_PORT: z.coerce.number().int().min(0).max(65535).default(0),
  // WebTorrent retries uTP several times before TCP, delaying TCP-only seeders
  // beyond the metadata deadline. Default to TCP for prompt handshakes; UDP
  // trackers and DHT remain enabled independently. uTP can be opted into.
  TORRENT_UTP: z.enum(['0', '1', 'false', 'true']).default('false').transform((value) => value === '1' || value === 'true'),
  // WebTorrent applies maxConns to each torrent. A separate manager-level
  // budget prevents multiple active torrents from exceeding the host limit.
  TORRENT_MAX_CONNECTIONS: z.coerce.number().int().min(10).max(200).default(80),
  TORRENT_GLOBAL_MAX_CONNECTIONS: z.coerce.number().int().min(10).default(200),
  // Blocks queued per peer before its speed is known. Keep it low: 32 blocks on
  // a 100 KB/s peer is a 5 s queue that every newly wanted piece waits behind.
  TORRENT_PIPELINE_MIN_REQUESTS: z.coerce.number().int().min(2).max(64).default(4),
  TORRENT_PIPELINE_MAX_REQUESTS: z.coerce.number().int().min(32).max(128).default(64),
  TORRENT_PEX: z.enum(['0', '1', 'false', 'true']).default('true').transform((value) => value === '1' || value === 'true'),
  TORRENT_UPNP: z.enum(['0', '1', 'false', 'true']).default('true').transform((value) => value === '1' || value === 'true'),
  TORRENT_NATPMP: z.enum(['0', '1', 'false', 'true']).default('true').transform((value) => value === '1' || value === 'true'),
  // Prefer MSE for the first outbound attempt, with WebTorrent's normal
  // plaintext retry retained for peers that do not support encryption.
  TORRENT_PROTOCOL_ENCRYPTION: z.enum(['0', '1', 'false', 'true']).default('true').transform((value) => value === '1' || value === 'true'),
  METADATA_TIMEOUT_MS: z.coerce.number().positive().default(45000),
  // A handshaked peer is not necessarily a usable peer. Re-announce while all
  // connected peers are choked or lack the selected playback pieces, then
  // rotate those stale wires so newly discovered seeders can take their place.
  SWARM_STALL_REANNOUNCE_MS: z.coerce.number().int().min(5000).default(15000),
  SWARM_STALL_PEER_EVICT_MS: z.coerce.number().int().min(15000).default(45000),
  METADATA_DISCOVERY_STAGES: z.string().optional(), // json or csv for stages
  STREAM_CHUNK_SIZE_MB: z.coerce.number().positive().default(8),
  STREAMING_UPLOAD_LIMIT_KBPS: z.coerce.number().nonnegative().default(1536),
  // Upload cap while nobody is watching. -1 keeps the historical "unlimited"
  // seeding; metered hosts should set a small value (upload is billed egress).
  IDLE_UPLOAD_LIMIT_KBPS: z.coerce.number().min(-1).default(-1),
  // Disk budget for ONE torrent. 0 stores the complete download. Any other
  // value keeps a moving window of pieces around the playhead, which is how a
  // 20 GB film plays on a host with a few GB of ephemeral disk.
  TORRENT_CACHE_WINDOW_MB: z.coerce.number().int().min(0).default(0),
  // Verified pieces kept in RAM. WebTorrent's default of 20 can reach 320 MB
  // with 16 MB pieces, enough on its own to OOM a 512 MB instance.
  TORRENT_MEMORY_PIECES: z.coerce.number().int().min(1).max(64).default(4),
  // Idle-priority read-ahead behind the critical window, always active.
  PLAYBACK_PREFETCH_WINDOW_MB: z.coerce.number().nonnegative().default(250),
  // HLS remux: how far FFmpeg may run ahead of the viewer, how much finished
  // media is retained for instant rewinds, and the process limits.
  HLS_LEAD_SECONDS: z.coerce.number().min(10).default(90),
  HLS_BACK_SECONDS: z.coerce.number().min(0).default(120),
  HLS_MAX_BUFFER_MB: z.coerce.number().min(16).default(256),
  HLS_MAX_JOBS: z.coerce.number().int().min(1).default(4),
  HLS_IDLE_SECONDS: z.coerce.number().min(15).default(120),
  // Built web client served from this process (single-service deployments).
  STATIC_DIR: z.string().optional(),
  LOG_LEVEL: z.enum(['debug', 'info']).default('debug'),
  PLAYBACK_CRITICAL_WINDOW_MB: z.coerce.number().positive().default(30),
  // Equal to the critical window by default, which keeps every normal piece
  // request inside the 30 MB window immediately ahead of the playhead.
  PLAYBACK_HIGH_WINDOW_MB: z.coerce.number().positive().default(30),
  PLAYBACK_CRITICAL_REQUEST_MULTIPLIER: z.coerce.number().int().min(1).max(8).default(3),
  PLAYBACK_BACKGROUND_PAUSE_SECONDS: z.coerce.number().positive().default(30),
  PLAYBACK_BACKGROUND_RESUME_SECONDS: z.coerce.number().positive().default(60),
});

const parsed = configSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('Invalid environment configuration:', parsed.error.format());
  process.exit(1);
}

let resolvedFfmpegPath = parsed.data.FFMPEG_PATH;
if (resolvedFfmpegPath === 'ffmpeg' && defaultFfmpegPath !== 'ffmpeg') {
  resolvedFfmpegPath = defaultFfmpegPath;
}

let resolvedFfprobePath = parsed.data.FFPROBE_PATH;
if (resolvedFfprobePath === 'ffprobe' && defaultFfprobePath !== 'ffprobe') {
  resolvedFfprobePath = defaultFfprobePath;
}

export const config = {
  ...parsed.data,
  FFMPEG_PATH: resolvedFfmpegPath,
  FFPROBE_PATH: resolvedFfprobePath,
  // Resolve cache directory to absolute path
  CACHE_DIR: path.resolve(process.cwd(), parsed.data.CACHE_DIR),
};
