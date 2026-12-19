# ESP8266 LG AC Remote Firmware (`firmware/`)

This directory contains the ESP8266 (NodeMCU) Arduino firmware for controlling the LG Air Conditioner via real-time WebSockets (`wss://`) connected to the Vercel backend, with **ArduinoOTA** enabled for wireless updates.

## Layout

- `LG_ACRemote/LG_ACRemote.ino` — Main sketch: WiFi auto-reconnect, ArduinoOTA, `wss://` WebSocket client, and minimal-diff state sync.
- `LG_ACRemote/ac_injector.h` — **Original LG AC signal encoding & pin `D5` injection logic** (timings, bitmasks, and recursive bit-banging preserved verbatim).
- `LG_ACRemote/state_store.h` — CRC-checked EEPROM persistence so ESP8266 reboots or 5-minute serverless WebSocket rotations never reset temperature or trigger duplicate AC beeps.
- `LG_ACRemote/config.example.h` — Template configuration file (copy to `config.h`, which is gitignored).
- `ESP12S_SETUP.md` — **Bare ESP-12S hardware guide** (16-pin diagram, 3.3V LDO & decoupling circuit for inside the AC, `GPIO14` injection wiring, and first-time USB-to-TTL UART flashing).
- `tools/rawCapArray/rawCapArray.ino` — Signal capture utility sketch.

## Required Setup in Arduino IDE

1. **ESP8266 Board Package**: Install `esp8266` (v3.1+) via Arduino Boards Manager and select **NodeMCU 1.0 (ESP-12E Module)**.
2. **Libraries** (install via Arduino Library Manager):
   - **WebSockets** by Markus Sattler (`links2004`) `>= 2.4.0`
   - **ArduinoJson** by Benoit Blanchon `>= 7.0.0`
3. **Configuration**:
   ```bash
   cp firmware/LG_ACRemote/config.example.h firmware/LG_ACRemote/config.h
   ```
   Edit `firmware/LG_ACRemote/config.h` with:
   - `WIFI_SSID` / `WIFI_PASSWORD`
   - `WS_HOST` (your Vercel domain without `https://`, e.g. `"acremote.vercel.app"`)
   - `DEVICE_SECRET_KEY` (matching `DEVICE_SECRET_KEY` or `TASK_SECRET_KEY` in Vercel Environment Variables)
4. **Flash**:
   - First flash via USB (or over-the-air to `lg-ac-remote.local` if ArduinoOTA is already running on the board).
