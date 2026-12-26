# Pogonomyrmex barbatus — Live Real-Time Formicarium

A photorealistic, biologically grounded, real-time antfarm simulation designed to run continuously as a headless background daemon (e.g. on a Raspberry Pi or home server) and be observed anytime from any web browser on your network—without needing a browser open for the colony to live, dig, forage, starve, or recover.

## Architecture

- **Zero external runtime dependencies**: Pure Node.js ESM (`>= 18.0.0`) using built-in `http`, `fs`, `zlib`, and `crypto`.
- **Headless 10 Hz simulation loop**: Keeps running with zero connected browsers; skips SSE serialization completely when no viewers are attached to minimize Raspberry Pi CPU load.
- **Physical formicarium scale**: `320 × 210 mm` glass sandwich (`640 × 420` terrain cells at `0.5 mm/cell`; `160 × 105` capillary moisture & 4 pheromone fields at `2.0 mm/cell`).
- **Power-loss-safe A/B atomic checkpoints**: Alternates `slot-a.antfarm` and `slot-b.antfarm` with an `ANTF` magic header, monotonic generation number, SHA-256 checksum over the gzipped payload, temp-file write + `fsync` + atomic `rename()` + best-effort directory `fsync`. If one slot is corrupted by a power cut, startup automatically recovers from the sibling slot.
- **Live-camera 3D Three.js browser view**: Offline vendored Three.js r188 WebGL viewer (zero build step, zero CDN dependency) inside a walnut-and-brass glass frame. Pairs incremental `1280 × 840` PBR soil maps (albedo cutout, mineral/cobble/bevel normal map, dry-vs-wet roughness map, recessed back-wall AO) with true 3D multi-slice `11 mm` cavity depth, real-time PCF shadows, ACES filmic lighting, a 3D borosilicate glass water dish with cotton drinking pad and meniscus, sculpted clearcoat PBR articulated ants with 6 multi-jointed legs and real `z` depth passing, falling/bouncing drop effects, subtle hover/drag 3D parallax tilt, and interactive glass-tap vibration responses.

## Quick Start

```bash
# Run in foreground (defaults to http://localhost:3000)
npm start

# Run automated tests
npm test
```

Open `http://localhost:3000` (or `http://<raspberry-pi-ip>:3000`) in any browser. Closing the browser leaves the colony running in real time.

### Configuration Options (Env or CLI Flags)

| Env Variable | CLI Flag | Default | Description |
|---|---|---|---|
| `ANTFARM_HOST` | `--host` | `0.0.0.0` | Bind address |
| `ANTFARM_PORT` | `--port` | `3000` | HTTP server port |
| `ANTFARM_DATA_DIR` | `--data-dir` | `./data` | Checkpoint directory |
| `ANTFARM_SAVE_INTERVAL` | `--save-interval` | `30` | Periodic atomic checkpoint interval (seconds) |
| `ANTFARM_TIME_SCALE` | `--time-scale` | `1.0` | Real-time speed multiplier (`1.0` = true real time) |
| — | `--reset` | `false` | Wipe current colony on startup and generate a new one |

### Background Daemon Scripts (macOS / Linux)

```bash
# Start continuously in background (writes PID and logs under ./data)
./scripts/start-daemon.sh

# Gracefully stop (sends SIGTERM so final checkpoint is fsynced before exit)
./scripts/stop-daemon.sh

# Restart gracefully (or start if not currently running)
./scripts/restart-daemon.sh
```

## Raspberry Pi `systemd` Deployment

1. Copy the repository to `/opt/antfarm` on your Raspberry Pi (Node 18+ installed at `/usr/bin/node`).
2. Copy the unit file and enable it:

```bash
sudo cp deploy/antfarm.service /etc/systemd/system/antfarm.service
sudo systemctl daemon-reload
sudo systemctl enable --now antfarm.service
```

3. Check logs or status:

```bash
sudo systemctl status antfarm.service
journalctl -u antfarm.service -f
```

Checkpoints are stored atomically in `/var/lib/antfarm/slot-a.antfarm` and `/var/lib/antfarm/slot-b.antfarm`.

## RTSP Camera Stream (Raspberry Pi 5 & ArgoNVR)

`antfarm` includes a zero-dependency WebGL-to-RTSP bridge (`src/rtsp-streamer.mjs`) that renders the tight-crop formicarium glass view (`/?camera=1`) in headless Chromium, paces frames at a constant framerate into `ffmpeg` (`libx264`, `yuv420p`, zero B-frames, 2 s aligned GOP for ArgoNVR `-c:v copy` HLS remuxing), and publishes to **MediaMTX**.

Preview the tight-crop camera framing in any browser at:

```text
http://<raspberry-pi-ip>:3000/?camera=1
```

### Raspberry Pi 5 Setup

1. Install `ffmpeg` and `chromium`:

```bash
sudo apt update
sudo apt install -y ffmpeg chromium
```

2. Install the ARM64 [MediaMTX](https://github.com/bluenviron/mediamtx/releases) binary to `/usr/local/bin/mediamtx`, then copy the provided config (uses ports `8556`/`8557` for RTP/RTCP so it does not collide with ArgoNVR on port `8000`):

```bash
sudo mkdir -p /etc/mediamtx
sudo cp deploy/mediamtx.yml /etc/mediamtx/mediamtx.yml
sudo cp deploy/mediamtx.service deploy/antfarm-rtsp.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now mediamtx.service antfarm-rtsp.service
```

`deploy/antfarm-rtsp.service` grants `SupplementaryGroups=video render` for hardware GLES/EGL WebGL on the Pi 5 VideoCore VII GPU (automatically falling back to SwiftShader if EGL is unavailable) and runs at `Nice=10` so ArgoNVR recording keeps priority.

Check status and logs:

```bash
sudo systemctl status mediamtx.service antfarm-rtsp.service
journalctl -u antfarm-rtsp.service -f
```

### ArgoNVR Configuration (`argonvr.yaml`)

Single-stream setup:

```yaml
CAMERAS:
  antfarm:
    url: "rtsp://127.0.0.1:8554/antfarm"
    # Tiny slow-moving ants produce very small frame diffs.
    # For live viewing + rare major activity clips (feeding/tapping), start around 0.002-0.01;
    # raise (e.g. 0.99) if you want live viewing without motion recordings.
    motion_threshold: 0.005
```

Optional dual-stream setup (uncomment `ANTFARM_RTSP_SUB_URL` in `deploy/antfarm-rtsp.service`):

```yaml
CAMERAS:
  antfarm:
    url: "rtsp://127.0.0.1:8554/antfarm"
    sub_url: "rtsp://127.0.0.1:8554/antfarm_sub"
    motion_threshold: 0.005
```

### RTSP Streamer Options (Env or CLI Flags)

| Env Variable | CLI Flag | Default | Description |
|---|---|---|---|
| `ANTFARM_URL` | `--antfarm-url` | `http://127.0.0.1:3000` | Base URL of the running antfarm server |
| `ANTFARM_RTSP_URL` | `--rtsp-url` | `rtsp://127.0.0.1:8554/antfarm` | Primary RTSP publish destination |
| `ANTFARM_RTSP_SUB_URL` | `--sub-rtsp-url` | *(disabled)* | Optional low-bandwidth secondary RTSP stream |
| `ANTFARM_RTSP_WIDTH` | `--width` | `960` | Output width in pixels (even integer) |
| `ANTFARM_RTSP_HEIGHT` | `--height` | `630` | Output height in pixels (even integer) |
| `ANTFARM_RTSP_SUB_WIDTH` | `--sub-width` | `640` | Optional sub-stream width in pixels |
| `ANTFARM_RTSP_SUB_HEIGHT` | `--sub-height` | `420` | Optional sub-stream height in pixels |
| `ANTFARM_RTSP_FPS` | `--fps` | `10` | Constant frame rate (`1`–`30`) |
| `ANTFARM_RTSP_GOP_SEC` | `--gop-sec` | `2` | Keyframe interval in seconds (matches ArgoNVR HLS) |
| `ANTFARM_RTSP_CRF` | `--crf` | `23` | `libx264` CRF quality (`14`–`35`) |
| `ANTFARM_RTSP_MAXRATE` | `--maxrate` | `1800k` | Primary stream max bitrate |
| `ANTFARM_RTSP_SUB_MAXRATE` | `--sub-maxrate` | `600k` | Sub-stream max bitrate |
| `ANTFARM_RTSP_PRESET` | `--preset` | `veryfast` | `libx264` encoding preset |
| `ANTFARM_RTSP_LIGHT` | `--light` | `auto` | Lighting mode: `auto`, `auto-red` (red at night), `on`, `red`, `off` |
| `ANTFARM_RTSP_SHADOW_SIZE` | `--shadow-size` | `1024` | Shadow map size (`0`, `512`, `1024`, `2048`) |
| `ANTFARM_RTSP_SAMPLES` | `--samples` | `2` | WebGL2 MSAA samples (`0`–`4`) |
| `ANTFARM_RTSP_GL` | `--gl` | `auto` | GL backend (`auto`, `egl`, `vulkan`, `swiftshader`, `default`) |
| `ANTFARM_CHROME_BIN` | `--chrome` | *(auto-detect)* | Path to Chromium/Chrome executable |
| `ANTFARM_FFMPEG_BIN` | `--ffmpeg` | `ffmpeg` | Path to `ffmpeg` executable |
| `ANTFARM_RTSP_ZOOM` | `--zoom` | `1` | Initial camera zoom (`1`–`6`) |
| `ANTFARM_RTSP_PAN_X` / `PAN_Y` | `--pan-x` / `--pan-y` | `0` | Initial camera pan offset (mm) |
| `ANTFARM_RTSP_TILT_X` / `TILT_Y` | `--tilt-x` / `--tilt-y` | `0` | Initial camera 3D tilt (degrees) |

Run manually with `npm run rtsp` or `node src/rtsp-streamer.mjs` (supports `--output-file <path>` and `--duration <sec>` for local capture tests).

## Real-Time Biology & Caretaking Guide

The colony begins on **virgin unbroken stratified soil** with **1 Queen** and **14 Founding Workers** introduced on top. Workers immediately break ground, haul sand pellets onto the lower side of the growing crater rim, carve a full-width founding shaft, branch off an upper granary, and excavate their royal chamber grain-by-grain—after which the queen moves underground and begins laying eggs.

- **Seeds** (`1`): Millet/oat grains (high carbohydrates, moderate protein, long shelf life ~21 days). Workers carry them underground and store them inside shallow/dry granaries; nurses also chew stored fragments to provision hungry larvae.
- **Protein** (`2`): Insect morsels (~5 day shelf life before spoiling). Essential for larval growth and queen egg-laying.
- **Honey** (`3`): Glistening honeydew droplet (~3 day shelf life). Workers drink directly into their social crop (visible as translucent golden expansion / physogastry) and share contextually via mouth-to-mouth **trophallaxis** (prioritizing the queen, hungry nestmates, and liquid/water surplus rather than constant adult-to-adult swapping).
- **Water** (`4`): Click the left-hand **glass water dish** to refill standing drinking water (evaporates naturally over ~4 days), or click bare sand to drop water that visibly flattens, fades, and soaks capillary moisture directly into the soil below (darkening and lowering roughness so wet sand glistens under the lamp).
- **Tap** (`T`): Click anywhere on the front glass to send a gentle vibration ripple that briefly startles nearby ants (`alarmTimer` + heightened antenna sweep) and releases volatile **4-methyl-3-heptanone** alarm pheromone (~15 s half-life, ~35–40 s active fade-out with local contagion).
- **Foraging, Pheromone Trails & Reserve Workforce**: In established nests, foraging is **diurnal** (dampened at night and under severe dryness) and gated by returning **patrollers** (`PATROL`). Returning foragers who harvested **un-stored surface food** lay poison-gland recruitment trails proportional to patch richness; outgoing workers choose trails nonlinearly from the entrance (Deneubourg choice), follow them **outward** to the far end with local search on depletion, use **Dufour's gland home odor** for homing/trunk bias, and remember productive sectors via **site fidelity**. Returning food-laden workers raise waiting nestmates' encounter-rate foraging stimulus (`forageStimulus`) through physical **antennal touching**, recruiting asymmetrically from an **inactive reserve workforce**.
- **Tactile Communication & Royal Retinue**: Nestmates communicate via face-to-face **antennation** (exchanging foraging cues, relaying **queen cuticular scent**, and transferring tactile alarm on contact), **allogrooming** (prioritizing freshly eclosed callows), and line-of-sight **trophallaxis** (sharing carbs, protein, and water). A dedicated **royal retinue** gathers around the queen to antennate, groom, proactively feed/hydrate her from crop or stored provisions, lick and gather freshly laid eggs from her gaster tip, and hold guard beside her when the glass is tapped.
- **Excavation, Clog Control & Architecture**: Excavation effort is skewed across workers (`digAffinity`) so avid diggers handle most tunneling while others back off from busy shafts to prevent gridlock. Soil excavation time varies with substrate and moisture (cohesive damp sand/loam fastest; dense clay and bone-dry sand slower), shallow/dry zones become **granaries**, and deep/humid zones become **nurseries**.
- **Brood Care & Microclimates**: Egg (~6.5 days) → Larva (~12 days, requires protein) → Pupa (~10 days, prefers drier chambers) → pale golden **callow worker** (hardens over ~36 hours), all scaled exponentially by temperature (`Q10`). Nurses follow **brood pheromone** to tend and gently groom brood clusters, actively sort brood spatially by stage, relocate brood along moisture gradients, and perform emergency **light rescue** into deeper chambers when bright white light turns on after darkness (red viewing light does not trigger rescue).
- **Hygienic Clearing & Necrophoresis**: Dead ants accumulate cuticular necromones after ~4 hours (without emitting mandibular alarm pheromone), prompting undertakers to carry corpses and spoiled portable food out to the right-hand surface midden, followed by immediate hygienic self-grooming.
- **Starvation & Dehydration**: At `1.0×` real time, refill the **water dish every 2–4 days** and drop **seeds/protein/honey every 4–7 days**. Workers burn energy over ~8.5 days (scaled by `Q10`, slower during resting torpor and buffered by endogenous metabolic water from carbohydrate digestion; the queen lasts ~19 days with priority feeding). Under severe starvation, nurses may cannibalize a starving larva to keep the queen alive.

### Viewer Controls

- `1`–`4`: Toggle Seeds, Protein, Honey, or Water drop mode (click the arena or water dish; click again or press `Esc` to disarm)
- `T`: Toggle gentle glass **Tap** mode (click the glass to send a vibration ripple)
- `L`: Cycle physical lamp (`Auto` real-clock diurnal, `On` daylight lamp, `Red` night-viewing lamp that avoids startling underground ants, or `Off` dark room)
- Scroll / `+` / `-`: Zoom up to `600%` macro magnification; left-drag to pan; right-drag or `Shift`+drag to tilt the 3D camera (`±16°` horizontal / `±11°` vertical) and peek inside tunnels; `R` to reset zoom, pan, and tilt
- `Esc`: Disarm active tool or close reset dialog

## API Endpoints

- `GET /api/health` — Daemon health, uptime, sim time, viewers, save generation
- `GET /api/state` — Full JSON state snapshot
- `GET /api/terrain` — Binary soil + moisture snapshot (gzipped when accepted)
- `GET /api/overlays` — Quantized pheromone trail and moisture fields
- `GET /api/stream` — Live Server-Sent Events stream (`~15 Hz`) with per-client terrain diff tracking
- `POST /api/feed` — `{ "type": "seeds"|"protein"|"honey"|"water", "x": <2..318> }`
- `POST /api/stimulus` — `{ "type": "tap", "x": <0..320>, "y": <0..210> }` or `{ "type": "light", "mode": "auto"|"on"|"red"|"off" }`
- `POST /api/colony/reset` — `{ "confirm": true }`
