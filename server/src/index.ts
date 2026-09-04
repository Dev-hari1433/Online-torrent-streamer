import express from 'express';
import http from 'http';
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

const app = express();
app.set('trust proxy', 1); // Trust Render's reverse proxy for rate limiting
const server = http.createServer(app);

// Warm the process-wide DHT routing table before the first magnet arrives.
// This is intentionally fire-and-forget so HTTP startup is never blocked by
// external bootstrap routers.
TorrentManager.getInstance().warmup().catch((error) => {
  console.warn('[DHT_WARMUP_FAILED]', error?.message || error);
});

// Apply Security Middlewares
app.use(
  helmet({
    contentSecurityPolicy: false, // Turn off CSP for dev streaming media requests
    crossOriginEmbedderPolicy: false,
  })
);

app.use(
  cors({
    origin: config.CLIENT_URL,
    credentials: true,
  })
);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(optionalSupabaseAuth);

// Serve API Routes
app.use('/api/torrents', torrentRoutes);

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

// Boot WebSocket server
const socketServer = SocketServer.getInstance();
socketServer.initialize(server);

// Start cache background audit worker
CleanupWorker.start();

// Start HTTP Server
server.listen(config.PORT, () => {
  console.log(`==================================================`);
  console.log(`   Torrent Streaming Server listening on PORT: ${config.PORT}`);
  console.log(`   Client URL: ${config.CLIENT_URL}`);
  console.log(`==================================================`);
});

// Handle Graceful Shutdown
const handleGracefulShutdown = async (signal: string) => {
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

  // Force exit after 10 seconds if server hanging
  setTimeout(() => {
    console.error('Forced exit triggered due to hanging connections.');
    process.exit(1);
  }, 10000);
};

process.on('SIGINT', () => handleGracefulShutdown('SIGINT'));
process.on('SIGTERM', () => handleGracefulShutdown('SIGTERM'));
process.on('uncaughtException', (err) => {
  console.error('[UNCAUGHT EXCEPTION]', err);
});
process.on('unhandledRejection', (reason, promise) => {
  console.error('[UNHANDLED REJECTION] at:', promise, 'reason:', reason);
});
