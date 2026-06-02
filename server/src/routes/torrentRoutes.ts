import { Router } from 'express';
import multer from 'multer';
import { TorrentController } from '../controllers/torrentController';
import { createTorrentLimiter, generalLimiter } from '../middleware/rateLimiter';
import { config } from '../config';

const router = Router();

// Setup Multer memory storage for torrent uploads (with size limit)
const upload = multer({
  storage: multer.memoryStorage(),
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
router.get('/:torrentId/stream/:fileId', TorrentController.streamFile);
router.get('/:id/subtitles', generalLimiter, TorrentController.getSubtitles);
router.get('/:id/subtitles/:fileId', generalLimiter, TorrentController.getSubtitleFile);

export default router;
