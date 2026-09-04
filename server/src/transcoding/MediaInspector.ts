import ffmpeg from 'fluent-ffmpeg';
import { config } from '../config';
import path from 'path';
import fs from 'fs';

export type DeliveryDecision = 'direct' | 'remux' | 'transcode';
export type ContainerKind = 'mp4' | 'webm' | 'mkv' | 'avi' | 'mov' | 'ts' | 'flv' | 'unknown';

export interface AudioTrackInfo { index: number; codec?: string; language?: string; channels?: number; title?: string; }
export interface SubtitleInfo { index: number; codec?: string; language?: string; title?: string; }

export interface MediaProbe {
  container: ContainerKind;
  videoCodec?: string; // e.g. h264, hevc, vp9, av1
  audioCodec?: string; // e.g. aac, opus, mp3, ac3
  width?: number;
  height?: number;
  fps?: number;
  duration?: number;
  bitrate?: number;
  audioChannels?: number;
  sampleRate?: number;
  hasVideo: boolean;
  hasAudio: boolean;
  isBrowserPlayable: boolean;
  decision: DeliveryDecision;
  reason: string;
  moovAtEnd?: boolean; // for mp4/mov
  size?: number;
  // Extended
  audioTracks?: AudioTrackInfo[];
  subtitleStreams?: SubtitleInfo[];
  isHDR?: boolean;
  totalBitrate?: number;
  videoBitrate?: number;
  audioBitrate?: number;
}

const BROWSER_VIDEO = new Set(['h264', 'avc', 'vp9', 'vp09', 'av1', 'av01']);
const BROWSER_AUDIO = new Set(['aac', 'mp3', 'opus', 'vorbis']);
const PLAYABLE_CONTAINER_WITH_BROWSER_CODEC = new Set(['mp4', 'webm']);

function normalizeContainer(ext: string, formatName?: string): ContainerKind {
  const e = ext.toLowerCase().replace('.', '');
  if (['mp4', 'm4v', 'mov'].includes(e)) return e === 'mov' ? 'mov' : 'mp4';
  if (['webm'].includes(e)) return 'webm';
  if (['mkv', 'mka'].includes(e)) return 'mkv';
  if (['avi'].includes(e)) return 'avi';
  if (['ts', 'm2ts', 'mts'].includes(e)) return 'ts';
  if (['flv'].includes(e)) return 'flv';
  if (formatName) {
    if (formatName.includes('matroska')) return 'mkv';
    if (formatName.includes('webm')) return 'webm';
    if (formatName.includes('avi')) return 'avi';
    if (formatName.includes('mpegts')) return 'ts';
    if (formatName.includes('mov') || formatName.includes('mp4')) return 'mp4';
  }
  return 'unknown';
}

function normalizeVideoCodec(codec?: string): string | undefined {
  if (!codec) return undefined;
  const c = codec.toLowerCase();
  if (c.includes('h264') || c.includes('avc')) return 'h264';
  if (c.includes('hevc') || c.includes('h265')) return 'hevc';
  if (c.includes('vp9')) return 'vp9';
  if (c.includes('vp8')) return 'vp8';
  if (c.includes('av1') || c.includes('av01')) return 'av1';
  if (c.includes('mpeg4')) return 'mpeg4';
  if (c.includes('mpeg2')) return 'mpeg2';
  return c;
}

function normalizeAudioCodec(codec?: string): string | undefined {
  if (!codec) return undefined;
  const c = codec.toLowerCase();
  if (c.includes('aac')) return 'aac';
  if (c.includes('opus')) return 'opus';
  if (c.includes('mp3')) return 'mp3';
  if (c.includes('ac3') || c.includes('eac3')) return 'ac3';
  if (c.includes('dts')) return 'dts';
  if (c.includes('flac')) return 'flac';
  if (c.includes('vorbis')) return 'vorbis';
  return c;
}

// Fast moov position check for mp4/mov: scan head 8KB and tail 2MB
async function detectMoovAtEnd(filePath: string): Promise<boolean | undefined> {
  try {
    // If file is still incomplete (torrent), we might not have tail yet — fallback undefined
    const stat = await fs.promises.stat(filePath).catch(() => null as any);
    if (!stat || stat.size < 8192) return undefined;
    const fd = await fs.promises.open(filePath, 'r');
    try {
      const head = Buffer.alloc(8192);
      await fd.read(head, 0, 8192, 0);
      const headStr = head.toString('binary');
      const headHasMoov = headStr.includes('moov');
      const headHasMdat = headStr.includes('mdat');
      // If moov found in head, it's at beginning
      if (headHasMoov && headHasMdat) {
        const moovIdx = headStr.indexOf('moov');
        const mdatIdx = headStr.indexOf('mdat');
        if (moovIdx < mdatIdx) return false; // moov at beginning
      }
      // Check tail 1MB if we have enough data (only if file seems complete enough)
      const tailSize = Math.min(1024 * 1024, stat.size);
      const tail = Buffer.alloc(tailSize);
      await fd.read(tail, 0, tailSize, stat.size - tailSize);
      const tailStr = tail.toString('binary');
      if (tailStr.includes('moov')) return true;
      if (headHasMoov) return false;
      return undefined;
    } finally {
      await fd.close();
    }
  } catch {
    return undefined;
  }
}

export class MediaInspector {
  private static cache = new Map<string, {probe: MediaProbe, at: number, size: number}>();
  private static TTL_MS = 300_000; // 5 min stable; invalidated on size change
  private static NEG_TTL_MS = 15_000; // failed probe retry faster

  static async probe(filePath: string, extensionHint?: string): Promise<MediaProbe> {
    const ext = (extensionHint || path.extname(filePath)).toLowerCase();
    const isHttpInput = /^https?:\/\//i.test(filePath);
    let curSize = 0;
    if (!isHttpInput) {
      try { const s = await fs.promises.stat(filePath).catch(()=>null as any); if(s) curSize = s.size; } catch {}
    }
    const cached = this.cache.get(filePath);
    if (cached) {
      const ttl = cached.probe.reason.includes('failed') ? this.NEG_TTL_MS : this.TTL_MS;
      // If size changed > 256KB or duration missing but file grew, invalidate
      const sizeDelta = Math.abs(curSize - cached.size);
      if (Date.now() - cached.at < ttl && sizeDelta < 256*1024 && (cached.probe.duration || curSize < 5*1024*1024)) {
        return cached.probe;
      }
    }

    const probe = await this.probeInternal(filePath, ext, isHttpInput);
    this.cache.set(filePath, { probe, at: Date.now(), size: curSize });
    return probe;
  }

  private static probeInternal(filePath: string, ext: string, isHttpInput: boolean): Promise<MediaProbe> {
    return new Promise((resolve) => {
      const fallback: MediaProbe = {
        container: normalizeContainer(ext),
        hasVideo: ext.match(/\.(mp4|mkv|avi|mov|webm|ts|flv|m4v)$/i) !== null,
        hasAudio: ext.match(/\.(mp3|aac|wav|flac)$/i) !== null,
        isBrowserPlayable: false,
        decision: ext === '.mp4' || ext === '.webm' ? 'direct' : 'transcode',
        reason: 'probe failed - fallback to extension',
      };

      // If file doesn't exist or is too small (torrent incomplete), fallback quickly but cache short
      try {
        if (isHttpInput) {
          // The HTTP stream endpoint supplies content type and ranges; do not apply
          // filesystem existence/size checks to a URL.
        } else {
        if (!fs.existsSync(filePath)) {
          resolve(fallback);
          return;
        }
        const stat = fs.statSync(filePath);
        if (stat.size < 1024 * 64) {
          resolve(fallback);
          return;
        }
        (fallback as any).size = stat.size;
        }
      } catch {
        resolve(fallback);
        return;
      }

      const cmd = ffmpeg(filePath);
      if (config.FFPROBE_PATH) cmd.setFfprobePath(config.FFPROBE_PATH);
      // Timeout ffprobe quickly to not block startup — 8s max
      const timeout = setTimeout(()=>{ try{(cmd as any).kill && (cmd as any).kill();}catch{} }, 8000);
      cmd.ffprobe(async (err, data) => {
        clearTimeout(timeout);
        if (err || !data) {
          resolve(fallback);
          return;
        }
        try {
          const formatName = (data as any).format?.format_name || '';
          const duration = (data as any).format?.duration ? Number((data as any).format.duration) : undefined;
          const bitrate = (data as any).format?.bit_rate ? Number((data as any).format.bit_rate) : undefined;
          const size = (data as any).format?.size ? Number((data as any).format.size) : undefined;
          const streams: any[] = (data as any).streams || [];
          const vStream = streams.find(s => s.codec_type === 'video');
          const aStream = streams.find(s => s.codec_type === 'audio');
          const aStreams = streams.filter(s => s.codec_type === 'audio');
          const sStreams = streams.filter(s => s.codec_type === 'subtitle');

          const container = normalizeContainer(ext, formatName);
          const vCodec = normalizeVideoCodec(vStream?.codec_name);
          const aCodec = normalizeAudioCodec(aStream?.codec_name);

          const hasVideo = !!vStream;
          const hasAudio = !!aStream;
          const width = vStream?.width;
          const height = vStream?.height;
          const rawFps = vStream?.avg_frame_rate || vStream?.r_frame_rate;
          let fps: number|undefined = undefined;
          if (rawFps && typeof rawFps === 'string' && rawFps.includes('/')) {
            const [n,d] = rawFps.split('/').map(Number);
            if (d && n) fps = n/d;
          } else if (rawFps) fps = Number(rawFps);
          if (fps && (!isFinite(fps) || fps>120)) fps = undefined;
          const audioChannels = aStream?.channels;
          const sampleRate = aStream?.sample_rate ? Number(aStream.sample_rate) : undefined;
          const videoBitrate = vStream?.bit_rate ? Number(vStream.bit_rate) : undefined;
          const audioBitrate = aStream?.bit_rate ? Number(aStream.bit_rate) : undefined;
          const totalBitrate = bitrate;
          // HDR detection
          const colorTransfer = (vStream as any)?.color_transfer;
          const isHDR = colorTransfer && ['smpte2084','arib-std-b67','smpte2084','bt2020'].some(s=> String(colorTransfer).toLowerCase().includes(s));
          const audioTracks: AudioTrackInfo[] = aStreams.map((s:any,i:number)=>({ index: s.index ?? i, codec: normalizeAudioCodec(s.codec_name), language: s.tags?.language || s.tags?.LANGUAGE || 'und', channels: s.channels, title: s.tags?.title }));
          const subtitleStreams: SubtitleInfo[] = sStreams.map((s:any,i:number)=>({ index: s.index ?? i, codec: s.codec_name, language: s.tags?.language || s.tags?.LANGUAGE || 'und', title: s.tags?.title }));

          const videoPlayable = vCodec ? BROWSER_VIDEO.has(vCodec) : !hasVideo;
          const audioPlayable = aCodec ? BROWSER_AUDIO.has(aCodec) : !hasAudio;
          const codecsPlayable = videoPlayable && audioPlayable;

          let decision: DeliveryDecision = 'direct';
          let reason = '';
          let moovAtEnd: boolean | undefined = undefined;

          if (!isHttpInput && (container === 'mp4' || container === 'mov')) {
            moovAtEnd = await detectMoovAtEnd(filePath);
          }

          if (!hasVideo && hasAudio) {
            if (codecsPlayable && PLAYABLE_CONTAINER_WITH_BROWSER_CODEC.has(container)) {
              decision = 'direct';
              reason = 'audio browser compatible';
            } else if (codecsPlayable) {
              decision = 'remux';
              reason = 'audio codec ok, container needs remux';
            } else {
              decision = 'transcode';
              reason = 'audio codec not browser compatible';
            }
          } else if (codecsPlayable) {
            if (container === 'mp4' || container === 'webm') {
              decision = 'direct';
              reason = 'container and codecs browser compatible';
            } else if (container === 'mkv' || container === 'mov' || container === 'avi' || container === 'ts' || container === 'flv') {
              decision = 'remux';
              reason = `codecs ${vCodec}/${aCodec} browser compatible, container ${container} requires remux`;
            } else {
              decision = 'remux';
              reason = 'codecs playable but container fast remux preferred';
            }
          } else {
            decision = 'transcode';
            reason = `codecs ${vCodec}/${aCodec} not browser playable`;
          }

          const isBrowserPlayable = decision === 'direct';
          const probeResult: MediaProbe = {
            container, videoCodec: vCodec, audioCodec: aCodec,
            width, height, fps, duration, bitrate, audioChannels, sampleRate,
            hasVideo, hasAudio, isBrowserPlayable, decision, reason, moovAtEnd, size,
            audioTracks, subtitleStreams, isHDR, totalBitrate, videoBitrate, audioBitrate
          };
          resolve(probeResult);
        } catch (e) {
          resolve(fallback);
        }
      });
    });
  }

  static clearCache(filePath?: string) {
    if (filePath) this.cache.delete(filePath);
    else this.cache.clear();
  }
}
