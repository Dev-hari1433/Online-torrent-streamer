/**
 * Synthetic Media & Fixture Generator for Torrent Streamer E2E Test Suite
 * Generates deterministic synthetic MP4, MKV, and torrent fixtures without external network dependencies.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

let ffmpegPath = null;
try {
  ffmpegPath = require('ffmpeg-static');
} catch (e) {
  // Fallback to pure binary generation
}

/**
 * Builds a minimal valid ISO BMFF (MP4) buffer.
 * Contains ftyp, moov (mvhd, trak), and mdat boxes.
 * @param {number} durationSec Media duration in seconds
 * @param {number} totalBytes Target approximate file size
 * @param {boolean} moovAtEnd Whether moov is placed after mdat (simulating non-faststart MP4)
 */
function buildBinaryMP4Buffer(durationSec = 60, totalBytes = 1024 * 1024, moovAtEnd = false) {
  // 1. ftyp box
  const ftypPayload = Buffer.from('isom\x00\x00\x02\x00isomiso2mp41', 'binary');
  const ftypBox = Buffer.alloc(8 + ftypPayload.length);
  ftypBox.writeUInt32BE(ftypBox.length, 0);
  ftypBox.write('ftyp', 4, 'ascii');
  ftypPayload.copy(ftypBox, 8);

  // 2. moov box
  // mvhd box (timescale = 1000, duration = durationSec * 1000)
  const timescale = 1000;
  const durationMs = Math.floor(durationSec * timescale);
  const mvhdPayload = Buffer.alloc(100);
  mvhdPayload.writeUInt8(0, 0); // version 0
  mvhdPayload.writeUInt32BE(Math.floor(Date.now() / 1000), 4); // creation time
  mvhdPayload.writeUInt32BE(Math.floor(Date.now() / 1000), 8); // modification time
  mvhdPayload.writeUInt32BE(timescale, 12);
  mvhdPayload.writeUInt32BE(durationMs, 16);
  mvhdPayload.writeUInt32BE(0x00010000, 20); // rate 1.0
  mvhdPayload.writeUInt16BE(0x0100, 24); // volume 1.0
  // matrix
  mvhdPayload.writeUInt32BE(0x00010000, 36);
  mvhdPayload.writeUInt32BE(0x00010000, 52);
  mvhdPayload.writeUInt32BE(0x40000000, 68);
  mvhdPayload.writeUInt32BE(2, 96); // next track ID

  const mvhdBox = Buffer.alloc(8 + mvhdPayload.length);
  mvhdBox.writeUInt32BE(mvhdBox.length, 0);
  mvhdBox.write('mvhd', 4, 'ascii');
  mvhdPayload.copy(mvhdBox, 8);

  // trak box (minimal dummy track)
  const tkhdPayload = Buffer.alloc(84);
  tkhdPayload.writeUInt32BE(1, 12); // track ID = 1
  tkhdPayload.writeUInt32BE(durationMs, 20); // duration
  tkhdPayload.writeUInt32BE(640 << 16, 76); // width 640
  tkhdPayload.writeUInt32BE(360 << 16, 80); // height 360

  const tkhdBox = Buffer.alloc(8 + tkhdPayload.length);
  tkhdBox.writeUInt32BE(tkhdBox.length, 0);
  tkhdBox.write('tkhd', 4, 'ascii');
  tkhdPayload.copy(tkhdBox, 8);

  const trakBox = Buffer.concat([
    Buffer.from([0, 0, 0, 8 + tkhdBox.length, 0x74, 0x72, 0x61, 0x6b]), // 'trak'
    tkhdBox
  ]);
  trakBox.writeUInt32BE(trakBox.length, 0);

  const moovChildren = Buffer.concat([mvhdBox, trakBox]);
  const moovBox = Buffer.alloc(8 + moovChildren.length);
  moovBox.writeUInt32BE(moovBox.length, 0);
  moovBox.write('moov', 4, 'ascii');
  moovChildren.copy(moovBox, 8);

  // 3. mdat box
  const overhead = ftypBox.length + moovBox.length + 8;
  const mdatPayloadSize = Math.max(1024, totalBytes - overhead);
  const mdatPayload = Buffer.alloc(mdatPayloadSize);
  // Fill mdat with pseudo-video sync codes & markers
  for (let i = 0; i < mdatPayloadSize; i += 188) {
    mdatPayload.writeUInt32BE(0x000001B6, i); // synthetic video slice start
  }

  const mdatBox = Buffer.alloc(8 + mdatPayload.length);
  mdatBox.writeUInt32BE(mdatBox.length, 0);
  mdatBox.write('mdat', 4, 'ascii');
  mdatPayload.copy(mdatBox, 8);

  // Return container with requested moov ordering
  if (moovAtEnd) {
    return Buffer.concat([ftypBox, mdatBox, moovBox]);
  }
  return Buffer.concat([ftypBox, moovBox, mdatBox]);
}

/**
 * Creates a synthetic MP4 file on disk.
 * Uses ffmpeg if accessible; falls back to pure binary ISO BMFF synthesis.
 */
function createSyntheticMP4(targetPath, durationSec = 10, totalBytes = 512 * 1024, moovAtEnd = false) {
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  if (ffmpegPath && !moovAtEnd) {
    try {
      const args = [
        '-y',
        '-f', 'lavfi', '-i', `testsrc=duration=${Math.min(durationSec, 3)}:size=320x240:rate=24`,
        '-f', 'lavfi', '-i', `sine=frequency=1000:duration=${Math.min(durationSec, 3)}`,
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
        '-c:a', 'aac', '-b:a', '64k',
        '-movflags', 'faststart',
        '-t', String(Math.min(durationSec, 3)),
        targetPath
      ];
      const result = spawnSync(ffmpegPath, args, { stdio: 'pipe', timeout: 8000 });
      if (result.status === 0 && fs.existsSync(targetPath) && fs.statSync(targetPath).size > 0) {
        return targetPath;
      }
    } catch (err) {
      // Fall through to binary generation
    }
  }

  const buf = buildBinaryMP4Buffer(durationSec, totalBytes, moovAtEnd);
  fs.writeFileSync(targetPath, buf);
  return targetPath;
}

/**
 * Simple bencode encoder for creating synthetic .torrent metadata
 */
function bencode(obj) {
  if (typeof obj === 'string') {
    const buf = Buffer.from(obj, 'utf8');
    return Buffer.concat([Buffer.from(`${buf.length}:`), buf]);
  }
  if (Buffer.isBuffer(obj)) {
    return Buffer.concat([Buffer.from(`${obj.length}:`), obj]);
  }
  if (typeof obj === 'number') {
    return Buffer.from(`i${Math.floor(obj)}e`);
  }
  if (Array.isArray(obj)) {
    const list = [Buffer.from('l')];
    for (const item of obj) list.push(bencode(item));
    list.push(Buffer.from('e'));
    return Buffer.concat(list);
  }
  if (typeof obj === 'object' && obj !== null) {
    const dict = [Buffer.from('d')];
    const keys = Object.keys(obj).sort();
    for (const k of keys) {
      dict.push(bencode(k));
      dict.push(bencode(obj[k]));
    }
    dict.push(Buffer.from('e'));
    return Buffer.concat(dict);
  }
  throw new Error(`Unsupported type for bencode: ${typeof obj}`);
}

/**
 * Creates synthetic torrent metadata for a given file buffer or length.
 */
function createSyntheticTorrentBuffer(fileName, fileLength, pieceLength = 64 * 1024) {
  const numPieces = Math.ceil(fileLength / pieceLength);
  const piecesHashes = Buffer.alloc(numPieces * 20);
  for (let i = 0; i < numPieces; i++) {
    // Deterministic pseudo-SHA1 for each piece
    const hash = crypto.createHash('sha1').update(`piece-${i}-${fileName}`).digest();
    hash.copy(piecesHashes, i * 20);
  }

  const infoDict = {
    length: fileLength,
    name: fileName,
    'piece length': pieceLength,
    pieces: piecesHashes,
  };

  const encodedInfo = bencode(infoDict);
  const infoHash = crypto.createHash('sha1').update(encodedInfo).digest('hex');

  const torrentDict = {
    announce: 'http://127.0.0.1:6881/announce',
    info: infoDict,
  };

  return {
    torrentBuffer: bencode(torrentDict),
    infoHash,
    pieceLength,
    numPieces,
    fileLength,
    fileName,
  };
}

module.exports = {
  buildBinaryMP4Buffer,
  createSyntheticMP4,
  createSyntheticTorrentBuffer,
  bencode,
};
