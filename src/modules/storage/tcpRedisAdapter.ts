import { Redis, type RedisOptions } from 'ioredis'
import type {
  KVStorageAdapter,
  PubSubDiagnostics,
  StateEventBus,
  StatePubSubEvent,
} from './types.js'

const KEY_PREFIX = 'acremote:'
const PUBSUB_CHANNEL = 'acremote:state-events'
const SUBSCRIBER_IDLE_GRACE_MS = 5_000

/**
 * Module-scoped singleton Redis command clients keyed by URL.
 * Ensures a warm Vercel Fluid Compute instance reuses 1 TCP socket across concurrent
 * requests instead of opening new connections against Redis Cloud's 30-connection cap.
 */
const sharedCommandClients = new Map<string, Redis>()
let sigtermRegistered = false

function buildCommandOptions(url: string): RedisOptions {
  const isTls = url.startsWith('rediss://')
  return {
    lazyConnect: true,
    maxRetriesPerRequest: 2,
    connectTimeout: 4_000,
    keepAlive: 30_000,
    enableReadyCheck: true,
    ...(isTls ? { tls: {} } : {}),
  }
}

function buildSubscriberOptions(url: string): RedisOptions {
  const isTls = url.startsWith('rediss://')
  return {
    // Subscriber sockets must connect eagerly and never abort subscribe retries
    lazyConnect: false,
    maxRetriesPerRequest: null,
    connectTimeout: 6_000,
    keepAlive: 15_000,
    enableReadyCheck: false,
    ...(isTls ? { tls: {} } : {}),
  }
}

function getOrCreateCommandClient(redisUrl: string): Redis {
  let client = sharedCommandClients.get(redisUrl)
  if (!client) {
    client = new Redis(redisUrl, buildCommandOptions(redisUrl))
    client.on('error', (err) => {
      console.error('[TcpRedis] Connection error:', err.message)
    })
    sharedCommandClients.set(redisUrl, client)

    if (!sigtermRegistered) {
      sigtermRegistered = true
      process.once('SIGTERM', () => {
        for (const c of sharedCommandClients.values()) {
          c.disconnect()
        }
        sharedCommandClients.clear()
      })
    }
  }
  return client
}

export class TcpRedisAdapter implements KVStorageAdapter {
  public readonly name = 'tcp-redis' as const
  private readonly client: Redis

  constructor(private readonly redisUrl: string) {
    this.client = getOrCreateCommandClient(redisUrl)
  }

  private prefix(key: string): string {
    return `${KEY_PREFIX}${key}`
  }

  async get<T>(key: string): Promise<T | null> {
    const raw = await this.client.get(this.prefix(key))
    if (raw === null) return null
    try {
      return JSON.parse(raw) as T
    } catch {
      return null
    }
  }

  async set<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    const fullKey = this.prefix(key)
    const serialized = JSON.stringify(value)
    if (ttlSeconds && ttlSeconds > 0) {
      await this.client.set(fullKey, serialized, 'EX', Math.ceil(ttlSeconds))
    } else {
      await this.client.set(fullKey, serialized)
    }
  }

  async delete(key: string): Promise<void> {
    await this.client.del(this.prefix(key))
  }
}

/**
 * Native Redis SUBSCRIBE / PUBLISH event bus over REDIS_URL:
 * - Publishing reuses the singleton command client (0 extra TCP connections).
 * - Subscribing opens at most 1 dedicated subscriber socket ONLY while a WebSocket
 *   is actively connected, re-subscribing automatically on every `ready` event so
 *   transient disconnects never leave the channel unsubscribed.
 */
export class RedisPubSubBus implements StateEventBus {
  public readonly isRealtime = true
  private readonly pubClient: Redis
  private subClient: Redis | null = null
  private readonly handlers = new Set<(event: StatePubSubEvent) => void>()
  private idleCloseTimer: NodeJS.Timeout | null = null
  private subscribed = false
  private publishedCount = 0
  private receivedCount = 0
  private lastError: string | null = null

  constructor(private readonly redisUrl: string) {
    this.pubClient = getOrCreateCommandClient(redisUrl)
  }

  async publish(event: StatePubSubEvent): Promise<void> {
    try {
      await this.pubClient.publish(PUBSUB_CHANNEL, JSON.stringify(event))
      this.publishedCount++
      this.lastError = null
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.lastError = `publish: ${msg}`
      console.error('[RedisPubSubBus] Publish failed:', msg)
    }
  }

  subscribe(handler: (event: StatePubSubEvent) => void): () => void {
    if (this.idleCloseTimer) {
      clearTimeout(this.idleCloseTimer)
      this.idleCloseTimer = null
    }

    this.handlers.add(handler)
    this.ensureSubscriberConnected()

    return () => {
      this.handlers.delete(handler)
      if (this.handlers.size === 0 && !this.idleCloseTimer) {
        this.idleCloseTimer = setTimeout(() => {
          this.idleCloseTimer = null
          if (this.handlers.size === 0) {
            this.teardownSubscriber()
          }
        }, SUBSCRIBER_IDLE_GRACE_MS)
        this.idleCloseTimer.unref?.()
      }
    }
  }

  private ensureSubscriberConnected(): void {
    if (this.subClient) return

    const sub = new Redis(this.redisUrl, buildSubscriberOptions(this.redisUrl))
    this.subClient = sub

    const subscribeChannel = () => {
      sub
        .subscribe(PUBSUB_CHANNEL)
        .then(() => {
          this.subscribed = true
          this.lastError = null
        })
        .catch((err) => {
          this.subscribed = false
          const msg = err instanceof Error ? err.message : String(err)
          this.lastError = `subscribe: ${msg}`
          console.error('[RedisPubSubBus] Subscribe error:', msg)
        })
    }

    sub.on('ready', () => {
      subscribeChannel()
    })

    sub.on('close', () => {
      this.subscribed = false
    })

    sub.on('error', (err) => {
      this.subscribed = false
      this.lastError = err.message
      console.error('[RedisPubSubBus] Subscriber error:', err.message)
    })

    sub.on('message', (channel: string, message: string) => {
      if (channel !== PUBSUB_CHANNEL) return
      this.receivedCount++
      try {
        const parsed = JSON.parse(message) as StatePubSubEvent
        for (const h of this.handlers) {
          h(parsed)
        }
      } catch {
        // Ignore malformed pub/sub frames
      }
    })

    // Trigger initial subscribe immediately (and 'ready' re-subscribes on reconnects)
    subscribeChannel()
  }

  private teardownSubscriber(): void {
    if (!this.subClient) return
    const sub = this.subClient
    this.subClient = null
    this.subscribed = false
    sub.unsubscribe(PUBSUB_CHANNEL).catch(() => {})
    sub.disconnect()
  }

  getDiagnostics(): PubSubDiagnostics {
    return {
      isRealtime: true,
      subscribed: this.subscribed,
      publishedCount: this.publishedCount,
      receivedCount: this.receivedCount,
      lastError: this.lastError,
    }
  }

  async close(): Promise<void> {
    if (this.idleCloseTimer) {
      clearTimeout(this.idleCloseTimer)
      this.idleCloseTimer = null
    }
    this.handlers.clear()
    this.teardownSubscriber()
  }
}

export class NoopEventBus implements StateEventBus {
  public readonly isRealtime = false
  async publish(_event: StatePubSubEvent): Promise<void> {}
  subscribe(_handler: (event: StatePubSubEvent) => void): () => void {
    return () => {}
  }
  getDiagnostics(): PubSubDiagnostics {
    return {
      isRealtime: false,
      subscribed: false,
      publishedCount: 0,
      receivedCount: 0,
      lastError: null,
    }
  }
  async close(): Promise<void> {}
}
