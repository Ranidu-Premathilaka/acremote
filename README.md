# AC Remote v2 — Google Home + Vercel WebSockets + ESP8266

A modular monorepo uniting the **Vercel Cloud Backend & Minimal Status UI** and the **ESP8266 (NodeMCU) LG AC Firmware** in a single repository with seamless Vercel Git auto-deployment.

👉 **Getting started?** Follow **[SETUP.md](./SETUP.md)** for step-by-step Vercel, Google Home, firmware flashing, and testing instructions.

## Repository Architecture

```text
acremote/
├── server.ts                          # Vercel Express + WebSocket entrypoint (Fluid Compute)
├── vercel.json                        # Express framework + Fluid Compute + firmware-only build skip
├── public/
│   ├── logo.png
│   └── style.css                      # Minimal status/admin UI styles
├── src/
│   ├── createServer.ts                # Modular server & dependency composition root
│   ├── config/index.ts                # Environment config & Google Home AC_UNIT schema
│   ├── shared/protocol.ts             # Canonical ACState, actions, & WebSocket message types
│   └── modules/
│       ├── storage/                   # Auto-detecting KV: Upstash Redis -> Vercel Blob -> Local dev
│       ├── ac-state/                  # Durable versioned AC state machine
│       ├── auth/                      # Constant-time admin auth & HttpOnly session cookies
│       ├── oauth/                     # RFC 6749 OAuth2 (Basic + body auth, non-rotating refresh)
│       ├── google-home/               # SYNC, QUERY, EXECUTE, DISCONNECT + Custom Metrics
│       ├── ws-hub/                    # /ws WebSocket hub (heartbeat, graceful rotation, sync)
│       └── dashboard/                 # Minimal live-updating status page (/) & /api/status
├── firmware/
│   ├── README.md                      # Arduino IDE setup, libraries, config.h & OTA guide
│   ├── LG_ACRemote/
│   │   ├── LG_ACRemote.ino            # ESP8266 WiFi + ArduinoOTA + wss:// WebSocket client
│   │   ├── ac_injector.h              # Original LG AC bit-banging injection logic (untouched)
│   │   ├── state_store.h              # CRC-16 EEPROM state persistence across reboots
│   │   └── config.example.h           # Local credentials template (config.h is gitignored)
│   └── tools/rawCapArray/             # Raw signal capture utility sketch
└── tests/
    └── e2e.test.ts                    # End-to-end auth, OAuth2, Google Home, cold-start & WS tests
```

## Vercel Auto-Deployment

- Pushing to `main` automatically deploys the Express + WebSocket server on **Vercel Fluid Compute** with zero dashboard Root Directory changes.
- Commits that **only** modify `firmware/**` or `README.md` are automatically skipped by `ignoreCommand` in `vercel.json` so firmware tweaks don't trigger unnecessary cloud rebuilds.
- No compiled `dist/` files are tracked in Git — Vercel compiles TypeScript directly from `server.ts`.

## Storage & Pub/Sub Auto-Detection

The server automatically configures tiered storage & event sync based on your environment variables:
1. **`REDIS_URL` + `BLOB_READ_WRITE_TOKEN` (`redis+blob` — Recommended Tiered Setup)**:
   - **L1 Fast Cache & Pub/Sub (`REDIS_URL`)**: Sub-3ms RAM reads/writes + native Redis `SUBSCRIBE`/`PUBLISH` for instant (~10 ms) cross-instance WebSocket pushes with **zero background polling**. Uses a module-level singleton socket (1–2 TCP connections total on Fluid Compute).
   - **L2 Durable Persistence (`BLOB_READ_WRITE_TOKEN`)**: Background write-through via Vercel `waitUntil()`. If a RAM-only free Redis instance ever restarts and wipes memory, cache misses automatically read from Vercel Blob and re-warm Redis without losing AC state or Google Home OAuth links.
2. **Standalone `REDIS_URL` / Upstash REST (`UPSTASH_REDIS_REST_URL` / `KV_REST_API_URL`) / `BLOB_READ_WRITE_TOKEN`**: Each also works standalone (or `upstash+blob` tiered).
3. **Local JSON Store** (`.data/local-kv.json`): Automatic zero-config persistence during local development (`npm run dev`).

## Key Bugs Fixed in v2

- **AC reverting to OFF / 22 °C after a few minutes**: Previously `currentACState` lived only in volatile serverless RAM (`src/taskQueue.ts`) and was never persisted, so every cold start returned `on: false, thermostatTemperatureSetpoint: 22` to Google Home `QUERY`. State is now versioned and persisted durably across cold starts and instances.
- **Google Home `TemperatureSetting` / `OnOff` desync**: Added `'off'` and `'on'` to `availableThermostatModes`, included `"status": "SUCCESS"` and `thermostatTemperatureAmbient` in `QUERY`, and preserved your active mode (`cool` / `fan-only` / `dry`) and setpoint temperature across power toggles.
- **ESP8266 temperature resets & 18 °C / High-Fan off-by-one**: Persisted state + `appliedVersion` to ESP8266 EEPROM with CRC validation, fixed `value >= 0` bounds so `18 °C` (`0`) and `HIGH_SPEED` (`0`) are retained, and switched to minimal-diff signal injection so 5-minute serverless WebSocket rotations never cause spurious AC beeps.
- **Vercel Blob & OAuth2 reliability**: Fixed missing `allowOverwrite: true` (which previously read the oldest suffixed blob), eliminated stale cross-instance in-memory caching, stopped rotating/deleting refresh tokens on every refresh, added HTTP Basic Auth support on `/oauth/token`, and fixed the unawaited `getUserFromToken()` auth bypass.

## Local Development & Testing

```bash
cp .env.example .env
npm install
npm run dev        # Starts HTTP + WebSocket server on http://localhost:3000
npm run typecheck  # Runs strict TypeScript check
npm test           # Runs end-to-end automated test suite
```
