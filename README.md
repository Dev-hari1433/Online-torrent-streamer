# LUMORA — Cinematic Stream

![Lumora](client/public/logo.svg)

A premium, high-performance OTT streaming platform built on BitTorrent + FFmpeg. **LUMORA** streams magnet links and .torrent files with a Netflix-grade player, luminous design, and intelligent streaming core. Features direct range streaming, fast remux (`-c copy`), controlled transcoding, adaptive piece scheduling, fully-cached optimization, HDR-aware metadata, and real-time swarm analytics.

> **Brand:** LUMORA — from *LUMEN* (light) + *AURA* (atmosphere). The aura of cinema light — fast as light, calm as cinema. Premium, short, global, memorable. Domain: `lumora.stream` / `lumora.tv` / `getlumora.com`.

---

## 🚀 Key Features

* **Magnet & Torrent Uploads**: Stream via magnet links or file uploads.
* **Direct & Transcoded Streaming**: Plays browser-compatible formats natively (using range requests for scrubbing/seeking) and transcodes incompatible formats (e.g. MKV, AVI) to fragmented MP4 on-the-fly using FFmpeg.
* **Sequential Priority Selection**: Re-prioritizes BitTorrent network pieces dynamically based on the current playhead position.
* **Dynamic Analytics Dashboard**: Visualizes real-time bandwidth (download/upload speed) and active peer swarm sizing with smooth Recharts area curves.
* **Automatic Cache Management**: Cleans up inactive torrents older than TTL and evicts oldest items (LRU) when the cache limit is reached.
* **Graceful Lifecycle Shutdowns**: Binds to process interrupts to safely cancel network clients and flush memory cache.
* **Subtitles Conversion**: Dynamically parses SRT subtitle files and converts them to WebVTT streams for native browser rendering.

---

## 🛠️ Tech Stack

### Backend
* **Runtime**: Node.js & TypeScript
* **Server Framework**: Express
* **P2P Engine**: WebTorrent
* **Real-time Gateway**: Socket.IO
* **Validator**: Zod Schema
* **Transcoder**: FFmpeg & Fluent-FFmpeg
* **Security**: Express Rate Limiting & Helmet

### Frontend
* **UI Framework**: React, Vite & TypeScript
* **Styles**: TailwindCSS (Netflix-inspired custom theme)
* **API Client**: Axios & TanStack React Query
* **Media Player**: Video.js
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
│   │   ├── websocket/      # Socket.IO stats broadcaster
│   │   ├── cleanup/        # Inactivity and cache LRU sweeper
│   │   └── middleware/     # Rate limiters & error formatters
│   ├── package.json
│   └── tsconfig.json
└── client/
    ├── src/
    │   ├── main.tsx        # React entrypoint
    │   ├── App.tsx         # Routing and view states
    │   ├── pages/          # Home, Details, Player & Analytics views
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
SOCKET_PORT=5001
MAX_CACHE_SIZE_GB=100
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
TORRENT_MAX_CONNECTIONS=100
TORRENT_PEX=true
TORRENT_UPNP=true
TORRENT_NATPMP=true
# Optional comma-separated override. When omitted, Lumora injects its built-in
# HTTP/HTTPS/UDP tier-1 fallback tracker set into every public torrent.
# TORRENT_TRACKERS=udp://tracker.opentrackr.org:1337/announce,http://tracker.opentrackr.org:1337/announce
```

---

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
| **GET** | `/api/torrents/:id/subtitles` | List subtitle tracks in the torrent |
| **GET** | `/api/torrents/:id/subtitles/:fileId` | Serve subtitles converted to WebVTT |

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
