import { Router } from 'express';
import multer from 'multer';
import { TorrentController } from '../controllers/torrentController';
import { createTorrentLimiter, generalLimiter } from '../middleware/rateLimiter';
import { config } from '../config';

const router = Router();

// Use disk storage to avoid holding 50MB in RAM (P1-04)
import path from 'path';
import os from 'os';
import fs from 'fs';
const tmpDir = path.join(os.tmpdir(), 'torrent-uploads');
try { if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true }); } catch {}
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, tmpDir),
    filename: (_req, file, cb) => cb(null, `${Date.now()}-${file.originalname}`),
  }),
  limits: {
    fileSize: config.MAX_TORRENT_SIZE_MB * 1024 * 1024,
  },
});

// Torrent management routes
router.post('/magnet', createTorrentLimiter, TorrentController.addMagnet);
router.post('/upload', createTorrentLimiter, upload.single('torrent'), TorrentController.uploadTorrentFile);
router.get('/', generalLimiter, TorrentController.getAll);
router.get('/:id', generalLimiter, TorrentController.getById);
router.delete('/:id', generalLimiter, TorrentController.remove);

// Streaming, subtitles, and file discovery routes
router.get('/:id/files', generalLimiter, TorrentController.getFiles);
router.get('/:id/media-info', generalLimiter, TorrentController.getMediaInfo);
router.post('/:id/playback/:fileId/trace', generalLimiter, TorrentController.recordPlaybackTrace);
router.get('/:id/playback/:fileId', generalLimiter, TorrentController.getPlaybackInfo);
router.get('/:id/startup-metrics', generalLimiter, TorrentController.getStartupMetrics);
router.get('/:id/discovery', generalLimiter, TorrentController.getDiscoveryState);
router.post('/:id/retry', generalLimiter, TorrentController.retryDiscovery);
router.get('/diagnostics/network', generalLimiter, TorrentController.getNetworkDiagnostics);
router.get('/diagnostics/netdebug', generalLimiter, TorrentController.getNetworkDebug);
router.post('/:id/prioritize/:fileId', generalLimiter, TorrentController.prioritize);
router.post('/:torrentId/prioritize/:fileId', generalLimiter, TorrentController.prioritize);
router.get('/:torrentId/stream/:fileId', TorrentController.streamFile);
router.get('/:id/stream/:fileId', TorrentController.streamFile);
router.head('/:torrentId/stream/:fileId', TorrentController.streamFile);
router.head('/:id/stream/:fileId', TorrentController.streamFile);
router.post('/:id/hls/:fileId', generalLimiter, TorrentController.startHls);
router.get('/:id/hls/:jobId/status', TorrentController.getHlsStatus);
router.get('/:id/hls/:jobId/:name', TorrentController.getHlsFile);
router.get('/:id/subtitles', generalLimiter, TorrentController.getSubtitles);
router.get('/:id/subtitles/:fileId', generalLimiter, TorrentController.getSubtitleFile);

export default router;
