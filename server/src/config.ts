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
