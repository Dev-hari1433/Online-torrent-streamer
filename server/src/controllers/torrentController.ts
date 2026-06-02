import { Request, Response, NextFunction } from 'express';
import path from 'path';
import { TorrentManager } from '../torrent/TorrentManager';
import { Transcoder } from '../transcoding/Transcoder';
import { config } from '../config';
import { magnetSchema, streamParamsSchema, subtitlesParamsSchema } from '../validators/torrentValidator';

export class TorrentController {
  /**
   * Add a torrent using a magnet link.
   */
  public static async addMagnet(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { magnetUrl } = magnetSchema.parse(req.body);
      const manager = TorrentManager.getInstance();
      const sessionState = await manager.addTorrent(magnetUrl);

      res.status(201).json({
        torrentId: sessionState.id,
        name: sessionState.name,
        infoHash: sessionState.infoHash,
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Add a torrent using a uploaded torrent file.
   */
  public static async uploadTorrentFile(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.file) {
        res.status(400).json({ error: 'No torrent file uploaded' });
        return;
      }

      const manager = TorrentManager.getInstance();
      const sessionState = await manager.addTorrent(req.file.buffer);

      res.status(201).json({
        torrentId: sessionState.id,
        name: sessionState.name,
        infoHash: sessionState.infoHash,
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Get all active torrent sessions.
   */
  public static getAll(_req: Request, res: Response, next: NextFunction): void {
    try {
      const manager = TorrentManager.getInstance();
      const sessions = manager.getAllSessions();
      res.status(200).json(sessions);
    } catch (err) {
      next(err);
    }
  }

  /**
   * Get details of a single torrent.
   */
  public static getById(req: Request, res: Response, next: NextFunction): void {
    try {
      const { id } = req.params;
      const manager = TorrentManager.getInstance();
      const session = manager.getSession(id);

      if (!session) {
        res.status(404).json({ error: 'Torrent session not found' });
        return;
      }

      res.status(200).json(session.getStats());
    } catch (err) {
      next(err);
    }
  }

  /**
   * Delete/Remove a torrent session and clean cache.
   */
  public static async remove(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const manager = TorrentManager.getInstance();
      const success = await manager.removeTorrent(id);

      if (!success) {
        res.status(404).json({ error: 'Torrent session not found' });
        return;
      }

      res.status(200).json({ message: 'Torrent session and files removed successfully' });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Retrieve list of files inside a torrent.
   */
  public static getFiles(req: Request, res: Response, next: NextFunction): void {
    try {
      const { id } = req.params;
      const manager = TorrentManager.getInstance();
      const session = manager.getSession(id);

      if (!session) {
        res.status(404).json({ error: 'Torrent session not found' });
        return;
      }

      const stats = session.getStats();
      res.status(200).json(stats.files);
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /api/torrents/:id/subtitles
   * Discovers and lists subtitle tracks.
   */
  public static getSubtitles(req: Request, res: Response, next: NextFunction): void {
    try {
      const { id } = subtitlesParamsSchema.parse(req.params);
      const manager = TorrentManager.getInstance();
      const session = manager.getSession(id);

      if (!session) {
        res.status(404).json({ error: 'Torrent session not found' });
        return;
      }

      const stats = session.getStats();
      const subtitleFiles = stats.files.filter((file) => {
        const ext = path.extname(file.name).toLowerCase();
        return ['.srt', '.vtt', '.ass', '.sub'].includes(ext);
      });

      const tracks = subtitleFiles.map((file) => {
        // Simple language detection from file name (e.g. English.srt or movie.en.srt)
        let language = 'Unknown';
        const nameLower = file.name.toLowerCase();
        
        if (nameLower.includes('english') || nameLower.includes('.en.') || nameLower.includes('_en')) {
          language = 'English';
        } else if (nameLower.includes('spanish') || nameLower.includes('.es.') || nameLower.includes('_es')) {
          language = 'Spanish';
        } else if (nameLower.includes('french') || nameLower.includes('.fr.') || nameLower.includes('_fr')) {
          language = 'French';
        } else if (nameLower.includes('german') || nameLower.includes('.de.') || nameLower.includes('_de')) {
          language = 'German';
        } else if (nameLower.includes('italian') || nameLower.includes('.it.') || nameLower.includes('_it')) {
          language = 'Italian';
        } else if (nameLower.includes('portuguese') || nameLower.includes('.pt.') || nameLower.includes('_pt')) {
          language = 'Portuguese';
        }

        return {
          id: file.id,
          name: file.name,
          language,
          fileId: file.id,
        };
      });

      res.status(200).json(tracks);
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /api/torrents/:id/subtitles/:fileId
   * Serve subtitle file, converting SRT to VTT on the fly.
   */
  public static getSubtitleFile(req: Request, res: Response, next: NextFunction): void {
    try {
      const { id, fileId } = req.params;
      const manager = TorrentManager.getInstance();
      const session = manager.getSession(id);

      if (!session) {
        res.status(404).json({ error: 'Torrent session not found' });
        return;
      }

      const file = session.getWebTorrentFile(fileId);
      if (!file) {
        res.status(404).json({ error: 'Subtitle file not found' });
        return;
      }

      const ext = path.extname(file.name).toLowerCase();
      const readStream = file.createReadStream();

      if (ext === '.srt') {
        // Collect chunks and convert SRT to VTT
        let content = '';
        readStream.on('data', (chunk: any) => {
          content += chunk.toString();
        });

        readStream.on('end', () => {
          // Normalize line endings
          let vtt = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
          // Replace timestamp commas with dots
          vtt = vtt.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
          
          const vttOutput = `WEBVTT\n\n${vtt}`;

          res.writeHead(200, {
            'Content-Type': 'text/vtt; charset=utf-8',
            'Content-Length': Buffer.byteLength(vttOutput),
          });
          res.end(vttOutput);
        });

        readStream.on('error', (err: any) => {
          next(err);
        });
      } else {
        // Serve WebVTT or other format directly
        const mimeType = ext === '.vtt' ? 'text/vtt' : 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': mimeType });
        readStream.pipe(res);
      }
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /api/torrents/:torrentId/stream/:fileId
   * Implements streaming engine with range requests and transcoding.
   */
  public static async streamFile(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { torrentId, fileId } = streamParamsSchema.parse(req.params);
      const forceTranscode = req.query.transcode === 'true';
      const isRaw = req.query.raw === 'true';
      const startTime = parseFloat(req.query.startTime as string) || 0;

      const manager = TorrentManager.getInstance();
      const session = manager.getSession(torrentId);

      if (!session) {
        res.status(404).json({ error: 'Torrent session not found' });
        return;
      }

      const file = session.getWebTorrentFile(fileId);
      if (!file) {
        res.status(404).json({ error: 'File not found in torrent' });
        return;
      }

      const ext = path.extname(file.name).toLowerCase();
      const isPlayable = ['.mp4', '.webm', '.mp3', '.aac', '.wav', '.flac'].includes(ext);

      // Determine if we need to transcode
      if (!isRaw && (forceTranscode || !isPlayable)) {
        console.log(`[Streaming] Initiating FFmpeg transcode for: ${file.name}`);
        
        // Point FFmpeg input to our own local HTTP streaming URL. This enables WebTorrent
        // to handle range requests, sequential piece buffering, and network throttling
        // natively without hitting premature EOF on the incomplete disk cache file.
        const localStreamUrl = `http://127.0.0.1:${config.PORT}/api/torrents/${torrentId}/stream/${fileId}?raw=true`;
        
        // Serve fragmented MP4 chunked stream
        const { stream, command } = Transcoder.transcode(localStreamUrl, startTime);

        res.writeHead(200, {
          'Content-Type': 'video/mp4',
          'Transfer-Encoding': 'chunked',
          'Connection': 'keep-alive',
        });

        stream.pipe(res);

        res.on('close', () => {
          console.log(`[Streaming] Client disconnected. Killing transcoding process for: ${file.name}`);
          try {
            command.kill('SIGKILL');
          } catch (err) {
            // Ignore
          }
        });
      } else {
        // Direct stream with HTTP Range Request support
        console.log(`[Streaming] Serving direct stream (Range Requests) for: ${file.name}`);
        
        const mimeType = ext === '.mp4' ? 'video/mp4' :
                         ext === '.webm' ? 'video/webm' :
                         ext === '.mp3' ? 'audio/mpeg' :
                         ext === '.aac' ? 'audio/aac' :
                         ext === '.wav' ? 'audio/wav' :
                         ext === '.flac' ? 'audio/flac' : 'application/octet-stream';

        const range = req.headers.range;
        if (!range) {
          // Complete file request
          res.writeHead(200, {
            'Content-Length': file.length,
            'Content-Type': mimeType,
            'Accept-Ranges': 'bytes',
          });
          
          session.selectFileForStreaming(fileId, 0);
          file.createReadStream().pipe(res);
        } else {
          // Range request
          const parts = range.replace(/bytes=/, '').split('-');
          const start = parseInt(parts[0], 10);
          const end = parts[1] ? parseInt(parts[1], 10) : file.length - 1;

          if (start >= file.length || end >= file.length) {
            res.status(416).writeHead(416, {
              'Content-Range': `bytes */${file.length}`,
            }).end();
            return;
          }

          const chunkSize = end - start + 1;

          res.writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${file.length}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': chunkSize,
            'Content-Type': mimeType,
          });

          // Prioritize pieces around the seek play head
          session.selectFileForStreaming(fileId, start);
          
          const stream = file.createReadStream({ start, end });
          stream.pipe(res);

          stream.on('error', (err: any) => {
            console.error(`[Streaming] Stream read error:`, err);
            if (!res.headersSent) {
              res.status(500).end();
            }
          });
        }
      }
    } catch (err) {
      next(err);
    }
  }
}
