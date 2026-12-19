import type { KVStorageAdapter } from '../storage/types.js'
import {
  type ACAction,
  type ACFanSpeed,
  type ACState,
  type ACStateRecord,
  clampTemperature,
  DEFAULT_AC_STATE,
  isValidActiveMode,
  isValidFanSpeed,
  normalizeACState,
  snapSetpointToWholeDegree,
  type StateUpdateSource,
} from '../../shared/protocol.js'

const STATE_STORAGE_KEY = 'state:ac-unit-123'
const DEVICE_SEEN_WRITE_THROTTLE_MS = 60_000

function normalizeFanSpeedInput(raw: unknown): ACFanSpeed | null {
  if (isValidFanSpeed(raw)) return raw
  if (typeof raw === 'string') {
    const withKey = `${raw.toLowerCase()}_key`
    if (isValidFanSpeed(withKey)) return withKey
    if (raw.toLowerCase() === 'mid') return 'medium_key'
  }
  return null
}

export interface GoogleExecutionItem {
  command: string
  params?: Record<string, unknown>
}

export interface StateMutationResult {
  record: ACStateRecord
  actions: ACAction[]
  changed: boolean
}

export class ACStateService {
  private mutationChain: Promise<unknown> = Promise.resolve()
  private lastSeenPersistedAt = 0

  constructor(private readonly storage: KVStorageAdapter) {}

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.mutationChain.then(fn, fn)
    this.mutationChain = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  async getRecord(): Promise<ACStateRecord> {
    const existing = await this.storage.get<ACStateRecord>(STATE_STORAGE_KEY)
    if (existing && typeof existing.version === 'number' && existing.state) {
      return {
        version: existing.version,
        state: normalizeACState(existing.state),
        updatedAt: existing.updatedAt || new Date().toISOString(),
        updatedBy: existing.updatedBy || 'system',
        lastAckedVersion:
          typeof existing.lastAckedVersion === 'number'
            ? existing.lastAckedVersion
            : 0,
        lastAckedAt: existing.lastAckedAt ?? null,
        lastDeviceSeenAt: existing.lastDeviceSeenAt ?? null,
      }
    }

    const initial: ACStateRecord = {
      version: 1,
      state: structuredClone(DEFAULT_AC_STATE),
      updatedAt: new Date().toISOString(),
      updatedBy: 'system',
      lastAckedVersion: 0,
      lastAckedAt: null,
      lastDeviceSeenAt: null,
    }
    await this.storage.set(STATE_STORAGE_KEY, initial)
    return initial
  }

  /**
   * Apply a batch of Google Home EXECUTE commands atomically onto the durable AC state.
   */
  async applyGoogleHomeCommands(
    executions: GoogleExecutionItem[]
  ): Promise<StateMutationResult> {
    return this.serialize(async () => {
      const current = await this.getRecord()
      const next: ACState = structuredClone(current.state)
      const actions: ACAction[] = []

      for (const exec of executions) {
        const params = exec.params ?? {}

        switch (exec.command) {
          case 'action.devices.commands.OnOff': {
            if (typeof params.on !== 'boolean') {
              throw new Error('Invalid OnOff parameter')
            }
            if (next.on !== params.on) {
              next.on = params.on
              actions.push({ type: 'power', on: next.on })
            }
            break
          }

          case 'action.devices.commands.ThermostatSetMode': {
            const mode = params.thermostatMode
            if (mode === 'off') {
              if (next.on) {
                next.on = false
                actions.push({ type: 'power', on: false })
              }
            } else if (mode === 'on') {
              if (!next.on) {
                next.on = true
                actions.push({ type: 'power', on: true })
              }
            } else if (isValidActiveMode(mode)) {
              if (!next.on) {
                next.on = true
                actions.push({ type: 'power', on: true })
              }
              if (next.mode !== mode) {
                next.mode = mode
                actions.push({ type: 'mode', mode })
              }
            } else {
              throw new Error(`Unsupported thermostatMode: ${String(mode)}`)
            }
            break
          }

          case 'action.devices.commands.ThermostatTemperatureSetpoint': {
            const rawTemp = Number(params.thermostatTemperatureSetpoint)
            if (!Number.isFinite(rawTemp)) {
              throw new Error('Invalid thermostatTemperatureSetpoint')
            }
            const snapped = snapSetpointToWholeDegree(rawTemp, next.temperature)
            if (next.temperature !== snapped) {
              next.temperature = snapped
              actions.push({ type: 'temperature', temperature: snapped })
            }
            if (next.toggles.high_cool) {
              next.toggles.high_cool = false
            }
            break
          }

          case 'action.devices.commands.TemperatureRelative': {
            const delta = Number(
              params.thermostatTemperatureRelativeDegree ?? 0
            )
            if (Number.isFinite(delta) && delta !== 0) {
              const wholeDelta =
                Math.abs(delta) < 1
                  ? delta > 0
                    ? 1
                    : -1
                  : Math.round(delta)
              const clamped = clampTemperature(next.temperature + wholeDelta)
              if (next.temperature !== clamped) {
                next.temperature = clamped
                actions.push({ type: 'temperature', temperature: clamped })
              }
            }
            break
          }

          case 'action.devices.commands.SetFanSpeed': {
            const speed = normalizeFanSpeedInput(params.fanSpeed)
            if (!speed) {
              throw new Error(`Unsupported fanSpeed: ${String(params.fanSpeed)}`)
            }
            if (next.fanSpeed !== speed) {
              next.fanSpeed = speed
              actions.push({ type: 'fan_speed', fanSpeed: speed })
            }
            break
          }

          case 'action.devices.commands.SetToggles': {
            const updates = params.updateToggleSettings as
              | Record<string, unknown>
              | undefined
            if (!updates || typeof updates !== 'object') {
              throw new Error('Missing updateToggleSettings')
            }
            for (const key of ['swing', 'high_cool', 'light'] as const) {
              if (typeof updates[key] === 'boolean') {
                const val = updates[key] as boolean
                // Always emit action for momentary toggles (high_cool, light) or changed swing
                if (
                  next.toggles[key] !== val ||
                  key === 'high_cool' ||
                  key === 'light'
                ) {
                  next.toggles[key] = val
                  actions.push({ type: 'toggle', name: key, value: val })
                }
              }
            }
            break
          }

          default:
            throw new Error(`Unsupported command: ${exec.command}`)
        }
      }

      const changed =
        actions.length > 0 ||
        JSON.stringify(current.state) !== JSON.stringify(next)

      if (!changed) {
        return { record: current, actions: [], changed: false }
      }

      const updated: ACStateRecord = {
        ...current,
        version: current.version + 1,
        state: next,
        updatedAt: new Date().toISOString(),
        updatedBy: 'google-home',
      }
      await this.storage.set(STATE_STORAGE_KEY, updated)
      return { record: updated, actions, changed: true }
    })
  }

  /**
   * Update AC state directly (e.g. from device report).
   */
  async patchState(
    patch: Partial<ACState>,
    source: StateUpdateSource
  ): Promise<ACStateRecord> {
    return this.serialize(async () => {
      const current = await this.getRecord()
      const merged = normalizeACState({
        ...current.state,
        ...patch,
        toggles: {
          ...current.state.toggles,
          ...(patch.toggles ?? {}),
        },
      })

      const changed = JSON.stringify(current.state) !== JSON.stringify(merged)
      const now = new Date().toISOString()

      const updated: ACStateRecord = {
        ...current,
        version: changed ? current.version + 1 : current.version,
        state: merged,
        updatedAt: changed ? now : current.updatedAt,
        updatedBy: changed ? source : current.updatedBy,
        lastDeviceSeenAt:
          source === 'device' ? now : current.lastDeviceSeenAt,
      }
      await this.storage.set(STATE_STORAGE_KEY, updated)
      return updated
    })
  }

  /**
   * Record that the ESP8266 confirmed injecting a given state version.
   */
  async acknowledgeVersion(version: number): Promise<ACStateRecord> {
    return this.serialize(async () => {
      const current = await this.getRecord()
      const now = new Date().toISOString()
      const acked = Math.max(
        current.lastAckedVersion,
        Math.min(version, current.version)
      )
      if (
        acked === current.lastAckedVersion &&
        Date.now() - this.lastSeenPersistedAt < DEVICE_SEEN_WRITE_THROTTLE_MS
      ) {
        return { ...current, lastDeviceSeenAt: now }
      }

      this.lastSeenPersistedAt = Date.now()
      const updated: ACStateRecord = {
        ...current,
        lastAckedVersion: acked,
        lastAckedAt: acked !== current.lastAckedVersion ? now : current.lastAckedAt,
        lastDeviceSeenAt: now,
      }
      await this.storage.set(STATE_STORAGE_KEY, updated)
      return updated
    })
  }

  /**
   * Throttled heartbeat update so device presence is persisted without excessive KV/Blob writes.
   */
  async recordDeviceHeartbeat(force = false): Promise<void> {
    const nowMs = Date.now()
    if (!force && nowMs - this.lastSeenPersistedAt < DEVICE_SEEN_WRITE_THROTTLE_MS) {
      return
    }
    this.lastSeenPersistedAt = nowMs
    await this.serialize(async () => {
      const current = await this.getRecord()
      const updated: ACStateRecord = {
        ...current,
        lastDeviceSeenAt: new Date(nowMs).toISOString(),
      }
      await this.storage.set(STATE_STORAGE_KEY, updated)
    })
  }
}
