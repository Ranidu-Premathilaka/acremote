#ifndef ACREMOTE_CONFIG_H
#define ACREMOTE_CONFIG_H

// ============================================================================
// Copy this file to `config.h` in the same folder (`firmware/LG_ACRemote/config.h`)
// and fill in your credentials. `config.h` is gitignored so secrets stay local.
// ============================================================================

// WiFi Credentials
#define WIFI_SSID "YOUR_WIFI_SSID"
#define WIFI_PASSWORD "YOUR_WIFI_PASSWORD"

// Vercel WebSocket Server Configuration
// For production on Vercel: WS_USE_SSL 1, WS_PORT 443, WS_HOST "your-project.vercel.app"
// For local LAN testing:    WS_USE_SSL 0, WS_PORT 3000, WS_HOST "192.168.1.100"
#define WS_HOST "acremote.vercel.app"
#define WS_PORT 443
#define WS_PATH "/ws"
#define WS_USE_SSL 1

// Must match DEVICE_SECRET_KEY (or TASK_SECRET_KEY) in your Vercel Environment Variables
#define DEVICE_SECRET_KEY "your-device-secret-key-change-this"
#define DEVICE_ID "esp8266-lg-ac"

// Hardware AC Signal Injection GPIO
// Default is GPIO 14 (Pin 5 on bare ESP-12S, which is `D5` on NodeMCU).
// You can override it here (e.g. 4 for GPIO4 or 5 for GPIO5) without editing ac_injector.h:
#define INJECT_PIN 14

// ArduinoOTA Configuration
#define OTA_HOSTNAME "lg-ac-remote"
// Uncomment to require a password for OTA flashing:
// #define OTA_PASSWORD "change-this-ota-password"

#endif // ACREMOTE_CONFIG_H
