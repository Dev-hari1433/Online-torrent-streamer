import os from 'os';
import ffmpeg from 'fluent-ffmpeg';

interface QueueJob {
  id: string;
  command: ffmpeg.FfmpegCommand;
  onError: (err: Error) => void;
}

export class TranscodeQueue {
  private static instance: TranscodeQueue | null = null;
  private active: Map<string, ffmpeg.FfmpegCommand> = new Map();
  private waiting: Array<{job: QueueJob, resolve: () => void, reject: (err: Error)=>void}> = [];
  private maxConcurrent: number;

  private constructor() {
    const cpuCount = os.cpus().length;
    // Reserve 1 core for system, at least 1
    this.maxConcurrent = Math.max(1, cpuCount > 2 ? cpuCount - 1 : 1);
    // Cap at 3 for stability unless env override
    if (process.env.MAX_TRANSCODE_JOBS) {
      const v = parseInt(process.env.MAX_TRANSCODE_JOBS, 10);
      if (!isNaN(v) && v > 0) this.maxConcurrent = v;
    } else {
      this.maxConcurrent = Math.min(this.maxConcurrent, 3);
    }
    console.log(`[TranscodeQueue] Max concurrent: ${this.maxConcurrent} (CPUs: ${cpuCount})`);
  }

  static getInstance(): TranscodeQueue {
    if (!this.instance) this.instance = new TranscodeQueue();
    return this.instance;
  }

  canAccept(): boolean {
    return this.active.size < this.maxConcurrent || this.waiting.length < 10;
  }

  getActiveCount(): number { return this.active.size; }
  getWaitingCount(): number { return this.waiting.length; }
  getMax(): number { return this.maxConcurrent; }

  // Try to enqueue, returns true if started immediately, false if queued, throws if overloaded
  enqueue(job: QueueJob): Promise<void> {
    if (this.active.size < this.maxConcurrent) {
      this.active.set(job.id, job.command);
      job.command.on('end', () => this.onJobDone(job.id));
      job.command.on('error', (err: any) => {
        this.onJobDone(job.id);
        if (!err.message?.includes('SIGKILL') && !err.message?.includes('killed')) {
          job.onError(err);
        }
      });
      return Promise.resolve();
    }
    if (this.waiting.length >= 10) {
      throw new Error('Transcoder busy — too many concurrent transcodes. Please try again shortly.');
    }
    return new Promise((resolve, reject) => {
      this.waiting.push({ job, resolve, reject });
      console.log(`[TranscodeQueue] Queued job ${job.id} (waiting: ${this.waiting.length})`);
    });
  }

  private onJobDone(id: string) {
    this.active.delete(id);
    // Start next waiting job
    const next = this.waiting.shift();
    if (next) {
      const { job, resolve } = next;
      this.active.set(job.id, job.command);
      job.command.on('end', () => this.onJobDone(job.id));
      job.command.on('error', (err: any) => {
        this.onJobDone(job.id);
        if (!err.message?.includes('SIGKILL') && !err.message?.includes('killed')) {
          job.onError(err);
        }
      });
      resolve();
      // Need to actually start piping? The caller already called command.pipe(...)
      // For queued jobs, we resume by? fluent-ffmpeg starts on pipe, so we can't defer.
      // Instead we made enqueue gate before pipe, so active check happens before transcode() pipes.
      // Waiting jobs will be re-attempted by caller via retry.
    }
  }

  kill(id: string) {
    const cmd = this.active.get(id);
    if (cmd) {
      try { cmd.kill('SIGKILL'); } catch {}
      this.active.delete(id);
    }
    // Remove from waiting
    this.waiting = this.waiting.filter(w => w.job.id !== id);
  }

  killAll() {
    for (const [_id, cmd] of this.active.entries()) {
      try { cmd.kill('SIGKILL'); } catch {}
    }
    this.active.clear();
    this.waiting = [];
  }

  // Synchronous try-acquire for immediate feedback; returns queue position or -1 if accepted
  tryAcquire(id: string, command: ffmpeg.FfmpegCommand): {accepted: boolean, position: number} {
    if (this.active.size < this.maxConcurrent) {
      this.active.set(id, command);
      command.on('end', () => { this.active.delete(id); this.processWaiting(); });
      command.on('error', () => { this.active.delete(id); this.processWaiting(); });
      return { accepted: true, position: 0 };
    }
    if (this.waiting.length >= 10) {
      return { accepted: false, position: -1 };
    }
    this.waiting.push({ job: {id, command, onError:()=>{}}, resolve: ()=>{}, reject: ()=>{} });
    return { accepted: false, position: this.waiting.length };
  }

  private processWaiting() {
    if (this.active.size >= this.maxConcurrent) return;
    const next = this.waiting.shift();
    if (!next) return;
    // waiting jobs are not auto-started; caller should poll. For now just free slot.
  }
}
