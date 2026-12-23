import fs from 'fs';
import path from 'path';

export interface PieceRange { start: number; end: number }

export interface WindowedStoreOptions {
  path: string;
  torrent: any;
  maxBytes: number;
  /** Pieces that must survive eviction (read-ahead window, container index). */
  getProtectedRanges: () => PieceRange[];
  onSizeChange?: (bytes: number) => void;
}

/** Pieces touched this recently may still be on their way to a reader. */
const MIN_AGE_MS = 15_000;

/**
 * abstract-chunk-store with a byte budget: one file per piece, least recently
 * used pieces outside the protected window are deleted. Evicted pieces are
 * handed back to WebTorrent as "missing", so seeking to them downloads again.
 */
export class WindowedPieceStore {
  public readonly chunkLength: number;
  private readonly dir: string;
  private readonly ready: Promise<unknown>;
  private readonly pieces = new Map<number, { size: number; touchedAt: number }>();
  private totalBytes = 0;
  private closed = false;

  constructor(chunkLength: number, private readonly options: WindowedStoreOptions) {
    this.chunkLength = chunkLength;
    this.dir = path.join(options.path, '.pieces');
    this.ready = fs.promises.mkdir(this.dir, { recursive: true });
    this.ready.catch(() => {});
  }

  public get bytes(): number { return this.totalBytes; }

  private file(index: number): string { return path.join(this.dir, String(index)); }

  public put(index: number, buf: Uint8Array, cb: (err?: Error | null) => void = () => {}): void {
    if (this.closed) return void queueMicrotask(() => cb(new Error('Storage is closed')));
    this.ready
      .then(() => fs.promises.writeFile(this.file(index), buf))
      .then(() => {
        this.totalBytes += buf.length - (this.pieces.get(index)?.size || 0);
        this.pieces.set(index, { size: buf.length, touchedAt: Date.now() });
        // Only drop old data after this piece is announced as verified.
        setImmediate(() => this.evict(index));
        cb(null);
      }, cb);
  }

  public get(index: number, opts: any, cb: (err: Error | null, buf?: Buffer) => void = () => {}): void {
    if (typeof opts === 'function') return this.get(index, null, opts);
    const entry = this.pieces.get(index);
    if (this.closed || !entry) {
      return void queueMicrotask(() => cb(new Error(`Piece ${index} is not stored`)));
    }
    entry.touchedAt = Date.now();
    const offset = opts?.offset || 0;
    const length = opts?.length ?? entry.size - offset;
    (async () => {
      const handle = await fs.promises.open(this.file(index), 'r');
      try {
        const buf = Buffer.allocUnsafe(length);
        const { bytesRead } = await handle.read(buf, 0, length, offset);
        if (bytesRead !== length) throw new Error(`Short read for piece ${index}`);
        return buf;
      } finally {
        await handle.close();
      }
    })().then((buf) => cb(null, buf), (err) => cb(err));
  }

  private evict(justStored: number): void {
    const { torrent, maxBytes } = this.options;
    if (this.closed || torrent.destroyed || this.totalBytes <= maxBytes) return;
    const ranges = this.options.getProtectedRanges();
    const cutoff = Date.now() - MIN_AGE_MS;
    const victims = [...this.pieces]
      .filter(([index, piece]) => index !== justStored
        && piece.touchedAt < cutoff
        && !ranges.some((range) => index >= range.start && index <= range.end))
      .sort((a, b) => a[1].touchedAt - b[1].touchedAt);

    for (const [index, piece] of victims) {
      if (this.totalBytes <= maxBytes) break;
      // Tell WebTorrent first: once the bit is clear no new reader opens it.
      torrent._markUnverified(index);
      torrent._reservations[index] = [];
      torrent.done = false;
      this.pieces.delete(index);
      this.totalBytes -= piece.size;
      fs.promises.unlink(this.file(index)).catch(() => {});
    }
    this.options.onSizeChange?.(this.totalBytes);
  }

  public close(cb: (err?: Error | null) => void = () => {}): void {
    this.closed = true;
    queueMicrotask(() => cb(null));
  }

  public destroy(cb: (err?: Error | null) => void = () => {}): void {
    this.closed = true;
    fs.promises.rm(this.dir, { recursive: true, force: true }).then(() => cb(null), cb);
  }
}
