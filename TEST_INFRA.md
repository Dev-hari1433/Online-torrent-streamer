# LUMORA Torrent Streamer — E2E Test Infrastructure & Architecture

This document describes the automated end-to-end (E2E) opaque-box test infrastructure designed for validating Requirements R1 through R5 and Acceptance Tests 1 through 6 in the Torrent Streamer project.

---

## 1. Test Architecture

The E2E test suite operates as an **automated opaque-box test harness** that validates HTTP 206 streaming, piece prioritization, wire request cancellation, and multi-tier background downloading without requiring external torrent swarms or internet peers.

```
                    ┌──────────────────────────────────────────────┐
                    │               E2E Test Runner                │
                    │      (server/tests/run-e2e.js)               │
                    └──────────────────────┬───────────────────────┘
                                           │
       ┌───────────────────┬───────────────┴───────────────┬───────────────────┐
       ▼                   ▼                               ▼                   ▼
┌──────────────┐    ┌──────────────┐                ┌──────────────┐    ┌──────────────┐
│    Tier 1    │    │    Tier 2    │                │    Tier 3    │    │    Tier 4    │
│   Feature    │    │  Boundaries  │                │Cross-Feature │    │ Real-World   │
│   Coverage   │    │   & Corner   │                │ Combinations │    │ Scenarios    │
└──────┬───────┘    └──────┬───────┘                └──────┬───────┘    └──────┬───────┘
       │                   │                               │                   │
       └───────────────────┼───────────────────────────────┼───────────────────┘
                           │
                           ▼
          ┌───────────────────────────────────┐
          │        TestServer Harness         │
          │ (Express Router + Ephemeral Port) │
          └────────────────┬──────────────────┘
                           │
       ┌───────────────────┴───────────────────┐
       ▼                                       ▼
┌──────────────────────────────┐   ┌──────────────────────────────┐
│      MockTorrentSession      │   │    Synthetic Media & MP4     │
│  - WebTorrent Wires Sim      │   │ - Pure ISO BMFF Generator    │
│  - In-flight block tracker   │   │ - ffmpeg-static Integration  │
│  - Scheduler priority engine │   │ - Deterministic Bitfields    │
└──────────────────────────────┘   └──────────────────────────────┘
```

### Components

1. **Synthetic Media Generator (`server/tests/fixtures/syntheticMedia.js`)**:
   - Generates valid ISO BMFF MP4 containers (`ftyp`, `moov`, `mdat`) with accurate timescales, durations, and sample tables.
   - Generates both faststart MP4s (`moov` at start) and non-faststart MP4s (`moov` at end) to test container metadata prefetching.
   - Synthesizes valid bencoded torrent metadata buffers without network dependencies.

2. **Mock TorrentSession & Wire Simulator (`server/tests/harness/mockTorrentSession.js`)**:
   - Simulates WebTorrent `TorrentSession`, `Torrent`, and `TorrentFile` interfaces.
   - **Wire Simulator (`MockWire`)**: Simulates peer connections with in-flight block requests (`requests: [{ piece, offset, length }]`) and tracks cancellation events (`wire.cancel()`).
   - **Bitfield Simulator**: Supports 0% (empty), 15-20% (partial download), and 100% (fully downloaded) bitfields.
   - **Scheduler Engine**: Implements the 50ms rapid scrub debounce, priority tiering (seek: 80, buffer: 70, background: 0), and critical piece tracking.

3. **Test Server Harness (`server/tests/harness/testServer.js`)**:
   - Mounts `torrentRoutes` from Express router on an ephemeral loopback port (`127.0.0.1:0`), completely eliminating port conflict issues.
   - Integrates directly with `TorrentManager` singleton or can target an existing running server via `TEST_SERVER_URL=http://127.0.0.1:5000`.
   - Provides a streaming HTTP client supporting `Range` headers, chunked live streams, HEAD probing, and timeout handling.

---

## 2. Test Tiers & Coverage Mapping

| Tier | Category | Description | Primary Targets |
|---|---|---|---|
| **Tier 1** | **Feature Coverage** | Baseline feature verification of streaming and prioritizing | R1, R2, R3, R4, R5 |
| **Tier 2** | **Boundary & Corner Cases** | Edge cases: 0%, 99.9%, EOF, malformed ranges, 416, 409 | R1, R2 |
| **Tier 3** | **Cross-Feature Combinations** | Multi-system coexistence: background download, wire cancellation, quality ladder | R4, R5, F3, F4, F5 |
| **Tier 4** | **Real-World Scenarios** | Acceptance Tests 1 through 6 (3-hour movie, 50% seek, 95% seek, 15-20% partial, 100% full, rapid scrubbing) | Acceptance Tests 1-6 |

### Tier Breakdown

#### Tier 1: Feature Coverage (`tier1-feature-coverage.test.js`)
- `T1.1`: Direct stream start at 00:00:00 with `Range: bytes=0-` returns HTTP 206 and initial media bytes.
- `T1.2`: Direct stream start without `Range` header serves valid media response.
- `T1.3a-d`: Proactive prioritize endpoint query parameter handling (`time`, `startTime`, `t`, `byte`, and rejection of missing parameters with HTTP 400).
- `T1.4`: Stream endpoint recognizes seek parameter aliases (`startTime`, `time`, `t`, `ss`) for parameter harmonization (F1).
- `T1.5`: Transcode/remux stream responses headers: verified mode and audit for phantom `Accept-Ranges: bytes` (F8).
- `T1.6`: WebTorrent piece prioritization tiering: verifies background completion priority is strictly 0 (F2).

#### Tier 2: Boundary & Corner Cases (`tier2-boundary-cases.test.js`)
- `T2.1`: Seeking at 0% boundary (`time=0.0` and `byte=0`).
- `T2.2`: Seeking near EOF (99.9% / last 2 seconds) with bounded chunk calculations.
- `T2.3`: Out-of-bounds byte ranges (`bytes > fileLength` or `start > end`) return HTTP 416 Range Not Satisfiable.
- `T2.4`: Malformed or empty Range headers handled gracefully without 500 server crashes.
- `T2.5`: Suffix range requests (`Range: bytes=-1024`) correctly serve last 1024 bytes with HTTP 206.
- `T2.6`: Non-existent torrent session or file ID returns HTTP 404.
- `T2.7`: Seeking by time when media duration is unavailable returns HTTP 409 Conflict (`MEDIA_DURATION_UNAVAILABLE`).

#### Tier 3: Cross-Feature Combinations (`tier3-cross-feature.test.js`)
- `T3.1`: Seeking while background downloading immediately suspends background download to allocate 100% bandwidth to playback (R5, F5).
- `T3.2`: Wire request cancellation cancels all in-flight block requests on peer connections outside seek window while preserving target requests (R4, F3).
- `T3.3`: Critical pieces array purges stale critical pieces upon seek, marking only active seek window critical (F4).
- `T3.4`: Quality selection ladder triggers transcode mode with preserved seek position.
- `T3.5`: Rapid scrubbing debounce prevents duplicate redundant piece requests (F12).

#### Tier 4: Real-World Acceptance Scenarios (`tier4-real-world-scenarios.test.js`)
- **Acceptance Test 1**: Start playback at 00:00:00 in 3-hour movie initiates and plays normally.
- **Acceptance Test 2**: Seeking to 50% (01:30:00 in 03:00:00 movie) starts playback at ~01:30:00 and NEVER reverts to 00:00:00.
- **Acceptance Test 3**: Seeking near end (02:51:00 / 95%) starts playback near target and NEVER reverts to 00:00:00.
- **Acceptance Test 4**: Seeking in 15-20% partial torrent cancels obsolete startup requests, prioritizes target window, and begins playback without downloading intervening data (R4).
- **Acceptance Test 5**: Instant random seeking in 100% fully downloaded torrent across 0%, 25%, 50%, 75%, 99% occurs immediately without peer dependency (< 200ms latency).
- **Acceptance Test 6**: Rapid scrubbing `01:00 -> 01:30 -> 02:00 -> 00:45` debounces intermediate targets and commits playback solely to final target `00:45`.

---

## 3. How to Run the Tests

### From the `server/` directory:
```bash
npm run test:e2e
```
or
```bash
node tests/run-e2e.js
```

### From the project root:
```bash
node run-e2e.js
```

### Filtering by Tier or Feature:
```bash
# Run only Tier 1 (Feature Coverage)
node server/tests/run-e2e.js --tier=1

# Run only Tier 4 (Real-World Acceptance Tests)
node server/tests/run-e2e.js --tier=4

# Target an existing running server instance
node server/tests/run-e2e.js --server=http://localhost:5000
```

---

## 4. Thresholds & Performance Invariants

1. **Seek Latency on Fully Downloaded Media (Acceptance Test 5)**:
   - Max latency threshold: `< 200ms` per random seek.
   - Served directly via local filesystem read stream (`useFs === true`) without peer or scheduler blocking.

2. **Seek Debounce Interval (Acceptance Test 6 & F12)**:
   - Scrub debounce window: `50ms`.
   - Rapid timeline events arriving `< 50ms` apart are coalesced, executing only the trailing-edge seek.

3. **Background Coexistence Watermarking (R5 & F5)**:
   - When a seek occurs, background completion is immediately suspended (`backgroundSuspended = true`).
   - Background priority is strictly `0` (never positive) to eliminate WebTorrent `shufflePriority` starvation.

4. **Seek-to-Zero Prevention Invariant (Acceptance Tests 2 & 3)**:
   - For all seek requests with timestamp `T > 10s`, the playback position must strictly remain within codec tolerance `|actual - T| < 5s` and NEVER drop to `0`.
