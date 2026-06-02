import { PassThrough } from 'stream';
import ffmpeg from 'fluent-ffmpeg';
import { config } from '../config';

export class Transcoder {
  /**
   * Transcodes a video file on-demand to a fragmented MP4 stream.
   * Supports seeking by starting the FFmpeg transcode at a specific timestamp.
   * 
   * @param filePath Absolute path of the source video file on disk
   * @param startTime Start offset in seconds
   * @returns An object containing the output stream and the active FFmpeg command
   */
  public static transcode(
    filePath: string,
    startTime: number
  ): { stream: PassThrough; command: ffmpeg.FfmpegCommand } {
    const outputStream = new PassThrough();

    // Initialize command
    const command = ffmpeg(filePath);

    // Apply paths if configured
    if (config.FFMPEG_PATH) {
      command.setFfmpegPath(config.FFMPEG_PATH);
    }
    if (config.FFPROBE_PATH) {
      command.setFfprobePath(config.FFPROBE_PATH);
    }

    // Input options (seeking before input is faster as it skips decoding up to startTime)
    if (startTime > 0) {
      command.inputOptions([`-ss ${startTime}`]);
    }

    // Configure transcoding profile for web streaming
    command
      .toFormat('mp4')
      .videoCodec('libx264')
      .audioCodec('aac')
      .outputOptions([
        '-movflags frag_keyframe+empty_moov+default_base_moof', // Create fragmented MP4 streamable in chunks
        '-preset veryfast',    // Superior quality compared to ultrafast, low lag
        '-crf 22',             // High visual quality target
        '-threads 0',          // Use all CPU threads
        '-sn',                 // Skip subtitles
        '-pix_fmt yuv420p',    // Browser compatibility
        '-profile:v high',     // High profile for superior quality
        '-level 4.1',          // H.264 High Profile level 4.1 (industry standard for HD web video)
      ])
      .audioChannels(2)      // Downmix audio to stereo for standard web playback
      .audioFrequency(44100);

    // Error handling
    command.on('error', (err) => {
      // Ignore errors caused by user disconnecting/killing the process
      if (err.message && (err.message.includes('SIGKILL') || err.message.includes('ffmpeg was killed'))) {
        return;
      }
      console.error(`[Transcoder] FFmpeg error on ${filePath}:`, err.message);
      outputStream.destroy(err);
    });

    command.on('end', () => {
      console.log(`[Transcoder] FFmpeg stream complete for ${filePath}`);
    });

    // Pipe the transcoded output into the PassThrough stream
    command.pipe(outputStream);

    return {
      stream: outputStream,
      command: command,
    };
  }
}
