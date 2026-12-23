import { ChildProcess, execFile, spawn } from 'child_process';
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { config } from '../config';
import { Fmp4Segmenter, MediaSegment } from './Fmp4Segmenter';

export interface HlsJobOptions {
  torrentId: string;
  fileId: string;
  /** Loopback URL (or path) FFmpeg reads the source from. */
  input: string;
  time: number;
  audioTrack: number;
  audioDelayMs: number;
  /** Resolves codec details; the job starts once they are known. */
  inspect: () => Promise<{ videoCodec?: string; audioTracks?: Array<{ codec?: string }> } | null>;
  /** One viewer owns one job; a seek replaces it. */
  viewer: string;
}

export type HlsJobState = 'starting' | 'ready' | 'ended' | 'failed';

// Both tools re-read the file header on every seek; keep that short and inside
// the part of the file the windowed cache never evicts.
const INSPECT = ['-probesize', '2000000', '-analyzeduration', '2000000'];

interface StoredSegment { index: number; duration: number; bytes: number; end: number }

export class HlsJob {
  public readonly id = randomUUID();
  public state: HlsJobState = 'starting';
  public error: string | null = null;
  /** Film time that corresponds to 0 on this job's timeline. */
  public startTime = 0;
  public lastUsedAt = Date.now();

  private readonly dir: string;
  private process: ChildProcess | null = null;
  private probe: ChildProcess | null = null;
  private segments: StoredSegment[] = [];
  private nextIndex = 0;
  private producedSeconds = 0;
  private requestedIndex = -1;
  private longest = 1;
  private writes: Promise<unknown> = Promise.resolve();
  private changed = new Set<() => void>();
  private destroyed = false;
  private stderr = '';
  private servedIndex = -1;
  private media: Awaited<ReturnType<HlsJobOptions['inspect']>> = null;

  constructor(public readonly options: HlsJobOptions) {
    this.dir = path.join(config.CACHE_DIR, options.torrentId, `hls-${this.id}`);
    this.startTime = options.time;
  }

  public async start(): Promise<void> {
    try {
      await fs.promises.mkdir(this.dir, { recursive: true });
      const [media, keyframe] = await Promise.all([
        this.options.inspect().catch(() => null),
        this.options.time > 0 ? this.findKeyframe(this.options.time) : 0,
      ]);
      this.media = media;
      if (!this.destroyed) this.run(keyframe);
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Copied video can only begin on a keyframe, up to ~10 s before the request.
   * Knowing exactly which one keeps the clock and subtitles right after a seek.
   */
  private findKeyframe(time: number): Promise<number> {
    return new Promise((resolve) => {
      this.probe = execFile(config.FFPROBE_PATH, [
        '-v', 'error', ...INSPECT, '-select_streams', 'v:0', '-read_intervals', `${time}%+#1`,
        '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', this.options.input,
      ], { timeout: 45_000 }, (_error, stdout) => {
        this.probe = null;
        const found = parseFloat(String(stdout));
        resolve(Number.isFinite(found) && found <= time + 0.5 ? Math.max(0, found) : time);
      });
    });
  }

  private args(keyframe: number): string[] {
    const { input, audioTrack, audioDelayMs } = this.options;
    const audioCodec = this.media?.audioTracks?.[audioTrack]?.codec;
    const videoCodec = this.media?.videoCodec;
    const delay = Math.max(-2000, Math.min(2000, Math.round(audioDelayMs)));
    const copyAudio = audioCodec === 'aac' && delay === 0;
    const filters = [
      ...(delay > 0 ? [`adelay=${delay}:all=1`] : []),
      ...(delay < 0 ? [`atrim=start=${-delay / 1000}`, 'asetpts=PTS-STARTPTS'] : []),
      // Fills gaps and absorbs clock drift using the source timestamps.
      'aresample=async=1000',
    ];
    return [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-fflags', '+genpts', ...INSPECT,
      // FFmpeg moves input seeks slightly back for B-frames, so aim just past
      // the keyframe to land on it rather than on the previous one.
      ...(keyframe > 0 ? ['-ss', (keyframe + 0.15).toFixed(3), '-noaccurate_seek'] : []),
      '-i', input,
      '-map', '0:V:0', '-map', `0:a:${audioTrack}?`, '-sn', '-dn', '-map_chapters', '-1',
      '-c:v', 'copy',
      // Browsers only accept HEVC-in-MP4 under this tag.
      ...(videoCodec === 'hevc' ? ['-tag:v', 'hvc1'] : []),
      ...(copyAudio
        ? ['-c:a', 'copy']
        : ['-c:a', 'aac', '-ac', '2', '-b:a', '160k', '-af', filters.join(',')]),
      '-avoid_negative_ts', 'make_zero',
      '-max_muxing_queue_size', '4096',
      // Keep each track's true start time in the fragments: MSE ignores edit
      // lists, so relying on them would shift audio against video.
      '-use_editlist', '0',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof+frag_discont',
      '-frag_duration', '1000000',
      '-f', 'mp4', 'pipe:1',
    ];
  }

  private run(keyframe: number): void {
    const child = spawn(config.FFMPEG_PATH, this.args(keyframe), { stdio: ['ignore', 'pipe', 'pipe'] });
    this.process = child;
    const segmenter = new Fmp4Segmenter(
      (init) => this.save('init.mp4', [init]),
      (segment) => {
        if (this.nextIndex === 0) this.startTime = Math.max(0, keyframe - (segmenter.firstVideoTime || 0));
        this.addSegment(segment);
      },
      Math.max(1, this.options.time - keyframe + 0.7),
    );
    child.stdout!.on('data', (chunk: Buffer) => {
      try {
        segmenter.write(chunk);
      } catch (error) {
        this.fail((error as Error).message);
      }
    });
    child.stderr!.on('data', (chunk) => { this.stderr = (this.stderr + chunk).slice(-2000); });
    child.on('error', (error) => this.fail(`FFmpeg could not start: ${error.message}`));
    child.on('close', (code) => {
      this.process = null;
      if (this.destroyed || this.state === 'failed') return;
      if (code !== 0) return this.fail(this.stderr.trim().split('\n').pop() || `FFmpeg exited with ${code}`);
      segmenter.end();
      this.writes = this.writes.then(() => {
        if (this.segments.length === 0) return this.fail('No playable video in this file');
        this.state = 'ended';
        this.notify();
      });
    });
  }

  private save(name: string, data: Buffer[]): void {
    this.writes = this.writes.then(async () => {
      if (!this.destroyed) await fs.promises.writeFile(path.join(this.dir, name), data);
    }).catch((error) => this.fail(`Could not store media: ${error.message}`));
  }

  private addSegment(segment: MediaSegment): void {
    const index = this.nextIndex++;
    this.producedSeconds += segment.duration;
    const stored = { index, duration: segment.duration, bytes: segment.bytes, end: this.producedSeconds };
    this.save(`${index}.m4s`, segment.data);
    // Announce a segment only after it is completely on disk.
    this.writes = this.writes.then(() => {
      if (this.destroyed || this.state === 'failed') return;
      this.segments.push(stored);
      this.longest = Math.max(this.longest, segment.duration);
      if (this.state === 'starting') this.state = 'ready';
      this.regulate();
      this.notify();
    });
  }

  /** Pause FFmpeg when far enough ahead; drop media well behind the viewer. */
  private regulate(): void {
    const viewed = this.segments.find((segment) => segment.index >= this.requestedIndex)?.end || 0;
    const ahead = this.segments.filter((segment) => segment.index > this.requestedIndex);
    const aheadBytes = ahead.reduce((sum, segment) => sum + segment.bytes, 0);
    const maxBytes = config.HLS_MAX_BUFFER_MB * 1024 * 1024;
    const full = this.producedSeconds - viewed > config.HLS_LEAD_SECONDS || aheadBytes > maxBytes / 2;
    const stdout = this.process?.stdout;
    if (full && ahead.length > 1) stdout?.pause();
    else stdout?.resume();

    let total = this.segments.reduce((sum, segment) => sum + segment.bytes, 0);
    while (this.segments.length && this.segments[0].index < this.requestedIndex - 1
      && (this.segments[0].end < viewed - config.HLS_BACK_SECONDS || total > maxBytes)) {
      const old = this.segments.shift()!;
      total -= old.bytes;
      fs.promises.unlink(path.join(this.dir, `${old.index}.m4s`)).catch(() => {});
    }
  }

  private notify(): void {
    for (const listener of [...this.changed]) listener();
  }

  /** Resolves when the predicate holds, the job stops, or the time is up. */
  public waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
    if (predicate() || this.destroyed) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = () => { clearTimeout(timer); this.changed.delete(check); resolve(); };
      const check = () => { if (this.destroyed || predicate()) finish(); };
      const timer = setTimeout(finish, timeoutMs);
      this.changed.add(check);
    });
  }

  public playlist(): string {
    const lines = [
      '#EXTM3U', '#EXT-X-VERSION:7',
      `#EXT-X-TARGETDURATION:${Math.ceil(this.longest)}`,
      `#EXT-X-MEDIA-SEQUENCE:${this.segments[0]?.index ?? 0}`,
      '#EXT-X-MAP:URI="init.mp4"',
    ];
    for (const segment of this.segments) lines.push(`#EXTINF:${segment.duration.toFixed(5)},`, `${segment.index}.m4s`);
    if (this.state === 'ended') lines.push('#EXT-X-ENDLIST');
    return `${lines.join('\n')}\n`;
  }

  /**
   * Holds a repeat playlist request until there is something new to announce,
   * so the player learns about each segment the moment it exists.
   */
  public async nextPlaylist(): Promise<string> {
    const lastIndex = () => this.segments.at(-1)?.index ?? -1;
    await this.waitFor(() => lastIndex() > this.servedIndex || this.state === 'ended' || this.state === 'failed', 4000);
    this.servedIndex = lastIndex();
    return this.playlist();
  }

  /** Absolute path for a playlist entry, or null when it is not available. */
  public resolveFile(name: string): string | null {
    if (name === 'init.mp4') return path.join(this.dir, name);
    const match = /^(\d{1,7})\.m4s$/.exec(name);
    const index = match ? Number(match[1]) : -1;
    if (!this.segments.some((segment) => segment.index === index)) return null;
    this.requestedIndex = index;
    this.regulate();
    return path.join(this.dir, name);
  }

  /** Playable means the requested instant itself has been produced. */
  public get playable(): boolean {
    if (this.state === 'ended' || this.state === 'failed') return true;
    return this.state === 'ready' && (this.segments.at(-1)?.end || 0) >= this.options.time - this.startTime + 0.5;
  }

  public status(): Record<string, unknown> {
    return {
      jobId: this.id,
      state: this.state === 'ready' && !this.playable ? 'starting' : this.state,
      error: this.error,
      startTime: this.startTime,
      producedSeconds: Number(this.producedSeconds.toFixed(3)),
      playlist: `/api/torrents/${this.options.torrentId}/hls/${this.id}/index.m3u8`,
    };
  }

  private fail(message: string): void {
    if (this.destroyed || this.state === 'failed') return;
    console.error(`[HLS_FAILED] job=${this.id} ${message}`);
    this.state = 'failed';
    this.error = message;
    this.process?.kill('SIGKILL');
    this.notify();
  }

  public async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    this.probe?.kill('SIGKILL');
    this.process?.kill('SIGKILL');
    this.notify();
    await this.writes.catch(() => {});
    await fs.promises.rm(this.dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Owns every running remux: one per viewer, a global cap, idle clean-up. */
export class HlsManager {
  private static readonly jobs = new Map<string, HlsJob>();
  private static timer: NodeJS.Timeout | null = null;

  public static create(options: HlsJobOptions): HlsJob {
    for (const job of this.jobs.values()) if (job.options.viewer === options.viewer) this.remove(job);
    if (this.jobs.size >= config.HLS_MAX_JOBS) {
      // A closed tab never says goodbye, so prefer replacing a silent job.
      const idle = [...this.jobs.values()].sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
      if (Date.now() - idle.lastUsedAt < 30_000) {
        throw Object.assign(new Error('The server is already playing its maximum number of streams. Try again shortly.'), {
          status: 503, code: 'TRANSCODER_BUSY',
        });
      }
      this.remove(idle);
    }
    const job = new HlsJob(options);
    this.jobs.set(job.id, job);
    if (!this.timer) {
      this.timer = setInterval(() => this.sweep(), 10_000);
      this.timer.unref();
    }
    void job.start();
    return job;
  }

  public static get(torrentId: string, jobId: string): HlsJob | null {
    const job = this.jobs.get(jobId);
    if (!job || job.options.torrentId !== torrentId) return null;
    job.lastUsedAt = Date.now();
    return job;
  }

  public static async removeForTorrent(torrentId: string): Promise<void> {
    await Promise.all([...this.jobs.values()].filter((job) => job.options.torrentId === torrentId).map((job) => this.remove(job)));
  }

  public static remove(job: HlsJob): Promise<void> {
    this.jobs.delete(job.id);
    return job.destroy();
  }

  private static sweep(): void {
    for (const job of this.jobs.values()) {
      if (Date.now() - job.lastUsedAt > config.HLS_IDLE_SECONDS * 1000) void this.remove(job);
    }
  }
}
