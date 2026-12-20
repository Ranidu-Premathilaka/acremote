import crypto from 'node:crypto'
import type { IncomingMessage, Server as HttpServer } from 'node:http'
import type { Duplex } from 'node:stream'
import { getDeadline, metric } from '@vercel/functions'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import type {
  ACAction,
  ACStateRecord,
  WSClientMessage,
  WSServerMessage,
} from '../../shared/protocol.js'
import type { ACStateService } from '../ac-state/stateService.js'
import {
  type AuthService,
  parseCookies,
  SESSION_COOKIE_NAME,
} from '../auth/authService.js'
import type { CommandPublisher } from '../google-home/fulfillmentRoutes.js'
import { NoopEventBus } from '../storage/tcpRedisAdapter.js'
import type { StateEventBus, StatePubSubEvent } from '../storage/types.js'

const HEARTBEAT_INTERVAL_MS = 25_000
const REALTIME_SAFETY_SYNC_MS = 15_000 // Lightweight fallback only if Pub/Sub is not subscribed
const FALLBACK_POLL_INTERVAL_MS = 60_000 // Only used when REDIS_URL Pub/Sub is absent
const DEADLINE_SAFETY_MARGIN_MS = 20_000
const VERCEL_FALLBACK_ROTATION_MS = 275_000 // 25s before Hobby 300s maxDuration

export interface ConnectedDeviceMeta {
  deviceId: string
  firmwareVersion: string
  rssi: number | null
  connectedAt: string
  lastMessageAt: string
}

interface TrackedDeviceSocket {
  ws: WebSocket
  isAlive: boolean
  lastSentVersion: number
  meta: ConnectedDeviceMeta
  rotationTimer?: NodeJS.Timeout
}

interface TrackedAdminSocket {
  ws: WebSocket
  isAlive: boolean
}

export class DeviceHub implements CommandPublisher {
  private readonly instanceId = crypto.randomUUID()
  private readonly wss: WebSocketServer
  private readonly devices = new Set<TrackedDeviceSocket>()
  private readonly admins = new Set<TrackedAdminSocket>()
  private readonly eventBus: StateEventBus
  private unsubscribeBus: (() => void) | null = null
  private heartbeatTimer: NodeJS.Timeout | null = null
  private fallbackSyncTimer: NodeJS.Timeout | null = null
  private lastInMemoryDeviceSeenAt: string | null = null

  constructor(
    private readonly authService: AuthService,
    private readonly stateService: ACStateService,
    eventBus?: StateEventBus
  ) {
    this.wss = new WebSocketServer({ noServer: true })
    this.eventBus = eventBus ?? new NoopEventBus()
  }

  attachToServer(server: HttpServer): void {
    server.on(
      'upgrade',
      (req: IncomingMessage, socket: Duplex, head: Buffer) => {
        const parsedUrl = new URL(
          req.url || '/',
          `http://${req.headers.host || 'localhost'}`
        )

        if (parsedUrl.pathname !== '/ws') {
          socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
          socket.destroy()
          return
        }

        const role = this.authenticateUpgrade(req, parsedUrl)
        if (!role) {
          metric('ws.auth_rejected', 1)
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
          socket.destroy()
          return
        }

        this.wss.handleUpgrade(req, socket, head, (ws) => {
          if (role === 'device') {
            void this.handleDeviceConnection(ws, req)
          } else {
            void this.handleAdminConnection(ws)
          }
        })
      }
    )
  }

  private authenticateUpgrade(
    req: IncomingMessage,
    parsedUrl: URL
  ): 'device' | 'admin' | null {
    const requestedRole = parsedUrl.searchParams.get('role')

    const deviceSecret =
      (req.headers['x-device-secret'] as string | undefined) ||
      (req.headers['x-secret-key'] as string | undefined) ||
      parsedUrl.searchParams.get('secret')

    if (
      requestedRole !== 'admin' &&
      this.authService.verifyDeviceSecret(deviceSecret)
    ) {
      return 'device'
    }

    const authHeader = req.headers.authorization
    if (authHeader?.startsWith('Bearer ')) {
      if (this.authService.verifyAdminToken(authHeader.slice(7).trim())) {
        return 'admin'
      }
    }

    const cookies = parseCookies(req.headers.cookie)
    if (
      cookies[SESSION_COOKIE_NAME] &&
      this.authService.verifyAdminToken(cookies[SESSION_COOKIE_NAME])
    ) {
      return 'admin'
    }

    const queryToken = parsedUrl.searchParams.get('token')
    if (queryToken && this.authService.verifyAdminToken(queryToken)) {
      return 'admin'
    }

    return null
  }

  private markDeviceActivity(isoTime = new Date().toISOString()): void {
    this.lastInMemoryDeviceSeenAt = isoTime
  }

  /**
   * Overlays the live in-memory device heartbeat timestamp onto a state record
   * so admin dashboards always see fresh activity without writing to Redis every minute.
   */
  enrichRecordWithLivePresence(record: ACStateRecord): ACStateRecord {
    if (
      this.lastInMemoryDeviceSeenAt &&
      (!record.lastDeviceSeenAt ||
        this.lastInMemoryDeviceSeenAt > record.lastDeviceSeenAt)
    ) {
      return {
        ...record,
        lastDeviceSeenAt: this.lastInMemoryDeviceSeenAt,
      }
    }
    return record
  }

  private async handleDeviceConnection(
    ws: WebSocket,
    req: IncomingMessage
  ): Promise<void> {
    const nowIso = new Date().toISOString()
    this.markDeviceActivity(nowIso)

    const headerDeviceId =
      typeof req.headers['x-device-id'] === 'string'
        ? req.headers['x-device-id']
        : 'esp8266-ac'

    const record = await this.stateService.getRecord()
    const tracked: TrackedDeviceSocket = {
      ws,
      isAlive: true,
      lastSentVersion: record.version,
      meta: {
        deviceId: headerDeviceId,
        firmwareVersion: 'unknown',
        rssi: null,
        connectedAt: nowIso,
        lastMessageAt: nowIso,
      },
    }

    this.devices.add(tracked)
    this.ensureSubscriptionsAndTimers()
    this.scheduleGracefulRotation(tracked)
    metric('ws.device_connections', 1)

    this.sendJson(ws, {
      type: 'welcome',
      serverTime: new Date().toISOString(),
      version: record.version,
      lastAckedVersion: record.lastAckedVersion,
      pendingSync: record.version > record.lastAckedVersion,
      state: record.state,
    })

    void this.broadcastAdminStatus(record)

    ws.on('pong', () => {
      const seenIso = new Date().toISOString()
      tracked.isAlive = true
      tracked.meta.lastMessageAt = seenIso
      this.markDeviceActivity(seenIso)
    })

    ws.on('message', (raw: RawData) => {
      const seenIso = new Date().toISOString()
      tracked.isAlive = true
      tracked.meta.lastMessageAt = seenIso
      this.markDeviceActivity(seenIso)
      void this.handleDeviceMessage(tracked, raw)
    })

    ws.on('close', () => {
      if (tracked.rotationTimer) clearTimeout(tracked.rotationTimer)
      this.devices.delete(tracked)
      this.teardownSubscriptionsAndTimersIfIdle()
      void this.broadcastAdminStatus()
    })

    ws.on('error', (err) => {
      console.error('[DeviceHub] Device socket error:', err)
    })
  }

  private async handleDeviceMessage(
    tracked: TrackedDeviceSocket,
    raw: RawData
  ): Promise<void> {
    let msg: WSClientMessage
    try {
      msg = JSON.parse(raw.toString('utf8')) as WSClientMessage
    } catch {
      this.sendJson(tracked.ws, {
        type: 'error',
        message: 'Invalid JSON message',
      })
      return
    }

    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
      return
    }

    switch (msg.type) {
      case 'hello': {
        if (typeof msg.deviceId === 'string' && msg.deviceId) {
          tracked.meta.deviceId = msg.deviceId.slice(0, 64)
        }
        if (typeof msg.firmwareVersion === 'string' && msg.firmwareVersion) {
          tracked.meta.firmwareVersion = msg.firmwareVersion.slice(0, 32)
        }
        if (typeof msg.rssi === 'number' && Number.isFinite(msg.rssi)) {
          tracked.meta.rssi = msg.rssi
        }
        let updated: ACStateRecord | null = null
        if (typeof msg.appliedVersion === 'number' && msg.appliedVersion > 0) {
          updated = await this.stateService.acknowledgeVersion(
            msg.appliedVersion
          )
        }
        await this.broadcastAdminStatus(updated ?? undefined)
        break
      }

      case 'ack': {
        if (typeof msg.version === 'number' && Number.isFinite(msg.version)) {
          tracked.lastSentVersion = Math.max(
            tracked.lastSentVersion,
            msg.version
          )
          const updated = await this.stateService.acknowledgeVersion(
            msg.version
          )
          metric('ws.device_acks', 1)
          await this.broadcastAdminStatus(updated ?? undefined)
        }
        break
      }

      case 'ping': {
        this.sendJson(tracked.ws, {
          type: 'pong',
          serverTime: new Date().toISOString(),
        })
        break
      }

      case 'report_state': {
        if (msg.state && typeof msg.state === 'object') {
          const updated = await this.stateService.patchState(
            msg.state,
            'device'
          )
          tracked.lastSentVersion = updated.version
          await this.broadcastAdminStatus(updated)
        }
        break
      }
    }
  }

  private async handleAdminConnection(ws: WebSocket): Promise<void> {
    const tracked: TrackedAdminSocket = { ws, isAlive: true }
    this.admins.add(tracked)
    this.ensureSubscriptionsAndTimers()

    const record = this.enrichRecordWithLivePresence(
      await this.stateService.getRecord()
    )
    this.sendJson(ws, {
      type: 'status',
      deviceConnected: this.devices.size > 0,
      connectedDevices: this.devices.size,
      record,
    })

    ws.on('pong', () => {
      tracked.isAlive = true
    })

    ws.on('message', (raw: RawData) => {
      tracked.isAlive = true
      try {
        const parsed = JSON.parse(raw.toString('utf8')) as { type?: string }
        if (parsed?.type === 'ping') {
          this.sendJson(ws, {
            type: 'pong',
            serverTime: new Date().toISOString(),
          })
        }
      } catch {
        // Ignore malformed admin messages
      }
    })

    ws.on('close', () => {
      this.admins.delete(tracked)
      this.teardownSubscriptionsAndTimersIfIdle()
    })

    ws.on('error', () => {
      // Handled by close
    })
  }

  private scheduleGracefulRotation(tracked: TrackedDeviceSocket): void {
    const deadline = getDeadline()
    let msUntilRotate: number | null = null

    if (deadline) {
      msUntilRotate = Math.max(
        5_000,
        deadline.getTime() - Date.now() - DEADLINE_SAFETY_MARGIN_MS
      )
    } else if (process.env.VERCEL) {
      msUntilRotate = VERCEL_FALLBACK_ROTATION_MS
    }

    if (msUntilRotate !== null) {
      const timer = setTimeout(() => {
        if (tracked.ws.readyState === WebSocket.OPEN) {
          this.sendJson(tracked.ws, {
            type: 'reconnect',
            reason: 'deadline_approaching',
          })
          tracked.ws.close(1001, 'Function deadline rotation')
        }
      }, msUntilRotate)
      timer.unref?.()
      tracked.rotationTimer = timer
    }
  }

  /**
   * Push a newly mutated AC state immediately to local WebSockets (0 ms) AND
   * await Redis PUBLISH (~2 ms) so sibling serverless instances receive it immediately
   * before the HTTP response finishes.
   */
  async publishCommand(
    record: ACStateRecord,
    actions: ACAction[]
  ): Promise<void> {
    const deliveredCount = this.deliverToLocalSockets(record, actions)

    if (this.eventBus.isRealtime) {
      await this.eventBus.publish({
        instanceId: this.instanceId,
        record,
        actions,
      })
    }

    metric('ws.commands_pushed', 1, {
      outcome:
        deliveredCount > 0
          ? 'delivered_instant'
          : this.eventBus.isRealtime
            ? 'published_pubsub'
            : 'queued_for_sync',
    })
  }

  private deliverToLocalSockets(
    record: ACStateRecord,
    actions: ACAction[]
  ): number {
    const nowIso = new Date().toISOString()
    let deliveredCount = 0

    for (const dev of this.devices) {
      if (
        dev.ws.readyState === WebSocket.OPEN &&
        record.version > dev.lastSentVersion
      ) {
        dev.lastSentVersion = record.version
        this.sendJson(dev.ws, {
          type: 'command',
          serverTime: nowIso,
          version: record.version,
          state: record.state,
          actions,
        })
        deliveredCount++
      }
    }

    void this.broadcastAdminStatus(record)
    return deliveredCount
  }

  private handleRemotePubSubEvent = (event: StatePubSubEvent): void => {
    if (!event || event.instanceId === this.instanceId) {
      return // Already delivered in-memory on this instance
    }
    this.deliverToLocalSockets(event.record, event.actions ?? [])
  }

  private async broadcastAdminStatus(
    existingRecord?: ACStateRecord
  ): Promise<void> {
    if (this.admins.size === 0) return
    const baseRecord = existingRecord ?? (await this.stateService.getRecord())
    const record = this.enrichRecordWithLivePresence(baseRecord)

    const payload: WSServerMessage = {
      type: 'status',
      deviceConnected: this.devices.size > 0,
      connectedDevices: this.devices.size,
      record,
    }
    for (const admin of this.admins) {
      if (admin.ws.readyState === WebSocket.OPEN) {
        this.sendJson(admin.ws, payload)
      }
    }
  }

  private ensureSubscriptionsAndTimers(): void {
    // 1. WebSocket TCP keepalive ping (costs 0 database commands)
    if (!this.heartbeatTimer) {
      this.heartbeatTimer = setInterval(() => {
        for (const dev of this.devices) {
          if (!dev.isAlive) {
            dev.ws.terminate()
            this.devices.delete(dev)
            continue
          }
          dev.isAlive = false
          if (dev.ws.readyState === WebSocket.OPEN) {
            dev.ws.ping()
          }
        }
        for (const admin of this.admins) {
          if (!admin.isAlive) {
            admin.ws.terminate()
            this.admins.delete(admin)
            continue
          }
          admin.isAlive = false
          if (admin.ws.readyState === WebSocket.OPEN) {
            admin.ws.ping()
          }
        }
        this.teardownSubscriptionsAndTimersIfIdle()
      }, HEARTBEAT_INTERVAL_MS)
      this.heartbeatTimer.unref?.()
    }

    // 2. Cross-instance sync: use realtime Redis Pub/Sub (0 polling when subscribed!),
    //    with an automatic safety check ONLY if Pub/Sub is temporarily unsubscribed.
    if (this.eventBus.isRealtime) {
      if (!this.unsubscribeBus) {
        this.unsubscribeBus = this.eventBus.subscribe(
          this.handleRemotePubSubEvent
        )
      }
      if (!this.fallbackSyncTimer) {
        this.fallbackSyncTimer = setInterval(() => {
          if (!this.eventBus.getDiagnostics().subscribed) {
            void this.checkFallbackStateUpdates()
          }
        }, REALTIME_SAFETY_SYNC_MS)
        this.fallbackSyncTimer.unref?.()
      }
    } else if (
      !this.fallbackSyncTimer &&
      (this.devices.size > 0 || this.admins.size > 0)
    ) {
      this.fallbackSyncTimer = setInterval(() => {
        void this.checkFallbackStateUpdates()
      }, FALLBACK_POLL_INTERVAL_MS)
      this.fallbackSyncTimer.unref?.()
    }
  }

  private async checkFallbackStateUpdates(): Promise<void> {
    if (this.devices.size === 0 && this.admins.size === 0) {
      this.teardownSubscriptionsAndTimersIfIdle()
      return
    }
    try {
      const record = await this.stateService.getRecord()
      let pushed = false
      for (const dev of this.devices) {
        if (
          dev.ws.readyState === WebSocket.OPEN &&
          record.version > dev.lastSentVersion
        ) {
          dev.lastSentVersion = record.version
          this.sendJson(dev.ws, {
            type: 'sync',
            serverTime: new Date().toISOString(),
            version: record.version,
            state: record.state,
          })
          pushed = true
        }
      }
      if (pushed) {
        await this.broadcastAdminStatus(record)
      }
    } catch (err) {
      console.error('[DeviceHub] Fallback sync check failed:', err)
    }
  }

  private teardownSubscriptionsAndTimersIfIdle(): void {
    if (this.devices.size === 0 && this.admins.size === 0) {
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer)
        this.heartbeatTimer = null
      }
      if (this.fallbackSyncTimer) {
        clearInterval(this.fallbackSyncTimer)
        this.fallbackSyncTimer = null
      }
      if (this.unsubscribeBus) {
        this.unsubscribeBus()
        this.unsubscribeBus = null
      }
    }
  }

  private sendJson(ws: WebSocket, payload: WSServerMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload))
    }
  }

  getDiagnostics(): {
    deviceConnected: boolean
    connectedDevices: ConnectedDeviceMeta[]
    adminWatchers: number
    realtimePubSub: boolean
    pubsub: ReturnType<StateEventBus['getDiagnostics']>
  } {
    return {
      deviceConnected: this.devices.size > 0,
      connectedDevices: Array.from(this.devices).map((d) => ({ ...d.meta })),
      adminWatchers: this.admins.size,
      realtimePubSub: this.eventBus.isRealtime,
      pubsub: this.eventBus.getDiagnostics(),
    }
  }

  async close(): Promise<void> {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    if (this.fallbackSyncTimer) clearInterval(this.fallbackSyncTimer)
    this.heartbeatTimer = null
    this.fallbackSyncTimer = null

    if (this.unsubscribeBus) {
      this.unsubscribeBus()
      this.unsubscribeBus = null
    }

    for (const dev of this.devices) {
      if (dev.rotationTimer) clearTimeout(dev.rotationTimer)
      dev.ws.close(1001, 'Server shutting down')
    }
    for (const admin of this.admins) {
      admin.ws.close(1001, 'Server shutting down')
    }
    this.devices.clear()
    this.admins.clear()

    await new Promise<void>((resolve) => {
      this.wss.close(() => resolve())
    })
  }
}
