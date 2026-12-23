import { Readable } from 'stream';

const STEP_BYTES = 8 * 1024 * 1024;

/**
 * Reads any byte range of a torrent file by chaining short WebTorrent
 * iterators. One iterator over a whole film would register the entire
 * remainder as wanted and compete with the playhead window; ending the HTTP
 * response early instead (the previous behaviour) makes FFmpeg stop, because
 * it treats a short body as end-of-input.
 */
export function createTorrentReadStream(
  file: any,
  start: number,
  end: number,
  onAdvance?: (position: number) => void,
): Readable {
  let iterator: any = null;
  let position = start;
  let stepEnd = start - 1;
  let reading = false;

  const stream = new Readable({
    highWaterMark: 512 * 1024,
    read() {
      if (reading) return;
      reading = true;
      void (async () => {
        try {
          while (!stream.destroyed) {
            if (position > end) {
              stream.push(null);
              return;
            }
            if (!iterator) {
              onAdvance?.(position);
              stepEnd = Math.min(end, position + STEP_BYTES - 1);
              iterator = file[Symbol.asyncIterator]({ start: position, end: stepEnd });
            }
            const { value, done } = await iterator.next();
            if (stream.destroyed) return;
            if (done || !value) {
              iterator = null;
              if (position <= stepEnd) throw new Error('Torrent data became unavailable');
              continue;
            }
            // Pieces can be 16 MB; hand them on without copying.
            position += value.length;
            if (!stream.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))) return;
          }
        } catch (error) {
          stream.destroy(error as Error);
        } finally {
          reading = false;
        }
      })();
    },
    destroy(error, callback) {
      try { iterator?.destroy?.(); } catch {}
      iterator = null;
      callback(error);
    },
  });
  return stream;
}
