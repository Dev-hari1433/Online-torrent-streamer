# Production Deployment Guide

This guide provides instructions and best practices for deploying the Torrent Streaming Platform in a production environment.

---

## 🖥️ System Requirements

Because the streaming engine performs **on-the-fly video transcoding** using FFmpeg, system hardware requirements depend heavily on the expected number of concurrent transcoded streams.

### Recommended Specifications

| Workload Profile | CPU Cores | RAM | Storage |
| :--- | :--- | :--- | :--- |
| **Light** (1-2 concurrent transcodes) | 2 Cores | 4 GB | 100 GB SSD |
| **Medium** (3-5 concurrent transcodes) | 4 Cores | 8 GB | 250 GB NVMe |
| **High** (6+ concurrent transcodes) | 8+ Cores / GPU | 16 GB | 500+ GB NVMe |

> [!WARNING]
> **Disk I/O**: BitTorrent downloads perform heavy concurrent writes and reads. An SSD or NVMe drive is highly recommended over mechanical HDDs to prevent high seek times and buffer underruns during media play.

---

## 🐳 Docker Production Setup

For general deployments, Docker Compose manages compiling both containers, mounting persistent volumes, and networking.

### Build and Launch

1. Clone or copy the project files to your server.
2. Build and start the containers in detached daemon mode:
   ```bash
   docker compose -f docker/docker-compose.yml up -d --build
   ```
3. Verify that both containers are running correctly:
   ```bash
   docker compose -f docker/docker-compose.yml ps
   ```

### Volume Caching
By default, the compose file creates a named volume `torrent-stream-cache` mapped to `/usr/src/app/cache` inside the server. This ensures that:
- Downloaded chunks are cached and reused if the server restarts.
- System limits do not cause container overlay filesystem inflation.

---

## 🔒 Security & Reverse Proxy

In production, it is highly recommended to place this app behind a reverse proxy (like **Nginx** or **Caddy**) to enable SSL (HTTPS/WSS) and protect backend API ports.

### Nginx SSL Configuration Example

Below is a production Nginx block configured to handle HTTP range requests, WebSocket upgrades (needed for Socket.IO stats), and secure CORS:

```nginx
server {
    listen 80;
    server_name stream.yourdomain.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    server_name stream.yourdomain.com;

    ssl_certificate /etc/letsencrypt/live/stream.yourdomain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/stream.yourdomain.com/privkey.pem;

    # React Client
    location / {
        proxy_pass http://localhost:5173;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    # Express Rest API
    location /api/ {
        proxy_pass http://localhost:5000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # Disable buffering for transcoded streams
        proxy_buffering off;
        
        # Adjust request timeouts for long video requests
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }

    # Socket.IO Gateway (Shared Port with Express Server)
    location /socket.io/ {
        proxy_pass http://localhost:5000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        
        proxy_read_timeout 86400s;
    }
}
```

---

## ⚙️ Performance Tuning

### 1. Adjusting Cache Thresholds
If your server has a large storage array, you can expand the cache limits in `docker-compose.yml`:
```yaml
environment:
  - MAX_CACHE_SIZE_GB=500  # Expand cache limit to 500GB
  - TORRENT_TTL_HOURS=24   # Keep inactive sessions alive for 24 hours
```

### 2. FFmpeg GPU Acceleration
If your server possesses an NVIDIA GPU, you can edit `docker/Dockerfile.server` to use a GPU-accelerated base image (e.g. `nvidia/cuda`) and configure the FFmpeg transcode commands inside `Transcoder.ts` to utilize GPU encoders like `h264_nvenc` instead of `libx264`. This offloads CPU occupancy completely!

---

## 🛠️ Troubleshooting

### Issue: Magnet links hang on "Resolving torrent metadata..."
* **Cause**: The server cannot find peers to download the torrent metadata file.
* **Fix**: Ensure the server container has open outbound connection access to port range `6881-6889` (default BitTorrent client ports) and can query external trackers. Check tracker blocks in firewalls.

### Issue: "EPERM: operation not permitted" or cache directory errors
* **Cause**: The server process lacks permissions to write files inside the cache directory.
* **Fix**: Run `chmod -R 777 cache` or ensure that the user owning the docker service has complete read/write access to the mounted volume directory on the host.

### Issue: High CPU usage
* **Cause**: Real-time transcoding processes.
* **Fix**: Direct play movies whenever possible. If videos require transcoding, lower CPU usage by reducing the output resolution (add `-vf scale=-2:720` to FFmpeg commands inside `Transcoder.ts` to scale videos to 720p).
