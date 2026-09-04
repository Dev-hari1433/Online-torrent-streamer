import { PassThrough } from 'stream';
import ffmpeg from 'fluent-ffmpeg';
import { config } from '../config';
import { TranscodeQueue } from './TranscodeQueue';

export class Transcoder {
  private static buildBaseCommand(filePath: string, startTime: number): ffmpeg.FfmpegCommand {
    const command = ffmpeg(filePath);
    if (config.FFMPEG_PATH) command.setFfmpegPath(config.FFMPEG_PATH);
    if (config.FFPROBE_PATH) command.setFfprobePath(config.FFPROBE_PATH);
    // P0 ultra-fast start: shrink input analysis so FFmpeg emits the first
    // moof within hundreds of ms instead of probing 5MB+ of torrent-fed input.
    // 2MB/2s is enough to detect A/V streams; full track analysis happens async.
    command.inputOptions([
      '-probesize 2000000',
      '-analyzeduration 2000000',
      '-fflags +nobuffer+fastseek+discardcorrupt',
      '-flags low_delay',
      '-avioflags direct',
    ]);
    if (startTime > 0) {
      console.log(`[SEEK_TRACE] Transcoder input seek startTime=${startTime}s filePath=${filePath}`);
      command.inputOptions([`-ss ${startTime}`]);
    }
    return command;
  }

  /**
   * Fast remux to fragmented MP4: copy video and normalize audio to AAC.
   * Use when the video codec is browser compatible but the source container or
   * audio codec is not. This avoids expensive video re-encoding.
   */
  public static remux(
    filePath: string,
    startTime: number
  ): { stream: PassThrough; command: ffmpeg.FfmpegCommand } {
    const outputStream = new PassThrough();
    const command = this.buildBaseCommand(filePath, startTime);

    // Check concurrency
    const queue = TranscodeQueue.getInstance();
    if (!queue.canAccept()) {
      const err: any = new Error('TRANSCODER_BUSY');
      err.status = 503;
      err.code = 'TRANSCODER_BUSY';
      // Defer error to next tick so caller can handle
      process.nextTick(() => outputStream.destroy(err));
      return { stream: outputStream, command };
    }

    command
      .toFormat('mp4')
      .outputOptions([
        // Preserve browser-compatible video without re-encoding, but normalize
        // MKV audio (DTS/AC3/Opus variants) to broadly supported AAC.
        '-c:v copy',
        '-c:a aac',
        '-b:a 160k',
        '-movflags frag_keyframe+empty_moov+default_base_moof',
        '-flush_packets 1',
        '-sn',
      ]);

    command.on('error', (err) => {
      if (err.message && (err.message.includes('SIGKILL') || err.message.includes('ffmpeg was killed') || err.message.includes('TRANSCODER_BUSY'))) {
        return;
      }
      console.error(`[Transcoder] Remux error on ${filePath}:`, err.message);
      outputStream.destroy(err);
    });
    command.on('end', () => console.log(`[Transcoder] Remux complete for ${filePath}`));

    // Register in queue for tracking
    const jobId = `remux-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    try { queue.tryAcquire(jobId, command); } catch {}
    command.on('end', () => queue.kill(jobId));
    command.on('error', () => queue.kill(jobId));

    command.pipe(outputStream);
    return { stream: outputStream, command };
  }

  /**
   * Transcodes a video file on-demand to a fragmented MP4 stream.
   * Supports seeking by starting the FFmpeg transcode at a specific timestamp.
   * Optional height parameter triggers scaling for quality ladder (e.g. 720p from 1080p source).
   */
  public static transcode(
    filePath: string,
    startTime: number,
    targetHeight?: number
  ): { stream: PassThrough; command: ffmpeg.FfmpegCommand } {
    const outputStream = new PassThrough();
    const command = this.buildBaseCommand(filePath, startTime);

    const queue = TranscodeQueue.getInstance();
    if (queue.getActiveCount() >= queue.getMax()) {
      if (queue.getWaitingCount() >= 10) {
        const err: any = new Error('Transcoder busy — too many concurrent transcodes. Try again shortly.');
        err.status = 503;
        err.code = 'TRANSCODER_BUSY';
        process.nextTick(() => outputStream.destroy(err));
        return { stream: outputStream, command };
      }
    }

    const jobId = `transcode-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    queue.tryAcquire(jobId, command);

    const useHw = process.env.FFMPEG_HW === '1' || process.env.FFMPEG_HW === 'true';
    const videoCodec = useHw ? 'h264_nvenc' : 'libx264';
    const preset = useHw ? 'fast' : 'veryfast';

    const outputOpts: string[] = [
      '-movflags frag_keyframe+empty_moov+default_base_moof',
      `-preset ${preset}`,
      '-tune zerolatency',
      '-crf 22',
      '-threads 0',
      '-flush_packets 1',
      '-sn',
      '-pix_fmt yuv420p',
      '-profile:v high',
      '-level 4.1',
    ];

    // Quality scaling: e.g. source 1920x1080 -> requested 720p
    if (targetHeight && targetHeight > 0 && targetHeight < 2160) {
      // Scale preserving aspect ratio, ensure even dimensions
      outputOpts.push(`-vf scale=-2:${targetHeight}`);
      // Slightly higher CRF for lower resolutions to save bandwidth? keep 23 for <720p
      if (targetHeight <= 480) {
        const idx = outputOpts.findIndex(o=>o.startsWith('-crf'));
        if (idx!==-1) outputOpts[idx] = '-crf 24';
      }
    }

    command
      .toFormat('mp4')
      .videoCodec(videoCodec)
      .audioCodec('aac')
      .outputOptions(outputOpts)
      .audioChannels(2)
      .audioFrequency(44100);

    if (useHw) {
      command.outputOptions(['-rc vbr_hq', '-cq 23']);
    }

    command.on('error', (err) => {
      queue.kill(jobId);
      if (err.message && (err.message.includes('SIGKILL') || err.message.includes('ffmpeg was killed'))) {
        return;
      }
      console.error(`[Transcoder] FFmpeg error on ${filePath}:`, err.message);
      outputStream.destroy(err);
    });

    command.on('end', () => {
      queue.kill(jobId);
      console.log(`[Transcoder] FFmpeg stream complete for ${filePath}`);
    });

    command.pipe(outputStream);

    return {
      stream: outputStream,
      command: command,
    };
  }
}
