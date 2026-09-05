const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { TranscodeQueue } = require('../dist/transcoding/TranscodeQueue');
const { Transcoder } = require('../dist/transcoding/Transcoder');

test('remux capacity rejects synchronously with 503 and releases completed slots', () => {
  const queue = TranscodeQueue.getInstance();
  const commands = [];
  try {
    for (let i = 0; i < queue.getMax(); i++) {
      const command = new EventEmitter();
      command.kill = () => {};
      commands.push(command);
      assert.equal(queue.tryAcquire(`capacity-${i}`, command).accepted, true);
    }
    assert.equal(queue.canAccept(), false);
    assert.equal(queue.tryAcquire('excess', new EventEmitter()).accepted, false);
    assert.equal(queue.getWaitingCount(), 0);
    assert.throws(() => Transcoder.remux('never-opened.mkv', 0), error =>
      error.code === 'TRANSCODER_BUSY' && error.status === 503);
    commands[0].emit('end');
    assert.equal(queue.canAccept(), true);
    assert.equal(queue.getActiveCount(), queue.getMax() - 1);
  } finally {
    queue.killAll();
  }
});
