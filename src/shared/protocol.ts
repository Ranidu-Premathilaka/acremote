export type ACActiveMode = 'cool' | 'fan-only' | 'dry'
export type GoogleThermostatMode = ACActiveMode | 'off' | 'on'
export type ACFanSpeed = 'low_key' | 'medium_key' | 'high_key' | 'auto_key'

export const MIN_TEMP_C = 18
export const MAX_TEMP_C = 30
export const VALID_ACTIVE_MODES: readonly ACActiveMode[] = [
  'cool',
  'fan-only',
  'dry',
]
export const VALID_FAN_SPEEDS: readonly ACFanSpeed[] = [
  'low_key',
  'medium_key',
  'high_key',
  'auto_key',
]

/**
 * Authoritative persisted AC state.
 * Notice `mode` always preserves the last active operating mode ('cool' | 'fan-only' | 'dry')
 * even while `on` is false, so turning the AC back on restores the user's exact mode & temp.
 */
export interface ACState {
  on: boolean
  mode: ACActiveMode
  temperature: number
  fanSpeed: ACFanSpeed
  toggles: {
    swing: boolean
    high_cool: boolean
    light: boolean
  }
}

export type StateUpdateSource = 'google-home' | 'device' | 'admin' | 'system'

export interface ACStateRecord {
  version: number
  state: ACState
  updatedAt: string
  updatedBy: StateUpdateSource
  lastAckedVersion: number
  lastAckedAt: string | null
  lastDeviceSeenAt: string | null
}

export const DEFAULT_AC_STATE: ACState = {
  on: false,
  mode: 'cool',
  temperature: 24,
  fanSpeed: 'high_key',
  toggles: {
    swing: false,
    high_cool: false,
    light: true,
  },
}

/**
 * Explicit hardware actions emitted on state transitions
 * (also computable purely from prev -> next ACState diff on the ESP8266).
 */
export type ACAction =
  | { type: 'power'; on: boolean }
  | { type: 'mode'; mode: ACActiveMode }
  | { type: 'temperature'; temperature: number }
  | { type: 'fan_speed'; fanSpeed: ACFanSpeed }
  | { type: 'toggle'; name: 'swing' | 'high_cool' | 'light'; value: boolean }

/**
 * Server -> ESP8266 (and Admin UI) WebSocket payloads
 */
export type WSServerMessage =
  | {
      type: 'welcome'
      serverTime: string
      version: number
      lastAckedVersion: number
      pendingSync: boolean
      state: ACState
    }
  | {
      type: 'command'
      serverTime: string
      version: number
      state: ACState
      actions: ACAction[]
    }
  | {
      type: 'sync'
      serverTime: string
      version: number
      state: ACState
    }
  | {
      type: 'state_accepted'
      serverTime: string
      version: number
    }
  | {
      type: 'pong'
      serverTime: string
    }
  | {
      type: 'reconnect'
      reason: 'deadline_approaching' | 'server_shutdown'
    }
  | {
      type: 'status'
      deviceConnected: boolean
      connectedDevices: number
      record: ACStateRecord
    }
  | {
      type: 'error'
      message: string
    }

/**
 * ESP8266 -> Server WebSocket payloads
 */
export type WSClientMessage =
  | {
      type: 'hello'
      deviceId?: string
      firmwareVersion?: string
      appliedVersion?: number
      rssi?: number
    }
  | {
      type: 'ack'
      version: number
    }
  | {
      type: 'ping'
    }
  | {
      type: 'report_state'
      state: Partial<ACState>
    }

export function clampTemperature(temp: number): number {
  if (!Number.isFinite(temp)) return DEFAULT_AC_STATE.temperature
  const rounded = Math.round(temp)
  return Math.min(MAX_TEMP_C, Math.max(MIN_TEMP_C, rounded))
}

/**
 * Snaps incoming Google Home float setpoints (like 0.5°C dial steps) to whole 1°C integers.
 * Google Home's TemperatureSetting UI steps by ±0.5°C in Celsius mode; naive Math.round(23.5)
 * would round back UP to 24 and swallow single minus-button taps! Rounding in the direction
 * of change ensures every single + or - tap steps by a full 1°C and snaps the UI cleanly.
 */
export function snapSetpointToWholeDegree(
  rawTarget: number,
  currentTemp: number
): number {
  if (!Number.isFinite(rawTarget)) return clampTemperature(currentTemp)
  const diff = rawTarget - currentTemp
  if (diff === 0) return clampTemperature(currentTemp)

  // Single ±0.5°C (or sub-degree) nudge on the Google Home dial -> step a full ±1°C
  if (Math.abs(diff) < 1) {
    return clampTemperature(diff > 0 ? currentTemp + 1 : currentTemp - 1)
  }

  // Larger jump landing on .5 -> round in the direction of movement
  if (Math.abs(rawTarget % 1) === 0.5) {
    return clampTemperature(
      diff > 0 ? Math.ceil(rawTarget) : Math.floor(rawTarget)
    )
  }

  return clampTemperature(rawTarget)
}

export function isValidActiveMode(mode: unknown): mode is ACActiveMode {
  return (
    typeof mode === 'string' &&
    (VALID_ACTIVE_MODES as readonly string[]).includes(mode)
  )
}

export function isValidFanSpeed(speed: unknown): speed is ACFanSpeed {
  return (
    typeof speed === 'string' &&
    (VALID_FAN_SPEEDS as readonly string[]).includes(speed)
  )
}

export function normalizeACState(input: Partial<ACState> | undefined | null): ACState {
  const base = DEFAULT_AC_STATE
  if (!input || typeof input !== 'object') {
    return structuredClone(base)
  }

  return {
    on: typeof input.on === 'boolean' ? input.on : base.on,
    mode: isValidActiveMode(input.mode) ? input.mode : base.mode,
    temperature:
      typeof input.temperature === 'number'
        ? clampTemperature(input.temperature)
        : base.temperature,
    fanSpeed: isValidFanSpeed(input.fanSpeed) ? input.fanSpeed : base.fanSpeed,
    toggles: {
      swing:
        typeof input.toggles?.swing === 'boolean'
          ? input.toggles.swing
          : base.toggles.swing,
      high_cool:
        typeof input.toggles?.high_cool === 'boolean'
          ? input.toggles.high_cool
          : base.toggles.high_cool,
      light:
        typeof input.toggles?.light === 'boolean'
          ? input.toggles.light
          : base.toggles.light,
    },
  }
}

/**
 * Format internal ACState into Google Smart Home QUERY / EXECUTE response payload.
 * Guarantees OnOff (`on`) and TemperatureSetting (`thermostatMode`) never disagree,
 * and always returns `status: 'SUCCESS'` + `thermostatTemperatureSetpoint` & `thermostatTemperatureAmbient`.
 */
export function toGoogleHomeDeviceState(state: ACState): Record<string, unknown> {
  return {
    status: 'SUCCESS',
    online: true,
    on: state.on,
    thermostatMode: state.on ? state.mode : 'off',
    activeThermostatMode: state.mode,
    thermostatTemperatureSetpoint: state.temperature,
    thermostatTemperatureAmbient: state.temperature,
    currentFanSpeedSetting: state.fanSpeed,
    currentToggleSettings: {
      swing: state.toggles.swing,
      high_cool: state.toggles.high_cool,
      light: state.toggles.light,
    },
  }
}
