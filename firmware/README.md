# ESP8266 LG AC Remote Firmware (`firmware/`)

This directory contains the ESP8266 (**NodeMCU 1.0** & bare **Ai-Thinker ESP-12S**) firmware for controlling the LG Air Conditioner via persistent **MQTTS (port 8883)** connected to **EMQX Cloud Serverless**, with **ArduinoOTA** enabled for wireless CLI updates.

## Layout

- `Makefile` — Minimal `arduino-cli` build, USB serial flash, wireless ArduinoOTA (`espota.py`), and serial monitor targets for both NodeMCU and ESP-12S.
- `LG_ACRemote/LG_ACRemote.ino` — Main sketch: WiFi auto-reconnect, ArduinoOTA, `PubSubClient` MQTTS client, strict monotonic version gate, Local LAN Web UI, and minimal-diff state sync.
- `LG_ACRemote/ac_injector.h` — **Original LG AC signal encoding & GPIO 14 (`D5`) injection logic** (timings, bitmasks, and recursive bit-banging preserved verbatim — requires 80 MHz CPU).
- `LG_ACRemote/state_store.h` — CRC-checked EEPROM persistence so ESP8266 reboots or offline changes never reset temperature or trigger duplicate AC beeps.
- `LG_ACRemote/cloud_probe.h` — Zero-heap non-blocking lwIP DNS + TCP probe so WAN outages never freeze the Local LAN UI or OTA.
- `LG_ACRemote/config.example.h` — Template configuration file (copy to `config.h`, which is gitignored).
- `ESP12S_SETUP.md` — **Bare ESP-12S hardware guide** (16-pin diagram, 3.3V LDO & decoupling circuit for inside the AC, `GPIO14` injection wiring, and first-time USB-to-TTL UART flashing).
- `tools/rawCapArray/rawCapArray.ino` — Signal capture utility sketch.

## Minimal CLI Setup (`arduino-cli`)

If setting up on a new machine:
```bash
brew install arduino-cli
arduino-cli config add board_manager.additional_urls https://arduino.esp8266.com/stable/package_esp8266com_index.json
arduino-cli core update-index
arduino-cli core install esp8266:esp8266
arduino-cli lib install PubSubClient ArduinoJson
```

## Configure, Compile & Flash

1. **Create `config.h`**:
   ```bash
   cp firmware/LG_ACRemote/config.example.h firmware/LG_ACRemote/config.h
   ```
   Fill in `WIFI_SSID`, `WIFI_PASSWORD`, `MQTT_HOST`, `MQTT_PORT` (`8883`), `MQTT_USERNAME`, `MQTT_PASSWORD`, `MQTT_TOPIC_PREFIX`, and `DEVICE_ID`.
   *(By default, BearSSL uses encrypted TLS with `setInsecure()` and shrunk `4096/1024` buffers for minimal RAM usage and fast boot. Optionally define `MQTT_ROOT_CA_PEM` in `config.h` to enable strict X.509 CA verification with non-blocking NTP sync.)*

2. **Compile & Flash (USB or Wireless OTA)**:
   ```bash
   # List connected USB serial ports and discovered mDNS OTA devices
   make -C firmware ports

   # Compile only (verify build without hardware connected)
   make -C firmware compile-nodemcu
   make -C firmware compile-esp12s

   # Flash via USB (auto-detects /dev/cu.*usb* on macOS, or pass PORT=/dev/cu.usbserial-XXXX)
   make -C firmware flash-nodemcu
   make -C firmware flash-esp12s

   # Flash wirelessly via ArduinoOTA (default HOST=lg-ac-remote.local; supports IP + optional AUTH=password)
   make -C firmware ota-nodemcu HOST=lg-ac-remote.local
   make -C firmware ota-esp12s  HOST=lg-ac-remote.local

   # Open 115200 baud Serial Monitor
   make -C firmware monitor
   ```
