/**
 * Tier 2: Boundary & Corner Cases E2E Tests
 * Covers edge cases, boundary conditions, and adversarial inputs:
 * - Seeking at 0% (Boundary)
 * - Seeking at 99.9% / near EOF (Boundary)
 * - Out-of-bounds byte ranges (HTTP 416 Range Not Satisfiable)
 * - Empty or malformed Range headers
 * - Suffix range requests (Range: bytes=-1024)
 * - Non-existent torrent and file IDs (HTTP 404)
 * - Media duration unavailable conflict (HTTP 409 Conflict)
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { TestServer } = require('./harness/testServer');
const { MockTorrentSession } = require('./harness/mockTorrentSession');

describe('Tier 2: Boundary & Corner Cases', () => {
  let server;
  let session;
  let zeroDurationSession;
  const fileLength = 50 * 1024 * 1024; // 50MB
  const duration = 3600; // 1 hour

  before(async () => {
    server = new TestServer();
    await server.start();

    session = new MockTorrentSession({
      fileName: 'interstellar.mp4',
      fileLength,
      duration,
      decision: 'direct',
      downloadedRatio: 0.2,
    });
    server.registerSession(session);

    // Session with 0 / unknown duration
    zeroDurationSession = new MockTorrentSession({
      fileName: 'unknown_stream.mp4',
      fileLength,
      duration: 0,
      decision: 'direct',
      downloadedRatio: 0.05,
    });
    server.registerSession(zeroDurationSession);
  });

  after(async () => {
    if (server) await server.close();
  });

  it('T2.1: Seeking at 0% boundary (time=0.0 and byte=0)', async () => {
    // 1. Prioritize at 0
    const prioRes = await server.post(
      `/api/torrents/${session.id}/prioritize/0`,
      {},
      { time: 0, role: 'seek' }
    );
    assert.equal(prioRes.status, 200);
    assert.equal(prioRes.json?.startByte, 0);
    assert.equal(prioRes.json?.startPiece, 0);

    // 2. Stream at byte 0
    const streamRes = await server.get(
      `/api/torrents/${session.id}/stream/0`,
      {},
      { Range: 'bytes=0-1023' }
    );
    assert.equal(streamRes.status, 206);
    assert.equal(streamRes.headers['content-range'], `bytes 0-1023/${fileLength}`);
    assert.equal(streamRes.buffer.length, 1024);
  });

  it('T2.2: Seeking near EOF (99.9% / last 2 seconds)', async () => {
    const nearEofTime = duration - 2; // 3598 seconds
    const prioRes = await server.post(
      `/api/torrents/${session.id}/prioritize/0`,
      {},
      { time: nearEofTime, role: 'seek' }
    );

    assert.equal(prioRes.status, 200);
    assert.ok(prioRes.json?.startByte > fileLength * 0.95, 'startByte must be near end of file');
    assert.ok(prioRes.json?.startByte < fileLength, 'startByte must not exceed fileLength');

    // Range request near EOF
    const rangeStart = fileLength - 500;
    const streamRes = await server.get(
      `/api/torrents/${session.id}/stream/0`,
      {},
      { Range: `bytes=${rangeStart}-` }
    );

    assert.equal(streamRes.status, 206);
    assert.match(streamRes.headers['content-range'], new RegExp(`bytes ${rangeStart}-${fileLength - 1}/${fileLength}`));
    assert.equal(streamRes.buffer.length, 500);
  });

  it('T2.3: Out-of-bounds byte range returns HTTP 416 Range Not Satisfiable', async () => {
    // 1. Range start exceeds file size
    const resOver = await server.get(
      `/api/torrents/${session.id}/stream/0`,
      {},
      { Range: `bytes=${fileLength + 1000}-` }
    );
    assert.equal(resOver.status, 416, 'Request starting beyond EOF must return HTTP 416');
    assert.equal(resOver.headers['content-range'], `bytes */${fileLength}`);

    // 2. Inverted range (start > end)
    const resInverted = await server.get(
      `/api/torrents/${session.id}/stream/0`,
      {},
      { Range: 'bytes=5000-2000' }
    );
    assert.equal(resInverted.status, 416, 'Inverted range (start > end) must return HTTP 416');
  });

  it('T2.4: Empty or malformed Range headers are handled gracefully without 500 crash', async () => {
    // Malformed range
    const resMalformed = await server.get(
      `/api/torrents/${session.id}/stream/0`,
      {},
      { Range: 'bytes=malformed-range' }
    );
    assert.notEqual(resMalformed.status, 500, 'Malformed range header must not crash the server');
    assert.ok([200, 206, 416].includes(resMalformed.status));

    // Garbage header
    const resGarbage = await server.get(
      `/api/torrents/${session.id}/stream/0`,
      {},
      { Range: 'invalid_format' }
    );
    assert.notEqual(resGarbage.status, 500);
  });

  it('T2.5: Suffix range request (Range: bytes=-1024) returns last 1024 bytes', async () => {
    const res = await server.get(
      `/api/torrents/${session.id}/stream/0`,
      {},
      { Range: 'bytes=-1024' }
    );

    assert.equal(res.status, 206);
    const expectedStart = fileLength - 1024;
    const expectedEnd = fileLength - 1;
    assert.equal(res.headers['content-range'], `bytes ${expectedStart}-${expectedEnd}/${fileLength}`);
    assert.equal(res.buffer.length, 1024);
  });

  it('T2.6: Non-existent torrent session or file ID returns HTTP 404', async () => {
    // Non-existent torrent
    const resTorrent = await server.get('/api/torrents/00000000-0000-0000-0000-000000000000/stream/0');
    assert.equal(resTorrent.status, 404, 'Non-existent torrent must return HTTP 404');
    assert.match(resTorrent.json?.error || '', /not found/i);

    // Non-existent file ID in valid torrent
    const resFile = await server.get(`/api/torrents/${session.id}/stream/999`);
    assert.equal(resFile.status, 404, 'Non-existent file ID must return HTTP 404');
    assert.match(resFile.json?.error || '', /not found/i);
  });

  it('T2.7: Seeking by time when media duration is unavailable returns HTTP 409 Conflict', async () => {
    const res = await server.post(
      `/api/torrents/${zeroDurationSession.id}/prioritize/0`,
      {},
      { time: 120, role: 'seek' }
    );

    assert.equal(res.status, 409, 'Must return HTTP 409 when duration is unavailable');
    assert.equal(res.json?.code, 'MEDIA_DURATION_UNAVAILABLE');
    assert.match(res.json?.error || '', /duration is not available/i);
  });
});
