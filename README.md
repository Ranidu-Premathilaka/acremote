# AC Remote v3 — Google Home + Vercel Serverless MQTT + ESP8266

A modular monorepo uniting the **Vercel Serverless Express Backend & Status UI** (zero persistent WebSockets!) and the **ESP8266 (NodeMCU / ESP-12S) LG AC Firmware**, bridged through **EMQX Cloud Serverless MQTT**.

👉 **Getting started?** Follow **[SETUP.md](./SETUP.md)** for step-by-step EMQX Cloud Serverless, Vercel, Google Home, firmware flashing, and testing instructions.

## Architecture

```text
Google Home ──HTTPS──► Vercel Serverless (Express) ──REST /api/v5/publish──► EMQX Cloud Serverless
                              ▲                                                    │
                              └────── HTTPS POST /api/mqtt/webhook ◄─── Rules ─────┤ (MQTTS :8883)
                                                                                   ▼
                                                                             ESP8266 (LG AC)
```

- **Zero idle compute on Vercel:** The ESP8266 holds one lightweight MQTTS (`:8883`) connection to EMQX Cloud Serverless instead of a 24/7 WebSocket into Vercel. Vercel only wakes for short (~50–150 ms) HTTP requests (`POST /fulfillment`, `POST /api/mqtt/webhook`, `/oauth/*`, and visibility-aware dashboard polling).
- **Retained desired state & strict monotonic version gate:** Commands publish to `{prefix}/{deviceId}/down/desired` with `qos: 1, retain: true`, so offline/rebooted devices catch up instantly while retained redeliveries never re-beep or re-toggle `light` / `high_cool`.
- **Offline Local LAN UI preserved:** `CloudProbe` keeps the onboard HTTP remote (`http://lg-ac-remote.local/`) and `ArduinoOTA` responsive during WAN outages, syncing `localDirty` changes back to EMQX & Google Home once online.

## Repository Structure

```text
acremote/
├── server.ts                          # Vercel Serverless Express entrypoint (no WebSockets)
├── vercel.json                        # Express framework + firmware-only build skip
├── public/
│   ├── logo.png
│   └── style.css                      # Minimal status/admin UI styles
├── src/
│   ├── createServer.ts                # Modular server & dependency composition root
│   ├── config/index.ts                # Env config (Admin, OAuth, MQTT, Storage) & AC_UNIT schema
│   ├── shared/protocol.ts             # Canonical ACState, actions & MQTT payload types
│   └── modules/
│       ├── storage/                   # Auto-detecting KV: Redis / Upstash / Blob / Local dev
│       ├── ac-state/                  # Durable versioned AC state machine
│       ├── auth/                      # Constant-time admin auth & HttpOnly session cookies
│       ├── oauth/                     # RFC 6749 OAuth2 (Basic + body auth, non-rotating refresh)
│       ├── mqtt/                      # EMQX REST publisher, presence store & /api/mqtt/webhook
│       ├── google-home/               # SYNC, QUERY, EXECUTE, DISCONNECT + Custom Metrics
│       └── dashboard/                 # Minimal visibility-aware polling status page (/) & /api/status
├── firmware/
│   ├── README.md                      # Arduino CLI setup, libraries, config.h & OTA guide
│   ├── LG_ACRemote/
│   │   ├── LG_ACRemote.ino            # ESP8266 WiFi + OTA + MQTTS (PubSubClient) + Local UI
│   │   ├── ac_injector.h              # Original LG AC bit-banging logic (untouched, 80 MHz)
│   │   ├── state_store.h              # CRC-16 EEPROM state persistence across reboots
│   │   ├── cloud_probe.h              # Non-blocking lwIP DNS + TCP reachability probe
│   │   └── config.example.h           # Local credentials template (config.h is gitignored)
│   └── tools/rawCapArray/             # Raw signal capture utility sketch
└── tests/
    └── e2e.test.ts                    # End-to-end Auth, OAuth2, Google Home, MQTT & cold-start tests
```

## Storage Auto-Detection

Redis Pub/Sub is no longer required — any KV backend works cleanly:
1. **`REDIS_URL` + `BLOB_READ_WRITE_TOKEN`** (`redis+blob` tiered L1 RAM cache + L2 durable Blob)
2. **`UPSTASH_REDIS_REST_URL` + `BLOB_READ_WRITE_TOKEN`** (`upstash+blob`)
3. **Standalone `REDIS_URL`, Upstash REST, or `BLOB_READ_WRITE_TOKEN`**
4. **Local JSON Store** (`.data/local-kv.json`) automatically used during local development (`npm run dev`).

## Local Development & Testing

```bash
cp .env.example .env
npm install
npm run dev        # Starts HTTP server on http://localhost:3000
npm run typecheck  # Runs strict TypeScript check
npm test           # Runs end-to-end automated test suite (mocked MQTT transport)
```
