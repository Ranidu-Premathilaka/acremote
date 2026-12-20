import { AsyncResource } from 'node:async_hooks'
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
const IN_MEMORY_ACK_RETRY_MS = 1_500 // Zero-DB RAM check inside GET /ws context until ACKed
const REALTIME_SAFETY_SYNC_MS = 15_000 // DB fallback only if Pub/Sub is not subscribed
const FALLBACK_POLL_INTERVAL_MS = 60_000 // Only used when REDIS_URL Pub/Sub is absent
const DEADLINE_SAFETY_MARGIN_MS = 20_000
const VERCEL_FALLBACK_ROTATION_MS = 275_000 // 25s before Hobby 300s maxDuration

export interface ConnectedDeviceMeta {
  deviceId: string
  firmwareVersion: string
  rssi: number | null
  connectedAt: string
  lastMessageAt: string
  lastSentVersion: number
  lastAckedVersion: number
  sendCount: number
  lastSendError: string | null
}

interface TrackedDeviceSocket {
  ws: WebSocket
  isAlive: boolean
  lastSentVersion: number
  lastSentAtMs: number
  lastAckedVersion: number
  sendCount: number
  lastSendError: string | null
  sendInWsContext: (payload: WSServerMessage) => void
  retryTimer?: NodeJS.Timeout
  rotationTimer?: NodeJS.Timeout
  meta: Omit<
    ConnectedDeviceMeta,
    'lastSentVersion' | 'lastAckedVersion' | 'sendCount' | 'lastSendError'
  >
}

interface TrackedAdminSocket {
  ws: WebSocket
  isAlive: boolean
  sendInWsContext: (payload: WSServerMessage) => void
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
  private latestRecord: ACStateRecord | null = null
  private latestActions: ACAction[] = []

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

  private trackLatestRecord(
    record: ACStateRecord,
    actions?: ACAction[]
  ): void {
    if (!this.latestRecord || record.version >= this.latestRecord.version) {
      this.latestRecord = record
      if (actions) {
        this.latestActions = actions
      }
    }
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
    this.trackLatestRecord(record)

    // Bind ws.send() to THIS GET /ws request's AsyncLocalStorage context so calls
    // triggered from POST /fulfillment or Redis Pub/Sub always flush cleanly on Vercel Fluid Compute.
    const tracked: TrackedDeviceSocket = {
      ws,
      isAlive: true,
      lastSentVersion: record.version,
      lastSentAtMs: Date.now(),
      lastAckedVersion: record.lastAckedVersion,
      sendCount: 0,
      lastSendError: null,
      sendInWsContext: () => {},
      meta: {
        deviceId: headerDeviceId,
        firmwareVersion: 'unknown',
        rssi: null,
        connectedAt: nowIso,
        lastMessageAt: nowIso,
      },
    }

    tracked.sendInWsContext = AsyncResource.bind((payload: WSServerMessage) => {
      if (ws.readyState !== WebSocket.OPEN) return
      tracked.sendCount++
      ws.send(JSON.stringify(payload), (err) => {
        if (err) {
          tracked.lastSendError = err.message
          console.error('[DeviceHub] ws.send error:', err.message)
        } else {
          tracked.lastSendError = null
        }
      })
    })

    // Per-socket zero-DB in-memory ACK check bound directly to GET /ws's context:
    // If latestRecord has an un-ACKed version, pushes `sync` cleanly until ACKed.
    tracked.retryTimer = setInterval(() => {
      const latest = this.latestRecord
      if (!latest || ws.readyState !== WebSocket.OPEN) return
      if (
        latest.version > tracked.lastAckedVersion &&
        Date.now() - tracked.lastSentAtMs >= IN_MEMORY_ACK_RETRY_MS
      ) {
        tracked.lastSentVersion = latest.version
        tracked.lastSentAtMs = Date.now()
        tracked.sendInWsContext({
          type: 'sync',
          serverTime: new Date().toISOString(),
          version: latest.version,
          state: latest.state,
        })
      }
    }, IN_MEMORY_ACK_RETRY_MS)
    tracked.retryTimer.unref?.()

    this.devices.add(tracked)
    this.ensureSubscriptionsAndTimers()
    this.scheduleGracefulRotation(tracked)
    metric('ws.device_connections', 1)

    tracked.sendInWsContext({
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
      if (tracked.retryTimer) clearInterval(tracked.retryTimer)
      this.devices.delete(tracked)
      this.teardownSubscriptionsAndTimersIfIdle()
      void this.broadcastAdminStatus()
    })

    ws.on('error', (err) => {
      tracked.lastSendError = err.message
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
      tracked.sendInWsContext({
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
          if (updated) {
            tracked.lastAckedVersion = Math.max(
              tracked.lastAckedVersion,
              updated.lastAckedVersion
            )
            this.trackLatestRecord(updated)
            if (updated.version > updated.lastAckedVersion) {
              tracked.lastSentVersion = updated.version
              tracked.lastSentAtMs = Date.now()
              tracked.sendInWsContext({
                type: 'sync',
                serverTime: new Date().toISOString(),
                version: updated.version,
                state: updated.state,
              })
            }
          }
        }
        await this.broadcastAdminStatus(updated ?? undefined)
        break
      }

      case 'ack': {
        if (typeof msg.version === 'number' && Number.isFinite(msg.version)) {
          const updated = await this.stateService.acknowledgeVersion(
            msg.version
          )
          if (updated) {
            tracked.lastAckedVersion = Math.max(
              tracked.lastAckedVersion,
              updated.lastAckedVersion
            )
            tracked.lastSentVersion = Math.max(
              tracked.lastSentVersion,
              updated.lastAckedVersion
            )
            this.trackLatestRecord(updated)
            if (updated.version > updated.lastAckedVersion) {
              tracked.lastSentVersion = updated.version
              tracked.lastSentAtMs = Date.now()
              tracked.sendInWsContext({
                type: 'sync',
                serverTime: new Date().toISOString(),
                version: updated.version,
                state: updated.state,
              })
            }
          }
          metric('ws.device_acks', 1)
          await this.broadcastAdminStatus(updated ?? undefined)
        }
        break
      }

      case 'ping': {
        tracked.sendInWsContext({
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
          tracked.lastAckedVersion = updated.version
          this.trackLatestRecord(updated)
          tracked.sendInWsContext({
            type: 'state_accepted',
            serverTime: new Date().toISOString(),
            version: updated.version,
          })
          await this.broadcastAdminStatus(updated)
        }
        break
      }
    }
  }

  private async handleAdminConnection(ws: WebSocket): Promise<void> {
    const sendInWsContext = AsyncResource.bind((payload: WSServerMessage) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(payload))
      }
    })
    const tracked: TrackedAdminSocket = { ws, isAlive: true, sendInWsContext }
    this.admins.add(tracked)
    this.ensureSubscriptionsAndTimers()

    const record = this.enrichRecordWithLivePresence(
      await this.stateService.getRecord()
    )
    tracked.sendInWsContext({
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
          tracked.sendInWsContext({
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
          tracked.sendInWsContext({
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
   * Push a newly mutated AC state immediately to local WebSockets (bound to GET /ws context)
   * AND await Redis PUBLISH (~2 ms) so sibling serverless instances receive it immediately.
   */
  async publishCommand(
    record: ACStateRecord,
    actions: ACAction[]
  ): Promise<void> {
    this.trackLatestRecord(record, actions)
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
    this.trackLatestRecord(record, actions)
    const nowIso = new Date().toISOString()
    let deliveredCount = 0

    for (const dev of this.devices) {
      if (
        dev.ws.readyState === WebSocket.OPEN &&
        (record.version > dev.lastAckedVersion || actions.length > 0)
      ) {
        dev.lastSentVersion = record.version
        dev.lastSentAtMs = Date.now()
        dev.sendInWsContext({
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
    if (!event || !event.record) return
    if (event.instanceId === this.instanceId) {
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
      admin.sendInWsContext(payload)
    }
  }

  private ensureSubscriptionsAndTimers(): void {
    // 1. WebSocket TCP keepalive ping (costs 0 database commands)
    if (!this.heartbeatTimer) {
      this.heartbeatTimer = setInterval(() => {
        for (const dev of this.devices) {
          if (!dev.isAlive) {
            if (dev.retryTimer) clearInterval(dev.retryTimer)
            if (dev.rotationTimer) clearTimeout(dev.rotationTimer)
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
    //    with an automatic DB check ONLY if Pub/Sub is temporarily unsubscribed.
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
      this.trackLatestRecord(record)
      let pushed = false
      for (const dev of this.devices) {
        if (
          dev.ws.readyState === WebSocket.OPEN &&
          record.version > dev.lastAckedVersion
        ) {
          dev.lastSentVersion = record.version
          dev.lastSentAtMs = Date.now()
          dev.sendInWsContext({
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

  getDiagnostics(): {
    deviceConnected: boolean
    connectedDevices: ConnectedDeviceMeta[]
    adminWatchers: number
    realtimePubSub: boolean
    pubsub: ReturnType<StateEventBus['getDiagnostics']>
  } {
    return {
      deviceConnected: this.devices.size > 0,
      connectedDevices: Array.from(this.devices).map((d) => ({
        ...d.meta,
        lastSentVersion: d.lastSentVersion,
        lastAckedVersion: d.lastAckedVersion,
        sendCount: d.sendCount,
        lastSendError: d.lastSendError,
      })),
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
      if (dev.retryTimer) clearInterval(dev.retryTimer)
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
