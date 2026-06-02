import axios from 'axios';
import { TorrentSession, TorrentFile, SubtitleTrack } from '../types';

const API_BASE_URL = import.meta.env.VITE_API_URL 
  ? `${import.meta.env.VITE_API_URL}/api`
  : 'http://localhost:5000/api';

const httpClient = axios.create({
  baseURL: API_BASE_URL,
  headers: {
    'Content-Type': 'application/json',
  },
});

export const apiService = {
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
  getSubtitleStreamUrl(id: string, fileId: string): string {
    return `${API_BASE_URL}/torrents/${id}/subtitles/${fileId}`;
  },

  /**
   * Gets the video/audio stream URL.
   */
  getStreamUrl(id: string, fileId: string, transcode: boolean = false, startTime: number = 0): string {
    let url = `${API_BASE_URL}/torrents/${id}/stream/${fileId}`;
    const params: string[] = [];
    if (transcode) params.push('transcode=true');
    if (startTime > 0) params.push(`startTime=${startTime}`);
    
    if (params.length > 0) {
      url += `?${params.join('&')}`;
    }
    return url;
  }
};
