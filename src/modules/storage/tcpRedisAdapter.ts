import { Redis, type RedisOptions } from 'ioredis'
import type { KVStorageAdapter } from './types.js'

const KEY_PREFIX = 'acremote:'

/**
 * Module-scoped singleton Redis command clients keyed by URL.
 * Ensures a warm Vercel instance reuses 1 TCP socket across concurrent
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
