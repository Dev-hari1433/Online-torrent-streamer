const ffmpeg = require('fluent-ffmpeg');
const path = require('path');
const ffmpegStatic = require('ffmpeg-static');

ffmpeg.setFfmpegPath(ffmpegStatic);

// Replace with a valid torrentId and fileId from the active sessions if possible, 
// or test with a dummy request to check how ffmpeg behaves.
const torrentId = '367cf6eb-a6d4-4b75-88e1-cdaf93660d22'; 
const url = `http://127.0.0.1:5000/api/torrents/${torrentId}/stream/0?raw=true`;

console.log('Testing FFmpeg on URL:', url);

const command = ffmpeg(url)
  .toFormat('mp4')
  .videoCodec('libx264')
  .audioCodec('aac')
  .outputOptions([
    '-movflags frag_keyframe+empty_moov+default_base_moof',
    '-preset veryfast',
    '-crf 22',
    '-threads 0',
    '-sn',
    '-pix_fmt yuv420p',
    '-profile:v high',
    '-level 4.1',
  ]);

command.on('start', (cmdline) => {
  console.log('Spawned FFmpeg with command:', cmdline);
});

command.on('codecData', (data) => {
  console.log('Codec data:', data);
});

command.on('progress', (progress) => {
  console.log('Progress:', progress.percent, '%');
});

command.on('stderr', (line) => {
  console.log('[FFmpeg Stderr]:', line);
});

command.on('error', (err) => {
  console.error('FFmpeg Error:', err.message);
  process.exit(1);
});

command.on('end', () => {
  console.log('FFmpeg stream complete');
  process.exit(0);
});

// Pipe to a null write stream or dummy
const { PassThrough } = require('stream');
const devNull = new PassThrough();
command.pipe(devNull);

setTimeout(() => {
  console.log('Timing out after 10 seconds...');
  process.exit(0);
}, 10000);
