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

const HEARTBEAT_INTERVAL_MS = 25_000
const CROSS_INSTANCE_SYNC_INTERVAL_MS = 3_000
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
  private readonly wss: WebSocketServer
  private readonly devices = new Set<TrackedDeviceSocket>()
  private readonly admins = new Set<TrackedAdminSocket>()
  private heartbeatTimer: NodeJS.Timeout | null = null
  private syncTimer: NodeJS.Timeout | null = null

  constructor(
    private readonly authService: AuthService,
    private readonly stateService: ACStateService
  ) {
    this.wss = new WebSocketServer({ noServer: true })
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

    // 1. Check device secret header or query param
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

    // 2. Check admin JWT via cookie, Authorization header, or token query param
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

  private async handleDeviceConnection(
    ws: WebSocket,
    req: IncomingMessage
  ): Promise<void> {
    const nowIso = new Date().toISOString()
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
    this.ensureTimersRunning()
    this.scheduleGracefulRotation(tracked)
    metric('ws.device_connections', 1)

    // Record initial presence and send authoritative state immediately
    void this.stateService.recordDeviceHeartbeat(true)

    this.sendJson(ws, {
      type: 'welcome',
      serverTime: new Date().toISOString(),
      version: record.version,
      lastAckedVersion: record.lastAckedVersion,
      pendingSync: record.version > record.lastAckedVersion,
      state: record.state,
    })

    void this.broadcastAdminStatus()

    ws.on('pong', () => {
      tracked.isAlive = true
      tracked.meta.lastMessageAt = new Date().toISOString()
      void this.stateService.recordDeviceHeartbeat(false)
    })

    ws.on('message', (raw: RawData) => {
      tracked.isAlive = true
      tracked.meta.lastMessageAt = new Date().toISOString()
      void this.handleDeviceMessage(tracked, raw)
    })

    ws.on('close', () => {
      if (tracked.rotationTimer) clearTimeout(tracked.rotationTimer)
      this.devices.delete(tracked)
      this.stopTimersIfIdle()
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
        if (
          typeof msg.appliedVersion === 'number' &&
          msg.appliedVersion > 0
        ) {
          await this.stateService.acknowledgeVersion(msg.appliedVersion)
        } else {
          await this.stateService.recordDeviceHeartbeat(true)
        }
        await this.broadcastAdminStatus()
        break
      }

      case 'ack': {
        if (typeof msg.version === 'number' && Number.isFinite(msg.version)) {
          tracked.lastSentVersion = Math.max(
            tracked.lastSentVersion,
            msg.version
          )
          await this.stateService.acknowledgeVersion(msg.version)
          metric('ws.device_acks', 1)
          await this.broadcastAdminStatus()
        }
        break
      }

      case 'ping': {
        await this.stateService.recordDeviceHeartbeat(false)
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
    this.ensureTimersRunning()

    const record = await this.stateService.getRecord()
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
      this.stopTimersIfIdle()
    })

    ws.on('error', () => {
      // Handled by close
    })
  }

  /**
   * Gracefully rotate long-lived serverless WebSocket connections shortly before
   * Vercel Function maxDuration expires, avoiding abrupt 504 socket drops.
   */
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
   * Immediately push a newly mutated AC state & action delta to all connected ESP8266 sockets
   * and update any connected Admin Status UI tabs.
   */
  publishCommand(record: ACStateRecord, actions: ACAction[]): void {
    const nowIso = new Date().toISOString()
    let deliveredCount = 0

    for (const dev of this.devices) {
      if (dev.ws.readyState === WebSocket.OPEN) {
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

    metric('ws.commands_pushed', 1, {
      outcome: deliveredCount > 0 ? 'delivered_instant' : 'queued_for_sync',
    })

    void this.broadcastAdminStatus(record)
  }

  private async broadcastAdminStatus(
    existingRecord?: ACStateRecord
  ): Promise<void> {
    if (this.admins.size === 0) return
    const record = existingRecord ?? (await this.stateService.getRecord())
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

  private ensureTimersRunning(): void {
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
        this.stopTimersIfIdle()
      }, HEARTBEAT_INTERVAL_MS)
      this.heartbeatTimer.unref?.()
    }

    // Cross-instance sync safety net: if POST /fulfillment ever lands on a separate
    // serverless instance while a WebSocket is open here, detect version bump and push!
    if (!this.syncTimer && (this.devices.size > 0 || this.admins.size > 0)) {
      this.syncTimer = setInterval(() => {
        void this.checkCrossInstanceStateUpdates()
      }, CROSS_INSTANCE_SYNC_INTERVAL_MS)
      this.syncTimer.unref?.()
    }
  }

  private async checkCrossInstanceStateUpdates(): Promise<void> {
    if (this.devices.size === 0 && this.admins.size === 0) {
      this.stopTimersIfIdle()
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
      console.error('[DeviceHub] Cross-instance sync check failed:', err)
    }
  }

  private stopTimersIfIdle(): void {
    if (this.devices.size === 0 && this.admins.size === 0) {
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer)
        this.heartbeatTimer = null
      }
      if (this.syncTimer) {
        clearInterval(this.syncTimer)
        this.syncTimer = null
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
  } {
    return {
      deviceConnected: this.devices.size > 0,
      connectedDevices: Array.from(this.devices).map((d) => ({ ...d.meta })),
      adminWatchers: this.admins.size,
    }
  }

  async close(): Promise<void> {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    if (this.syncTimer) clearInterval(this.syncTimer)
    this.heartbeatTimer = null
    this.syncTimer = null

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
