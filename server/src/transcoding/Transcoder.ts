import { PassThrough } from 'stream';
import ffmpeg from 'fluent-ffmpeg';
import { config } from '../config';
import { TranscodeQueue } from './TranscodeQueue';

export class Transcoder {
  private static readonly SYNC_INPUT_OPTIONS = [
    // Rebuild irregular/missing source timestamps before demuxing. Avoid the
    // old low-delay/nobuffer flags: they can discard timing context and cause
    // audio to run ahead on damaged or incrementally available containers.
    '-fflags +genpts+discardcorrupt',
    '-probesize 2000000',
    '-analyzeduration 2000000',
  ];

  private static buildInputOptions(startTime = 0): string[] {
    if (!(startTime > 0)) return [...this.SYNC_INPUT_OPTIONS];
    return [...this.SYNC_INPUT_OPTIONS, `-ss ${startTime}`, '-noaccurate_seek'];
  }

  private static buildAudioFilter(audioDelayMs = 0, audioTempo = 1): string {
    const clampedDelayMs = Math.max(-2000, Math.min(2000, Math.round(audioDelayMs)));
    const filters: string[] = [];

    // Positive values delay audio that is ahead of video. Negative values trim
    // early audio. This changes audio only; the video packets remain untouched.
    if (clampedDelayMs > 0) {
      filters.push(`adelay=${clampedDelayMs}:all=1`);
    } else if (clampedDelayMs < 0) {
      filters.push(`atrim=start=${(Math.abs(clampedDelayMs) / 1000).toFixed(3)}`);
    }

    // Match a slightly short/long audio clock to the copied video duration.
    // Keep the correction tightly bounded so damaged metadata cannot cause an
    // audible speed change. atempo preserves pitch.
    const clampedTempo = Math.max(0.98, Math.min(1.02, Number(audioTempo) || 1));
    if (Math.abs(clampedTempo - 1) >= 0.00005) {
      filters.push(`atempo=${clampedTempo.toFixed(8)}`);
    }

    // async=1 only fills/trims hard discontinuities. A value greater than one
    // enables bounded continuous clock compensation (samples/second), which is
    // required for progressive lip-sync drift. N/SR/TB then gives the encoded
    // AAC stream one monotonic clock derived from the corrected sample count.
    filters.push('aresample=async=1000:min_hard_comp=0.020000:first_pts=0');
    filters.push('asetpts=N/SR/TB');
    return filters.join(',');
  }

  private static buildLosslessRemuxOutputOptions(audioDelayMs = 0, audioTempo = 1): string[] {
    return [
      '-map 0:v:0?',
      '-map 0:a:0?',
      '-c:v copy',
      '-copytb 1',
      '-c:a aac',
      '-b:a 192k',
      `-af ${this.buildAudioFilter(audioDelayMs, audioTempo)}`,
      '-avoid_negative_ts make_zero',
      '-movflags frag_keyframe+empty_moov+default_base_moof',
      '-flush_packets 1',
      '-sn',
    ];
  }

  public static getLosslessRemuxProfile(audioDelayMs = 0, audioTempo = 1, startTime = 0): { inputOptions: string[]; outputOptions: string[]; format: 'mp4' } {
    return {
      inputOptions: this.buildInputOptions(startTime),
      outputOptions: this.buildLosslessRemuxOutputOptions(audioDelayMs, audioTempo),
      format: 'mp4',
    };
  }

  private static buildBaseCommand(filePath: string, startTime: number): ffmpeg.FfmpegCommand {
    const command = ffmpeg(filePath);
    if (config.FFMPEG_PATH) command.setFfmpegPath(config.FFMPEG_PATH);
    if (config.FFPROBE_PATH) command.setFfprobePath(config.FFPROBE_PATH);
    command.inputOptions(this.buildInputOptions(startTime));
    if (startTime > 0) {
      // Video is stream-copied and can only start on an encoded keyframe. The
      // default accurate seek would discard pre-target transcoded audio while
      // retaining the copied video keyframe, making audio jump ahead. Keep both
      // streams on the same demuxer/keyframe boundary instead.
      console.log(`[SEEK_TRACE] Transcoder keyframe-consistent input seek startTime=${startTime}s accurate=false filePath=${filePath}`);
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
    startTime: number,
    audioDelayMs = 0,
    audioTempo = 1,
  ): { stream: PassThrough; command: ffmpeg.FfmpegCommand } {
    const outputStream = new PassThrough();
    const command = this.buildBaseCommand(filePath, startTime);

    // Check concurrency
    const queue = TranscodeQueue.getInstance();
    if (!queue.canAccept()) {
      const err: any = new Error('TRANSCODER_BUSY');
      err.status = 503;
      err.code = 'TRANSCODER_BUSY';
      // Throw before the controller commits HTTP headers, allowing a real 503.
      throw err;
    }

    command
      .toFormat('mp4')
      .outputOptions(this.buildLosslessRemuxOutputOptions(audioDelayMs, audioTempo));

    command.on('start', (commandLine: string) => {
      console.log(`[FFMPEG_PROFILE] video=copy audio=aac@192k pts=genpts+make_zero audioSync=continuous-aresample audioDelayMs=${Math.round(audioDelayMs)} audioTempo=${audioTempo.toFixed(8)} fragmentedMp4=true command=${commandLine}`);
    });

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
    const slot = queue.tryAcquire(jobId, command);
    if (!slot.accepted) {
      const error: any = new Error('TRANSCODER_BUSY');
      error.status = 503;
      error.code = 'TRANSCODER_BUSY';
      throw error;
    }
    command.on('end', () => queue.kill(jobId));
    command.on('error', () => queue.kill(jobId));

    command.pipe(outputStream);
    return { stream: outputStream, command };
  }

  /**
   * Backward-compatible entry point for older clients that still request
   * `transcode=true`. Video re-encoding and scaling are intentionally disabled:
   * all video leaves FFmpeg through `-c:v copy` at native resolution/bitrate.
   */
  public static transcode(
    filePath: string,
    startTime: number,
    targetHeight?: number
  ): { stream: PassThrough; command: ffmpeg.FfmpegCommand } {
    if (targetHeight) {
      console.warn(`[LOSSLESS_VIDEO] requestedHeight=${targetHeight} ignored=true reason=video-stream-copy-required`);
    }
    return this.remux(filePath, startTime);
  }
}
