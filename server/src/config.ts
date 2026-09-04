import dotenv from 'dotenv';
import path from 'path';
import { z } from 'zod';

// Load .env file
dotenv.config();

let defaultFfmpegPath = 'ffmpeg';
let defaultFfprobePath = 'ffprobe';

try {
  const ffmpegStatic = require('ffmpeg-static');
  if (ffmpegStatic) {
    defaultFfmpegPath = ffmpegStatic;
  }
} catch (e) {
  // Ignore and fallback
}

try {
  const ffprobeStatic = require('ffprobe-static');
  if (ffprobeStatic && ffprobeStatic.path) {
    defaultFfprobePath = ffprobeStatic.path;
  }
} catch (e) {
  // Ignore and fallback
}

const configSchema = z.object({
  PORT: z.coerce.number().default(5000),
  CLIENT_URL: z.string().default('http://localhost:5173'),
  SOCKET_PORT: z.coerce.number().default(5001),
  MAX_CACHE_SIZE_GB: z.coerce.number().default(100),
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
  TORRENT_MAX_CONNECTIONS: z.coerce.number().int().positive().default(100),
  TORRENT_PEX: z.enum(['0', '1', 'false', 'true']).default('true').transform((value) => value === '1' || value === 'true'),
  TORRENT_UPNP: z.enum(['0', '1', 'false', 'true']).default('true').transform((value) => value === '1' || value === 'true'),
  TORRENT_NATPMP: z.enum(['0', '1', 'false', 'true']).default('true').transform((value) => value === '1' || value === 'true'),
  METADATA_TIMEOUT_MS: z.coerce.number().positive().default(45000),
  METADATA_DISCOVERY_STAGES: z.string().optional(), // json or csv for stages
  STREAM_CHUNK_SIZE_MB: z.coerce.number().positive().default(8),
  STREAMING_UPLOAD_LIMIT_KBPS: z.coerce.number().nonnegative().default(256),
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
