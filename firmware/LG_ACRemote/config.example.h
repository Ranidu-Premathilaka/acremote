#ifndef ACREMOTE_CONFIG_H
#define ACREMOTE_CONFIG_H

// ============================================================================
// Copy this file to `config.h` in the same folder (`firmware/LG_ACRemote/config.h`)
// and fill in your credentials. `config.h` is gitignored so secrets stay local.
// ============================================================================

// WiFi Credentials
#define WIFI_SSID "YOUR_WIFI_SSID"
#define WIFI_PASSWORD "YOUR_WIFI_PASSWORD"

// EMQX Cloud Serverless MQTT Configuration
// For EMQX Cloud Serverless: MQTT_USE_SSL 1, MQTT_PORT 8883
// For local Mosquitto test:  MQTT_USE_SSL 0, MQTT_PORT 1883, MQTT_HOST "192.168.1.100"
#define MQTT_HOST "your-deployment.emqxsl.com"
#define MQTT_PORT 8883
#define MQTT_USE_SSL 1
#define MQTT_USERNAME "esp8266-ac"
#define MQTT_PASSWORD "your-emqx-client-password"

// Topic namespace — must match MQTT_TOPIC_PREFIX & MQTT_DEVICE_ID on Vercel
#define MQTT_TOPIC_PREFIX "acremote"
#define DEVICE_ID "esp8266-lg-ac"

// Optional: Pin a Root CA certificate (PEM) to enable strict TLS CA verification
// + non-blocking NTP clock sync. When omitted, BearSSL uses encrypted TLS with
// setInsecure() (zero NTP boot delay, no CA-rotation outage risk).
/*
#define MQTT_ROOT_CA_PEM R"EOF(
-----BEGIN CERTIFICATE-----
... paste EMQX Cloud CA certificate here ...
-----END CERTIFICATE-----
)EOF"
*/

// Hardware AC Signal Injection GPIO
// Default is GPIO 14 (Pin 5 on bare ESP-12S, which is `D5` on NodeMCU).
// You can override it here (e.g. 4 for GPIO4 or 5 for GPIO5) without editing ac_injector.h:
#define INJECT_PIN 14

// ArduinoOTA Configuration
#define OTA_HOSTNAME "lg-ac-remote"
// Uncomment to require a password for OTA flashing:
// #define OTA_PASSWORD "change-this-ota-password"

#endif // ACREMOTE_CONFIG_H
