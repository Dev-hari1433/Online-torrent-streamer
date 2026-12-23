<p align="center">
  <img src="client/public/logo.svg" alt="Lumora" width="420">
</p>

<p align="center">
  <b>Paste a magnet link. The film starts.</b><br>
  A self-hosted web app that streams torrents to the browser while they download.
</p>

<p align="center">
  <img alt="Node.js 22" src="https://img.shields.io/badge/Node.js-22-339933?logo=nodedotjs&logoColor=white">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white">
  <img alt="Next.js 16" src="https://img.shields.io/badge/Next.js-16-000000?logo=nextdotjs&logoColor=white">
  <img alt="FFmpeg" src="https://img.shields.io/badge/FFmpeg-lossless-007808?logo=ffmpeg&logoColor=white">
  <img alt="Docker" src="https://img.shields.io/badge/Docker-ready-2496ED?logo=docker&logoColor=white">
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#deploy">Deploy</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#api">API</a> ·
  <a href="#faq">FAQ</a>
</p>

<p align="center">
  <img src="docs/player.jpg" alt="Sintel playing in Lumora" width="860">
</p>

<p align="center"><sub>Sintel © Blender Foundation, <a href="https://durian.blender.org">durian.blender.org</a>, CC BY 3.0</sub></p>

## Features

- **Starts by itself.** Add a magnet link or a `.torrent` file; the main video plays as soon as enough of it has arrived.
- **Original quality.** Video is never re-encoded. Only audio that browsers cannot decode (AC3, DTS) is converted.
- **Plays MKV, not just MP4.** Other containers are repackaged on the fly into HLS.
- **Seek anywhere.** The swarm is redirected to the exact spot you jump to.
- **Films larger than the disk.** An optional moving cache deletes what you have already watched.
- **Recovers by itself.** If a stream breaks, the player reopens it at the same second.
- **Audio tracks and subtitles.** Switch tracks while watching; `.srt` and `.vtt` files in the torrent are picked up and stay in sync.
- **Runs on very little.** Works within 512 MB of RAM and a fraction of a CPU.
- **Live statistics.** Peers, speed, buffer and cache, over WebSocket.

## Quick start

With [Docker](https://docs.docker.com/get-docker/):

```bash
git clone https://github.com/Dev-hari1433/Online-torrent-streamer.git
cd Online-torrent-streamer
docker build -t lumora .
docker run --rm -p 10000:10000 -e PORT=10000 lumora
```

Open <http://localhost:10000> and try an openly licensed film:

```
magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10&dn=Sintel
```

<details>
<summary><b>Run from source</b></summary>

You need Node.js 22 and FFmpeg (`ffmpeg` and `ffprobe` on your `PATH`).

```bash
# Terminal 1: API on http://localhost:5000
cd server
npm ci --ignore-scripts
npm run dev
```

```bash
# Terminal 2: web client on http://localhost:5173
cd client
npm ci --ignore-scripts
npm run dev
```

</details>

<details>
<summary><b>Docker Compose with Redis</b></summary>

Runs the client, API and a Redis metadata cache as separate containers.

```bash
docker compose -f docker/docker-compose.yml up --build
```

Open <http://localhost:5173>.

</details>

## Deploy

The recommended free setup is the **API on Render** and the **web client on Vercel**.

### 1. API on Render

1. In Render choose **New → Blueprint** and select this repository. It reads [`render.yaml`](render.yaml).
2. When asked for `CLIENT_URL`, enter your Vercel address, e.g. `https://my-app.vercel.app`.
3. Check that `https://<your-service>.onrender.com/health` answers.

### 2. Web client on Vercel

1. In Vercel choose **Add New → Project** and import this repository.
2. Set **Root Directory** to `client`.
3. Add the environment variable `NEXT_PUBLIC_API_URL` = `https://<your-service>.onrender.com`.
4. Deploy. If the address differs from step 1, update `CLIENT_URL` on Render.

`CLIENT_URL` accepts several addresses separated by commas, and `*` for preview deployments: `https://my-app.vercel.app,https://my-app-*.vercel.app`.

> [!IMPORTANT]
> **Know the free-plan limits.** Render's Hobby workspace includes 5 GB of outbound traffic a month, roughly two 1080p films. Free services sleep after 15 minutes without traffic, take about a minute to wake, and lose active torrents when they do. There is no login: anyone who knows the address can use your quota.

The root [`Dockerfile`](Dockerfile) also runs both parts as **one** container on any Docker host. More in the [deployment guide](DEPLOYMENT_GUIDE.md).

## How it works

```mermaid
flowchart LR
    P[(BitTorrent<br>swarm)] -->|pieces near<br>the playhead| T[Torrent engine]
    T --> C[(Moving<br>piece cache)]
    C -->|MP4 / WebM<br>byte ranges| B[Browser player]
    C --> F[FFmpeg<br>copies video] --> H[HLS segments] --> B
    B -.->|position, buffer, seeks| T
```

| Source | Delivery |
| :-- | :-- |
| MP4 or WebM with browser codecs | Sent as is, using byte ranges |
| MKV, AVI, TS, MOV, or AC3/DTS audio | Lossless HLS: video copied, audio converted only if needed |

- **Scheduling.** Pieces just ahead of the playhead come first; spare bandwidth reads further ahead. A seek cancels old requests and moves the window at once.
- **Flow control.** The server cuts FFmpeg's output into segments itself, so FFmpeg pauses whenever it is far enough ahead of the viewer.
- **Smart start.** Playback begins immediately on a fast swarm and waits for a small cushion on a slow one.

### Project structure

```
client/                 Next.js web client
  src/components/       Player and UI
  src/views/            Home, details, player, statistics
server/                 Express API
  src/torrent/          Swarm, piece scheduling, moving cache
  src/streaming/        HLS segmenting and torrent reader
  src/transcoding/      Media inspection
  scripts/              End-to-end and network checks
  tests/                Unit and integration tests
docker/                 Compose file and separate images
render.yaml             Render settings for the API
supabase/schema.sql     Optional catalogue and history tables
```

## Configuration

Set these in `server/.env` or your host's dashboard. [`.env.example`](server/.env.example) has a starting point and [`config.ts`](server/src/config.ts) lists every option.

| Variable | Default | Purpose |
| :-- | :-- | :-- |
| `CLIENT_URL` | `http://localhost:5173` | Allowed web client addresses |
| `TORRENT_CACHE_WINDOW_MB` | `0` | Disk used per torrent; `0` keeps the whole download |
| `MAX_CACHE_SIZE_GB` | `20` | Total cache before old torrents are removed |
| `TORRENT_TTL_HOURS` | `12` | Remove torrents unused for this long |
| `PLAYBACK_PREFETCH_WINDOW_MB` | `250` | Low-priority read-ahead |
| `HLS_MAX_JOBS` | `4` | Simultaneous repackaged streams |
| `STREAMING_UPLOAD_LIMIT_KBPS` | `1536` | Upload limit while someone is watching |
| `IDLE_UPLOAD_LIMIT_KBPS` | `-1` | Upload limit otherwise; `-1` is unlimited |
| `TORRENT_PORT` | `0` | Fixed incoming port, if your router forwards one |
| `LOG_LEVEL` | `debug` | `info` hides per-request traces and saves CPU |
| `REDIS_URL` | – | Optional metadata cache |
| `SUPABASE_URL`, `SUPABASE_SECRET_KEY` | – | Optional history; apply [`schema.sql`](supabase/schema.sql) first |

The client reads `NEXT_PUBLIC_API_URL` at build time. An empty value means "same address as the page".

## API

| Method | Path | |
| :-- | :-- | :-- |
| `POST` | `/api/torrents/magnet` | Add a magnet link: `{ "magnetUrl": "magnet:?..." }` |
| `POST` | `/api/torrents/upload` | Add a `.torrent` file (form field `torrent`) |
| `GET` | `/api/torrents` | List active torrents |
| `GET` | `/api/torrents/:id` | State, files and swarm health |
| `DELETE` | `/api/torrents/:id` | Remove a torrent and its data |
| `GET` | `/api/torrents/:id/playback/:fileId` | Duration, codecs, tracks and how to play it |
| `GET` | `/api/torrents/:id/stream/:fileId` | The file, with byte ranges |
| `POST` | `/api/torrents/:id/hls/:fileId?time=&audio=&viewer=` | Start HLS at a point in the film |
| `GET` | `/api/torrents/:id/hls/:jobId/index.m3u8` | HLS playlist |
| `GET` | `/api/torrents/:id/subtitles/:fileId` | Subtitles as WebVTT |
| `GET` | `/health` | Status and DHT connectivity |
| `WS` | `/ws` | Live statistics |

## Development

```bash
cd server
npm run build && npm test      # unit and integration tests; needs FFmpeg
```

The browser test plays, seeks, breaks and recovers real streams in Chromium, using a local seeder and generated video. It needs [Playwright](https://playwright.dev):

```bash
(cd client && NEXT_OUTPUT=export NEXT_PUBLIC_API_URL= npm run build)
cd server && node scripts/browser-e2e.cjs
```

Issues and pull requests are welcome. Please run the tests and `npm run lint` in `client/` first.

## FAQ

<details>
<summary><b>It keeps buffering. Why?</b></summary>

Usually the torrent has too few or too slow seeders: the player shows peers and speed while it waits. A film needs a steady download of at least its own bitrate, about 1 MB/s for a typical 1080p release.

</details>

<details>
<summary><b>An H.265 / HEVC film does not play</b></summary>

Lumora never re-encodes video, so your browser must support it. Safari does, Edge and Chrome depend on your hardware. An H.264 (x264) release plays everywhere.

</details>

<details>
<summary><b>It stays on "searching for peers"</b></summary>

The torrent may have no active seeders, or your host blocks torrent traffic. `/health` shows `dhtReady`, and `/api/torrents/diagnostics/network` checks DNS and trackers. Try the Sintel link above to tell the two apart.

</details>

<details>
<summary><b>My torrent disappeared</b></summary>

Torrents live in the server's memory and on its disk. A restart, a deploy or a sleeping free instance clears them; just add the link again.

</details>

## Legal

Lumora is a general-purpose tool and hosts no content. Stream and share only what you have the right to, and follow the laws and the hosting provider's rules that apply to you.
