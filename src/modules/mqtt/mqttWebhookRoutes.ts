import { metric } from '@vercel/functions'
import { Router, type Request, type Response } from 'express'
import type { AppConfig } from '../../config/index.js'
import type { ACState } from '../../shared/protocol.js'
import type { ACStateService } from '../ac-state/stateService.js'
import { safeEqualStrings } from '../auth/authService.js'
import type { MqttPublisher } from './mqttPublisher.js'
import type { PresenceService } from './presenceService.js'

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function normalizeTimestamp(raw: unknown): string {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    // Handle both Unix seconds and milliseconds
    const ms = raw < 10_000_000_000 ? raw * 1000 : raw
    const d = new Date(ms)
    if (!Number.isNaN(d.getTime())) return d.toISOString()
  }
  if (typeof raw === 'string' && raw.trim()) {
    const asNum = Number(raw)
    if (Number.isFinite(asNum)) {
      const ms = asNum < 10_000_000_000 ? asNum * 1000 : asNum
      const d = new Date(ms)
      if (!Number.isNaN(d.getTime())) return d.toISOString()
    }
    const d = new Date(raw)
    if (!Number.isNaN(d.getTime())) return d.toISOString()
  }
  return new Date().toISOString()
}

function parsePayloadObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      return {}
    }
  }
  return {}
}

function extractWebhookSecret(req: Request): string | null {
  const headerSecret = req.headers['x-webhook-secret']
  if (typeof headerSecret === 'string' && headerSecret.trim()) {
    return headerSecret.trim()
  }
  const authHeader = req.headers.authorization
  if (authHeader?.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim()
    if (token) return token
  }
  return null
}

function sanitizeDeviceId(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim()
  if (!trimmed) return fallback
  return trimmed.slice(0, 64)
}

export function createMqttWebhookRoutes(deps: {
  config: AppConfig
  stateService: ACStateService
  presenceService: PresenceService
  mqttPublisher: MqttPublisher
}): Router {
  const router = Router()
  const upTopicPattern = new RegExp(
    `^${escapeRegex(deps.config.mqtt.topicPrefix)}/([^/]+)/up/([^/]+)$`
  )

  router.post('/', async (req: Request, res: Response) => {
    const candidateSecret = extractWebhookSecret(req)
    if (
      !deps.config.mqtt.webhookSecret ||
      !candidateSecret ||
      !safeEqualStrings(candidateSecret, deps.config.mqtt.webhookSecret)
    ) {
      metric('mqtt.webhook_auth_rejected', 1)
      res.status(401).json({ error: 'Unauthorized' })
      return
    }

    const body =
      req.body && typeof req.body === 'object'
        ? (req.body as Record<string, unknown>)
        : {}

    const event = typeof body.event === 'string' ? body.event.trim() : ''
    const topic = typeof body.topic === 'string' ? body.topic.trim() : ''
    const clientid =
      typeof body.clientid === 'string'
        ? body.clientid.trim()
        : typeof body.from === 'string'
          ? body.from.trim()
          : ''
    const reason = typeof body.reason === 'string' ? body.reason.trim() : null
    const eventTimeIso = normalizeTimestamp(body.timestamp ?? body.received_at)
    const payloadObj = parsePayloadObject(body.payload)

    const topicMatch = topic ? upTopicPattern.exec(topic) : null
    const topicDeviceId = topicMatch?.[1]
    const upAction = topicMatch?.[2]

    const deviceId = sanitizeDeviceId(
      topicDeviceId || payloadObj.deviceId || clientid,
      deps.config.mqtt.deviceId
    )

    try {
      // 1. Presence events from EMQX Rule 2
      if (
        event === 'client.connected' ||
        event === 'client_connected' ||
        event === '$events/client_connected'
      ) {
        await deps.presenceService.recordConnected(deviceId, eventTimeIso)
        metric('mqtt.presence_events', 1, { event: 'connected' })
        res.status(200).json({ ok: true, handled: 'client_connected', deviceId })
        return
      }

      if (
        event === 'client.disconnected' ||
        event === 'client_disconnected' ||
        event === '$events/client_disconnected'
      ) {
        await deps.presenceService.recordDisconnected(
          deviceId,
          reason,
          eventTimeIso
        )
        metric('mqtt.presence_events', 1, { event: 'disconnected' })
        res
          .status(200)
          .json({ ok: true, handled: 'client_disconnected', deviceId })
        return
      }

      // 2. Uplink MQTT messages from EMQX Rule 1
      switch (upAction) {
        case 'hello': {
          const firmwareVersion =
            typeof payloadObj.firmwareVersion === 'string'
              ? payloadObj.firmwareVersion
              : undefined
          const rssi =
            typeof payloadObj.rssi === 'number' &&
            Number.isFinite(payloadObj.rssi)
              ? payloadObj.rssi
              : null

          await deps.presenceService.recordDeviceActivity(deviceId, {
            firmwareVersion,
            rssi,
            seenAtIso: eventTimeIso,
            markOnline: true,
          })

          let updated = null
          if (
            typeof payloadObj.appliedVersion === 'number' &&
            Number.isFinite(payloadObj.appliedVersion) &&
            payloadObj.appliedVersion > 0
          ) {
            updated = await deps.stateService.acknowledgeVersion(
              payloadObj.appliedVersion
            )
          }

          const current = updated ?? (await deps.stateService.getRecord())
          if (current.version > current.lastAckedVersion) {
            await deps.mqttPublisher.publishCommand(current, [], { deviceId })
          }

          res.status(200).json({
            ok: true,
            handled: 'hello',
            version: current.version,
            lastAckedVersion: current.lastAckedVersion,
          })
          return
        }

        case 'ack': {
          const rssi =
            typeof payloadObj.rssi === 'number' &&
            Number.isFinite(payloadObj.rssi)
              ? payloadObj.rssi
              : null

          await deps.presenceService.recordDeviceActivity(deviceId, {
            rssi,
            seenAtIso: eventTimeIso,
            markOnline: true,
          })

          let updated = null
          if (
            typeof payloadObj.version === 'number' &&
            Number.isFinite(payloadObj.version)
          ) {
            updated = await deps.stateService.acknowledgeVersion(
              payloadObj.version
            )
          }

          metric('mqtt.device_acks', 1)
          res.status(200).json({
            ok: true,
            handled: 'ack',
            version: updated?.version ?? null,
            lastAckedVersion: updated?.lastAckedVersion ?? null,
          })
          return
        }

        case 'report_state': {
          const rssi =
            typeof payloadObj.rssi === 'number' &&
            Number.isFinite(payloadObj.rssi)
              ? payloadObj.rssi
              : null

          await deps.presenceService.recordDeviceActivity(deviceId, {
            rssi,
            seenAtIso: eventTimeIso,
            markOnline: true,
          })

          if (!payloadObj.state || typeof payloadObj.state !== 'object') {
            res.status(400).json({ error: 'Missing state object' })
            return
          }

          const reportId =
            typeof payloadObj.reportId === 'number' &&
            Number.isSafeInteger(payloadObj.reportId) &&
            payloadObj.reportId > 0
              ? payloadObj.reportId
              : undefined

          const updated = await deps.stateService.patchState(
            payloadObj.state as Partial<ACState>,
            'device'
          )

          // Always republish retained desired state so the broker never stays stale
          // and the ESP8266 receives acceptedReportId to clear localDirty cleanly.
          await deps.mqttPublisher.publishCommand(updated, [], {
            deviceId,
            acceptedReportId: reportId,
          })

          metric('mqtt.device_state_reports', 1)
          res.status(200).json({
            ok: true,
            handled: 'report_state',
            version: updated.version,
            acceptedReportId: reportId ?? null,
          })
          return
        }

        default: {
          res.status(200).json({ ok: true, handled: 'ignored' })
          return
        }
      }
    } catch (err) {
      console.error('[MqttWebhook] Error processing webhook:', err)
      res.status(500).json({ error: 'Webhook processing error' })
    }
  })

  return router
}
