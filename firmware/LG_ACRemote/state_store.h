#ifndef STATE_STORE_H
#define STATE_STORE_H

#include <Arduino.h>
#include <EEPROM.h>

// Operating modes matching server protocol ('cool' | 'fan-only' | 'dry')
enum OperatingMode : uint8_t {
    OP_MODE_COOL = 0,
    OP_MODE_FAN_ONLY = 1,
    OP_MODE_DRY = 2
};

struct PersistedACState {
    uint32_t magic;
    uint32_t appliedVersion;
    uint8_t on;
    uint8_t mode;        // OperatingMode
    uint8_t tempCelsius; // 18..30
    uint8_t fanIndex;    // 0=HIGH, 1=MID, 2=LOW, 3=AUTO
    uint8_t swing;
    uint8_t highCool;
    uint8_t light;
    uint8_t localDirty;  // 1 if changed via local LAN UI while cloud WS was offline
    uint16_t crc;
};

static const uint32_t STATE_MAGIC = 0x4C474143UL; // 'LGAC'
static const size_t EEPROM_BYTES = 64;

inline uint16_t computeStateCrc(const PersistedACState& s) {
    const uint8_t* bytes = reinterpret_cast<const uint8_t*>(&s);
    const size_t len = offsetof(PersistedACState, crc);
    uint16_t crc = 0xFFFF;
    for (size_t i = 0; i < len; i++) {
        crc ^= bytes[i];
        for (uint8_t b = 0; b < 8; b++) {
            if (crc & 1) {
                crc = (crc >> 1) ^ 0xA001;
            } else {
                crc >>= 1;
            }
        }
    }
    return crc;
}

inline void initStateStore() {
    EEPROM.begin(EEPROM_BYTES);
}

inline bool loadPersistedState(PersistedACState& out) {
    PersistedACState candidate;
    EEPROM.get(0, candidate);
    if (candidate.magic != STATE_MAGIC) {
        return false;
    }
    if (candidate.crc != computeStateCrc(candidate)) {
        return false;
    }
    if (candidate.tempCelsius < 18 || candidate.tempCelsius > 30) {
        return false;
    }
    if (candidate.fanIndex > 3 || candidate.mode > 2) {
        return false;
    }
    out = candidate;
    return true;
}

inline void savePersistedState(PersistedACState state) {
    state.magic = STATE_MAGIC;
    state.localDirty = state.localDirty ? 1 : 0;
    state.crc = computeStateCrc(state);

    PersistedACState existing;
    EEPROM.get(0, existing);
    if (memcmp(&existing, &state, sizeof(PersistedACState)) == 0) {
        return; // Avoid unnecessary flash wear
    }

    EEPROM.put(0, state);
    EEPROM.commit();
}

#endif // STATE_STORE_H
