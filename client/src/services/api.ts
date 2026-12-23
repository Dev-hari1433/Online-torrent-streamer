import axios from 'axios';
import { TorrentSession, TorrentFile, SubtitleTrack } from '../types';
import { getSupabaseBrowserClient } from '../lib/supabase/client';

// An empty value means "same origin" (the server also hosts this page).
const SERVER_BASE_URL = (process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:5000').replace(/\/$/, '');
const API_BASE_URL = `${SERVER_BASE_URL}/api`;

const httpClient = axios.create({
  baseURL: API_BASE_URL,
  headers: {
    'Content-Type': 'application/json',
  },
});

httpClient.interceptors.request.use(async (request) => {
  const supabase = getSupabaseBrowserClient();
  if (!supabase) return request;
  const { data } = await supabase.auth.getSession();
  if (data.session?.access_token) request.headers.Authorization = `Bearer ${data.session.access_token}`;
  return request;
});

export interface HlsStatus {
  jobId: string;
  state: 'starting' | 'ready' | 'ended' | 'failed';
  error: string | null;
  startTime: number;
  producedSeconds: number;
  playlist: string;
}

export const apiService = {
  absoluteUrl(path: string): string {
    return `${SERVER_BASE_URL}${path}`;
  },

  async startHls(id: string, fileId: string, params: { time: number; viewer: string; audio: number; audioDelayMs: number }): Promise<HlsStatus> {
    const response = await httpClient.post(`/torrents/${id}/hls/${fileId}`, {}, { params });
    return response.data;
  },

  /** Long-polls: resolves when the stream is playable, or after ~15 s. */
  async getHlsStatus(id: string, jobId: string): Promise<HlsStatus> {
    const response = await httpClient.get(`/torrents/${id}/hls/${jobId}/status`);
    return response.data;
  },

  /**
   * Submit a magnet URL to start downloading/streaming.
   */
  async addMagnet(magnetUrl: string): Promise<{ torrentId: string; name: string; infoHash: string }> {
    const response = await httpClient.post('/torrents/magnet', { magnetUrl });
    return response.data;
  },

  /**
   * Upload a .torrent file to start downloading/streaming.
   */
  async uploadTorrentFile(file: File): Promise<{ torrentId: string; name: string; infoHash: string }> {
    const formData = new FormData();
    formData.append('torrent', file);
    const response = await httpClient.post('/torrents/upload', formData, {
      headers: {
        'Content-Type': 'multipart/form-data',
      },
    });
    return response.data;
  },

  /**
   * Get all active torrent sessions.
   */
  async getTorrents(): Promise<TorrentSession[]> {
    const response = await httpClient.get('/torrents');
    return response.data;
  },

  /**
   * Get specific torrent details and stats.
   */
  async getTorrentDetails(id: string): Promise<TorrentSession> {
    const response = await httpClient.get(`/torrents/${id}`);
    return response.data;
  },

  /**
   * Remove a torrent session and purge its files.
   */
  async removeTorrent(id: string): Promise<{ message: string }> {
    const response = await httpClient.delete(`/torrents/${id}`);
    return response.data;
  },

  /**
   * Get all files for a specific torrent.
   */
  async getFiles(id: string): Promise<TorrentFile[]> {
    const response = await httpClient.get(`/torrents/${id}/files`);
    return response.data;
  },

  async getMediaInfo(id: string, fileId: string): Promise<any> {
    const response = await httpClient.get(`/torrents/${id}/media-info`, { params: { fileId } });
    return response.data;
  },

  async getPlaybackInfo(id: string, fileId: string, traceId?: string, userActionAt?: number): Promise<import('../types').PlaybackConfig> {
    const response = await httpClient.get(`/torrents/${id}/playback/${fileId}`, { params: { traceId, userActionAt } });
    return response.data;
  },

  async prioritize(
    torrentId: string,
    fileId: string,
    timeSec: number,
    role: 'startup'|'playback'|'seek'|'buffer'|'metadata' = 'seek',
    context?: { traceId?: string; userActionAt?: number; telemetry?: Record<string, unknown> },
  ): Promise<any> {
    // Send a JSON object instead of `null`: express.json({ strict: true }) rejects
    // a top-level JSON primitive before the request can reach the controller.
    const res = await httpClient.post(`/torrents/${torrentId}/prioritize/${fileId}`, context || {}, { params: { time: timeSec, role, traceId: context?.traceId, userActionAt: context?.userActionAt } });
    return res.data;
  },

  async reportPlaybackEvent(
    torrentId: string,
    fileId: string,
    traceId: string,
    event: string,
    at: number = Date.now(),
    data: Record<string, unknown> = {},
  ): Promise<any> {
    const res = await httpClient.post(`/torrents/${torrentId}/playback/${fileId}/trace`, { traceId, event, at, data });
    return res.data;
  },

  async getDiscoveryState(id: string): Promise<any> {
    const res = await httpClient.get(`/torrents/${id}/discovery`);
    return res.data;
  },

  async retryDiscovery(id: string): Promise<any> {
    const res = await httpClient.post(`/torrents/${id}/retry`);
    return res.data;
  },

  async getNetworkDiagnostics(): Promise<any> {
    const res = await httpClient.get(`/torrents/diagnostics/network`);
    return res.data;
  },

  /**
   * Discovers subtitle tracks for a specific torrent.
   */
  async getSubtitles(id: string): Promise<SubtitleTrack[]> {
    const response = await httpClient.get(`/torrents/${id}/subtitles`);
    return response.data;
  },
  
  /**
   * Gets the subtitle stream URL.
   */
  getSubtitleStreamUrl(id: string, fileId: string, offsetSeconds = 0): string {
    return `${API_BASE_URL}/torrents/${id}/subtitles/${fileId}${offsetSeconds > 0 ? `?offset=${offsetSeconds}` : ''}`;
  },

  /**
   * Gets the video/audio stream URL. Supports direct/remux/transcode hint + quality height + startTime.
   */
  getStreamUrl(id: string, fileId: string, mode: 'direct' | 'remux' | 'transcode' | boolean = false, startTime: number = 0, targetHeight?: number, traceId?: string, userActionAt?: number, audioDelayMs?: number): string {
    let url = `${API_BASE_URL}/torrents/${id}/stream/${fileId}`;
    const params: string[] = [];
    if (typeof mode === 'boolean') {
      if (mode) params.push('transcode=true');
    } else if (mode === 'direct') params.push('direct=true');
    else if (mode === 'remux') params.push('remux=true');
    else if (mode === 'transcode') params.push('transcode=true');
    if (startTime > 0) params.push(`startTime=${startTime}`);
    if (targetHeight && targetHeight>0) params.push(`height=${targetHeight}`);
    if (traceId) params.push(`traceId=${encodeURIComponent(traceId)}`);
    if (userActionAt) params.push(`userActionAt=${encodeURIComponent(String(userActionAt))}`);
    if (audioDelayMs) params.push(`audioDelayMs=${Math.max(-2000, Math.min(2000, Math.round(audioDelayMs)))}`);
    
    if (params.length > 0) {
      url += `?${params.join('&')}`;
    }
    return url;
  },

  getStreamUrlWithDecision(id: string, fileId: string, decision?: 'direct'|'remux'|'transcode', startTime:number=0, targetHeight?:number, traceId?:string, userActionAt?:number, audioDelayMs?:number): string {
    return this.getStreamUrl(id, fileId, decision as any, startTime, targetHeight, traceId, userActionAt, audioDelayMs);
  }
};
