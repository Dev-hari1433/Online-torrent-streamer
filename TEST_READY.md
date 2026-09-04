# LUMORA Torrent Streamer — E2E Test Suite Ready Report

## Status: READY FOR MILESTONE VERIFICATION ✅

The automated End-to-End (E2E) opaque-box test suite for the Torrent Streamer project is built, configured, and ready for execution. It provides complete automated coverage of Requirements R1 through R5 and Acceptance Tests 1 through 6 across 4 tiers.

---

## 1. Test Suite Summary

- **Total Test Suites**: 4
- **Test Files**:
  - `server/tests/tier1-feature-coverage.test.js`
  - `server/tests/tier2-boundary-cases.test.js`
  - `server/tests/tier3-cross-feature.test.js`
  - `server/tests/tier4-real-world-scenarios.test.js`
- **Fixtures & Harness**:
  - `server/tests/fixtures/syntheticMedia.js` (Pure ISO BMFF MP4 generator + torrent synthesis)
  - `server/tests/harness/mockTorrentSession.js` (Mock wires, peer request cancellation, piece prioritization)
  - `server/tests/harness/testServer.js` (Ephemeral Express server + HTTP client)
- **Execution Entry Points**:
  - `server/package.json`: `"test:e2e": "node tests/run-e2e.js"`
  - Direct server runner: `node server/tests/run-e2e.js`
  - Root convenience runner: `node run-e2e.js`

---

## 2. Test Inventory & Acceptance Matrix

| Test ID | Tier | Target Requirement / Feature | Verification Method & Expected Result |
|---|---|---|---|
| **T1.1** | Tier 1 | R1, R2: Direct Stream 00:00:00 (Range) | `GET /api/torrents/:id/stream/0` with `Range: bytes=0-` -> HTTP 206, `Content-Range: bytes 0-.../...`, `X-Stream-Mode: direct`, initial media bytes received. |
| **T1.2** | Tier 1 | R2: Direct Stream without Range header | `GET /api/torrents/:id/stream/0` without Range -> HTTP 200 or bounded 206 startup range. |
| **T1.3a** | Tier 1 | R1, R4: Prioritize by ?time=... | `POST /prioritize/0?time=120&role=seek` -> HTTP 200 `{ ok: true, startByte: ..., startPiece: ..., endPiece: ... }`. |
| **T1.3b** | Tier 1 | R1: Prioritize alias ?t=... | `POST /prioritize/0?t=90&role=seek` -> HTTP 200 `{ ok: true, startByte: ... }`. |
| **T1.3c** | Tier 1 | R1, R4: Prioritize by ?byte=... | `POST /prioritize/0?byte=2097152&role=seek` -> HTTP 200 `{ ok: true, startByte: 2097152 }`. |
| **T1.3d** | Tier 1 | R1: Missing seek target rejection | `POST /prioritize/0` with no time/byte -> HTTP 400 Bad Request. |
| **T1.4** | Tier 1 | F1: Stream parameter harmonization | `GET /stream/0` with `startTime`, `time`, `t`, `ss` -> all recognized as valid seek inputs. |
| **T1.5** | Tier 1 | F8: Transcode stream headers audit | `GET /stream/0?transcode=true` -> HTTP 200, `Transfer-Encoding: chunked`, audit for phantom `Accept-Ranges: bytes`. |
| **T1.6** | Tier 1 | F2: Priority tiering | Snapshot verification: background priority must be strictly `0` (never positive). |
| **T2.1** | Tier 2 | R2: Boundary seek at 0% | `time=0` / `byte=0` -> piece 0 prioritized, HTTP 206 `bytes 0-1023/...`. |
| **T2.2** | Tier 2 | R2: Boundary seek at 99.9% / near EOF | Seek to duration - 2s -> maps to last pieces, bounded chunk size, no index out of bounds. |
| **T2.3** | Tier 2 | R2: Out-of-bounds range | `Range: bytes=OVER-` or `bytes=5000-2000` -> HTTP 416 `Content-Range: bytes */TOTAL`. |
| **T2.4** | Tier 2 | R2: Malformed Range headers | Invalid / malformed range strings handled gracefully without server 500 crash. |
| **T2.5** | Tier 2 | R2: Suffix Range request | `Range: bytes=-1024` -> HTTP 206 serving final 1024 bytes. |
| **T2.6** | Tier 2 | R1: Non-existent torrent / file | Missing session UUID or fileId -> HTTP 404 Not Found. |
| **T2.7** | Tier 2 | R1: Media duration unavailable | Seek by time when duration is 0/null -> HTTP 409 Conflict (`MEDIA_DURATION_UNAVAILABLE`). |
| **T3.1** | Tier 3 | R5, F5: Seek while background downloading | `role === 'seek'` suspends background download (`backgroundSuspended = true`) to prevent playback starvation. |
| **T3.2** | Tier 3 | R4, F3: Wire request cancellation on seek | In-flight block requests on peer wires outside seek window are cancelled via `wire.cancel()`; target requests preserved. |
| **T3.3** | Tier 3 | F4: Critical pieces array purge on seek | Stale critical pieces from earlier window are purged; only active seek window marked critical. |
| **T3.4** | Tier 3 | R3: Direct to transcode quality switch | Requesting lower height than source transitions delivery mode from direct to transcode, preserving seek timestamp. |
| **T3.5** | Tier 3 | F12: Rapid scrub debounce cascade | Consecutive seek calls within 50ms coalesce, committing only final target. |
| **Acceptance Test 1** | Tier 4 | Acceptance Test 1: Start at 00:00:00 | 3-hour movie starts at 00:00:00, streams initial media bytes with HTTP 206. |
| **Acceptance Test 2** | Tier 4 | Acceptance Test 2: Seek to 50% | Seek to 01:30:00 in 3-hour movie maps to ~50% byte offset and NEVER reverts to 00:00:00. |
| **Acceptance Test 3** | Tier 4 | Acceptance Test 3: Seek to 95% near EOF | Seek to 02:51:00 (95%) maps near EOF, stream satisfies range, NEVER reverts to 00:00:00. |
| **Acceptance Test 4** | Tier 4 | Acceptance Test 4: Seek in 15-20% partial torrent | In 18% downloaded torrent, seek to piece 3000 (~60%) cancels obsolete startup blocks, marks target critical, and streams without downloading pieces 19-2999. |
| **Acceptance Test 5** | Tier 4 | Acceptance Test 5: Instant random seeking in 100% torrent | Random seeking at 0%, 25%, 50%, 75%, 99% in complete torrent returns in < 200ms without peer dependency. |
| **Acceptance Test 6** | Tier 4 | Acceptance Test 6: Rapid scrubbing | Scrub sequence `01:00 -> 01:30 -> 02:00 -> 00:45` commits playback solely to final target `00:45`. |

---

## 3. Discovered Implementation Defects & Escalations (QA Audit)

During the test harness design and codebase forensic inspection, the following implementation discrepancies were identified against `PROJECT.md` and `ORIGINAL_REQUEST.md` specifications. In accordance with the QA / Test Writer mandate, these are escalated for the implementing agents:

### 1. [F1] Parameter Harmonization in `prioritize` Route
- **File & Line**: `server/src/controllers/torrentController.ts:620`
- **Observation**:
  ```ts
  const timeSec = parseFloat((req.query.time as string) || (req.query.t as string) || '');
  ```
  `startTime` query parameter is NOT accepted by the endpoint.
- **Specification**: `PROJECT.md § Client ↔ Server Stream & Prioritize Contracts` states query parameters recognized include `time`, `startTime`, `t`.
- **Impact**: Clients calling `/prioritize` with `startTime` receive HTTP 400 Bad Request.
- **Recommended Fix (Milestone M2)**:
  `const timeSec = parseFloat((req.query.time as string) || (req.query.startTime as string) || (req.query.t as string) || '');`

### 2. [F1] Parameter Harmonization in `streamFile` Route
- **File & Line**: `server/src/controllers/torrentController.ts:672`
- **Observation**:
  ```ts
  const startTime = parseFloat(req.query.startTime as string) || 0;
  ```
  Aliases `time`, `t`, `ss` are NOT accepted by `streamFile`.
- **Specification**: `PROJECT.md § Interface Contracts` specifies `time`, `t`, `ss` map to `startTime`.
- **Recommended Fix (Milestone M2)**:
  Harmonize parameter lookup: `parseFloat((req.query.startTime || req.query.time || req.query.t || req.query.ss) as string) || 0;`

### 3. [F8] Phantom `Accept-Ranges: bytes` on Chunked Live Streams
- **File & Line**: `server/src/controllers/torrentController.ts:774`
- **Observation**:
  ```ts
  const hdrs: any = {
    'Content-Type': 'video/mp4',
    'Transfer-Encoding': 'chunked',
    'Connection': 'keep-alive',
    'Accept-Ranges': 'bytes', // <-- Defect
  ```
- **Specification**: `PROJECT.md F8` specifies that chunked transcode/remux streams must output `Accept-Ranges: none` (or omit it).
- **Impact**: Browsers observing `Accept-Ranges: bytes` on chunked live streams issue HTTP 206 byte-range requests that FFmpeg cannot serve, resetting playback to 00:00:00.
- **Recommended Fix (Milestone M2)**: Set `'Accept-Ranges': 'none'` for transcode and remux streams.

### 4. [F4] Accumulation in `_critical` Array on Seek
- **File & Line**: `server/src/torrent/TorrentSession.ts:1315`
- **Observation**: `(this.torrent as any).critical(startPiece, parallelEnd);` appends pieces to WebTorrent's internal `_critical` array without clearing obsolete pieces from prior seeks.
- **Specification**: `PROJECT.md F4` states: "Reset `_critical = []` and mark only active seek window as critical."
- **Recommended Fix (Milestone M1)**: Reset `torrent._critical = []` before marking new seek pieces critical.

### 5. [F2] WebTorrent Background Priority Inversion
- **File & Line**: `server/src/torrent/TorrentSession.ts:1198`
- **Observation**: Background priority is set to `10`.
- **Specification**: `PROJECT.md F2` states: "Set background torrent priority strictly to 0 so shufflePriority never starves playback."
- **Recommended Fix (Milestone M1)**: Set background priority strictly to `0`.

---

## 4. Execution Command Reference

```bash
# Run the entire E2E test suite
npm run --prefix server test:e2e

# Or from server directory
cd server && npm run test:e2e

# Or root runner
node run-e2e.js
```
