import { Request, Response, NextFunction } from 'express';
import path from 'path';
import fs from 'fs';
import { TorrentManager } from '../torrent/TorrentManager';
import { Transcoder } from '../transcoding/Transcoder';
import { MediaInspector } from '../transcoding/MediaInspector';
import { config } from '../config';
import { HlsManager } from '../streaming/HlsJob';
import { createTorrentReadStream } from '../streaming/TorrentReadStream';
import { magnetSchema, subtitlesParamsSchema } from '../validators/torrentValidator';
import { SupabaseRepository } from '../infra/SupabaseRepository';
import { AuthenticatedRequest } from '../middleware/supabaseAuth';

/** Moves WebVTT cues earlier for a stream that starts `offset` seconds in. */
function shiftCues(vtt: string, offset: number): string {
  const parse = (stamp: string) => stamp.split(':').reduce((total, part) => total * 60 + Number(part), 0);
  const format = (seconds: number) => new Date(Math.round(seconds * 1000)).toISOString().slice(11, 23);
  return vtt.split(/\n{2,}/).flatMap((block) => {
    const timing = /((?:\d{2,}:)?\d{2}:\d{2}\.\d{3})\s*-->\s*((?:\d{2,}:)?\d{2}:\d{2}\.\d{3})/.exec(block);
    if (!timing) return [block];
    const end = parse(timing[2]) - offset;
    if (end <= 0) return [];
    return [block.replace(timing[0], `${format(Math.max(0, parse(timing[1]) - offset))} --> ${format(end)}`)];
  }).join('\n\n');
}

export class TorrentController {
  private static lastStreamEndBySession: Map<string, number> = new Map();

  /**
   * Add a torrent using a magnet link. P0: validates, parses, logs each discovery stage.
   */
  public static async addMagnet(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const parsedBody = magnetSchema.parse(req.body);
      const magnetUrl: string = (parsedBody as any).magnetUrl;
      console.log(`[MAGNET_ACCEPTED] len=${magnetUrl.length} preview=${magnetUrl.slice(0,80)}...`);
      const manager = TorrentManager.getInstance();
      const sessionState = await manager.addTorrent(magnetUrl);
      console.log(`[MAGNET_SUCCESS] torrentId=${sessionState.id} infoHash=${sessionState.infoHash} name=${sessionState.name}`);
      res.status(201).json({
        torrentId: sessionState.id,
        name: sessionState.name,
        infoHash: sessionState.infoHash,
      });
    } catch (err: any) {
      // Structured magnet error logging
      const code = err?.code || (err instanceof Error && (err as any).code) || 'UNKNOWN';
      console.error(`[MAGNET_FAILED] code=${code} msg=${err?.message}`);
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
      // Support both memory (buffer) and disk (path) storage
      let input: Buffer | string = (req.file as any).buffer;
      if (!input && (req.file as any).path) {
        input = await fs.promises.readFile((req.file as any).path);
        // Clean tmp file
        fs.promises.unlink((req.file as any).path).catch(() => {});
      }
      const sessionState = await manager.addTorrent(input as Buffer);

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
      const id = String(req.params.id || '');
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
      const id = String(req.params.id || '');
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
      const id = String(req.params.id || '');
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
      const id = String(req.params.id || '');
      const fileId = String(req.params.fileId || '');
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

      const offset = Math.max(0, Number(req.query.offset) || 0);
      if (ext === '.srt' || (ext === '.vtt' && offset > 0)) {
        // Collect chunks and convert SRT to VTT
        const chunks: Buffer[] = [];
        readStream.on('data', (chunk: any) => { chunks.push(Buffer.from(chunk)); });

        readStream.on('end', () => {
          // Normalize line endings
          let vtt = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
          // Replace timestamp commas with dots
          vtt = vtt.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
          
          if (offset > 0) vtt = shiftCues(vtt, offset);
          const vttOutput = ext === '.vtt' ? vtt : `WEBVTT\n\n${vtt}`;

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
   * GET /api/torrents/:id/media-info
   * Returns cached probe with decision: direct | lossless remux
   */
  public static async getMediaInfo(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = subtitlesParamsSchema.parse(req.params);
      const { fileId } = req.query as any;
      if (!fileId) {
        res.status(400).json({ error: 'fileId query required' });
        return;
      }
      const manager = TorrentManager.getInstance();
      const session = manager.getSession(id);
      if (!session) {
        res.status(404).json({ error: 'Torrent session not found' });
        return;
      }
      const file = session.getWebTorrentFile(fileId as string);
      if (!file) {
        res.status(404).json({ error: 'File not found' });
        return;
      }
      const ext = path.extname(file.name).toLowerCase();
      const absolutePath = path.join(config.CACHE_DIR, id, file.path);
      // Ensure session-level cache is hydrated
      let probe = await session.ensureMediaInfo(fileId as string).catch(()=>null as any);
      if (!probe) probe = await MediaInspector.probe(absolutePath);
      // Feed moov hint back to scheduler
      session.setProbeDecision(fileId as string, probe.decision, probe.moovAtEnd);
      res.status(200).json({ fileId, fileName: file.name, ext, probe });
    } catch (err) { next(err); }
  }

  /**
   * GET /api/torrents/:id/playback/:fileId
   * Authoritative playback config — single request for player init.
   * Returns duration, codecs, qualities, subtitles, availability, mode, etc.
   */
  public static async getPlaybackInfo(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id, fileId } = req.params as any;
      if (!id || !fileId) {
        res.status(400).json({ error: 'id and fileId required' });
        return;
      }
      const manager = TorrentManager.getInstance();
      const session = manager.getSession(id);
      if (!session) {
        res.status(404).json({ error: 'Torrent session not found' });
        return;
      }
      const file = session.getWebTorrentFile(fileId as string);
      if (!file) {
        res.status(404).json({ error: 'File not found' });
        return;
      }
      const stats = session.getStats();
      const fileState = stats.files.find(f=>f.id===fileId);
      const absolutePath = path.join(config.CACHE_DIR, id, file.path);
      const traceId = String(req.query.traceId || '');
      const userActionAt = Number(req.query.userActionAt || 0);
      if (traceId) session.ensurePlaybackTrace(traceId, fileId, userActionAt);
      const authUserId = (req as AuthenticatedRequest).authUserId;
      if (authUserId) {
        void SupabaseRepository.recordStream({
          userId: authUserId,
          sessionId: id,
          infoHash: stats.infoHash,
          fileName: file.name,
          positionSeconds: 0,
        }).catch((error) => console.warn(`[STREAM_HISTORY_FAILED] ${error instanceof Error ? error.message : error}`));
      }
      const extension = path.extname(file.name).toLowerCase();
      const provisionalDirect = ['.mp4','.webm','.mp3','.aac','.wav','.flac'].includes(extension);
      let probe: any = session.getCachedMediaInfo(fileId);
      // P0.7/P0.11: NEVER block first-frame on FFprobe for partial torrents.
      // Direct already skipped probing; lossless remux also returns a
      // provisional decision immediately and probe in the background. Only a
      // fully-cached file (fast local disk probe) is awaited inline.
      if (!probe && !provisionalDirect) {
        if (session.isFullyAvailable()) {
          probe = await session.ensureMediaInfo(fileId).catch(()=>null);
          if (!probe) probe = await MediaInspector.probe(absolutePath, extension).catch(()=>null);
        } else {
          // Provisional path: kick off background probe, do not await.
          session.ensureMediaInfo(fileId).catch(()=>null);
        }
      }
      if (probe) session.setProbeDecision(fileId, probe.decision, probe.moovAtEnd);

      const availability = session.getAvailability();
      const provisionalMode = provisionalDirect ? 'direct' : 'remux';
      const inspectedMode: string = probe?.decision || (fileState?.playbackMode) || provisionalMode;
      // Lossless policy: legacy `transcode` decisions now use the synchronized
      // stream-copy remuxer. The UI must never advertise a lossy rendition.
      const playbackMode: string = inspectedMode === 'transcode' ? 'remux' : inspectedMode;
      const duration = probe?.duration ?? fileState?.duration ?? null;
      const container = probe?.container ?? path.extname(file.name).replace('.','').toLowerCase();
      const videoCodec = probe?.videoCodec;
      const audioCodec = probe?.audioCodec;
      const width = probe?.width;
      const height = probe?.height;
      const fps = probe?.fps;
      const bitrate = probe?.bitrate ?? probe?.totalBitrate;
      const audioChannels = probe?.audioChannels;
      const isHDR = probe?.isHDR ?? false;

      // Source quality only. Scaling necessarily re-encodes video, so the old
      // 720p/480p ladder was removed to guarantee native resolution/bitrate.
      const qualities: any[] = [];
      if (height && width) {
        const label = `${height}p`;
        qualities.push({
          label,
          height,
          width,
          bitrate,
          url: `/api/torrents/${id}/stream/${fileId}${playbackMode === 'direct' ? '' : '?remux=true'}`,
          isSource: true,
        });
      } else {
        // Fallback when probe incomplete — still expose default
        qualities.push({ label: 'Auto', height: 0, url: `/api/torrents/${id}/stream/${fileId}`, isSource: true });
      }

      // Discover subtitles from torrent files list
      const subtitleFiles = stats.files.filter(f=>{
        const e = path.extname(f.name).toLowerCase();
        return ['.srt','.vtt','.ass','.sub'].includes(e);
      }).map(f=>{
        let language='Unknown';
        const nl = f.name.toLowerCase();
        if (nl.includes('english')|| nl.includes('.en.')||nl.includes('_en')) language='English';
        else if (nl.includes('spanish')||nl.includes('.es.')) language='Spanish';
        else if (nl.includes('french')||nl.includes('.fr.')) language='French';
        else if (nl.includes('german')) language='German';
        return { id:f.id, name:f.name, language, fileId:f.id, url:`/api/torrents/${id}/subtitles/${f.id}` };
      });

      const audioTracks = (probe?.audioTracks || []).map((t:any)=>({ index:t.index, language:t.language, codec:t.codec, channels:t.channels, title:t.title || `${t.language} ${t.codec}` }));

      const playbackState = session.getPlaybackState(fileId);

      res.status(200).json({
        torrentId: id,
        fileId,
        fileName: file.name,
        size: file.length,
        duration,
        container,
        videoCodec,
        audioCodec,
        width,
        height,
        fps,
        bitrate,
        totalBitrate: probe?.totalBitrate,
        videoBitrate: probe?.videoBitrate,
        audioBitrate: probe?.audioBitrate,
        audioSync: {
          videoStartTime: probe?.videoStartTime,
          audioStartTime: probe?.audioStartTime,
          videoDuration: probe?.videoDuration,
          audioDuration: probe?.audioDuration,
          observedAudioLeadMs: probe?.observedAudioLeadMs || 0,
          recommendedAudioTempo: probe?.recommendedAudioTempo || 1,
          continuousCorrectionSamplesPerSecond: 1000,
        },
        audioChannels,
        isHDR,
        hasVideo: probe?.hasVideo ?? (path.extname(file.name).toLowerCase().match(/\.(mp4|mkv|avi|mov|webm|ts|flv|m4v)$/i) !== null),
        hasAudio: probe?.hasAudio ?? (path.extname(file.name).toLowerCase().match(/\.(mp3|aac|wav|flac)$/i) !== null),
        availability, // fully_available | partial
        playbackMode, // direct | synchronized lossless remux
        playbackState, // METADATA_LOADING etc
        progress: stats.progress,
        downloadSpeed: stats.downloadSpeed,
        numPeers: stats.numPeers,
        qualities: [{label:'Auto', height: height||0, isAuto:true, url: qualities[0]?.url } as any, ...qualities],
        sourceQuality: qualities[0] || null,
        subtitles: subtitleFiles,
        audioTracks,
        subtitleStreams: probe?.subtitleStreams || [],
        probe,
        fileState,
        startupMetrics: (session as any).getStartupMetrics ? (session as any).getStartupMetrics() : null,
        trace: traceId ? session.getPlaybackTrace(traceId) : null,
      });
    } catch (err) { next(err); }
  }

  public static async getStartupMetrics(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params as any;
      const manager = TorrentManager.getInstance();
      const session = manager.getSession(id);
      if(!session) { res.status(404).json({error:'not found'}); return; }
      res.json((session as any).getStartupMetrics ? (session as any).getStartupMetrics() : {});
    } catch(err){ next(err); }
  }

  public static async recordPlaybackTrace(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id, fileId } = req.params as any;
      const traceId = String(req.body?.traceId || '');
      const event = String(req.body?.event || '');
      const clientAt = Number(req.body?.at || 0);
      const data = req.body?.data && typeof req.body.data === 'object' ? req.body.data : {};
      if (!/^[a-zA-Z0-9_-]{1,80}$/.test(traceId)) {
        res.status(400).json({ error: 'Valid traceId required' });
        return;
      }
      const manager = TorrentManager.getInstance();
      const session = manager.getSession(id);
      if (!session) { res.status(404).json({error:'Torrent session not found'}); return; }
      if (!session.getWebTorrentFile(fileId)) { res.status(404).json({error:'File not found'}); return; }

      if (event === 'PLAYER_STATE') {
        session.updatePlaybackTelemetry(traceId, fileId, data);
      } else {
        const allowed = new Set([
          'T0_USER_ACTION', 'T5_PLAYBACK_DATA_REQUESTED',
          'T10_VIDEO_METADATA_AVAILABLE', 'T11_CANPLAY', 'T12_PLAYING', 'T13_FIRST_FRAME',
        ]);
        if (!allowed.has(event)) {
          res.status(400).json({ error: 'Unsupported playback trace event' });
          return;
        }
        session.recordPlaybackEvent(traceId, fileId, event as any, clientAt, data);
      }
      res.status(200).json({ ok: true, trace: session.getPlaybackTrace(traceId), scheduler: session.getSchedulerSnapshot() });
    } catch (err) { next(err); }
  }

  public static async getDiscoveryState(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params as any;
      const manager = TorrentManager.getInstance();
      const state = manager.getSessionDiscovery(id);
      if(!state) { res.status(404).json({error:'Torrent session not found'}); return; }
      res.json(state);
    } catch(err){ next(err); }
  }

  public static async retryDiscovery(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params as any;
      console.log(`[RETRY_REQUEST] id=${id}`);
      const manager = TorrentManager.getInstance();
      const result = await manager.retryDiscovery(id);
      if(!result.ok) { res.status(404).json({error:'Session not found'}); return; }
      res.json({...result, discoveryState: manager.getSessionDiscovery(id)});
    } catch(err){ next(err); }
  }

  public static async getNetworkDebug(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const out: any = {
        node: process.version,
        // Presence only: proxy URLs can contain credentials.
        proxy: {
          HTTP_PROXY: !!process.env.HTTP_PROXY,
          HTTPS_PROXY: !!process.env.HTTPS_PROXY,
          http_proxy: !!process.env.http_proxy,
          https_proxy: !!process.env.https_proxy,
          NO_PROXY: !!process.env.NO_PROXY,
          no_proxy: !!process.env.no_proxy,
        },
      };
      // 1) global fetch (undici) to a tracker announce, like bittorrent-tracker does
      try {
        const ctl = new AbortController();
        const to = setTimeout(() => ctl.abort(), 10000);
        const r = await fetch('https://tracker.opentrackr.org/announce?info_hash=%08%AD%A5%A7%A6%18%3A%AE%1E%09%D81%DFgH%D5f%09%5Ba%10&peer_id=-AZ3020-123456789012&port=6881&uploaded=0&downloaded=0&left=1000&compact=1&event=started', { signal: ctl.signal } as any);
        clearTimeout(to);
        out.fetchHttps = { status: (r as any).status };
      } catch (e: any) {
        out.fetchHttps = { error: `${e?.cause?.message || e?.cause || e?.message}` };
      }
      // 2) raw node:https (bypasses undici/proxy handling differences)
      try {
        const https = await import('https');
        out.rawHttps = await new Promise((resolve) => {
          const rq = https.get('https://tracker.opentrackr.org/announce', (rs: any) => {
            resolve({ status: rs.statusCode });
            rs.resume();
          });
          rq.on('error', (e: any) => resolve({ error: e.message }));
          rq.setTimeout(10000, () => { rq.destroy(new Error('timeout')); });
        });
      } catch (e: any) {
        out.rawHttps = { error: e?.message };
      }
      // 3) control destinations: same-stack connects elsewhere in-process
      try {
        const https = await import('https');
        const probe = (url: string) => new Promise((resolve) => {
          const rq = https.get(url, (rs: any) => { resolve({ status: rs.statusCode }); rs.resume(); });
          rq.on('error', (e: any) => resolve({ error: e.message }));
          rq.setTimeout(10000, () => { rq.destroy(new Error('timeout')); });
        });
        out.controlGoogle = await probe('https://www.google.com/generate_204');
        out.controlCloudflare = await probe('https://1.1.1.1/');
      } catch (e: any) {
        out.controlError = e?.message;
      }
      res.json(out);
    } catch (err) { next(err); }
  }

  public static async getNetworkDiagnostics(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { getFallbackTrackers, supportsWebSocketTrackers } = await import('../torrent/TrackerConfig');
      const trackers = getFallbackTrackers();
      const dhtEnabled = (()=>{ try{ const c:any = TorrentManager.getInstance()['client']; return !!c?.dht; } catch{ return false; }})();
      // Test DNS and HTTP for a tracker sample
      const diagnostics: any = {
        trackersConfigured: trackers.length,
        trackersSample: trackers.slice(0,3),
        trackerProtocols: Array.from(new Set(trackers.map(t => new URL(t).protocol.replace(':','')))),
        websocketTrackerSupported: supportsWebSocketTrackers(),
        websocketTrackerReason: supportsWebSocketTrackers() ? 'explicitly enabled' : 'Node runtime has no WebRTC transport; ws/wss trackers are filtered',
        runtime: `Node.js ${process.version}`,
        dhtConfigured: process.env.DISABLE_DHT !== '1',
        dhtEnabled,
        discovery: TorrentManager.getInstance().getDiscoveryRuntime(),
        nodeEnv: process.env.NODE_ENV || 'development',
        platform: process.platform,
        docker: fs.existsSync('/.dockerenv'),
        outbound: 'unknown',
      };
      // Try fetch a http tracker
      try {
        const testUrl = trackers.find(t=>t.startsWith('https://'));
        if(testUrl){
          const controller = new AbortController();
          const to = setTimeout(()=> controller.abort(), 4000);
          const r = await fetch(testUrl, { method:'HEAD', signal: controller.signal } as any).catch(()=>null as any);
          clearTimeout(to);
          diagnostics.outbound = r ? `HTTPS reachable (tracker returned ${r.status} to HEAD)` : 'HTTPS tracker fetch failed';
        }
      } catch(e:any){ diagnostics.outbound = `error ${e?.message}`; }
      // Check UDP reachability via DNS lookup of a tracker host
      try {
        const dns = await import('dns/promises');
        const host = 'tracker.opentrackr.org';
        const [ipv4Results, ipv6Results] = await Promise.all([
          dns.lookup(host, { family: 4, all: true }).catch(()=>[] as Array<{address:string}>),
          dns.lookup(host, { family: 6, all: true }).catch(()=>[] as Array<{address:string}>),
        ]);
        const ipv4 = ipv4Results.map(result => result.address);
        const ipv6 = ipv6Results.map(result => result.address);
        diagnostics.dns = { host, ipv4, ipv6 };
        diagnostics.ipv4 = ipv4.length > 0 ? 'available' : 'unavailable';
        diagnostics.ipv6 = ipv6.length > 0 ? 'DNS available (route not guaranteed)' : 'no AAAA response';
      } catch(e:any){ diagnostics.dns = `dns error ${e?.message}`; }
      console.log(`[NETWORK_DIAGNOSTICS]`, diagnostics);
      res.json(diagnostics);
    } catch(err){ next(err); }
  }

  /**
   * POST /api/torrents/:id/prioritize/:fileId?time=...  or ?byte=...
   * Proactive seek prioritization — client calls on timeline click BEFORE native Range.
   * Guarantees target pieces are prioritized even before browser's byte-range calculation.
   */
  public static async prioritize(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = String(req.params.id || (req.params as any).torrentId || '').trim();
      const fileId = String(req.params.fileId || '').trim();
      const rawTime = req.query.time ?? req.query.startTime ?? req.query.t ?? req.query.ss;
      const timeSec = rawTime !== undefined && rawTime !== '' ? parseFloat(rawTime as string) : NaN;
      const rawByte = req.query.byte;
      const byteParam = rawByte !== undefined && rawByte !== '' ? parseInt(rawByte as string, 10) : NaN;
      const requestedRole = String(req.query.role || 'seek');
      const role = (['startup','playback','seek','buffer','metadata'].includes(requestedRole) ? requestedRole : 'seek') as 'startup'|'playback'|'seek'|'buffer'|'metadata';
      const traceId = String(req.query.traceId || req.body?.traceId || '');

      console.log(`[SEEK_REQUEST] prioritize torrent=${id} file=${fileId} requestedTime=${isNaN(timeSec)?'N/A':timeSec} byte=${isNaN(byteParam)?'N/A':byteParam} role=${role}`);
      console.log(`[SEEK_TRACE] prioritize torrent=${id} file=${fileId} requestedTime=${isNaN(timeSec)?'N/A':timeSec} byte=${isNaN(byteParam)?'N/A':byteParam} role=${role} traceId=${traceId || 'none'}`);

      const manager = TorrentManager.getInstance();
      const session = manager.getSession(id);
      if (!session) { res.status(404).json({error:'Torrent session not found'}); return; }
      const file = session.getWebTorrentFile(fileId);
      if (!file) { res.status(404).json({error:'File not found'}); return; }

      if (traceId) {
        session.ensurePlaybackTrace(traceId, fileId, Number(req.query.userActionAt || req.body?.userActionAt || 0));
        if (req.body?.telemetry) session.updatePlaybackTelemetry(traceId, fileId, req.body.telemetry, false);
      }

      // MP4 moov tail prioritization if moovAtEnd
      const ext = path.extname(file.name).toLowerCase();
      const isMp4Family = ['.mp4', '.mov', '.m4v'].includes(ext);
      const probeInfo = session.getCachedMediaInfo(fileId);
      if (isMp4Family && probeInfo?.moovAtEnd === true && session.getAvailability() !== 'fully_available') {
        const tailBytes = Math.min(file.length, Math.max(2 * 1024 * 1024, 4 * 1024 * 1024));
        const tailStart = Math.max(0, file.length - tailBytes);
        console.log(`[MOOV_TAIL_PRIORITY] prioritize moovAtEnd=true tailStart=${tailStart} tailBytes=${tailBytes}`);
        try {
          session.selectFileForStreaming(fileId, tailStart, 'metadata');
        } catch {}
      }

      let result: any = null;
      if (!isNaN(timeSec)) {
        result = session.selectFileForStreamingByTime(fileId, timeSec, role);
        if (!result) {
          res.status(409).json({ error: 'Authoritative media duration is not available yet', code: 'MEDIA_DURATION_UNAVAILABLE' });
          return;
        }
        console.log(`[PIECE_PRIORITY] prioritize by time ${timeSec}s =>`, result);
      } else if (!isNaN(byteParam)) {
        session.selectFileForStreaming(fileId, byteParam, role);
        console.log(`[PIECE_PRIORITY] prioritize by byte ${byteParam}`);
        const pieceLen = (session as any).torrent?.pieceLength || 0;
        const fileOffset = (file as any).offset ?? 0;
        const startPiece = pieceLen ? Math.floor((fileOffset + byteParam) / pieceLen) : 0;
        result = { startByte: byteParam, startPiece };
      } else {
        res.status(400).json({ error: 'Missing time or byte offset for prioritization' });
        return;
      }
      const stats = session.getStats();
      res.status(200).json({ok:true, ...result, availability: session.getAvailability(), playbackState: session.getPlaybackState(fileId), progress: stats.progress, window: session.getWindowPlan(fileId), scheduler: session.getSchedulerSnapshot(), trace: traceId ? session.getPlaybackTrace(traceId) : null});
    } catch(err){ next(err); }
  }

  /**
   * POST /api/torrents/:id/hls/:fileId?time=&audio=&audioDelayMs=&viewer=
   * Starts (or restarts after a seek) lossless HLS delivery for one viewer.
   */
  public static startHls(req: Request, res: Response, next: NextFunction): void {
    try {
      const id = String(req.params.id);
      const fileId = String(req.params.fileId);
      const session = TorrentManager.getInstance().getSession(id);
      const file = session?.getWebTorrentFile(fileId);
      if (!session || !file) {
        res.status(404).json({ error: 'Torrent session not found', code: 'SESSION_NOT_FOUND' });
        return;
      }
      const number = (value: unknown) => Number.isFinite(Number(value)) ? Number(value) : 0;
      const viewer = String(req.query.viewer || '');
      if (!/^[a-zA-Z0-9_-]{1,80}$/.test(viewer)) {
        res.status(400).json({ error: 'Valid viewer id required' });
        return;
      }
      const time = Math.max(0, number(req.query.time));
      session.markStreamingActivity(true);
      // Aim the swarm at the target before FFmpeg asks for its first byte.
      session.selectFileForStreamingByTime(fileId, time, time > 0 ? 'seek' : 'startup');
      const localPath = path.join(config.CACHE_DIR, id, file.path);
      const source = `http://127.0.0.1:${config.PORT}/api/torrents/${id}/stream/${fileId}?raw=true`;
      const job = HlsManager.create({
        torrentId: id,
        fileId,
        viewer,
        time,
        input: session.isFullyAvailable() && fs.existsSync(localPath) ? localPath : source,
        audioTrack: Math.min(63, Math.max(0, Math.floor(number(req.query.audio)))),
        audioDelayMs: number(req.query.audioDelayMs),
        inspect: () => session.ensureMediaInfo(fileId),
      });
      res.status(201).json(job.status());
    } catch (err) { next(err); }
  }

  /** GET /api/torrents/:id/hls/:jobId/status — long-polls until playable. */
  public static async getHlsStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const job = HlsManager.get(String(req.params.id), String(req.params.jobId));
      if (!job) {
        res.status(404).json({ error: 'Stream has ended', code: 'STREAM_NOT_FOUND' });
        return;
      }
      await job.waitFor(() => job.playable, 15_000);
      res.set('Cache-Control', 'no-store').json(job.status());
    } catch (err) { next(err); }
  }

  /** GET /api/torrents/:id/hls/:jobId/{index.m3u8,init.mp4,N.m4s} */
  public static async getHlsFile(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const job = HlsManager.get(String(req.params.id), String(req.params.jobId));
      if (!job) {
        res.status(404).json({ error: 'Stream has ended', code: 'STREAM_NOT_FOUND' });
        return;
      }
      TorrentManager.getInstance().getSession(String(req.params.id))?.markStreamingActivity(true);
      const name = String(req.params.name);
      if (name === 'index.m3u8') {
        // The remuxer died: a 404 tells the player to reopen at its position.
        if (job.state === 'failed') {
          res.status(404).json({ error: job.error, code: 'STREAM_FAILED' });
          return;
        }
        res.set({ 'Cache-Control': 'no-store', 'Content-Type': 'application/vnd.apple.mpegurl' }).send(await job.nextPlaylist());
        return;
      }
      const target = job.resolveFile(name);
      if (!target) {
        res.status(404).json({ error: 'Segment not available', code: 'SEGMENT_NOT_FOUND' });
        return;
      }
      res.set({ 'Cache-Control': 'private, max-age=600', 'Content-Type': 'video/mp4' });
      res.sendFile(path.basename(target), { root: path.dirname(target), dotfiles: 'allow', cacheControl: false }, (err) => {
        if (err && !res.headersSent) next(err);
      });
    } catch (err) { next(err); }
  }

  /**
   * GET /api/torrents/:torrentId/stream/:fileId
   * Implements streaming engine with range requests, fully-available optimization,
   * and synchronized lossless remuxing. Video is always direct or `-c:v copy`;
   * no controller path is allowed to select a video encoder or scaler.
   * HEAD supported for probing.
   */
  public static async streamFile(req: Request, res: Response, next: NextFunction): Promise<void> {
    const requestStartedAt = Date.now();
    try {
      const rawTorrentId = req.params.torrentId || (req.params as any).id;
      const rawFileId = req.params.fileId;
      const torrentId = typeof rawTorrentId === 'string' ? rawTorrentId.trim() : '';
      const fileId = typeof rawFileId === 'string' ? rawFileId.trim() : '';
      if (!torrentId || !fileId) {
        res.status(400).json({ error: 'Missing or invalid torrentId or fileId' });
        return;
      }

      const forceTranscode = req.query.transcode === 'true';
      const forceRemux = req.query.remux === 'true';
      const isRaw = req.query.raw === 'true';
      const isProbe = isRaw && req.query.probe === 'true';
      const traceId = String(req.query.traceId || '');
      const userActionAt = Number(req.query.userActionAt || 0);
      const rawTime = req.query.startTime ?? req.query.time ?? req.query.t ?? req.query.ss;
      const parsedStartTime = rawTime !== undefined && rawTime !== '' ? parseFloat(rawTime as string) : 0;
      const startTime = isNaN(parsedStartTime) || parsedStartTime < 0 ? 0 : parsedStartTime;
      const parsedAudioDelayMs = parseFloat(String(req.query.audioDelayMs ?? '0'));
      const requestedAudioDelayMs = Number.isFinite(parsedAudioDelayMs)
        ? Math.max(-2000, Math.min(2000, Math.round(parsedAudioDelayMs)))
        : 0;
      const reqHeight = parseInt(req.query.height as string, 10);
      const targetHeight = !isNaN(reqHeight) && reqHeight>0 ? reqHeight : undefined;
      // Structured seek logging — always log entry
      const rangeHdr = req.headers.range as string | undefined;
      console.log(`[STREAM_REQUEST] torrent=${torrentId} file=${fileId} range=${rangeHdr||'NONE'} startTime=${startTime} raw=${isRaw} decisionHint=${forceTranscode?'transcode':forceRemux?'remux':'auto'} method=${req.method}`);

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
      const authUserId = (req as AuthenticatedRequest).authUserId;
      if (authUserId && !isRaw && req.method !== 'HEAD') {
        const state = session.getStats();
        void SupabaseRepository.recordStream({
          userId: authUserId,
          sessionId: torrentId,
          infoHash: state.infoHash,
          fileName: file.name,
          positionSeconds: startTime,
        }).catch((error) => console.warn(`[STREAM_HISTORY_FAILED] ${error instanceof Error ? error.message : error}`));
      }
      if (!isRaw) {
        // This hook is optional so lightweight adapters and test sessions can use
        // the range endpoint without implementing process-wide bandwidth policy.
        if (typeof session.markStreamingActivity === 'function') {
          session.markStreamingActivity(true);
        }
        session.recordStreamRequest();
        if (traceId) {
          session.ensurePlaybackTrace(traceId, fileId, userActionAt);
          session.recordPlaybackEvent(traceId, fileId, 'T8_STREAM_ENDPOINT_OPENED', Date.now(), { userActionAt });
        }
      }

      const ext = path.extname(file.name).toLowerCase();
      const absolutePath = path.join(config.CACHE_DIR, torrentId, file.path);
      const availability = session.getAvailability();
      const isHead = req.method === 'HEAD';

      // Determine decision via probe if file has enough data, else fallback to extension
      let decision: 'direct' | 'remux' | 'transcode' = 'direct';
      let probe: any = session.getCachedMediaInfo(fileId);
      const isDirectExt = ['.mp4', '.webm', '.mp3', '.aac', '.wav', '.flac'].includes(ext);
      try {
        if (!isRaw && (forceRemux || forceTranscode)) {
          decision = 'remux';
        } else if (!isRaw && req.query.direct !== 'true') {
          // Without an explicit mode the answer may change once the probe is in.
          // The player pins `direct`, or its next range would be an FFmpeg pipe.
          if (probe) {
            decision = probe.decision === 'direct' ? 'direct' : 'remux';
          } else if (isDirectExt) {
            // Extension-gated optimistic direct play is deliberate: the browser
            // is the fastest compatibility probe and can request the exact MP4
            // index range it needs. A rich FFprobe runs after T13.
            decision = 'direct';
          } else if (availability === 'fully_available') {
            probe = await MediaInspector.probe(absolutePath);
            decision = probe.decision === 'direct' ? 'direct' : 'remux';
            session.setProbeDecision(fileId, probe.decision, probe.moovAtEnd);
            console.log(`[Streaming] Probe ${file.name}: ${probe.decision} (${probe.reason}) moovAtEnd=${probe.moovAtEnd} avail=${availability}`);
          } else {
            decision = isDirectExt ? 'direct' : 'remux';
          }
        }
        if (targetHeight) {
          console.warn(`[LOSSLESS_VIDEO] requestedHeight=${targetHeight} ignored=true sourceHeight=${probe?.height || 'unknown'} reason=video-stream-copy-required`);
        }
      } catch (e) {
        console.warn('[Streaming] Probe failed, fallback to ext', e);
      }

      if (isRaw) decision = 'direct';
      console.log(`[DECISION] torrent=${torrentId} file=${file.name} decision=${decision} probe=${probe?.reason||'ext-fallback'} startTime=${startTime} availability=${availability}`);

      // Ensure we have duration for headers if possible (for fully_available at least)
      let durationHeader: string | undefined = undefined;
      try {
        const p = probe;
        if (p?.duration) durationHeader = String(p.duration);
        else {
          const fsStat = session.getStats().files.find(f=>f.id===fileId);
          if (fsStat?.duration) durationHeader = String(fsStat.duration);
        }
      } catch {}
      console.log(`[STARTUP_PROFILE] streamDecisionMs=${Date.now() - requestStartedAt} torrent=${torrentId} file=${fileId} mode=${decision}`);

      if (!isRaw && decision !== 'direct') {
        const effectiveAudioDelayMs = requestedAudioDelayMs;
        const probedAudioTempo = Number(probe?.recommendedAudioTempo);
        const effectiveAudioTempo = Number.isFinite(probedAudioTempo)
          ? Math.max(0.98, Math.min(1.02, probedAudioTempo))
          : 1;
        console.log(`[Streaming] Initiating FFmpeg lossless remux for: ${file.name} startTime=${startTime}s video=copy audio=aac@192k audioDelayMs=${effectiveAudioDelayMs} audioTempo=${effectiveAudioTempo.toFixed(8)} avail=${availability}`);
        
        const localStreamUrl = `http://127.0.0.1:${config.PORT}/api/torrents/${torrentId}/stream/${fileId}?raw=true`;
        console.log(`[REMUX_REQUEST] torrent=${torrentId} file=${file.name} startTime=${startTime} video=copy audio=aac@192k sync=continuous-aresample requestedDelayMs=${requestedAudioDelayMs} audioTempo=${effectiveAudioTempo.toFixed(8)} isHead=${isHead}`);
        if (startTime > 0) {
          console.log(`[SEEK_TRACE] torrent=${torrentId} file=${fileId} mode=remux startTime=${startTime} targetHeight=source traceId=${traceId || 'none'}`);
        }
        // Proactive piece selection for remux input — ensure raw HTTP ranges for startTime can be satisfied.
        try {
          if (session && typeof (session as any).selectFileForStreamingByTime === 'function') {
            (session as any).selectFileForStreamingByTime(fileId, startTime, startTime > 0 ? 'seek' : 'startup');
          }
        } catch {}
        
        const hdrs: any = {
          'Content-Type': 'video/mp4',
          'Transfer-Encoding': 'chunked',
          'Connection': 'keep-alive',
          'Accept-Ranges': 'none',
          'X-Stream-Mode': 'remux',
          'X-Availability': availability,
          'X-Playback-Mode': 'remux',
          'X-Video-Codec': 'copy',
          'X-Audio-Sync': 'aresample-continuous',
          'X-Audio-Delay-Ms': String(effectiveAudioDelayMs),
          'Access-Control-Expose-Headers': 'X-Stream-Mode,X-Availability,X-Content-Duration,X-Video-Codec,X-Audio-Sync,X-Audio-Delay-Ms,Content-Range,Accept-Ranges',
        };
        if (traceId) hdrs['X-Playback-Trace'] = traceId;
        if (durationHeader) hdrs['X-Content-Duration'] = durationHeader;
        if (isHead) {
          res.writeHead(200, hdrs);
          res.end();
          console.log(`[HEAD_RESPONSE] mode=${decision} elapsedMs=${Date.now() - requestStartedAt} ffmpegStarted=false`);
          return;
        }

        const { stream, command } = Transcoder.remux(localStreamUrl, startTime, effectiveAudioDelayMs, effectiveAudioTempo);
        console.log(`[FFMPEG_STARTED] effectiveStartTime=${startTime} mode=remux video=copy url=${localStreamUrl}`);

        let responded = false;
        stream.on('error', (err: any) => {
          if (err.code === 'TRANSCODER_BUSY' || err.status === 503) {
            if (!responded && !res.headersSent) {
              responded = true;
              res.status(503).json({ error: 'Transcoder busy', code: 'TRANSCODER_BUSY', retryAfter: 3, queue: 'full' });
            }
          } else if (!res.headersSent) {
            res.status(500).json({ error: 'Lossless remux failed', details: err.message });
          } else {
            res.destroy(err);
          }
        });
        res.writeHead(200, hdrs);
        stream.once('data', (chunk: Buffer) => {
          if (!isRaw) {
            session.recordHttpFirstByte();
            if (traceId) {
              session.recordPlaybackEvent(traceId, fileId, 'T7_FIRST_REQUIRED_PIECE_RECEIVED');
              session.recordPlaybackEvent(traceId, fileId, 'T9_FIRST_HTTP_BYTE');
            }
          }
          console.log(`[HTTP_FIRST_BYTE] mode=${decision} elapsedMs=${Date.now() - requestStartedAt} chunk=${chunk.length}`);
        });
        stream.pipe(res);

        res.on('close', () => {
          console.log(`[Streaming] Client disconnected. Killing remux for: ${file.name}`);
          try { command.kill('SIGKILL'); } catch {}
        });
        stream.on('error', () => {
          try { command.kill('SIGKILL'); } catch {}
        });
      } else {
        // Direct stream with HTTP Range Request support — optimized for fully_available via fs
        const mimeType = ext === '.mp4' ? 'video/mp4' :
                         ext === '.webm' ? 'video/webm' :
                         ext === '.mp3' ? 'audio/mpeg' :
                         ext === '.aac' ? 'audio/aac' :
                         ext === '.wav' ? 'audio/wav' :
                         ext === '.flac' ? 'audio/flac' :
                         ext === '.mkv' ? 'video/x-matroska' :
                         ext === '.avi' ? 'video/x-msvideo' :
                         ext === '.mov' ? 'video/quicktime' : 'application/octet-stream';

        const useFs = availability === 'fully_available' && fs.existsSync(absolutePath);
        const fileLength = useFs ? (await fs.promises.stat(absolutePath).catch(()=>null) as any)?.size || file.length : file.length;

        // MP4 moov tail prioritization if moovAtEnd
        const isMp4Family = ['.mp4', '.mov', '.m4v'].includes(ext);
        const probeInfo = probe || session.getCachedMediaInfo(fileId);
        if (isMp4Family && probeInfo?.moovAtEnd === true && availability !== 'fully_available') {
          const tailBytes = Math.min(fileLength, Math.max(2 * 1024 * 1024, 4 * 1024 * 1024));
          const tailStart = Math.max(0, fileLength - tailBytes);
          console.log(`[MOOV_TAIL_PRIORITY] file=${file.name} moovAtEnd=true tailStart=${tailStart} tailBytes=${tailBytes}`);
          try {
            session.selectFileForStreaming(fileId, tailStart, 'metadata');
          } catch (err: any) {
            console.warn(`[MOOV_TAIL_PRIORITY] failed: ${err?.message || err}`);
          }
        }

        const commonHeaders: any = {
          'Content-Type': mimeType,
          'Accept-Ranges': 'bytes',
          'X-Stream-Mode': 'direct',
          'X-Availability': availability,
          'X-Playback-Mode': 'direct',
          'Access-Control-Expose-Headers': 'X-Stream-Mode,X-Availability,X-Content-Duration,Content-Range,Accept-Ranges',
          'Cache-Control': availability==='fully_available' ? 'public, max-age=3600' : 'no-cache',
        };
        if (traceId) commonHeaders['X-Playback-Trace'] = traceId;
        if (durationHeader) commonHeaders['X-Content-Duration'] = durationHeader;

        let range = req.headers.range as string | undefined;
        if (!range && availability !== 'fully_available') {
          range = 'bytes=0-';
          console.log(`[RANGE_DEFAULT] partial media request had no Range; serving bounded startup response`);
        }
        if (!range) {
          console.log(`[STREAM_REQUEST] direct no-range torrent=${torrentId} file=${file.name} bytes=0-${fileLength-1}/${fileLength} useFs=${useFs}`);
          const head = { ...commonHeaders, 'Content-Length': fileLength };
          res.writeHead(200, head);
          if (isHead) { res.end(); return; }
          if (!useFs) {
            console.log(`[TORRENT_SELECTION] direct startByte=0 startPiece=0`);
            session.selectFileForStreaming(fileId, 0, 'startup');
          }
          const stream = useFs ? fs.createReadStream(absolutePath) : (file as any).createReadStream();
          let bytesSent = 0;
          stream.on('data', (chunk:any)=>{ bytesSent += chunk.length; if(bytesSent === chunk.length) { if (!isRaw) { session.recordHttpFirstByte(); if (traceId) { session.recordPlaybackEvent(traceId, fileId, 'T7_FIRST_REQUIRED_PIECE_RECEIVED'); session.recordPlaybackEvent(traceId, fileId, 'T9_FIRST_HTTP_BYTE'); } } console.log(`[HTTP_FIRST_BYTE] mode=direct position=0 elapsedMs=${Date.now() - requestStartedAt} chunk=${chunk.length}`); } });
          stream.pipe(res);
          stream.on('error', (err:any)=>{
            console.error(`[Streaming] Stream read error:`, err);
            if (!res.headersSent) res.status(500).end();
            else res.end();
          });
          req.on('close', ()=>{ try{(stream as any).destroy?.();}catch{} });
        } else {
          // Robust Range parsing (supports bytes=0-, bytes=-500, bytes=100-200)
          const rangeVal = range.replace(/^bytes=/i, '').trim();
          let start: number, end: number;
          let openEnded = false;
          if (rangeVal.startsWith('-')) {
            const suffix = parseInt(rangeVal.slice(1),10);
            start = Math.max(0, fileLength - suffix);
            end = fileLength -1;
          } else {
            const parts = rangeVal.split('-');
            start = parseInt(parts[0], 10);
            openEnded = parts.length === 2 && parts[1].trim() === '';
            end = parts[1] ? parseInt(parts[1], 10) : fileLength - 1;
            if (isNaN(start)) start = 0;
            if (isNaN(end)) end = fileLength -1;
          }
          // Browsers commonly ask for `bytes=N-`. Serving the entire remainder of a
          // multi-GB torrent creates a long-lived whole-file selection which can
          // starve later seek ranges. Return a bounded valid sub-range; the browser
          // will request the next chunk as playback advances.
          if (openEnded && !isRaw) {
            const maxChunkBytes = session.getOpenEndedRangeSize(fileId, start);
            const requestedEnd = end;
            end = Math.min(end, start + maxChunkBytes - 1);
            console.log(`[RANGE_CHUNK_CAP] requested=bytes=${start}-${requestedEnd} served=bytes=${start}-${end} maxChunk=${maxChunkBytes}`);
          }
          if (start >= fileLength || end >= fileLength || start > end) {
            res.writeHead(416, { 'Content-Range': `bytes */${fileLength}`, 'Accept-Ranges':'bytes' });
            res.end();
            return;
          }
          const chunkSize = end - start + 1;
          console.log(`[STREAM_REQUEST] direct range torrent=${torrentId} file=${file.name} range=bytes=${start}-${end}/${fileLength} chunk=${chunkSize} useFs=${useFs}`);

          const trace = traceId ? session.getPlaybackTrace(traceId) : null;
          const beforeFirstFrame = !trace?.events?.T13_FIRST_FRAME;
          const containerMetadataRange = ['.mp4','.mov','.m4v'].includes(ext) && (
            start >= fileLength * 0.9 || start >= Math.max(0, fileLength - 4 * 1024 * 1024)
          ) && beforeFirstFrame;

          let selectionRole: 'startup' | 'playback' | 'seek' | 'metadata' = 'playback';
          if (containerMetadataRange) {
            selectionRole = 'metadata';
          } else if (req.query.role && ['startup', 'playback', 'seek', 'buffer', 'metadata'].includes(req.query.role as string)) {
            selectionRole = req.query.role as any;
          } else if (startTime > 0) {
            selectionRole = 'seek';
          } else if (start === 0) {
            selectionRole = 'startup';
          } else {
            const sessionFileKey = `${torrentId}:${fileId}`;
            const lastEnd = TorrentController.lastStreamEndBySession.get(sessionFileKey);
            if (lastEnd !== undefined && (start > lastEnd + 512 * 1024 || start < lastEnd - 64 * 1024)) {
              selectionRole = 'seek';
            } else if (lastEnd === undefined && start > 0) {
              selectionRole = 'seek';
            } else {
              selectionRole = 'playback';
            }
          }

          if (selectionRole === 'seek') {
            console.log(`[SEEK_TRACE] torrent=${torrentId} file=${fileId} mode=direct startByte=${start} endByte=${end} chunkSize=${chunkSize} startTime=${startTime} role=seek traceId=${traceId || 'none'}`);
          }

          // FFmpeg/FFprobe hop between header, index and target. Those reads must
          // not move the viewer's window; trackSequentialRead steers it instead.
          if (!useFs && !isRaw) {
            const pieceLen = (session as any).torrent?.pieceLength || 0;
            const fileOffset = (file as any).offset ?? 0;
            const startPiece = pieceLen ? Math.floor((fileOffset+start)/pieceLen) : -1;
            console.log(`[TORRENT_SELECTION] direct range startByte=${start} startPiece=${startPiece} pieceLen=${pieceLen} role=${selectionRole}`);
            console.log(`[PIECE_PRIORITY] targetPiece=${startPiece} mode=direct role=${selectionRole}`);
            if (containerMetadataRange) console.log(`[CONTAINER_METADATA_RANGE] format=${ext} bytes=${start}-${end} source=browser-range priority=90`);
            session.selectFileForStreaming(fileId, start, selectionRole);
          }
          if (!isRaw) TorrentController.lastStreamEndBySession.set(`${torrentId}:${fileId}`, end);
          console.log(`[RANGE_RESPONSE] 206 bytes ${start}-${end}/${fileLength}`);

          res.writeHead(206, {
            ...commonHeaders,
            'Content-Range': `bytes ${start}-${end}/${fileLength}`,
            'Content-Length': chunkSize,
          });
          if (isHead) { res.end(); return; }
          const tracker = isRaw && !isProbe && !useFs ? session.trackSequentialRead(fileId, start) : null;
          if (tracker) res.once('close', tracker.close);
          const stream: any = useFs
            ? fs.createReadStream(absolutePath, { start, end })
            : isRaw
              ? createTorrentReadStream(file, start, end, tracker?.advance)
              : (file as any).createReadStream({ start, end });
          let clientClosed = false;
          let first = true;
          stream.on('data', (chunk:any)=>{ if(first){ if (!isRaw) { session.recordHttpFirstByte(); if (traceId) { session.recordPlaybackEvent(traceId, fileId, 'T7_FIRST_REQUIRED_PIECE_RECEIVED'); session.recordPlaybackEvent(traceId, fileId, 'T9_FIRST_HTTP_BYTE'); } } console.log(`[HTTP_FIRST_BYTE] mode=direct position=${start} elapsedMs=${Date.now() - requestStartedAt} chunk=${chunk.length}`); first=false; }});
          stream.pipe(res);
          stream.on('error', (err:any)=>{
            const expectedCancellation = clientClosed || res.destroyed || err?.code === 'ERR_STREAM_PREMATURE_CLOSE' || /premature|aborted/i.test(err?.message || '');
            if (expectedCancellation) {
              console.log(`[STREAM_CANCELLED] client closed range bytes=${start}-${end}`);
              return;
            }
            console.error(`[Streaming] Range stream error:`, err);
            if (!res.headersSent) res.status(500).end();
            else res.end();
          });
          req.on('aborted', ()=>{ clientClosed = true; try{(stream as any).destroy?.();}catch{} });
          res.on('close', ()=>{
            if (!res.writableEnded) {
              clientClosed = true;
              try{(stream as any).destroy?.();}catch{}
            }
          });
        }
      }
    } catch (err) {
      next(err);
    }
  }
}
