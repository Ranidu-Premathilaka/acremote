# Quick Setup & Deployment Guide

This guide walks through setting up **EMQX Cloud Serverless**, **Vercel**, **Google Home**, and the **ESP8266 Firmware** for the full-serverless MQTT architecture.

---

## 1. EMQX Cloud Serverless Setup (Free Tier Broker)

Create a **Serverless** deployment at [EMQX Cloud](https://www.emqx.com/en/cloud) (free tier: 1M session minutes/month, 1 GB traffic, 1M rule actions/month — no credit card needed if spend limit is `$0`).

### A. Create Device Credentials
In **Access Control → Authentication**:
- Add a user for the ESP8266 (e.g. username `esp8266-ac`, strong password).
- Record these for `firmware/LG_ACRemote/config.h`:
  - `MQTT_HOST` (deployment hostname, e.g. `xxxxxxx.emqxsl.com`)
  - `MQTT_PORT` (`8883`)
  - `MQTT_USERNAME` / `MQTT_PASSWORD`

### B. Create a REST API Key (Cloud → Device)
In **Access Control → API Keys** (or Overview → API Keys):
- Create a new API key and save:
  - `MQTT_API_URL` (e.g. `https://xxxxxxx.emqxsl.com:8443/api/v5`)
  - `MQTT_API_APP_ID`
  - `MQTT_API_APP_SECRET`

### C. Create 1 HTTP Webhook Connector & 2 Rules (Device → Cloud)
Generate a webhook secret locally (`openssl rand -hex 32`) and save it as `MQTT_WEBHOOK_SECRET`.

In **Data Integration → Connectors → HTTP Server**:
- **URL:** `https://<YOUR_VERCEL_DOMAIN>/api/mqtt/webhook`
- **Headers:**
  - `Content-Type: application/json`
  - `X-Webhook-Secret: <YOUR_MQTT_WEBHOOK_SECRET>`

Create **2 Rules** attached to that HTTP Connector (using Action method `POST`, leaving Body blank to send the SQL output JSON, or passing the exact fields below):

1. **Rule 1 — Device Uplinks (`hello`, `ack`, `report_state`):**
   ```sql
   SELECT
     clientid,
     topic,
     payload,
     timestamp
   FROM
     "acremote/+/up/#"
   ```
   *(If you change `MQTT_TOPIC_PREFIX`, replace `acremote` in the SQL above.)*

2. **Rule 2 — Device Online / Offline Presence:**
   ```sql
   SELECT
     clientid,
     event,
     timestamp,
     reason
   FROM
     "$events/client_connected",
     "$events/client_disconnected"
   ```

---

## 2. Vercel Side (Environment Variables, Storage & Deploy)

### A. Persistent Storage
Any KV backend works (Pub/Sub is no longer needed):
- **Recommended:** `REDIS_URL` + `BLOB_READ_WRITE_TOKEN` (`redis+blob`), or **Upstash REST**, or **Vercel Blob** alone.

### B. Set Vercel Environment Variables
In **Vercel Dashboard → Project → Settings → Environment Variables**:

| Variable | Description | Example |
| :--- | :--- | :--- |
| `ADMIN_EMAIL` | Login email for status page & Google OAuth linking | `you@example.com` |
| `ADMIN_PASSWORD` | Login password for admin & Google OAuth linking | `a-strong-password` |
| `JWT_SECRET` | Random secret used to sign admin & OAuth access tokens | `<64-char-hex>` |
| `MQTT_API_URL` | EMQX Cloud Serverless API base URL | `https://xxx.emqxsl.com:8443/api/v5` |
| `MQTT_API_APP_ID` | EMQX API Key App ID | `<app-id>` |
| `MQTT_API_APP_SECRET` | EMQX API Key App Secret | `<app-secret>` |
| `MQTT_WEBHOOK_SECRET` | Matches `X-Webhook-Secret` header in EMQX HTTP Connector | `<64-char-hex>` |
| `MQTT_TOPIC_PREFIX` | MQTT topic namespace (must match `config.h`) | `acremote` |
| `MQTT_DEVICE_ID` | Default device ID / MQTT client ID (must match `config.h`) | `esp8266-lg-ac` |
| `OAUTH_CLIENT_ID` | Client ID in Google Home Developer Console | `google-home-client` |
| `OAUTH_CLIENT_SECRET` | Client Secret in Google Home Developer Console | `<your-oauth-secret>` |
| `OAUTH_REDIRECT_URIS` | Allowed Google OAuth redirect URIs (comma-separated) | `https://oauth-redirect.googleusercontent.com/r/<PROJECT_ID>` |

### C. Deploy to Vercel
Push your branch and deploy via Vercel Git integration (auto-builds `server.ts` as a standard serverless Express function — zero persistent WebSockets).

---

## 3. Google Home Side

In the [Google Home Developer Console](https://console.home.google.com/) (Cloud-to-Cloud integration):
- **Client ID**: matches `OAUTH_CLIENT_ID`
- **Client Secret**: matches `OAUTH_CLIENT_SECRET`
- **Authorization URL**: `https://<YOUR_VERCEL_DOMAIN>/oauth/authorize`
- **Token URL**: `https://<YOUR_VERCEL_DOMAIN>/oauth/token`
- **Fulfillment URL**: `https://<YOUR_VERCEL_DOMAIN>/fulfillment`

If already linked from v2, no relinking is needed — all endpoints and OAuth tokens remain identical.

---

## 4. Firmware Side (ESP8266 Config, Compile & Flash)

> **Using a bare ESP-12S chip?** Follow **[firmware/ESP12S_SETUP.md](./firmware/ESP12S_SETUP.md)** for wiring and first-time USB-to-TTL flashing. The firmware MUST remain at **80 MHz** so `ac_injector.h` pulse timings stay exact.

### A. Update Local `config.h`
Copy `firmware/LG_ACRemote/config.example.h` to `firmware/LG_ACRemote/config.h` (gitignored) and set:
```cpp
#define WIFI_SSID "Your_2.4GHz_WiFi_Name"
#define WIFI_PASSWORD "Your_WiFi_Password"

#define MQTT_HOST "your-deployment.emqxsl.com"
#define MQTT_PORT 8883
#define MQTT_USE_SSL 1
#define MQTT_USERNAME "esp8266-ac"
#define MQTT_PASSWORD "your-emqx-client-password"

#define MQTT_TOPIC_PREFIX "acremote"
#define DEVICE_ID "esp8266-lg-ac"
```

### B. Install Required Library & Flash
`WebSockets` is no longer needed; install `PubSubClient` instead:
```bash
arduino-cli lib install PubSubClient ArduinoJson

# Compile
make -C firmware compile-nodemcu
make -C firmware compile-esp12s

# USB flash or wireless ArduinoOTA
make -C firmware flash-nodemcu
make -C firmware ota-nodemcu HOST=lg-ac-remote.local
make -C firmware ota-esp12s  HOST=lg-ac-remote.local

# Serial monitor (115200 baud)
make -C firmware monitor
```

Expected boot logs:
```text
[Boot] LG AC Remote v3.0.0
[WiFi] Connected, IP: 192.168.1.x
[MQTT] Connecting to your-deployment.emqxsl.com:8883...
[MQTT] Connected as esp8266-lg-ac
[MQTT] Adopting retained baseline state v1 silently
```

---

## 5. Verification

### 1. Local Automated Tests
```bash
npm run typecheck
npm test
```

### 2. Cloud Health Probe
```bash
curl https://<YOUR_VERCEL_DOMAIN>/healthz
```
Expected:
```json
{"status":"ok","storage":"redis+blob","mqttConfigured":true,"deviceConnected":true,"timestamp":"..."}
```

### 3. Test Webhook Auth & Publish From Terminal
```bash
# Should return 401 without secret
curl -i -X POST https://<YOUR_VERCEL_DOMAIN>/api/mqtt/webhook -H "Content-Type: application/json" -d '{}'

# Simulate EMQX connect webhook (returns 200)
curl -X POST https://<YOUR_VERCEL_DOMAIN>/api/mqtt/webhook \
  -H "Content-Type: application/json" \
  -H "X-Webhook-Secret: <YOUR_MQTT_WEBHOOK_SECRET>" \
  -d '{"event":"client.connected","clientid":"esp8266-lg-ac"}'
```

### 4. Status Dashboard & Google Home
Open `https://<YOUR_VERCEL_DOMAIN>/`, confirm **MQTT Link: Online**, **MQTT Broker: Configured**, and trigger **"Hey Google, turn on the AC"**. The dashboard refreshes every 5 seconds while the tab is visible and pauses automatically when hidden.
