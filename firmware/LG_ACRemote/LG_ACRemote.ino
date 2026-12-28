/**
 * LG AC Remote Firmware v3.0 (ESP8266 / NodeMCU / ESP-12S)
 *
 * - Persistent MQTTS (port 8883) client to EMQX Cloud Serverless
 *   (decoupled from Vercel serverless functions — zero 5-minute rotations!)
 * - Untouched LG AC wire/IR injection engine (`ac_injector.h`, keep CPU @ 80 MHz)
 * - EEPROM state persistence (`state_store.h`) so power cycles never reset temperature
 * - Strict monotonic version gate (retained/QoS1 redeliveries never re-toggle light/high_cool)
 * - Local LAN Web UI (offline-safe via non-blocking CloudProbe) + ArduinoOTA
 *
 * Required Arduino Libraries:
 *   1. PubSubClient by Nick O'Leary >= 2.8.0
 *   2. ArduinoJson by Benoit Blanchon >= 7.0.0
 */

#include <ESP8266WiFi.h>
#include <ESP8266mDNS.h>
#include <ESP8266WebServer.h>
#include <WiFiUdp.h>
#include <ArduinoOTA.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>

#if __has_include("config.h")
  #include "config.h"
#else
  #error "Missing config.h! Copy firmware/LG_ACRemote/config.example.h to firmware/LG_ACRemote/config.h and set your WiFi & EMQX credentials."
#endif

#ifndef MQTT_USE_SSL
  #define MQTT_USE_SSL 1
#endif

#ifndef MQTT_TOPIC_PREFIX
  #define MQTT_TOPIC_PREFIX "acremote"
#endif

#if !defined(MQTT_HOST) || !defined(MQTT_PORT) || !defined(MQTT_USERNAME) || !defined(MQTT_PASSWORD)
  #error "Missing MQTT_HOST, MQTT_PORT, MQTT_USERNAME, or MQTT_PASSWORD in config.h! See firmware/LG_ACRemote/config.example.h."
#endif

#if MQTT_USE_SSL
  #include <WiFiClientSecureBearSSL.h>
  #ifdef MQTT_ROOT_CA_PEM
    #include <time.h>
  #endif
#endif

#include "ac_injector.h"
#include "state_store.h"
#include "local_ui.h"
#include "local_ui_icons.h"
#include "cloud_probe.h"

#define FIRMWARE_VERSION "3.0.0"
#define INTER_SIGNAL_GAP_MS 160
#define MQTT_PACKET_BUFFER_SIZE 1024
#define MQTT_KEEPALIVE_SECONDS 30
#define MQTT_SOCKET_TIMEOUT_SECONDS 4

static const unsigned long CLOUD_FAST_RECONNECT_MS = 2000UL;
static const unsigned long CLOUD_INITIAL_BACKOFF_MS = 3000UL;
static const unsigned long CLOUD_MAX_BACKOFF_MS = 30000UL;
static const unsigned long REPORT_RETRY_INTERVAL_MS = 10000UL;
static const unsigned long LOCAL_UI_DEFER_MS = 10000UL;
static const uint32_t CLOUD_DNS_TIMEOUT_MS = 2500UL;
static const uint32_t CLOUD_TCP_TIMEOUT_MS = 2000UL;
#if MQTT_USE_SSL && defined(MQTT_ROOT_CA_PEM)
static const time_t MIN_VALID_EPOCH = 1700000000; // Nov 2023
#endif

enum CloudConnState : uint8_t {
    CLOUD_IDLE = 0,
    CLOUD_PROBING,
    CLOUD_MQTT_CONNECT,
    CLOUD_MQTT_CONNECTED
};

#if MQTT_USE_SSL
  static BearSSL::WiFiClientSecure mqttNetClient;
  #ifdef MQTT_ROOT_CA_PEM
    static BearSSL::X509List mqttRootCaCert(MQTT_ROOT_CA_PEM);
    static bool ntpConfigured = false;
  #endif
#else
  static WiFiClient mqttNetClient;
#endif

static PubSubClient mqttClient(mqttNetClient);
static ESP8266WebServer localServer(80);
static CloudProbe cloudProbe;

static char topicDesired[128];
static char topicHello[128];
static char topicAck[128];
static char topicReport[128];

static PersistedACState localState;
static bool hasPersistedState = false;
static bool mqttConnected = false;
static bool networkServicesStarted = false;
static unsigned long lastWifiCheckMs = 0;

static CloudConnState cloudState = CLOUD_IDLE;
static unsigned long cloudWaitStartMs = 0;
static unsigned long cloudWaitDurationMs = 0;
static unsigned long cloudBackoffMs = CLOUD_INITIAL_BACKOFF_MS;
static unsigned long lastLocalUiActiveMs = 0;
static bool hasLocalUiActivity = false;

static bool pendingCloudReport = false;
static uint32_t pendingReportId = 0;
static unsigned long lastReportSentMs = 0;
static uint32_t lastAckedSentInSession = 0;

static void markLocalUiActivity() {
    hasLocalUiActivity = true;
    lastLocalUiActiveMs = millis();
}

static bool isLocalUiActive() {
    return hasLocalUiActivity && (millis() - lastLocalUiActiveMs) < LOCAL_UI_DEFER_MS;
}

static uint32_t nextReportId() {
    pendingReportId++;
    if (pendingReportId == 0) {
        pendingReportId = 1;
    }
    return pendingReportId;
}

static void scheduleCloudRetry(bool fastReconnect) {
    cloudState = CLOUD_IDLE;
    cloudWaitStartMs = millis();
    if (fastReconnect) {
        cloudBackoffMs = CLOUD_INITIAL_BACKOFF_MS;
        cloudWaitDurationMs = CLOUD_FAST_RECONNECT_MS;
    } else {
        cloudWaitDurationMs = cloudBackoffMs;
        cloudBackoffMs = (cloudBackoffMs < (CLOUD_MAX_BACKOFF_MS / 2UL))
            ? (cloudBackoffMs * 2UL)
            : CLOUD_MAX_BACKOFF_MS;
    }
}

// ----------------------------------------------------------------------------
// Protocol Mapping Helpers
// ----------------------------------------------------------------------------

static uint8_t parseOperatingMode(const char* modeStr) {
    if (!modeStr) return OP_MODE_COOL;
    if (strcmp(modeStr, "fan-only") == 0) return OP_MODE_FAN_ONLY;
    if (strcmp(modeStr, "dry") == 0) return OP_MODE_DRY;
    return OP_MODE_COOL;
}

static uint8_t parseFanSpeedIndex(const char* fanStr) {
    if (!fanStr) return HIGH_SPEED;
    if (strcmp(fanStr, "high_key") == 0 || strcmp(fanStr, "high") == 0) return HIGH_SPEED;
    if (strcmp(fanStr, "medium_key") == 0 || strcmp(fanStr, "medium") == 0) return MID_SPEED;
    if (strcmp(fanStr, "low_key") == 0 || strcmp(fanStr, "low") == 0) return LOW_SPEED;
    if (strcmp(fanStr, "auto_key") == 0 || strcmp(fanStr, "auto") == 0) return AUTO_SPEED;
    return HIGH_SPEED;
}

static const char* modeToString(uint8_t mode) {
    if (mode == OP_MODE_FAN_ONLY) return "fan-only";
    if (mode == OP_MODE_DRY) return "dry";
    return "cool";
}

static const char* fanIndexToString(uint8_t fanIndex) {
    switch (fanIndex) {
        case MID_SPEED: return "medium_key";
        case LOW_SPEED: return "low_key";
        case AUTO_SPEED: return "auto_key";
        default: return "high_key";
    }
}

static void populateStateJson(JsonObject stateObj, const PersistedACState& st) {
    stateObj["on"] = (st.on != 0);
    stateObj["mode"] = modeToString(st.mode);
    stateObj["temperature"] = st.tempCelsius;
    stateObj["fanSpeed"] = fanIndexToString(st.fanIndex);
    JsonObject toggles = stateObj["toggles"].to<JsonObject>();
    toggles["swing"] = (st.swing != 0);
    toggles["high_cool"] = (st.highCool != 0);
    toggles["light"] = (st.light != 0);
}

static void syncInjectorGlobalsFromState(const PersistedACState& st) {
    int tempOffset = (int)st.tempCelsius - 18;
    setDefaultTemp(tempOffset);
    setDefaultFan((int)st.fanIndex);
}

// ----------------------------------------------------------------------------
// Smart Minimal-Diff Hardware Execution
// ----------------------------------------------------------------------------

static void injectOperatingStateFrame(const PersistedACState& target) {
    syncInjectorGlobalsFromState(target);
    if (target.mode == OP_MODE_FAN_ONLY) {
        remote(FANONLY, target.fanIndex);
    } else if (target.mode == OP_MODE_DRY) {
        remote(MONSOON, target.fanIndex);
    } else {
        // Cool mode encodes both temperature and fan speed in a single frame
        remote(TEMP, (int)target.tempCelsius - 18);
    }
}

static void applyHardwareTransition(
    const PersistedACState& prev,
    const PersistedACState& next,
    bool forceLightToggle,
    bool forceHighCoolPulse
) {
    syncInjectorGlobalsFromState(next);

    // Case 1: Turning AC OFF
    if (!next.on) {
        if (prev.on || !hasPersistedState) {
            Serial.println(F("[AC] Injecting POWER OFF"));
            remote(POWER, 0);
        }
        if ((next.light != prev.light) || forceLightToggle) {
            delay(INTER_SIGNAL_GAP_MS);
            Serial.println(F("[AC] Injecting DISPLAYLIGHT toggle"));
            remote(DISPLAYLIGHT, 1);
        }
        return;
    }

    // Case 2: Turning AC ON from OFF
    if (!prev.on || !hasPersistedState) {
        Serial.printf("[AC] Injecting POWER ON (temp=%uC, fan=%u)\n", next.tempCelsius, next.fanIndex);
        remote(POWER, 1);

        // POWER ON starts in Cool mode at currentTemp & currentFanSpeed;
        // switch mode only if target mode is Fan-Only or Dry/Monsoon.
        if (next.mode == OP_MODE_FAN_ONLY) {
            delay(INTER_SIGNAL_GAP_MS);
            remote(FANONLY, next.fanIndex);
        } else if (next.mode == OP_MODE_DRY) {
            delay(INTER_SIGNAL_GAP_MS);
            remote(MONSOON, next.fanIndex);
        }

        if (next.swing != prev.swing || next.swing) {
            delay(INTER_SIGNAL_GAP_MS);
            remote(SWING, next.swing ? 1 : 0);
        }

        if (next.highCool || forceHighCoolPulse) {
            delay(INTER_SIGNAL_GAP_MS);
            remote(HIGHCOOL, 1);
        }

        if ((next.light != prev.light) || forceLightToggle) {
            delay(INTER_SIGNAL_GAP_MS);
            remote(DISPLAYLIGHT, 1);
        }
        return;
    }

    // Case 3: AC is already ON — inject only what changed
    bool modeChanged = (next.mode != prev.mode);
    bool tempChanged = (next.tempCelsius != prev.tempCelsius);
    bool fanChanged = (next.fanIndex != prev.fanIndex);
    bool exitingHighCool = (prev.highCool && !next.highCool);
    bool sentOperatingFrame = false;

    if (modeChanged || fanChanged || (next.mode == OP_MODE_COOL && tempChanged) || exitingHighCool) {
        Serial.printf(
            "[AC] Injecting operating update (mode=%u, temp=%uC, fan=%u)\n",
            next.mode,
            next.tempCelsius,
            next.fanIndex
        );
        injectOperatingStateFrame(next);
        sentOperatingFrame = true;
    }

    if (next.swing != prev.swing) {
        if (sentOperatingFrame) delay(INTER_SIGNAL_GAP_MS);
        Serial.printf("[AC] Injecting SWING=%u\n", next.swing);
        remote(SWING, next.swing ? 1 : 0);
        sentOperatingFrame = true;
    }

    if ((!prev.highCool && next.highCool) || forceHighCoolPulse) {
        if (sentOperatingFrame) delay(INTER_SIGNAL_GAP_MS);
        Serial.println(F("[AC] Injecting HIGHCOOL"));
        remote(HIGHCOOL, 1);
        sentOperatingFrame = true;
    }

    if ((next.light != prev.light) || forceLightToggle) {
        if (sentOperatingFrame) delay(INTER_SIGNAL_GAP_MS);
        Serial.println(F("[AC] Injecting DISPLAYLIGHT toggle"));
        remote(DISPLAYLIGHT, 1);
    }
}

// ----------------------------------------------------------------------------
// MQTT Protocol Handling
// ----------------------------------------------------------------------------

static bool publishJson(const char* topic, const JsonDocument& doc) {
    if (!mqttClient.connected()) return false;
    char out[MQTT_PACKET_BUFFER_SIZE];
    size_t len = serializeJson(doc, out, sizeof(out));
    if (len == 0 || len >= sizeof(out)) {
        Serial.println(F("[MQTT] Outgoing JSON exceeded buffer size"));
        return false;
    }
    return mqttClient.publish(topic, out, false);
}

static void sendAck(uint32_t version) {
    JsonDocument doc;
    doc["version"] = version;
    doc["rssi"] = WiFi.RSSI();
    if (publishJson(topicAck, doc)) {
        lastAckedSentInSession = version;
    }
}

static void sendHello() {
    JsonDocument doc;
    doc["deviceId"] = DEVICE_ID;
    doc["firmwareVersion"] = FIRMWARE_VERSION;
    doc["appliedVersion"] = localState.appliedVersion;
    doc["rssi"] = WiFi.RSSI();
    publishJson(topicHello, doc);
}

static void sendReportState() {
    if (!mqttConnected || !mqttClient.connected()) return;
    if (pendingReportId == 0) {
        nextReportId();
    }
    JsonDocument doc;
    doc["reportId"] = pendingReportId;
    doc["rssi"] = WiFi.RSSI();
    JsonObject stateObj = doc["state"].to<JsonObject>();
    populateStateJson(stateObj, localState);
    if (publishJson(topicReport, doc)) {
        lastReportSentMs = millis();
        Serial.printf("[MQTT] Reported local AC state (reportId=%u)\n", pendingReportId);
    }
}

static void onMqttMessage(char* topic, uint8_t* payload, unsigned int length) {
    if (strcmp(topic, topicDesired) != 0) {
        return;
    }

    JsonDocument doc;
    DeserializationError err = deserializeJson(doc, payload, length);
    if (err) {
        Serial.printf("[MQTT] JSON parse error: %s\n", err.c_str());
        return;
    }

    uint32_t incomingVersion = doc["version"] | 0;
    uint32_t acceptedReportId = doc["acceptedReportId"] | 0;
    JsonObject stateObj = doc["state"];
    if (incomingVersion == 0 || stateObj.isNull()) {
        return;
    }

    // 1. If the user changed the AC locally while internet was offline (or awaiting confirmation),
    //    only accept the echo matching our latest pendingReportId — never let stale retained state
    //    overwrite localState or beep the AC twice.
    if (hasPersistedState && localState.localDirty) {
        if (acceptedReportId != 0 && acceptedReportId == pendingReportId) {
            localState.appliedVersion = incomingVersion;
            localState.localDirty = 0;
            lastAckedSentInSession = incomingVersion;
            savePersistedState(localState);
            Serial.printf("[MQTT] Cloud accepted local report #%u as v%u\n", acceptedReportId, incomingVersion);
        } else {
            Serial.println(F("[MQTT] Local changes pending cloud sync — ignoring stale desired state"));
            pendingCloudReport = true;
        }
        return;
    }

    PersistedACState target = localState;
    target.appliedVersion = incomingVersion;
    target.on = (stateObj["on"] | false) ? 1 : 0;
    target.mode = parseOperatingMode(stateObj["mode"] | "cool");

    int tempC = stateObj["temperature"] | 24;
    if (tempC < 18) tempC = 18;
    if (tempC > 30) tempC = 30;
    target.tempCelsius = (uint8_t)tempC;

    target.fanIndex = parseFanSpeedIndex(stateObj["fanSpeed"] | "high_key");

    JsonObject toggles = stateObj["toggles"];
    if (!toggles.isNull()) {
        target.swing = (toggles["swing"] | false) ? 1 : 0;
        target.highCool = (toggles["high_cool"] | false) ? 1 : 0;
        target.light = (toggles["light"] | true) ? 1 : 0;
    }

    // 2. On first boot with blank EEPROM, adopt the broker's retained desired state silently
    //    so initial boot never triggers unexpected AC beeps.
    if (!hasPersistedState) {
        Serial.printf("[MQTT] Adopting retained baseline state v%u silently\n", incomingVersion);
        localState = target;
        localState.localDirty = 0;
        hasPersistedState = true;
        syncInjectorGlobalsFromState(localState);
        savePersistedState(localState);
        sendAck(incomingVersion);
        return;
    }

    // 3. Strict monotonic version gate — MUST run before inspecting `actions` so retained
    //    redeliveries or QoS 1 duplicates NEVER re-toggle momentary light / high_cool pulses!
    if (incomingVersion <= localState.appliedVersion) {
        if (
            incomingVersion == localState.appliedVersion &&
            lastAckedSentInSession != localState.appliedVersion
        ) {
            sendAck(localState.appliedVersion);
        }
        return;
    }

    // 4. Inspect explicit momentary toggle actions only for strictly newer versions
    bool forceLight = false;
    bool forceHighCool = false;
    JsonArray actions = doc["actions"];
    if (!actions.isNull()) {
        for (JsonObject act : actions) {
            const char* actType = act["type"] | "";
            if (strcmp(actType, "toggle") == 0) {
                const char* name = act["name"] | "";
                if (strcmp(name, "light") == 0 && target.light == localState.light) {
                    forceLight = true;
                }
                if (strcmp(name, "high_cool") == 0 && (act["value"] | false) && target.highCool == localState.highCool) {
                    forceHighCool = true;
                }
            }
        }
    }

    Serial.printf("[MQTT] Applying state v%u (prev v%u)\n", incomingVersion, localState.appliedVersion);
    applyHardwareTransition(localState, target, forceLight, forceHighCool);

    localState = target;
    localState.localDirty = 0;
    hasPersistedState = true;
    savePersistedState(localState);
    sendAck(incomingVersion);
}

// ----------------------------------------------------------------------------
// Local LAN Web Remote (works with zero internet access)
// ----------------------------------------------------------------------------

static void sendLocalStateResponse(int statusCode = 200) {
    JsonDocument doc;
    doc["ok"] = true;
    doc["appliedVersion"] = localState.appliedVersion;
    doc["localDirty"] = (localState.localDirty != 0);
    doc["cloudConnected"] = mqttConnected;
    doc["wsConnected"] = mqttConnected; // Back-compat for cached local UI Service Worker
    doc["rssi"] = WiFi.RSSI();
    doc["ip"] = WiFi.localIP().toString();
    doc["firmwareVersion"] = FIRMWARE_VERSION;
    JsonObject stateObj = doc["state"].to<JsonObject>();
    populateStateJson(stateObj, localState);

    String out;
    serializeJson(doc, out);
    localServer.sendHeader(F("Cache-Control"), F("no-store"));
    localServer.send(statusCode, F("application/json"), out);
}

static void handleLocalStatePost() {
    if (!localServer.hasArg("plain")) {
        localServer.send(400, F("application/json"), F("{\"error\":\"Missing JSON body\"}"));
        return;
    }

    JsonDocument doc;
    DeserializationError err = deserializeJson(doc, localServer.arg("plain"));
    if (err) {
        localServer.send(400, F("application/json"), F("{\"error\":\"Invalid JSON\"}"));
        return;
    }

    PersistedACState target = localState;
    if (doc["on"].is<bool>()) {
        target.on = doc["on"].as<bool>() ? 1 : 0;
    }
    if (doc["mode"].is<const char*>()) {
        target.mode = parseOperatingMode(doc["mode"].as<const char*>());
    }
    if (doc["temperature"].is<int>()) {
        int tempC = doc["temperature"].as<int>();
        if (tempC < 18) tempC = 18;
        if (tempC > 30) tempC = 30;
        target.tempCelsius = (uint8_t)tempC;
    }
    if (doc["fanSpeed"].is<const char*>()) {
        target.fanIndex = parseFanSpeedIndex(doc["fanSpeed"].as<const char*>());
    }

    JsonObject toggles = doc["toggles"];
    if (!toggles.isNull()) {
        if (toggles["swing"].is<bool>()) {
            target.swing = toggles["swing"].as<bool>() ? 1 : 0;
        }
        if (toggles["high_cool"].is<bool>()) {
            target.highCool = toggles["high_cool"].as<bool>() ? 1 : 0;
        }
        if (toggles["light"].is<bool>()) {
            target.light = toggles["light"].as<bool>() ? 1 : 0;
        }
    }

    markLocalUiActivity();
    bool forceLight = doc["forceLight"] | false;
    bool forceHighCool = doc["forceHighCool"] | false;

    Serial.println(F("[LocalUI] Applying LAN command directly to AC"));
    applyHardwareTransition(localState, target, forceLight, forceHighCool);

    nextReportId();
    localState = target;
    localState.localDirty = 1;
    hasPersistedState = true;
    savePersistedState(localState);

    lastReportSentMs = 0;
    if (mqttConnected) {
        pendingCloudReport = true;
    }

    sendLocalStateResponse(200);
}

static void setupLocalWebServer() {
    localServer.on("/", HTTP_GET, []() {
        markLocalUiActivity();
        localServer.send_P(200, PSTR("text/html; charset=utf-8"), LOCAL_UI_HTML);
    });
    localServer.on("/manifest.webmanifest", HTTP_GET, []() {
        localServer.sendHeader(F("Cache-Control"), F("no-cache"));
        localServer.send_P(200, PSTR("application/manifest+json"), LOCAL_UI_MANIFEST);
    });
    localServer.on("/sw.js", HTTP_GET, []() {
        localServer.sendHeader(F("Cache-Control"), F("no-cache"));
        localServer.sendHeader(F("Service-Worker-Allowed"), F("/"));
        localServer.send_P(200, PSTR("application/javascript; charset=utf-8"), LOCAL_UI_SW_JS);
    });
    localServer.on("/icon-192.png", HTTP_GET, []() {
        localServer.sendHeader(F("Cache-Control"), F("public, max-age=86400"));
        localServer.send_P(200, PSTR("image/png"), reinterpret_cast<const char*>(ICON_192_PNG), ICON_192_PNG_LEN);
    });
    localServer.on("/icon-512.png", HTTP_GET, []() {
        localServer.sendHeader(F("Cache-Control"), F("public, max-age=86400"));
        localServer.send_P(200, PSTR("image/png"), reinterpret_cast<const char*>(ICON_512_PNG), ICON_512_PNG_LEN);
    });
    localServer.on("/api/state", HTTP_GET, []() {
        sendLocalStateResponse(200);
    });
    localServer.on("/api/state", HTTP_POST, handleLocalStatePost);
    localServer.onNotFound([]() {
        localServer.sendHeader(F("Location"), F("/"), true);
        localServer.send(302, F("text/plain"), F(""));
    });
    localServer.begin();
    localServer.getServer().setNoDelay(true);
    MDNS.addService("http", "tcp", 80);
    Serial.printf("[LocalUI] Ready at http://%s/ and http://%s.local/\n",
        WiFi.localIP().toString().c_str(),
        OTA_HOSTNAME
    );
}

// ----------------------------------------------------------------------------
// Setup & Non-Blocking Loop
// ----------------------------------------------------------------------------

static void setupOTA() {
    ArduinoOTA.setHostname(OTA_HOSTNAME);
#ifdef OTA_PASSWORD
    ArduinoOTA.setPassword(OTA_PASSWORD);
#endif

    ArduinoOTA.onStart([]() {
        Serial.println(F("[OTA] Update starting..."));
    });
    ArduinoOTA.onEnd([]() {
        Serial.println(F("\n[OTA] Update complete"));
    });
    ArduinoOTA.onProgress([](unsigned int progress, unsigned int total) {
        if (total > 0) {
            Serial.printf("[OTA] Progress: %u%%\r", (progress * 100U) / total);
        }
    });
    ArduinoOTA.onError([](ota_error_t error) {
        Serial.printf("[OTA] Error[%u]\n", error);
    });
    ArduinoOTA.begin();
}

static void setupMqtt() {
    snprintf(topicDesired, sizeof(topicDesired), "%s/%s/down/desired", MQTT_TOPIC_PREFIX, DEVICE_ID);
    snprintf(topicHello, sizeof(topicHello), "%s/%s/up/hello", MQTT_TOPIC_PREFIX, DEVICE_ID);
    snprintf(topicAck, sizeof(topicAck), "%s/%s/up/ack", MQTT_TOPIC_PREFIX, DEVICE_ID);
    snprintf(topicReport, sizeof(topicReport), "%s/%s/up/report_state", MQTT_TOPIC_PREFIX, DEVICE_ID);

#if MQTT_USE_SSL
    // Shrink BearSSL buffers so MQTTS coexists cleanly with Local UI & OTA at 80 MHz
    mqttNetClient.setBufferSizes(4096, 1024);
  #ifdef MQTT_ROOT_CA_PEM
    if (!ntpConfigured) {
        configTime(0, 0, "pool.ntp.org", "time.nist.gov");
        ntpConfigured = true;
    }
    mqttNetClient.setTrustAnchors(&mqttRootCaCert);
  #else
    mqttNetClient.setInsecure();
  #endif
#endif

    mqttClient.setServer(MQTT_HOST, MQTT_PORT);
    mqttClient.setCallback(onMqttMessage);
    mqttClient.setBufferSize(MQTT_PACKET_BUFFER_SIZE);
    mqttClient.setKeepAlive(MQTT_KEEPALIVE_SECONDS);
    mqttClient.setSocketTimeout(MQTT_SOCKET_TIMEOUT_SECONDS);

    cloudState = CLOUD_IDLE;
    cloudWaitStartMs = millis();
    cloudWaitDurationMs = 0;
    cloudBackoffMs = CLOUD_INITIAL_BACKOFF_MS;
    lastAckedSentInSession = 0;
}

static void handleCloudConnection() {
    switch (cloudState) {
        case CLOUD_MQTT_CONNECTED:
            if (!mqttClient.connected()) {
                mqttConnected = false;
                lastAckedSentInSession = 0;
                Serial.printf("[MQTT] Disconnected (state=%d) — will reconnect\n", mqttClient.state());
                scheduleCloudRetry(true);
                return;
            }
            if (pendingCloudReport) {
                pendingCloudReport = false;
                sendReportState();
            } else if (
                hasPersistedState &&
                localState.localDirty &&
                (lastReportSentMs == 0 || (millis() - lastReportSentMs) >= REPORT_RETRY_INTERVAL_MS)
            ) {
                sendReportState();
            }
            mqttClient.loop();
            break;

        case CLOUD_IDLE:
            if ((millis() - cloudWaitStartMs) < cloudWaitDurationMs) {
                return;
            }
#if MQTT_USE_SSL && defined(MQTT_ROOT_CA_PEM)
            // Non-blocking wait for valid NTP clock before strict X.509 verification
            if (time(nullptr) < MIN_VALID_EPOCH) {
                cloudWaitStartMs = millis();
                cloudWaitDurationMs = 1000UL;
                return;
            }
#endif
            if (!cloudProbe.start(MQTT_HOST, MQTT_PORT, CLOUD_DNS_TIMEOUT_MS, CLOUD_TCP_TIMEOUT_MS)) {
                Serial.printf("[Cloud] Probe start failed — retrying in %lus\n", cloudBackoffMs / 1000UL);
                scheduleCloudRetry(false);
                return;
            }
            cloudState = CLOUD_PROBING;
            break;

        case CLOUD_PROBING: {
            CloudProbe::Status st = cloudProbe.poll();
            if (st == CloudProbe::PROBE_PENDING) {
                return;
            }
            if (st == CloudProbe::PROBE_FAILED) {
                Serial.printf("[Cloud] MQTT broker unreachable — backing off %lus\n", cloudBackoffMs / 1000UL);
                scheduleCloudRetry(false);
                return;
            }
            if (st == CloudProbe::PROBE_REACHABLE) {
                if (isLocalUiActive()) {
                    cloudState = CLOUD_IDLE;
                    cloudWaitStartMs = millis();
                    cloudWaitDurationMs = 1000UL;
                    return;
                }
                cloudState = CLOUD_MQTT_CONNECT;
            }
            break;
        }

        case CLOUD_MQTT_CONNECT: {
            if (isLocalUiActive()) {
                cloudState = CLOUD_IDLE;
                cloudWaitStartMs = millis();
                cloudWaitDurationMs = 1000UL;
                return;
            }
            Serial.printf("[MQTT] Connecting to %s:%d...\n", MQTT_HOST, MQTT_PORT);
            if (mqttClient.connect(DEVICE_ID, MQTT_USERNAME, MQTT_PASSWORD)) {
                mqttConnected = true;
                cloudState = CLOUD_MQTT_CONNECTED;
                cloudBackoffMs = CLOUD_INITIAL_BACKOFF_MS;
                pendingCloudReport = false;
                lastAckedSentInSession = 0;
                Serial.printf("[MQTT] Connected as %s\n", DEVICE_ID);
                mqttClient.subscribe(topicDesired, 1);
                sendHello();
                if (hasPersistedState && localState.localDirty) {
                    sendReportState();
                }
            } else {
                mqttConnected = false;
                Serial.printf("[MQTT] Connect failed (state=%d) — backing off %lus\n",
                    mqttClient.state(),
                    cloudBackoffMs / 1000UL
                );
                scheduleCloudRetry(false);
            }
            break;
        }
    }
}

void setup() {
    Serial.begin(115200);
    Serial.println(F("\n[Boot] LG AC Remote v" FIRMWARE_VERSION));

    // 1. Initialize AC injection pin & microsecond timing table (requires 80 MHz CPU)
    initACInjector();

    // 2. Restore persisted AC state from EEPROM so reboots never reset temperature
    initStateStore();
    if (loadPersistedState(localState)) {
        hasPersistedState = true;
        syncInjectorGlobalsFromState(localState);
        Serial.printf(
            "[EEPROM] Restored v%u (on=%u, mode=%u, temp=%uC, fan=%u)\n",
            localState.appliedVersion,
            localState.on,
            localState.mode,
            localState.tempCelsius,
            localState.fanIndex
        );
    } else {
        memset(&localState, 0, sizeof(localState));
        localState.tempCelsius = 24;
        localState.fanIndex = HIGH_SPEED;
        localState.light = 1;
        syncInjectorGlobalsFromState(localState);
        Serial.println(F("[EEPROM] No saved state yet; awaiting retained MQTT state"));
    }

    // 3. Connect to WiFi
    WiFi.persistent(false);
    WiFi.mode(WIFI_STA);
    WiFi.setAutoReconnect(true);
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

    Serial.printf("[WiFi] Connecting to %s", WIFI_SSID);
    unsigned long wifiStart = millis();
    while (WiFi.status() != WL_CONNECTED && (millis() - wifiStart) < 20000UL) {
        delay(250);
        Serial.print('.');
    }
    Serial.println();

    if (WiFi.status() == WL_CONNECTED) {
        Serial.print(F("[WiFi] Connected, IP: "));
        Serial.println(WiFi.localIP());
        setupOTA();
        setupLocalWebServer();
        setupMqtt();
        networkServicesStarted = true;
    } else {
        Serial.println(F("[WiFi] Router still booting; will start OTA, Local UI & MQTT once WiFi connects"));
    }
}

void loop() {
    if (WiFi.status() == WL_CONNECTED) {
        if (!networkServicesStarted) {
            Serial.print(F("[WiFi] Connected, IP: "));
            Serial.println(WiFi.localIP());
            setupOTA();
            setupLocalWebServer();
            setupMqtt();
            networkServicesStarted = true;
        }
        ArduinoOTA.handle();
        localServer.handleClient();
        handleCloudConnection();
        return;
    }

    cloudProbe.reset();
    if (mqttConnected || cloudState != CLOUD_IDLE) {
        mqttConnected = false;
        cloudState = CLOUD_IDLE;
        mqttClient.disconnect();
        cloudWaitStartMs = millis();
        cloudWaitDurationMs = 0;
        cloudBackoffMs = CLOUD_INITIAL_BACKOFF_MS;
        pendingCloudReport = false;
        lastAckedSentInSession = 0;
    }

    // Non-blocking WiFi recovery every 15 seconds (e.g. after power outage while router boots)
    unsigned long now = millis();
    if (now - lastWifiCheckMs >= 15000UL) {
        lastWifiCheckMs = now;
        Serial.println(F("[WiFi] Disconnected — retrying WiFi.begin()..."));
        WiFi.disconnect();
        WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
    }
}
