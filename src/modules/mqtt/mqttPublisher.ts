import { metric } from '@vercel/functions'
import type { AppConfig } from '../../config/index.js'
import type {
  ACAction,
  ACStateRecord,
  MqttDesiredPayload,
} from '../../shared/protocol.js'
import type { CommandPublisher } from '../google-home/fulfillmentRoutes.js'

const PUBLISH_TIMEOUT_MS = 5_000

export interface MqttPublishRequest {
  topic: string
  payload: string
  qos: 0 | 1 | 2
  retain: boolean
  payload_encoding: 'plain'
}

export type MqttPublishTransport = (req: MqttPublishRequest) => Promise<void>

export interface MqttPublisherDiagnostics {
  configured: boolean
  desiredTopic: string
  apiHost: string | null
  publishCount: number
  lastPublishAt: string | null
  lastPublishError: string | null
}

/**
 * Normalizes EMQX Cloud Serverless API base URLs to the v5 publish endpoint:
 * - `https://host:8443`                -> `https://host:8443/api/v5/publish`
 * - `https://host:8443/api/v5`         -> `https://host:8443/api/v5/publish`
 * - `https://host:8443/api/v5/publish` -> `https://host:8443/api/v5/publish`
 */
export function resolveEmqxPublishUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '')
  if (trimmed.endsWith('/publish')) {
    return trimmed
  }
  if (trimmed.endsWith('/api/v5')) {
    return `${trimmed}/publish`
  }
  return `${trimmed}/api/v5/publish`
}

export class MqttPublisher implements CommandPublisher {
  private warnedUnconfigured = false
  private publishCount = 0
  private lastPublishAt: string | null = null
  private lastPublishError: string | null = null

  constructor(
    private readonly config: AppConfig,
    private readonly transport?: MqttPublishTransport
  ) {}

  get isConfigured(): boolean {
    return Boolean(
      this.transport ||
        (this.config.mqtt.apiUrl &&
          this.config.mqtt.appId &&
          this.config.mqtt.appSecret)
    )
  }

  getDesiredTopic(deviceId = this.config.mqtt.deviceId): string {
    return `${this.config.mqtt.topicPrefix}/${deviceId}/down/desired`
  }

  async publishCommand(
    record: ACStateRecord,
    actions: ACAction[],
    options?: { deviceId?: string; acceptedReportId?: number }
  ): Promise<void> {
    const topic = this.getDesiredTopic(options?.deviceId)
    const desired: MqttDesiredPayload = {
      version: record.version,
      state: record.state,
      actions,
      updatedBy: record.updatedBy,
      ...(typeof options?.acceptedReportId === 'number' &&
      options.acceptedReportId > 0
        ? { acceptedReportId: options.acceptedReportId }
        : {}),
      serverTime: new Date().toISOString(),
    }

    const request: MqttPublishRequest = {
      topic,
      payload: JSON.stringify(desired),
      qos: 1,
      retain: true,
      payload_encoding: 'plain',
    }

    if (!this.isConfigured) {
      if (!this.warnedUnconfigured) {
        this.warnedUnconfigured = true
        console.warn(
          '[MqttPublisher] MQTT_API_URL, MQTT_API_APP_ID, or MQTT_API_APP_SECRET is not set; skipping publish.'
        )
      }
      metric('mqtt.publish', 1, { outcome: 'unconfigured' })
      return
    }

    try {
      if (this.transport) {
        await this.transport(request)
      } else {
        await this.sendViaEmqxApi(request)
      }
      this.publishCount++
      this.lastPublishAt = new Date().toISOString()
      this.lastPublishError = null
      metric('mqtt.publish', 1, { outcome: 'success' })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.lastPublishError = message
      metric('mqtt.publish', 1, { outcome: 'error' })
      console.error('[MqttPublisher] Publish failed:', message)
      throw err
    }
  }

  private async sendViaEmqxApi(request: MqttPublishRequest): Promise<void> {
    const publishUrl = resolveEmqxPublishUrl(this.config.mqtt.apiUrl!)
    const credentials = Buffer.from(
      `${this.config.mqtt.appId!}:${this.config.mqtt.appSecret!}`
    ).toString('base64')

    const response = await fetch(publishUrl, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${credentials}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(PUBLISH_TIMEOUT_MS),
    })

    if (!response.ok) {
      let detail = ''
      try {
        detail = (await response.text()).slice(0, 240)
      } catch {
        // Ignore response body read failure
      }
      throw new Error(
        `EMQX publish failed with HTTP ${response.status}${detail ? `: ${detail}` : ''}`
      )
    }
  }

  getDiagnostics(): MqttPublisherDiagnostics {
    let apiHost: string | null = null
    if (this.config.mqtt.apiUrl) {
      try {
        apiHost = new URL(this.config.mqtt.apiUrl).host
      } catch {
        apiHost = null
      }
    }

    return {
      configured: this.isConfigured,
      desiredTopic: this.getDesiredTopic(),
      apiHost,
      publishCount: this.publishCount,
      lastPublishAt: this.lastPublishAt,
      lastPublishError: this.lastPublishError,
    }
  }
}
