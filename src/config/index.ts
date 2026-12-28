import fs from 'node:fs'
import path from 'node:path'

/**
 * Load local .env / .env.local files automatically in local development
 * (On Vercel, environment variables are injected directly into process.env).
 */
function loadLocalEnvFiles(): void {
  for (const filename of ['.env.local', '.env']) {
    const fullPath = path.resolve(process.cwd(), filename)
    if (!fs.existsSync(fullPath)) continue
    try {
      if (typeof process.loadEnvFile === 'function') {
        process.loadEnvFile(fullPath)
      } else {
        const raw = fs.readFileSync(fullPath, 'utf8')
        for (const line of raw.split(/\r?\n/)) {
          const trimmed = line.trim()
          if (!trimmed || trimmed.startsWith('#')) continue
          const eqIdx = trimmed.indexOf('=')
          if (eqIdx <= 0) continue
          const key = trimmed.slice(0, eqIdx).trim()
          let val = trimmed.slice(eqIdx + 1).trim()
          if (
            (val.startsWith('"') && val.endsWith('"')) ||
            (val.startsWith("'") && val.endsWith("'"))
          ) {
            val = val.slice(1, -1)
          }
          if (process.env[key] === undefined) {
            process.env[key] = val
          }
        }
      }
    } catch {
      // Ignore optional local env parse errors
    }
  }
}

loadLocalEnvFiles()

function parseRedirectUris(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return []
  return raw
    .split(',')
    .map((u) => u.trim())
    .filter(Boolean)
}

export interface AppConfig {
  port: number
  nodeEnv: string
  admin: {
    email: string
    password: string
  }
  jwtSecret: string
  oauth: {
    clientId: string
    clientSecret: string
    redirectUris: string[]
  }
  storage: {
    redisUrl?: string
    upstashUrl?: string
    upstashToken?: string
    blobToken?: string
    blobAccess: 'public' | 'private'
  }
  mqtt: {
    apiUrl?: string
    appId?: string
    appSecret?: string
    webhookSecret: string
    topicPrefix: string
    deviceId: string
  }
}

export function getConfig(): AppConfig {
  return {
    port: Number(process.env.PORT || 3000),
    nodeEnv: process.env.NODE_ENV || 'development',
    admin: {
      email: process.env.ADMIN_EMAIL || 'admin@example.com',
      password: process.env.ADMIN_PASSWORD || 'changeme123',
    },
    jwtSecret:
      process.env.JWT_SECRET || 'your-secret-key-change-this-in-production',
    oauth: {
      clientId: process.env.OAUTH_CLIENT_ID || 'google-home-client',
      clientSecret:
        process.env.OAUTH_CLIENT_SECRET || 'your-client-secret-change-this',
      redirectUris: parseRedirectUris(process.env.OAUTH_REDIRECT_URIS),
    },
    storage: {
      redisUrl: process.env.REDIS_URL || process.env.KV_URL,
      upstashUrl:
        process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL,
      upstashToken:
        process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN,
      blobToken: process.env.BLOB_READ_WRITE_TOKEN,
      blobAccess:
        process.env.BLOB_ACCESS === 'private' ? 'private' : 'public',
    },
    mqtt: {
      apiUrl: process.env.MQTT_API_URL?.trim() || undefined,
      appId: process.env.MQTT_API_APP_ID?.trim() || undefined,
      appSecret: process.env.MQTT_API_APP_SECRET?.trim() || undefined,
      webhookSecret: process.env.MQTT_WEBHOOK_SECRET?.trim() || '',
      topicPrefix:
        (process.env.MQTT_TOPIC_PREFIX || 'acremote').replace(
          /^\/+|\/+$/g,
          ''
        ) || 'acremote',
      deviceId:
        (process.env.MQTT_DEVICE_ID || 'esp8266-lg-ac').trim() ||
        'esp8266-lg-ac',
    },
  }
}

/**
 * Google Smart Home AC_UNIT device definition.
 * Includes 'off' and 'on' in availableThermostatModes per Google's official AC_UNIT guide
 * so OnOff and TemperatureSetting traits never enter contradictory states.
 */
export const AC_DEVICE = {
  id: 'ac-unit-123',
  name: 'Air Conditioner',
  type: 'action.devices.types.AC_UNIT',
  traits: [
    'action.devices.traits.OnOff',
    'action.devices.traits.TemperatureSetting',
    'action.devices.traits.FanSpeed',
    'action.devices.traits.Toggles',
  ],
  attributes: {
    availableThermostatModes: ['off', 'cool', 'fan-only', 'dry', 'on'],
    thermostatTemperatureUnit: 'C',
    thermostatTemperatureRange: {
      minThresholdCelsius: 18,
      maxThresholdCelsius: 30,
    },
    availableFanSpeeds: {
      speeds: [
        {
          speed_name: 'low_key',
          speed_values: [{ speed_synonym: ['low', 'slow', 'quiet'], lang: 'en' }],
        },
        {
          speed_name: 'medium_key',
          speed_values: [{ speed_synonym: ['medium', 'mid', 'normal'], lang: 'en' }],
        },
        {
          speed_name: 'high_key',
          speed_values: [{ speed_synonym: ['high', 'fast', 'max'], lang: 'en' }],
        },
        {
          speed_name: 'auto_key',
          speed_values: [{ speed_synonym: ['auto', 'automatic'], lang: 'en' }],
        },
      ],
      ordered: true,
    },
    availableToggles: [
      {
        name: 'swing',
        name_values: [
          {
            name_synonym: ['swing', 'oscillate', 'oscillation'],
            lang: 'en',
          },
        ],
      },
      {
        name: 'high_cool',
        name_values: [
          {
            name_synonym: ['high cool', 'turbo', 'turbo cool', 'boost', 'jet'],
            lang: 'en',
          },
        ],
      },
      {
        name: 'light',
        name_values: [
          {
            name_synonym: ['light', 'display light', 'panel light'],
            lang: 'en',
          },
        ],
      },
    ],
  },
} as const
