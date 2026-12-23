# Deployment guide

The [README](README.md#deploy) covers Render + Vercel. This page is for running Lumora elsewhere and for sizing it.

## What it needs

Video is copied, never re-encoded, so no GPU and little CPU are needed. Plan for network and disk.

| | Minimum | Comfortable |
| :-- | :-- | :-- |
| CPU | 0.1 core, one viewer | 1 core or more |
| RAM | 512 MB | 1–2 GB |
| Disk | 1–2 GB with `TORRENT_CACHE_WINDOW_MB` | SSD, room for whole films |
| Outbound traffic | The size of every film watched | – |

Outbound TCP and UDP must be allowed. An open incoming port is optional; set `TORRENT_PORT` if you forward one.

### Small hosts

Use the values in [`render.yaml`](render.yaml). The ones that matter most:

- `TORRENT_CACHE_WINDOW_MB` limits disk use per torrent.
- `PLAYBACK_*_WINDOW_MB` stay small, so downloading does not take the CPU that FFmpeg needs.
- `TORRENT_PROTOCOL_ENCRYPTION=false` avoids costly handshakes. Peers that insist on encryption are lost.
- `*_UPLOAD_LIMIT_KBPS` limit seeding where traffic is metered.

## One container

```bash
docker build -t lumora .
docker run -d --restart unless-stopped -p 10000:10000 -e PORT=10000 -v lumora-cache:/tmp/lumora-cache lumora
```

API and web client share one address, so `CLIENT_URL` is not needed.

## Behind nginx

WebSocket upgrades and unbuffered media are the two things to get right:

```nginx
server {
    listen 443 ssl;
    server_name stream.example.com;
    # ssl_certificate ...; ssl_certificate_key ...;

    client_max_body_size 50m;          # .torrent uploads

    location / {
        proxy_pass http://127.0.0.1:10000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_buffering off;
        proxy_read_timeout 1h;
    }
}
```

with this in the `http` block:

```nginx
map $http_upgrade $connection_upgrade { default upgrade; '' close; }
```

There is no login. On a public server, add access control in the proxy, for example `auth_basic` or your identity provider.

## Troubleshooting

| Symptom | Check |
| :-- | :-- |
| "Searching for peers" never ends | `/health` → `dhtReady`; `/api/torrents/diagnostics/network` |
| Web client cannot reach the API | `CLIENT_URL` must match the browser's address exactly; `NEXT_PUBLIC_API_URL` is fixed at build time, so redeploy the client after changing it |
| Playback stalls while the download is fast | CPU limit reached: use the small-host settings |
| "This browser cannot decode HEVC" | Use a browser with HEVC support or an H.264 release |
| "Cannot find module" on start | Run `npm ci` in `server/` again; the lock file must match |
