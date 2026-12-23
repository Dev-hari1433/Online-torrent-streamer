import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import cors from 'cors';
import helmet from 'helmet';
import torrentRoutes from './routes/torrentRoutes';
import { errorMiddleware } from './middleware/errorMiddleware';
import { SocketServer } from './websocket/SocketServer';
import { CleanupWorker } from './cleanup/CleanupWorker';
import { TorrentManager } from './torrent/TorrentManager';
import { config } from './config';
import { RedisStore } from './infra/RedisStore';
import { SupabaseRepository } from './infra/SupabaseRepository';
import { optionalSupabaseAuth } from './middleware/supabaseAuth';

if (config.LOG_LEVEL === 'info') {
  // Per-peer and per-request traces cost real CPU on fractional-core hosts.
  const noisy = /^\[(PEER|WIRE|GLOBAL_PEER|SCHEDULER|TRACKER_STATUS|TORRENT_SELECTION|PIECE_|STREAM_REQUEST|RANGE_|DECISION|STARTUP|SEEK_|HTTP_FIRST|PERF_TRACE|HEAD_|DOWNLOAD_ACTIVE|BACKGROUND_)/;
  const log = console.log.bind(console);
  console.log = (...args: unknown[]) => {
    if (typeof args[0] !== 'string' || !noisy.test(args[0])) log(...args);
  };
}

const app = express();
app.set('trust proxy', 1); // Trust Render's reverse proxy for rate limiting
const server = http.createServer(app);

// CLIENT_URL takes a comma-separated list; `*` stands for one host label part,
// e.g. https://lumora-*-team.vercel.app for preview deployments.
const allowedOrigins = config.CLIENT_URL.split(',').map((origin) => origin.trim().replace(/\/$/, '')).filter(Boolean)
  .map((origin) => origin.includes('*')
    ? new RegExp(`^${origin.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[a-z0-9-]+')}$`, 'i')
    : origin);

// Apply Security Middlewares
app.use(
  helmet({
    contentSecurityPolicy: false, // Turn off CSP for dev streaming media requests
    crossOriginEmbedderPolicy: false,
  })
);

app.use(
  cors({
    origin: allowedOrigins,
    maxAge: 86400, // one preflight a day instead of one per request
    credentials: true,
  })
);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(optionalSupabaseAuth);

// Serve API Routes
app.use('/api/torrents', torrentRoutes);

// Single-service deployment: the built web client shares this origin, so there
// is no CORS, no second instance and no API address to configure.
const staticDir = config.STATIC_DIR ? path.resolve(config.STATIC_DIR) : null;
if (staticDir && fs.existsSync(path.join(staticDir, 'index.html'))) {
  app.use('/_next/static', express.static(path.join(staticDir, '_next/static'), { immutable: true, maxAge: '1y' }));
  app.use(express.static(staticDir, { maxAge: 0 }));
}

// Root Landing Route
app.get('/', (_req, res) => {
  res.status(200).json({
    message: 'Torrent Streaming Server API is running',
    version: '1.0.0',
    ffmpeg: config.FFMPEG_PATH,
    ffprobe: config.FFPROBE_PATH,
    endpoints: {
      health: '/health',
      torrents: '/api/torrents',
      websocket: config.WS_PATH,
    }
  });
});

// Health Check
app.get('/health', (_req, res) => {
  res.status(200).json({
    status: 'ok',
    uptime: process.uptime(),
    runtime: 'node-native-tcp-udp',
    pid: process.pid,
    discovery: TorrentManager.getInstance().getDiscoveryRuntime(),
    redis: RedisStore.health(),
    supabase: { enabled: SupabaseRepository.enabled },
    websocket: { path: config.WS_PATH, intervalMs: config.WS_BROADCAST_INTERVAL_MS },
  });
});

// Custom 404 Route
app.use((_req, res) => {
  res.status(404).json({ error: 'Endpoint not found' });
});

// Error handling middleware
app.use(errorMiddleware);

const socketServer = SocketServer.getInstance();

// Acquire the HTTP port before starting any torrent/cache workers. A second
// process must never keep announcing or cleaning another process's cache after
// EADDRINUSE (the old handler only logged the WebSocket error and stayed alive).
server.on('error', (error: NodeJS.ErrnoException) => {
  console.error(`[SERVER_START_FAILED] code=${error.code || 'UNKNOWN'} port=${config.PORT} ${error.message}`);
  process.exit(1);
});

// Start HTTP Server
server.listen(config.PORT, () => {
  socketServer.initialize(server);
  CleanupWorker.start();
  TorrentManager.getInstance().warmup().catch((error) => {
    console.warn('[DHT_WARMUP_FAILED]', error?.message || error);
  });
  console.log(`==================================================`);
  console.log(`   Torrent Streaming Server listening on PORT: ${config.PORT}`);
  console.log(`   Client URL: ${config.CLIENT_URL}`);
  console.log(`==================================================`);
});

// Handle Graceful Shutdown
let shuttingDown = false;
const handleGracefulShutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  // Start the deadline before awaiting torrent destruction: a hung peer must
  // not prevent a dev restart from releasing port 5000 indefinitely.
  setTimeout(() => {
    console.error('Forced exit triggered due to hanging connections.');
    process.exit(1);
  }, 10000).unref();
  console.log(`\n[${signal}] Initiating graceful shutdown...`);

  // Stop background intervals
  CleanupWorker.stop();
  socketServer.close();

  // Clean up torrent sessions
  try {
    const manager = TorrentManager.getInstance();
    await manager.shutdown();
  } catch (err) {
    console.error('Error during TorrentManager shutdown:', err);
  }

  server.close(() => {
    console.log('HTTP Server closed. Process exiting.');
    process.exit(0);
  });

};

process.on('SIGINT', () => handleGracefulShutdown('SIGINT'));
process.on('SIGTERM', () => handleGracefulShutdown('SIGTERM'));
process.on('uncaughtException', (err) => {
  console.error('[UNCAUGHT EXCEPTION]', err);
  void handleGracefulShutdown('uncaughtException');
});
process.on('unhandledRejection', (reason, promise) => {
  console.error('[UNHANDLED REJECTION] at:', promise, 'reason:', reason);
});
