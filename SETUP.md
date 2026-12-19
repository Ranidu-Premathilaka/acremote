# Quick Setup & Deployment Guide

This guide walks through setting up **Vercel**, **Google Home**, and the **ESP8266 Firmware**, plus optional checks to verify everything end-to-end.

---

## 1. Vercel Side (Environment Variables, Storage & Deploy)

### A. Choose Persistent Storage (Pick One)
The server auto-detects storage in this order:
1. **Option 1 — Upstash Redis (Recommended, fastest KV):**
   - In your Vercel project dashboard, go to **Storage** (or **Marketplace**) → install **Upstash Redis** and connect it to this project.
   - Vercel automatically injects `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`.
2. **Option 2 — Existing Vercel Blob (Zero new setup):**
   - Keep your existing `BLOB_READ_WRITE_TOKEN` environment variable on Vercel. Nothing extra to install.

### B. Set Vercel Environment Variables
In **Vercel Dashboard → Project → Settings → Environment Variables**, ensure these are set (tip: run `openssl rand -hex 32` locally to generate random secrets):

| Variable | Description | Example |
| :--- | :--- | :--- |
| `ADMIN_EMAIL` | Login email for the status page & Google OAuth linking | `you@example.com` |
| `ADMIN_PASSWORD` | Login password for admin & Google OAuth linking | `a-strong-password` |
| `JWT_SECRET` | Random secret used to sign admin & OAuth access tokens | `<64-char-hex>` |
| `DEVICE_SECRET_KEY` | Shared secret for ESP8266 WebSocket auth (`TASK_SECRET_KEY` also works) | `<64-char-hex>` |
| `OAUTH_CLIENT_ID` | Client ID configured in Google Home Developer Console | `google-home-client` |
| `OAUTH_CLIENT_SECRET` | Client Secret configured in Google Home Developer Console | `<your-oauth-secret>` |
| `OAUTH_REDIRECT_URIS` | Allowed Google OAuth redirect URIs (comma-separated) | `https://oauth-redirect.googleusercontent.com/r/<YOUR_GCP_PROJECT_ID>,https://oauth-redirect-sandbox.googleusercontent.com/r/<YOUR_GCP_PROJECT_ID>` |

*(Note: **Fluid Compute** is enabled automatically by `"fluid": true` in `vercel.json`. If your project is older, double-check **Settings → Functions → Fluid Compute** is toggled ON in Vercel.)*

### C. Deploy to Vercel
Push the `major-fix` branch and open a Pull Request into `main` (Vercel will build a Preview deployment on the PR, and auto-deploy Production as soon as you merge to `main`):

```bash
git push -u origin major-fix
```

---

## 2. Google Home Side

In the [Google Home Developer Console](https://console.home.google.com/) (Cloud-to-Cloud integration):
- **Client ID**: matches `OAUTH_CLIENT_ID` (default `google-home-client`)
- **Client Secret**: matches `OAUTH_CLIENT_SECRET`
- **Authorization URL**: `https://<YOUR_VERCEL_DOMAIN>/oauth/authorize`
- **Token URL**: `https://<YOUR_VERCEL_DOMAIN>/oauth/token`
- **Fulfillment URL**: `https://<YOUR_VERCEL_DOMAIN>/fulfillment`

Once deployed:
1. If not linked yet, link your integration in the **Google Home app** on your phone using `ADMIN_EMAIL` and `ADMIN_PASSWORD`.
2. If already linked from v1, say: **"Hey Google, sync my devices"** so Google Home picks up the updated thermostat modes (`off`, `cool`, `fan-only`, `dry`, `on`) and toggles (`swing`, `high_cool`, `light`).

---

## 3. Firmware Side (ESP8266 Config, Compile & Flash)

> **Using a bare ESP-12S chip instead of a NodeMCU?** The exact same firmware works natively on the ESP-12S (`INJECT_PIN 14` = `GPIO14` / Pad 5). Follow **[firmware/ESP12S_SETUP.md](./firmware/ESP12S_SETUP.md)** for the full 16-pin diagram, 3.3V regulator + capacitor circuit for inside the AC, USB-to-TTL bootloader flashing wiring, and `Generic ESP8266 Module` Arduino IDE settings.

### A. Create Local `config.h`
Copy the example config into `config.h` (which is gitignored so your WiFi password and secret are never committed):

```bash
cp firmware/LG_ACRemote/config.example.h firmware/LG_ACRemote/config.h
```

Open `firmware/LG_ACRemote/config.h` and fill in:
```cpp
#define WIFI_SSID "Your_2.4GHz_WiFi_Name"
#define WIFI_PASSWORD "Your_WiFi_Password"

// Your Vercel domain WITHOUT https:// or trailing slash
#define WS_HOST "your-project.vercel.app"
#define WS_PORT 443
#define WS_PATH "/ws"
#define WS_USE_SSL 1

// Must match DEVICE_SECRET_KEY (or TASK_SECRET_KEY) on Vercel
#define DEVICE_SECRET_KEY "paste-same-device-secret-here"
```

### B. Install Board & Libraries in Arduino IDE
1. **ESP8266 Core**:
   - **Preferences → Additional Boards Manager URLs**: `https://arduino.esp8266.com/stable/package_esp8266com_index.json`
   - **Tools → Board → Boards Manager**: Install **esp8266** (`v3.1+`), then select **NodeMCU 1.0 (ESP-12E Module)**.
2. **Required Libraries** (**Tools → Manage Libraries**):
   - **WebSockets** by *Markus Sattler* (`v2.4.0+`)
   - **ArduinoJson** by *Benoit Blanchon* (`v7.0.0+`)

### C. Compile & Upload
1. Open `firmware/LG_ACRemote/LG_ACRemote.ino` in Arduino IDE.
2. Verify hardware wiring: **Pin `D5`** → AC signal injection line (and common `GND`).
3. **First upload**: Connect ESP8266 via USB, select its serial port, and click **Upload**.
4. **Future wireless uploads (ArduinoOTA)**: Once running on WiFi, `lg-ac-remote` appears under **Tools → Port → Network Ports** for wireless flashing.

---

## 4. Optional Testing & Verification

### 1. Run Automated Local Tests (Before Pushing)
```bash
npm install
npm run typecheck   # Verifies strict TypeScript compilation
npm test            # Runs end-to-end Auth, OAuth2, Cold-Start & WebSocket tests
```

### 2. Check Cloud Health & Active Storage Backend
```bash
curl https://<YOUR_VERCEL_DOMAIN>/healthz
```
Expected response:
```json
{"status":"ok","storage":"upstash-redis","deviceConnected":true,"timestamp":"..."}
```
*(Shows `"vercel-blob"` if using your Blob token, and `"deviceConnected": true` once the ESP8266 is online.)*

### 3. Check ESP8266 Serial Monitor (`115200` baud)
Right after flashing over USB, open **Tools → Serial Monitor** at `115200` baud. You should see:
```text
[Boot] LG AC Remote v2.0.0
[WiFi] Connected, IP: 192.168.1.x
[WS] Connected to your-project.vercel.app/ws
[WS] Adopting baseline state v1 silently
```

### 4. Test WebSocket Connection Without the ESP8266 (Optional CLI Test)
You can simulate the ESP8266 from your laptop to confirm Vercel WebSockets work before flashing hardware:
```bash
npx wscat -c "wss://<YOUR_VERCEL_DOMAIN>/ws" -H "X-Device-Secret: <YOUR_DEVICE_SECRET_KEY>"
```
You should immediately receive a `{"type":"welcome","version":...,"state":{...}}` JSON message.

### 5. Watch Live Status & Test Google Home
1. Open `https://<YOUR_VERCEL_DOMAIN>/` in your browser and sign in with `ADMIN_EMAIL` / `ADMIN_PASSWORD`.
2. Confirm top-right shows **Live WS**, **ESP8266 Device** shows **Connected (1)**, and **State Sync** shows **v# (ACKed)**.
3. Say **"Hey Google, turn on the AC"** and **"Hey Google, set AC to 23 degrees"** — watch the status page update instantaneously via WebSockets and the AC beep once per command.
