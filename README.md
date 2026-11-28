# HLS Stream Proxy

A lightweight Node.js service that ingests live streams from various protocols (HTTP, RTMP, RTSP, UDP, RTP), transcodes them to HLS via FFmpeg, and serves the output through a web dashboard and optional Nginx reverse proxy.

## Overview

Stream Proxy acts as a bridge between upstream live sources and HLS-compatible players (VLC, browsers with hls.js, smart TVs, etc.). You submit a source URL through the dashboard or REST API; the server spawns an FFmpeg child process that remuxes the stream (no re-encoding) into rolling `.ts` segments and an `index.m3u8` playlist. Each stream gets a unique short ID and its own output directory.

## Architecture

```
┌─────────────────────────────────────────────────────────────────────────┐
│                           Client Layer                                  │
│  ┌──────────────────┐              ┌─────────────────────────────────┐│
│  │  Web Dashboard   │              │  HLS Players (VLC, hls.js, …)   ││
│  │  public/index.html│              │  GET /streams/{id}/index.m3u8   ││
│  └────────┬─────────┘              └───────────────┬─────────────────┘│
└───────────┼──────────────────────────────────────────┼──────────────────┘
            │ REST API                               │ HLS segments
            ▼                                        ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                     Node.js (Express) — port 3000                       │
│  ┌─────────────┐  ┌──────────────┐  ┌─────────────────────────────────┐ │
│  │ Static UI   │  │ Stream API   │  │ Static HLS files                │ │
│  │ /           │  │ /api/streams │  │ /streams → config.outputPath    │ │
│  └─────────────┘  └──────┬───────┘  └─────────────────────────────────┘ │
│                          │                                              │
│  ┌───────────────────────▼───────────────────────────────────────────┐  │
│  │  Stream Manager (in-memory Map)                                   │  │
│  │  • One FFmpeg child process per stream                            │  │
│  │  • Auto-restart on failure (exponential backoff 5–60 s, unlimited)│  │
│  │  • Circular log buffer (80 lines per stream)                      │  │
│  └───────────────────────┬───────────────────────────────────────────┘  │
└──────────────────────────┼──────────────────────────────────────────────┘
                           │ spawn
                           ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                            FFmpeg                                       │
│  ffmpeg -re -i {source_url} -c copy -f hls … {outputPath}/{id}/index.m3u8│
└──────────────────────────┬──────────────────────────────────────────────┘
                           │ writes
                           ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  Filesystem: output/{streamId}/                                         │
│    index.m3u8   — rolling playlist                                      │
│    index{N}.ts  — MPEG-TS segments (auto-deleted by hls_flags)          │
└─────────────────────────────────────────────────────────────────────────┘

Optional production layer:

┌─────────────────────────────────────────────────────────────────────────┐
│  Nginx (port 80)                                                        │
│    /          → reverse proxy to Node.js :3000 (dashboard + API)        │
│    /streams/  → direct static serve from output/ (lower latency for HLS)│
└─────────────────────────────────────────────────────────────────────────┘
```

### Data flow

1. **Ingest** — User adds a stream URL via `POST /api/streams`. The server validates the URL scheme, generates a 5-character ID, and stores stream metadata in an in-memory `Map`.
2. **Transcode** — `startFFmpeg()` spawns FFmpeg with `-c copy` (stream copy, no CPU-heavy re-encoding). The `-re` flag reads input at native frame rate. HLS options (`hls_time`, `hls_list_size`, `hls_init_time`) control segment duration and playlist window.
3. **Serve** — Express serves `{outputPath}/{id}/index.m3u8` at `/streams/{id}/index.m3u8`. Nginx can serve the same path directly from disk for production deployments.
4. **Recover** — On FFmpeg crash or non-zero exit, the stream enters `restarting` state and retries with exponential backoff (5s, 10s, 20s, 40s, capped at 60s). Manual stop sets status to `stopped` and skips auto-restart.

### Stream lifecycle

```
starting → running → (error) → restarting → running …
                ↓
             stopped  (user action; no auto-restart)
                ↓
             starting  (manual restart via POST /api/streams/:id/start)
```

### Components

| Component | Role |
|-----------|------|
| `server.js` | Express app, FFmpeg orchestration, REST API, config persistence |
| `public/index.html` | RTL Persian dashboard — add/stop/delete streams, view logs, edit settings |
| `config.json` | Persisted HLS and path settings (merged with defaults on load) |
| `streams.json` | Persisted stream list (URL, name, ID) — reloaded and auto-started on server boot |
| `output/` | Generated HLS segments per stream (default; configurable via `outputPath`) |
| `nginx.conf` | Example Nginx config — API proxy + direct HLS static serving |

## Prerequisites

- **Node.js** 16+
- **FFmpeg** installed and available on `PATH`
- **Nginx** (optional, recommended for production HLS delivery)

Verify FFmpeg:

```bash
ffmpeg -version
```

## Installation

```bash
git clone https://github.com/Younes-Mashmoul/StreamProxy.git
cd StreamProxy
npm install
npm start
```

Open the dashboard at [http://localhost:3000](http://localhost:3000).

## Configuration

Settings are stored in `config.json` and editable from the dashboard or `POST /api/config`.

| Key | Default | Description |
|-----|---------|-------------|
| `outputPath` | `./output` | Directory where HLS segments are written. Must resolve outside protected Windows system directories. Takes effect immediately, no restart needed. |
| `baseUrl` | `http://localhost` | Public base URL used to build Nginx HLS links in the UI. Must be a valid `http(s)://` URL. |
| `hls_time` | `4` | Target segment duration in seconds |
| `hls_list_size` | `5` | Number of segments kept in the playlist |
| `hls_init_time` | `2` | Initial segment duration before regular `hls_time` applies |
| `port` | `3000` | HTTP listen port. Changing it rebinds the server live (reverts automatically if the new port can't be bound). |

`outputPath`, `baseUrl`, and `port` are validated server-side; invalid values are rejected with `400`.

Example `config.json`:

```json
{
  "outputPath": "./output",
  "hls_time": 4,
  "hls_list_size": 6,
  "hls_init_time": 2,
  "baseUrl": "http://192.168.200.7"
}
```

## Authentication

By default the API has **no authentication** — anyone who can reach the port can add/stop/delete streams and change settings. This is fine on a trusted LAN, but risky if the server is reachable from an untrusted network.

To protect it, set the `STREAM_PROXY_TOKEN` environment variable before starting the server:

```bash
STREAM_PROXY_TOKEN=some-long-random-string node server.js
```

Once set, every `/api/*` request must include `Authorization: Bearer <token>`. The dashboard detects a `401` response, prompts for the token once, and remembers it in the browser's `localStorage`. The token can only be set via the environment variable (or by editing `config.json`'s `authToken` field directly on disk) — it is intentionally **not** an editable field in `POST /api/config`, so an unauthenticated attacker can't claim the token first.

## Supported input protocols

- HTTP / HTTPS
- RTMP
- RTSP
- UDP
- RTP

Example source URLs:

```
http://example.com/live/stream.m3u8
rtmp://live.example.com/app/stream_key
rtsp://camera.local:554/stream1
```

## API reference

### Streams

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/streams` | List all streams |
| `POST` | `/api/streams` | Create and start a stream (`{ "url": "...", "name": "..." }`) |
| `GET` | `/api/streams/:id` | Get one stream |
| `GET` | `/api/streams/:id/logs?since=N` | Get FFmpeg logs (incremental from line N) |
| `POST` | `/api/streams/:id/stop` | Stop a stream |
| `POST` | `/api/streams/:id/start` | Start or restart a stopped stream |
| `DELETE` | `/api/streams/:id` | Stop, delete output files, and remove stream |

### Config

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/config` | Get current configuration |
| `POST` | `/api/config` | Update configuration (partial updates supported) |

### HLS playback URLs

Each stream exposes two URLs in the API response:

- **Node.js (local):** `http://localhost:3000/streams/{id}/index.m3u8`
- **Nginx (public):** `{baseUrl}/streams/{id}/index.m3u8`

## Nginx setup (optional)

For production, Nginx can proxy the dashboard/API and serve HLS files directly from disk:

1. Update the `alias` path in `nginx.conf` to match your `outputPath`.
2. Set `baseUrl` in config to your server's public address.
3. Start Nginx with the provided config:

```bash
nginx -c /path/to/Stream-Proxy/nginx.conf
```

The example config:

- Proxies `/` to Node.js on port 3000
- Serves `/streams/` directly from `output/` with correct MIME types and CORS headers
- Disables caching on HLS files (`Cache-Control: no-cache`)

## Project structure

```
Stream-Proxy/
├── server.js          # Main application
├── package.json       # Dependencies (Express)
├── config.json        # Runtime configuration
├── streams.json       # Persisted stream list (auto-created on first stream)
├── nginx.conf         # Example Nginx configuration
├── public/
│   └── index.html     # Web dashboard (Persian / RTL)
├── output/            # HLS output (gitignored recommended)
│   └── {streamId}/
│       ├── index.m3u8
│       └── index*.ts
└── README.md
```

## FFmpeg command

For each stream, the server runs:

```bash
ffmpeg -loglevel warning -re -i {source_url} \
  -c copy -f hls \
  -hls_time {hls_time} \
  -hls_list_size {hls_list_size} \
  -hls_init_time {hls_init_time} \
  -hls_flags delete_segments+append_list \
  {outputPath}/{id}/index.m3u8
```

- **`-c copy`** — Remux without re-encoding (low CPU usage)
- **`delete_segments+append_list`** — Rolling window; old `.ts` files are removed automatically

## Notes

- Stream metadata (URL, name, ID) is persisted to `streams.json` and reloaded on boot — streams are automatically restarted after the Node.js process restarts, with a staggered delay per stream. Runtime state (FFmpeg process, logs, live status) is still in-memory only and is not preserved across restarts.
- Auto-restart retries indefinitely with exponential backoff after FFmpeg failures: 5s, 10s, 20s, 40s, capped at 60s. The retry counter resets after a stream stays healthy for 30 seconds.
- Changing `outputPath` or `port` from the dashboard settings takes effect immediately — the static file server and the HTTP listener are rebound without needing a manual restart.
- The dashboard polls stream status every 3 seconds and supports live log viewing with search and auto-scroll.
- Graceful shutdown (`SIGINT` / `SIGTERM`) stops all FFmpeg processes before exit.
- If the `STREAM_PROXY_TOKEN` environment variable is set, all `/api/*` endpoints require an `Authorization: Bearer <token>` header (the dashboard will prompt for it and remember it in `localStorage`). If unset, the API is unauthenticated — recommended only on trusted networks.

## License

ISC (see `package.json`)
