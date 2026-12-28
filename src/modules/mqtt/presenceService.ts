import type { DevicePresenceRecord } from '../../shared/protocol.js'
import type { KVStorageAdapter } from '../storage/types.js'

const PRESENCE_KEY_PREFIX = 'presence:'

export function createDefaultPresence(deviceId: string): DevicePresenceRecord {
  return {
    deviceId,
    online: false,
    firmwareVersion: 'unknown',
    rssi: null,
    connectedAt: null,
    disconnectedAt: null,
    disconnectReason: null,
    lastSeenAt: null,
  }
}

export class PresenceService {
  constructor(
    private readonly storage: KVStorageAdapter,
    private readonly defaultDeviceId: string
  ) {}

  private keyFor(deviceId: string): string {
    return `${PRESENCE_KEY_PREFIX}${deviceId}`
  }

  async getPresence(
    deviceId = this.defaultDeviceId
  ): Promise<DevicePresenceRecord> {
    const existing = await this.storage.get<DevicePresenceRecord>(
      this.keyFor(deviceId)
    )
    if (!existing || typeof existing !== 'object') {
      return createDefaultPresence(deviceId)
    }

    return {
      deviceId: existing.deviceId || deviceId,
      online: Boolean(existing.online),
      firmwareVersion:
        typeof existing.firmwareVersion === 'string' &&
        existing.firmwareVersion.trim()
          ? existing.firmwareVersion
          : 'unknown',
      rssi:
        typeof existing.rssi === 'number' && Number.isFinite(existing.rssi)
          ? existing.rssi
          : null,
      connectedAt: existing.connectedAt ?? null,
      disconnectedAt: existing.disconnectedAt ?? null,
      disconnectReason: existing.disconnectReason ?? null,
      lastSeenAt: existing.lastSeenAt ?? null,
    }
  }

  async recordConnected(
    deviceId = this.defaultDeviceId,
    connectedAtIso = new Date().toISOString()
  ): Promise<DevicePresenceRecord> {
    const current = await this.getPresence(deviceId)
    const updated: DevicePresenceRecord = {
      ...current,
      deviceId,
      online: true,
      connectedAt: connectedAtIso,
      disconnectReason: null,
      lastSeenAt: maxIso(current.lastSeenAt, connectedAtIso),
    }
    await this.storage.set(this.keyFor(deviceId), updated)
    return updated
  }

  async recordDisconnected(
    deviceId = this.defaultDeviceId,
    reason: string | null = null,
    disconnectedAtIso = new Date().toISOString()
  ): Promise<DevicePresenceRecord> {
    const current = await this.getPresence(deviceId)
    const updated: DevicePresenceRecord = {
      ...current,
      deviceId,
      online: false,
      disconnectedAt: disconnectedAtIso,
      disconnectReason: reason ? String(reason).slice(0, 128) : null,
      lastSeenAt: maxIso(current.lastSeenAt, disconnectedAtIso),
    }
    await this.storage.set(this.keyFor(deviceId), updated)
    return updated
  }

  async recordDeviceActivity(
    deviceId = this.defaultDeviceId,
    patch: {
      firmwareVersion?: string
      rssi?: number | null
      seenAtIso?: string
      markOnline?: boolean
    }
  ): Promise<DevicePresenceRecord> {
    const current = await this.getPresence(deviceId)
    const seenAtIso = patch.seenAtIso ?? new Date().toISOString()

    const updated: DevicePresenceRecord = {
      ...current,
      deviceId,
      online: patch.markOnline ? true : current.online,
      firmwareVersion:
        typeof patch.firmwareVersion === 'string' &&
        patch.firmwareVersion.trim()
          ? patch.firmwareVersion.trim().slice(0, 32)
          : current.firmwareVersion,
      rssi:
        typeof patch.rssi === 'number' && Number.isFinite(patch.rssi)
          ? patch.rssi
          : current.rssi,
      connectedAt:
        patch.markOnline && !current.online ? seenAtIso : current.connectedAt,
      lastSeenAt: maxIso(current.lastSeenAt, seenAtIso),
    }
    await this.storage.set(this.keyFor(deviceId), updated)
    return updated
  }
}

function maxIso(a: string | null, b: string): string {
  if (!a) return b
  const ta = Date.parse(a)
  const tb = Date.parse(b)
  if (Number.isFinite(ta) && Number.isFinite(tb)) {
    return tb >= ta ? b : a
  }
  return b
}
