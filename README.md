# LUMORA — Cinematic Stream

![Lumora](client/public/logo.svg)

A premium, high-performance OTT streaming platform built on BitTorrent + FFmpeg. **LUMORA** streams magnet links and .torrent files with a Netflix-grade player, luminous design, and intelligent streaming core. Features direct range streaming, lossless video remux (`-c:v copy`), continuously synchronized AAC audio, adaptive piece scheduling, fully-cached optimization, HDR-aware metadata, and real-time swarm analytics.

> **Brand:** LUMORA — from *LUMEN* (light) + *AURA* (atmosphere). The aura of cinema light — fast as light, calm as cinema. Premium, short, global, memorable. Domain: `lumora.stream` / `lumora.tv` / `getlumora.com`.

---

## 🚀 Key Features

* **Magnet & Torrent Uploads**: Stream via magnet links or file uploads.
* **Direct & Synchronized Streaming**: Plays browser-compatible formats natively using range requests and remuxes other containers to fragmented MP4. Video is always stream-copied; audio uses bounded clock correction, keyframe-consistent seeks, and an optional ±2-second manual sync adjustment.
* **Sequential Priority Selection**: Re-prioritizes BitTorrent network pieces dynamically based on the current playhead position.
* **Dynamic Analytics Dashboard**: Visualizes real-time bandwidth (download/upload speed) and active peer swarm sizing with smooth Recharts area curves.
* **Redis Fast Path**: Reuses cached `.torrent` metadata for seven days and stores short-lived active-session telemetry without putting media bytes in Redis.
* **Supabase Persistence**: Server-only catalog writes, authenticated user stream history, and row-level security policies.
* **Automatic Cache Management**: Cleans up inactive torrents older than TTL and evicts oldest items (LRU) when the cache limit is reached.
* **Graceful Lifecycle Shutdowns**: Binds to process interrupts to safely cancel network clients and flush memory cache.
* **Subtitles Conversion**: Dynamically parses SRT subtitle files and converts them to WebVTT streams for native browser rendering.

---

## 🛠️ Tech Stack

### Backend
* **Runtime**: Node.js 22 & TypeScript
* **Server Framework**: Express
* **P2P Engine**: WebTorrent 3 (the maintained successor to the archived `webtorrent-hybrid` package)
* **State/Cache**: Redis with one multiplexed `ioredis` command connection and dedicated pub/sub connection
* **Database/Auth**: Supabase PostgreSQL and Auth
* **Real-time Gateway**: Native WebSockets (`ws`) with one room per infoHash at 500 ms cadence
* **Validator**: Zod Schema
* **Transcoder**: FFmpeg & Fluent-FFmpeg
* **Security**: Express Rate Limiting & Helmet

### Frontend
* **UI Framework**: Next.js App Router, React & TypeScript
* **Styles**: TailwindCSS (Netflix-inspired custom theme)
* **API Client**: Axios & TanStack React Query
* **Media Player**: Native `<video>` with hls.js
* **Charts**: Recharts

---

## 📁 Folder Structure

```
torrent-stream-platform/
├── README.md               # Project documentation
├── docker-compose.yml      # Root orchestrator
├── docker/
│   ├── Dockerfile.client   # React multi-stage Dockerfile
│   └── Dockerfile.server   # Node + FFmpeg server Dockerfile
├── server/
│   ├── src/
│   │   ├── index.ts        # Server entrypoint
│   │   ├── config.ts       # Validated environment configs
│   │   ├── routes/         # HTTP routers
│   │   ├── controllers/    # Request controllers
│   │   ├── torrent/        # TorrentManager, TorrentSession & CacheManager
│   │   ├── transcoding/    # FFmpeg transcoding runner
│   │   ├── infra/          # Redis cache and Supabase repository
│   │   ├── websocket/      # Native ws telemetry rooms
│   │   ├── cleanup/        # Inactivity and cache LRU sweeper
│   │   └── middleware/     # Rate limiters & error formatters
│   ├── package.json
│   └── tsconfig.json
└── client/
    ├── app/                # Next.js App Router entrypoint/providers
    ├── src/
    │   ├── App.tsx         # Routing and view states
    │   ├── views/          # Home, Details, Player & Analytics views
    │   ├── components/     # VideoPlayer & DashboardCharts
    │   ├── hooks/          # useTorrents & useSocket hooks
    │   ├── context/        # SocketContext provider
    │   ├── services/       # Axios API client
    │   └── styles/         # Tailwind CSS entry
    ├── package.json
    └── tailwind.config.js
```

---

## 🔧 Environment Configuration

Create a `.env` file inside the `server/` directory:

```env
PORT=5000
CLIENT_URL=http://localhost:5173
WS_PATH=/ws
WS_BROADCAST_INTERVAL_MS=500
MAX_CACHE_SIZE_GB=20
TORRENT_TTL_HOURS=12
MAX_TORRENT_SIZE_MB=50
CACHE_DIR=./cache
FFMPEG_PATH=ffmpeg
FFPROBE_PATH=ffprobe
METADATA_TIMEOUT_MS=45000
# 0 = let the OS choose an available native TCP/UDP port. Set a fixed,
# router-forwarded value such as 6881 when required by your network.
TORRENT_PORT=0
DHT_PORT=0
TORRENT_MAX_CONNECTIONS=80
TORRENT_GLOBAL_MAX_CONNECTIONS=200
TORRENT_PIPELINE_MIN_REQUESTS=32
TORRENT_PIPELINE_MAX_REQUESTS=64
TORRENT_PEX=true
TORRENT_UPNP=true
TORRENT_NATPMP=true
TORRENT_UTP=false
# Optional DHT router override; learned public routing candidates are cached
# across restarts and ping-verified before reuse.
# DHT_BOOTSTRAP_NODES=dht.libtorrent.org:25401,router.bittorrent.com:6881
STREAMING_UPLOAD_LIMIT_KBPS=1536
PLAYBACK_CRITICAL_WINDOW_MB=30
PLAYBACK_HIGH_WINDOW_MB=30
PLAYBACK_CRITICAL_REQUEST_MULTIPLIER=3
# Optional comma-separated override. When omitted, Lumora injects its built-in
# HTTP/HTTPS/UDP tier-1 fallback tracker set into every public torrent.
# TORRENT_TRACKERS=udp://tracker.opentrackr.org:1337/announce,http://tracker.opentrackr.org:1337/announce

# Optional production services. Video data is never stored in Redis.
REDIS_URL=redis://localhost:6379
REDIS_METADATA_TTL_SECONDS=604800
REDIS_SESSION_TTL_SECONDS=120
SUPABASE_URL=
SUPABASE_SECRET_KEY=
```

The Next.js client accepts `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_WS_URL`,
`NEXT_PUBLIC_SUPABASE_URL`, and `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`. Apply
[`supabase/schema.sql`](supabase/schema.sql) in the Supabase SQL editor before
enabling catalog/history persistence. Keep `SUPABASE_SECRET_KEY` on the server.

---

## ☁️ Deploy on Render

`render.yaml` + the root `Dockerfile` run everything as **one** web service: the
API server also hosts the web client. In Render choose **New → Blueprint** and
pick this repository. The settings are sized for the free plan (512 MB, 0.1 CPU).

What to expect there:

* **Bandwidth is the real limit.** Every byte you watch leaves Render once. The
  Hobby workspace includes 5 GB a month (then $0.15/GB; without a payment method
  free services are suspended until the next month) — roughly two 1080p films.
* Free services sleep after 15 minutes without traffic and take about a minute
  to wake. Active torrents are lost on sleep, restart and deploy.
* Render's policy forbids copyright infringement and lets them suspend abusive
  services. Stream only what you have the right to.

## 🎞️ How playback works

| Source | Delivery |
| :--- | :--- |
| MP4 / WebM with browser codecs | Native byte ranges, no processing |
| MKV, AVI, TS, MOV, or AC3/DTS audio | Lossless HLS: video copied, audio to AAC only when needed |

FFmpeg's output is cut into segments by the server itself, so FFmpeg pauses
whenever it is `HLS_LEAD_SECONDS` ahead of the viewer. The browser buffers up to
three minutes. If a stream dies, the player reopens it at the same position.
With `TORRENT_CACHE_WINDOW_MB` set, pieces behind the playhead are deleted, so a
film can be far larger than the disk.

Video is never re-encoded. H.265/HEVC therefore needs a browser that can decode
it (Safari, Edge, or Chrome with hardware support).

## 🐳 Running with Docker

The easiest way to run the entire stack in production-mode is via Docker Compose.

1. Navigate to the root directory.
2. Run the orchestrator:
   ```bash
   docker compose -f docker/docker-compose.yml up --build
   ```
3. Open your browser and navigate to: **[http://localhost:5173](http://localhost:5173)**

---

## 💻 Local Development

### 1. Prerequisite: FFmpeg
Ensure `ffmpeg` and `ffprobe` are installed on your host system and registered in your environment PATH variables (or set their absolute paths in `server/.env`).

### 2. Start the Backend Server
```bash
cd server
npm install --ignore-scripts
npm run dev
```

### 3. Start the Frontend Dev Server
```bash
cd client
npm install --ignore-scripts
npm run dev
```
Open **[http://localhost:5173](http://localhost:5173)** to run the application.

For uninterrupted playback while editing, run the compiled backend with
`npm run build` followed by `npm start`. Development hot reload restarts the
swarm and active FFmpeg pipes. Only one backend may own port 5000; a second
instance now exits before initializing torrent sockets or cache cleanup.

### Streaming verification and network diagnostics

From `server/`, with the backend running:

```bash
npm run build
npm test
node scripts/playback-smoke.cjs
node scripts/public-metadata-smoke.cjs

# Full journey in Chromium (needs playwright and a same-origin client build):
(cd ../client && NEXT_OUTPUT=export NEXT_PUBLIC_API_URL= npm run build)
node scripts/browser-e2e.cjs          # or: mkv | mp4 | ac3mp4
```

The playback test creates only a few MB of synthetic MP4/MKV media, serves it
from a real native TCP seeder, and verifies upload/magnet metadata, HTTP byte
ranges, FFmpeg timestamps, and identical decoded video frames. It removes its
own sessions afterward; `--keep` retains them for manual browser testing.
The public test resolves official Ubuntu metadata and verifies **zero ISO
payload bytes**. It is a reachability check, not a bandwidth benchmark.

`GET /health` reports the active process ID, listening TCP port and actual DHT
routing-node count. A library `ready` event with zero nodes is **not** healthy
DHT; Lumora retries bootstrap and saves up to 64 public contacts as restart
hints. The Node backend needs outbound TCP and UDP access. TCP is the default
peer transport; UDP trackers and DHT remain enabled. Set `TORRENT_UTP=true`
only when needed and measure against TCP on the target network.

Tracker success means peer addresses were received, not that those peers are
reachable or uploading. Connected, unchoked and useful-piece peer counts are
separate metrics. An empty/unreachable swarm cannot be made fast by increasing
the local internet bandwidth. Startup times depend on swarm health, container
headers and supported codecs; sub-five-second playback is not guaranteed.
The legacy `?remux=true` pipe uses HTTP 200 chunked fragmented MP4, not
fictitious source-byte 206 ranges; direct files use real 206 byte ranges. Video is always copied;
unsupported browser video codecs cannot be made compatible without re-encoding.

---

## 📡 API Endpoints

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| **POST** | `/api/torrents/magnet` | Add stream from magnet URL |
| **POST** | `/api/torrents/upload` | Add stream from uploaded `.torrent` file |
| **GET** | `/api/torrents` | List all active torrent sessions |
| **GET** | `/api/torrents/:id` | Get details and stats of a torrent |
| **DELETE**| `/api/torrents/:id` | Cancel stream and purge disk cache |
| **GET** | `/api/torrents/:id/files` | Get files list for a torrent |
| **GET** | `/api/torrents/:id/stream/:fileId` | Video/Audio stream endpoint (Range support) |
| **POST** | `/api/torrents/:id/hls/:fileId?time=&audio=&viewer=` | Start lossless HLS at a film time |
| **GET** | `/api/torrents/:id/hls/:jobId/index.m3u8` | HLS playlist, `init.mp4` and segments |
| **GET** | `/api/torrents/:id/subtitles` | List subtitle tracks in the torrent |
| **GET** | `/api/torrents/:id/subtitles/:fileId` | Serve subtitles converted to WebVTT |

Direct MP4/WebM responses support `206 Partial Content`. A live FFmpeg remux is
a non-seekable fragmented-MP4 pipe, so it correctly uses chunked HTTP `200`
instead of claiming byte-range support it cannot honor.

---

## 🧪 Verification & Testing

To test streaming and transcoding functionality:
1. Load the Home page at `http://localhost:5173`.
2. Paste the following open-source magnet link to test:
   * **Sintel (1080p MP4 - Direct Play compatible)**:
     `magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10&dn=Sintel&tr=udp%3A%2F%2Ftracker.openbittorrent.com%3A80&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce`
   * **Big Buck Bunny (1080p MKV - Transcoding required)**:
     `magnet:?xt=urn:btih:dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c&dn=Big+Buck+Bunny&tr=udp%3A%2F%2Fexplodie.org%3A6969%2Fannounce`
3. Click "Stream". Once metadata is resolved, click "Stream" next to the media file to play in the player dashboard.
