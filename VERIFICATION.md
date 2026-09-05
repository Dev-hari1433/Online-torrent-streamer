# Streaming verification — 2026-09-05

## Changes verified locally

- Native Node TCP peer connections; TCP-first avoids waiting for unavailable uTP.
- Self-address and self-handshake rejection; base32/escaped magnet normalization.
- One backend per API port; failed second startup exits before swarm/cache workers.
- Shared DHT recovery and a bounded, seven-day routing-hint cache. Restored
  contacts are ping-verified, not blindly trusted.
- Idempotent torrent removal and real HTTP 503 on exhausted FFmpeg capacity.
- Fully cached videos no longer display a peer-search failure.

## Results

- Backend TypeScript build: passed. Automated suite: **81 passed, 0 failed**.
- Next.js production build and TypeScript check: passed.
- Real local tracker/seeder → production API integration:

  | Input | Metadata | First HTTP media bytes | Response |
  | --- | ---: | ---: | --- |
  | Generated MP4 `.torrent` upload | 110 ms | 285 ms | 206, exact requested source bytes |
  | Generated MKV magnet | 562 ms | 2,908 ms | 200, fragmented MP4 |

- The two generated videos are about 4.4 MiB total. Both were played through
  Lumora's browser player to their eight-second end, with visible frames and
  no browser console warnings/errors in the isolated verification tab.
- Remux output: H.264 video, AAC audio, A/V start difference under 80 ms and
  identical decoded video-frame hashes. Separate tests cover synthetic clock
  drift and keyframe-consistent seek options.
- Official Ubuntu public magnet, through the running backend: metadata in
  **5,921 ms**, **24 peers**, **zero ISO payload bytes**. The test session was
  removed successfully. This is a metadata/reachability test, not playback.
- DHT restart-hint check: **45 candidates restored, 27 answered** in six
  seconds, with bootstrap disabled for that isolated check. No media loaded.

First HTTP bytes are **not** Time-to-First-Frame. Local test timings are not
guarantees for internet swarms or large movies.

## Remaining acceptance work

- The tested movie swarm's trackers returned candidate addresses, but no useful native
  connection or verified movie piece was observed in the inspected live session.
  A healthy public torrent working on the same backend rules out a blanket
  inability to connect; it does not prove this movie's seeds are reachable.
- Full 5–13 GB playback, long-duration lip sync, WAN seeking, high-concurrency
  load, and sustained 100 Mbps throughput have **not** been acceptance-tested.
  No large movie or ISO was downloaded to perform these checks.
- Redis and Supabase are optional and currently disabled on this machine.
  Production service configuration, authentication/security review and deployed
  network/NAT testing remain deployment work; this is not a production certification.

Reproduction commands and network diagnostic fields are documented in README.md.
