export interface MediaSegment { data: Buffer[]; bytes: number; duration: number }

interface Box { type: string; start: number; bodyStart: number; end: number }

function* boxes(buf: Buffer, start = 0, end = buf.length): Generator<Box> {
  while (start + 8 <= end) {
    let size = buf.readUInt32BE(start);
    let header = 8;
    if (size === 1) { size = Number(buf.readBigUInt64BE(start + 8)); header = 16; }
    if (size < header || start + size > end) return;
    yield { type: buf.toString('latin1', start + 4, start + 8), start, bodyStart: start + header, end: start + size };
    start += size;
  }
}

function find(buf: Buffer, parent: { bodyStart: number; end: number }, type: string): Box | undefined {
  for (const box of boxes(buf, parent.bodyStart, parent.end)) if (box.type === type) return box;
  return undefined;
}

/**
 * Splits FFmpeg's fragmented-MP4 pipe into HLS segments. Working on the pipe
 * (rather than FFmpeg's own HLS writer) gives exact flow control: when we stop
 * reading, FFmpeg blocks and stops pulling from the torrent.
 */
export class Fmp4Segmenter {
  private chunks: Buffer[] = [];
  private buffered = 0;
  private init: Buffer[] = [];
  private initDone = false;
  private videoTrack = 0;
  private timescale = 1;
  private defaultDuration = 0;
  private current: MediaSegment = { data: [], bytes: 0, duration: 0 };
  private emitted = 0;
  /** Presentation time of the first video frame on the output clock. */
  public firstVideoTime: number | null = null;

  constructor(
    private readonly onInit: (init: Buffer) => void,
    private readonly onSegment: (segment: MediaSegment) => void,
    /** Length the first segment must reach before it may be cut. */
    private readonly firstSegmentSeconds = 1,
  ) {}

  public write(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.buffered += chunk.length;
    for (;;) {
      if (this.buffered < 16) return;
      const header = this.peek(16);
      let size = header.readUInt32BE(0);
      if (size === 1) size = Number(header.readBigUInt64BE(8));
      if (size < 8) throw new Error('Invalid MP4 stream from FFmpeg');
      if (this.buffered < size) return;
      this.handleBox(header.toString('latin1', 4, 8), this.take(size));
    }
  }

  public end(): void {
    this.flush();
  }

  private peek(length: number): Buffer {
    if (this.chunks[0].length < length) this.chunks = [Buffer.concat(this.chunks)];
    return this.chunks[0].subarray(0, length);
  }

  private take(length: number): Buffer {
    const parts: Buffer[] = [];
    let remaining = length;
    while (remaining > 0) {
      const head = this.chunks[0];
      if (head.length <= remaining) {
        parts.push(head);
        this.chunks.shift();
        remaining -= head.length;
      } else {
        parts.push(head.subarray(0, remaining));
        this.chunks[0] = head.subarray(remaining);
        remaining = 0;
      }
    }
    this.buffered -= length;
    return parts.length === 1 ? parts[0] : Buffer.concat(parts, length);
  }

  private handleBox(type: string, box: Buffer): void {
    if (type === 'ftyp' || type === 'moov') {
      this.init.push(box);
      if (type === 'moov') {
        this.parseMoov(box);
        this.initDone = true;
        this.onInit(Buffer.concat(this.init));
      }
      return;
    }
    if (!this.initDone || (type !== 'moof' && type !== 'mdat')) return; // e.g. trailing mfra
    if (type === 'moof') {
      const { duration, keyframe } = this.inspectFragment(box);
      // The first segments are cut early, mid-GOP if need be, so the picture
      // appears before a whole (often 10 s) keyframe interval has downloaded.
      // The very first one still spans keyframe -> requested time, because the
      // player starts loading at the segment that contains that time.
      // Afterwards prefer keyframes, which keep later rewinds clean.
      const length = this.current.duration;
      const early = this.emitted === 0 ? this.firstSegmentSeconds : 1;
      if (this.emitted < 3 ? length >= early : length >= 8 || (keyframe && length >= 4)) this.flush();
      this.current.duration += duration;
    }
    this.current.data.push(box);
    this.current.bytes += box.length;
  }

  private flush(): void {
    if (this.current.bytes === 0) return;
    const segment = this.current;
    this.current = { data: [], bytes: 0, duration: 0 };
    this.emitted++;
    this.onSegment(segment);
  }

  private parseMoov(buf: Buffer): void {
    const moov = [...boxes(buf)][0];
    for (const trak of boxes(buf, moov.bodyStart, moov.end)) {
      if (trak.type !== 'trak') continue;
      const tkhd = find(buf, trak, 'tkhd');
      const mdia = find(buf, trak, 'mdia');
      const mdhd = mdia && find(buf, mdia, 'mdhd');
      const hdlr = mdia && find(buf, mdia, 'hdlr');
      if (!tkhd || !mdhd || !hdlr) continue;
      const handler = buf.toString('latin1', hdlr.bodyStart + 8, hdlr.bodyStart + 12);
      if (handler !== 'vide' && this.videoTrack) continue;
      this.videoTrack = buf.readUInt32BE(tkhd.bodyStart + (buf[tkhd.bodyStart] === 1 ? 20 : 12));
      this.timescale = buf.readUInt32BE(mdhd.bodyStart + (buf[mdhd.bodyStart] === 1 ? 20 : 12)) || 1;
      if (handler === 'vide') break;
    }
    const mvex = find(buf, moov, 'mvex');
    if (!mvex) return;
    for (const trex of boxes(buf, mvex.bodyStart, mvex.end)) {
      if (trex.type === 'trex' && buf.readUInt32BE(trex.bodyStart + 4) === this.videoTrack) {
        this.defaultDuration = buf.readUInt32BE(trex.bodyStart + 12);
      }
    }
  }

  private inspectFragment(buf: Buffer): { duration: number; keyframe: boolean } {
    const moof = [...boxes(buf)][0];
    let total = 0;
    let keyframe = false;
    for (const traf of boxes(buf, moof.bodyStart, moof.end)) {
      if (traf.type !== 'traf') continue;
      const tfhd = find(buf, traf, 'tfhd');
      if (!tfhd || buf.readUInt32BE(tfhd.bodyStart + 4) !== this.videoTrack) continue;
      const tfhdFlags = buf.readUInt32BE(tfhd.bodyStart) & 0xffffff;
      let at = tfhd.bodyStart + 8 + (tfhdFlags & 0x1 ? 8 : 0) + (tfhdFlags & 0x2 ? 4 : 0);
      const sampleDuration = tfhdFlags & 0x8 ? buf.readUInt32BE(at) : this.defaultDuration;
      at += (tfhdFlags & 0x8 ? 4 : 0) + (tfhdFlags & 0x10 ? 4 : 0);
      const sampleFlags = tfhdFlags & 0x20 ? buf.readUInt32BE(at) : 0;
      let first = true;
      for (const trun of boxes(buf, traf.bodyStart, traf.end)) {
        if (trun.type !== 'trun') continue;
        const flags = buf.readUInt32BE(trun.bodyStart) & 0xffffff;
        const count = buf.readUInt32BE(trun.bodyStart + 4);
        at = trun.bodyStart + 8 + (flags & 0x1 ? 4 : 0) + (flags & 0x4 ? 4 : 0);
        if (first && count) {
          const flagsAt = flags & 0x4 ? at - 4 : flags & 0x400 ? at + (flags & 0x100 ? 4 : 0) + (flags & 0x200 ? 4 : 0) : -1;
          keyframe = ((flagsAt < 0 ? sampleFlags : buf.readUInt32BE(flagsAt)) & 0x10000) === 0;
          first = false;
        }
        const stride = [0x100, 0x200, 0x400, 0x800].filter((bit) => flags & bit).length * 4;
        if (this.firstVideoTime === null) {
          const tfdt = find(buf, traf, 'tfdt');
          const decode = !tfdt ? 0 : buf[tfdt.bodyStart] === 1
            ? Number(buf.readBigUInt64BE(tfdt.bodyStart + 4)) : buf.readUInt32BE(tfdt.bodyStart + 4);
          const composition = flags & 0x800 && count ? buf.readInt32BE(at + stride - 4) : 0;
          this.firstVideoTime = (decode + composition) / this.timescale;
        }
        if (flags & 0x100) for (let i = 0; i < count; i++) total += buf.readUInt32BE(at + i * stride);
        else total += count * sampleDuration;
      }
    }
    return { duration: total / this.timescale, keyframe };
  }
}
