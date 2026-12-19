#ifndef AC_INJECTOR_H
#define AC_INJECTOR_H

#include <Arduino.h>

// ============================================================================
// LG AC Remote Signal Encoding & Pin Injection (Preserved Original Logic)
// ============================================================================

#define TIMING_OFFSET 1.575

#define KEYCODE_START 4
#define KEYCODE_END 31
#define DELAY_AFTER_INJECT 4

#define DEFAULT_TEMP  8 // 26°C (26 - 18)
#define DEFAULT_FAN_SPEED  0 // HIGH

// GPIO 14 is physical Pin 5 on bare ESP-12S/12E/12F AND silk-screen pin `D5` on NodeMCU.
// Using raw GPIO 14 ensures compilation succeeds on both "Generic ESP8266 Module" (ESP-12S)
// and "NodeMCU 1.0" (where the `D5` macro resolves to 14).
#ifndef INJECT_PIN
  #ifdef D5
    #define INJECT_PIN D5
  #else
    #define INJECT_PIN 14
  #endif
#endif

#define STARTBIT_ARRAY {2,3,0}
#define STARTBIT_LENGTH 3

#define TEMP_OFFSET 3
#define TEMPBIT_START 12

#define HIGH_SPEED_BITS 0b00000000000000000000010000000000
#define MID_SPEED_BITS  0b00000000000000000000001000000000
#define LOW_SPEED_BITS  0b00000000000000000000000000000000
#define AUTO_SPEED_BITS 0b00000000000000000000010100000000

#define HIGH_OFFSET 15
#define MID_OFFSET  13
#define LOW_OFFSET  11
#define AUTO_OFFSET 0

#define HIGH_SPEED 0
#define MID_SPEED  1
#define LOW_SPEED  2
#define AUTO_SPEED 3

#define POWEROFF_CODE       0b10001000110000000000010100010000 // OFF

#define TEMP_CHANGE         0b10001000000010000000000000000000
#define POWERON_INVERT_BIT  0b00000000000010000000000010000000

#define HIGHCOOL_CODE       0b10001000000100000000110111100000
#define LIGHT_CODE          0b10001000110000000000101001100000

#define SWING_CODE          0b10001000000100110001010000000000 // swing without toggle
#define SWING_ON            0b01001
#define SWING_OFF           0b11010

#define ENRG_SAVING_CODE    0b10001000000100000000010000000000 // energy saving without toggles
#define ENRG_ON             0b00101
#define ENRG_OFF            0b10110

#define AC_CLEAN_CODE       0b10001000110000000000100000000000 // AC clean without toggles
#define CLEAN_ON            0b0110111
#define CLEAN_OFF           0b1001000

#define FANONLY_BIT     0b10001000000010100011000000000000
#define HIGH_FANONLY    0b0001
#define MID_FANONLY     0b1111
#define LOW_FANONLY     0b1101
#define AUTO_FANONLY    0b0010

#define AI_CODE         0b10001000000010110000010100000000
// AI offset matches with normal 0-x notation

#define MONSOON_CODE    0b10001000000010010011000000000000
#define HIGH_MONSOON    0b0000
#define MID_MONSOON     0b1110
#define LOW_MONSOON     0b1101
#define AUTO_MONSOON    0b0001

typedef unsigned int uint;

enum ACModes {
    FANONLY,
    ENERGY_SAVING,
    MONSOON,
    POWER,
    TEMP,
    FANSPEED,
    AIMODE,
    HIGHCOOL,
    SWING,
    ACLEAN,
    DISPLAYLIGHT
};

static int currentTemp = DEFAULT_TEMP;
static int currentFanSpeed = DEFAULT_FAN_SPEED;

static const int steps = 4;
static int timingValues[steps] = {320, 1000, 2000, 6000};

// Forward declarations
inline void setDefaultTemp(int value);
inline void setDefaultFan(int value);
inline uint handleFanOnly(int value);
inline uint handleMonsoon(int value);
inline uint handleAI(int value);
inline uint handleFanSpeed(int value);
inline uint handleTempChange(int value);
inline uint handleHighCool();
inline uint handleLight();
inline uint handleToggle(uint StartingBits, uint onBits, uint offBits, int value);
inline uint handlePowerMode(int value);
inline uint getTempBits(int tempValue, int fanValue);
inline uint getFanSpeedBits(int value);
inline short getBitValue(int bitNo, uint keyCode);
inline void injectStartBits();
inline void injectWithDelay(int level, int delayUs);
inline void inject(int bitNo, uint keyCode);
inline void timingErrCorrection(float offset);

inline void initACInjector() {
    pinMode(INJECT_PIN, OUTPUT);
    digitalWrite(INJECT_PIN, LOW);
    timingErrCorrection(TIMING_OFFSET);
}

inline void remote(int mode, int value) {
    uint keyCode = 0;

    switch (mode) {
        case FANONLY:
            keyCode = handleFanOnly(value);
            break;
        case ENERGY_SAVING:
            keyCode = handleToggle(ENRG_SAVING_CODE, ENRG_ON, ENRG_OFF, value);
            break;
        case MONSOON:
            keyCode = handleMonsoon(value);
            break;
        case POWER:
            keyCode = handlePowerMode(value);
            break;
        case TEMP:
            keyCode = handleTempChange(value);
            setDefaultTemp(value);
            break;
        case FANSPEED:
            keyCode = handleFanSpeed(value);
            setDefaultFan(value);
            break;
        case AIMODE:
            keyCode = handleAI(value);
            break;
        case HIGHCOOL:
            keyCode = handleHighCool();
            break;
        case SWING:
            keyCode = handleToggle(SWING_CODE, SWING_ON, SWING_OFF, value);
            break;
        case ACLEAN:
            keyCode = handleToggle(AC_CLEAN_CODE, CLEAN_ON, CLEAN_OFF, value);
            break;
        case DISPLAYLIGHT:
            keyCode = handleLight();
            break;
    }

    inject(KEYCODE_START, keyCode);
    digitalWrite(INJECT_PIN, LOW);
    delay(DELAY_AFTER_INJECT);
}

// Note: includes 0 so 18°C (0) and HIGH_SPEED (0) are properly retained
inline void setDefaultTemp(int value) {
    if (value >= 0 && value < 13) {
        currentTemp = value;
    }
}

inline void setDefaultFan(int value) {
    if (value >= 0 && value < 4) {
        currentFanSpeed = value;
    }
}

inline uint handleFanOnly(int value) {
    int fanOnlyCode[] = {HIGH_FANONLY, MID_FANONLY, LOW_FANONLY, AUTO_FANONLY};
    return FANONLY_BIT | getFanSpeedBits(value) | (fanOnlyCode[value] << KEYCODE_START);
}

inline uint handleMonsoon(int value) {
    int fanCode[] = {HIGH_MONSOON, MID_MONSOON, LOW_MONSOON, AUTO_MONSOON};
    return MONSOON_CODE | getFanSpeedBits(value) | (fanCode[value] << KEYCODE_START);
}

// values start from 0 to 4 which is -2 to +2
inline uint handleAI(int value) {
    uint level = (value << TEMPBIT_START) | (value << KEYCODE_START);
    return level | AI_CODE;
}

inline uint handleFanSpeed(int value) {
    return TEMP_CHANGE | getTempBits(currentTemp, value) | getFanSpeedBits(value);
}

inline uint handleTempChange(int value) {
    return TEMP_CHANGE | getTempBits(value, currentFanSpeed) | getFanSpeedBits(currentFanSpeed);
}

inline uint handleHighCool() {
    return HIGHCOOL_CODE;
}

inline uint handleLight() {
    return LIGHT_CODE;
}

inline uint handleToggle(uint StartingBits, uint onBits, uint offBits, int value) {
    if (value) {
        return StartingBits | (onBits << KEYCODE_START);
    } else {
        return StartingBits | (offBits << KEYCODE_START);
    }
}

inline uint handlePowerMode(int value) {
    if (value) {
        return handleTempChange(currentTemp) ^ POWERON_INVERT_BIT;
    } else {
        return POWEROFF_CODE;
    }
}

inline uint getTempBits(int tempValue, int fanValue) {
    uint fourBitMask = 0b1111;
    int tempToEndOffset[] = {HIGH_OFFSET, MID_OFFSET, LOW_OFFSET, AUTO_OFFSET};

    uint tempBits = ((tempValue + TEMP_OFFSET) & fourBitMask) << TEMPBIT_START;
    uint endBits = ((tempValue + tempToEndOffset[fanValue]) & fourBitMask) << KEYCODE_START;
    return tempBits | endBits;
}

inline uint getFanSpeedBits(int value) {
    uint values[] = {
        HIGH_SPEED_BITS,
        MID_SPEED_BITS,
        LOW_SPEED_BITS,
        AUTO_SPEED_BITS
    };
    return values[value];
}

// INJECTION
inline short getBitValue(int bitNo, uint keyCode) {
    return (short)((keyCode >> bitNo) & 1);
}

inline void injectStartBits() {
    int buffer[] = STARTBIT_ARRAY;
    for (int i = 0; i < STARTBIT_LENGTH; i++) {
        injectWithDelay(!(i % 2), timingValues[buffer[i]]);
    }
}

inline void injectWithDelay(int level, int delayUs) {
    digitalWrite(INJECT_PIN, level);
    delayMicroseconds(delayUs);
}

inline void inject(int bitNo, uint keyCode) {
    short bitValue = getBitValue(bitNo, keyCode);
    if (bitNo == KEYCODE_END) {
        injectStartBits();
    } else {
        inject(bitNo + 1, keyCode);
    }
    injectWithDelay(LOW, timingValues[bitValue]);
    injectWithDelay(HIGH, timingValues[0]);
}

// Timing correction for NodeMCU ESP8266 microsecond skew
inline void timingErrCorrection(float offset) {
    for (int i = 0; i < steps; i++) {
        timingValues[i] = (int)(timingValues[i] * offset);
    }
}

#endif // AC_INJECTOR_H
