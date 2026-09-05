const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DhtRoutingCache } = require('../dist/torrent/DhtRoutingCache');

test('routing hints are bounded, deduplicated, ping-verified and preserve a good cache', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lumora-dht-test-'));
  const filename = path.join(directory, 'nodes.json');
  const cache = new DhtRoutingCache(filename);
  try {
    const nodes = [{ host: '8.8.8.8', port: 6881, id: Buffer.alloc(20) },
      { host: '8.8.8.8', port: 6881 }, { host: '127.0.0.1', port: 1 },
      { host: '192.168.1.1', port: 6881 }, { host: '8.8.4.4', port: -1 },
      { host: 'invalid', port: 6881 }];
    assert.equal(cache.save({ nodes: { toArray: () => nodes } }), 1);
    assert.equal(cache.save({ nodes: { toArray: () => [] } }), 0);
    const restored = [];
    assert.equal(cache.restore({ addNode: node => restored.push(node) }), 1);
    assert.deepEqual(restored, [{ host: '8.8.8.8', port: 6881 }]);
    const many = Array.from({ length: 100 }, (_, i) => ({ host: `8.8.8.${i + 1}`, port: 6881 }));
    assert.equal(cache.save({ nodes: { toArray: () => many } }), 64);
    fs.writeFileSync(filename, JSON.stringify({ savedAt: Date.now() - 8 * 86400000, nodes }));
    assert.equal(cache.restore({ addNode: () => assert.fail('stale node restored') }), 0);
    fs.writeFileSync(filename, 'invalid json');
    assert.equal(cache.restore({ addNode: () => assert.fail('corrupt node restored') }), 0);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
