import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express, { type Express } from 'express'
import { type AppConfig, getConfig } from './config/index.js'
import { ACStateService } from './modules/ac-state/stateService.js'
import { createAuthRoutes } from './modules/auth/authRoutes.js'
import { AuthService } from './modules/auth/authService.js'
import { createDashboardRoutes } from './modules/dashboard/dashboardRoutes.js'
import { createFulfillmentRoutes } from './modules/google-home/fulfillmentRoutes.js'
import {
  createMqttWebhookRoutes,
  MqttPublisher,
  type MqttPublishTransport,
  PresenceService,
} from './modules/mqtt/index.js'
import { createOAuthRoutes } from './modules/oauth/oauthRoutes.js'
import { OAuthService } from './modules/oauth/oauthService.js'
import {
  createStorageAdapter,
  type KVStorageAdapter,
} from './modules/storage/index.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

export interface ACRemoteServerBundle {
  app: Express
  server: http.Server
  config: AppConfig
  storage: KVStorageAdapter
  authService: AuthService
  oauthService: OAuthService
  stateService: ACStateService
  presenceService: PresenceService
  mqttPublisher: MqttPublisher
  close: () => Promise<void>
}

export function createACRemoteServer(options?: {
  app?: Express
  config?: AppConfig
  storage?: KVStorageAdapter
  mqttTransport?: MqttPublishTransport
}): ACRemoteServerBundle {
  const app = options?.app ?? express()
  const config = options?.config ?? getConfig()
  const storage = options?.storage ?? createStorageAdapter(config)

  const authService = new AuthService(config)
  const oauthService = new OAuthService(config, storage)
  const stateService = new ACStateService(storage)
  const presenceService = new PresenceService(storage, config.mqtt.deviceId)
  const mqttPublisher = new MqttPublisher(config, options?.mqttTransport)

  app.disable('x-powered-by')
  app.use(express.json({ limit: '64kb' }))
  app.use(express.urlencoded({ extended: false, limit: '64kb' }))

  // Serve static assets locally (on Vercel, public/** is served directly by the CDN)
  if (!process.env.VERCEL) {
    app.use(express.static(path.resolve(__dirname, '..', 'public')))
  }

  // Modular route mounting
  app.use('/api/auth', createAuthRoutes(authService))
  app.use('/oauth', createOAuthRoutes(authService, oauthService))
  app.use(
    '/api/mqtt/webhook',
    createMqttWebhookRoutes({
      config,
      stateService,
      presenceService,
      mqttPublisher,
    })
  )
  app.use(
    '/fulfillment',
    createFulfillmentRoutes(oauthService, stateService, mqttPublisher)
  )
  app.use(
    '/',
    createDashboardRoutes({
      config,
      storage,
      authService,
      stateService,
      presenceService,
      mqttPublisher,
    })
  )

  const server = http.createServer(app)

  const close = async (): Promise<void> => {
    await storage.close?.()
    if (server.listening) {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      })
    }
  }

  return {
    app,
    server,
    config,
    storage,
    authService,
    oauthService,
    stateService,
    presenceService,
    mqttPublisher,
    close,
  }
}
