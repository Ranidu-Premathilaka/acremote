import { Redis } from '@upstash/redis'
import type { KVStorageAdapter } from './types.js'

const KEY_PREFIX = 'acremote:'

export class UpstashRedisAdapter implements KVStorageAdapter {
  public readonly name = 'upstash-redis' as const
  private readonly redis: Redis

  constructor(url: string, token: string) {
    this.redis = new Redis({ url, token })
  }

  private prefix(key: string): string {
    return `${KEY_PREFIX}${key}`
  }

  async get<T>(key: string): Promise<T | null> {
    const data = await this.redis.get<T>(this.prefix(key))
    return data ?? null
  }

  async set<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    const fullKey = this.prefix(key)
    if (ttlSeconds && ttlSeconds > 0) {
      await this.redis.set(fullKey, value, { ex: Math.ceil(ttlSeconds) })
    } else {
      await this.redis.set(fullKey, value)
    }
  }

  async delete(key: string): Promise<void> {
    await this.redis.del(this.prefix(key))
  }
}
