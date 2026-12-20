import path from 'node:path'
import type { AppConfig } from '../../config/index.js'
import { VercelBlobAdapter } from './blobAdapter.js'
import { MemoryStorageAdapter } from './memoryAdapter.js'
import { UpstashRedisAdapter } from './redisAdapter.js'
import {
  NoopEventBus,
  RedisPubSubBus,
  TcpRedisAdapter,
} from './tcpRedisAdapter.js'
import { TieredStorageAdapter } from './tieredAdapter.js'
import type { KVStorageAdapter, StateEventBus } from './types.js'

/**
 * Auto-detects the best storage & realtime event bus architecture:
 * 1. REDIS_URL + BLOB_READ_WRITE_TOKEN -> Tiered (L1 TCP Redis + L2 Vercel Blob)
 * 2. UPSTASH_REDIS_REST_URL + BLOB_READ_WRITE_TOKEN -> Tiered (L1 Upstash + L2 Vercel Blob)
 * 3. REDIS_URL alone -> TCP Redis
 * 4. UPSTASH_REDIS_REST_URL alone -> Upstash REST Redis
 * 5. BLOB_READ_WRITE_TOKEN alone -> Vercel Blob
 * 6. Fallback -> Local JSON file (dev) or in-memory (tests)
 */
export function createStorageAdapter(config: AppConfig): KVStorageAdapter {
  const blob = config.storage.blobToken
    ? new VercelBlobAdapter(config.storage.blobToken)
    : null

  const hasUpstashRest = Boolean(
    config.storage.upstashUrl && config.storage.upstashToken
  )

  // Prefer standard TCP REDIS_URL when provided (unless UPSTASH_REDIS_REST_URL is also set
  // from the same Upstash integration, in which case TCP REDIS_URL still works for both KV & Pub/Sub;
  // using TcpRedisAdapter when REDIS_URL is present avoids Upstash REST HTTP overhead too!)
  if (config.storage.redisUrl) {
    const tcpRedis = new TcpRedisAdapter(config.storage.redisUrl)
    return blob
      ? new TieredStorageAdapter(tcpRedis, blob, 'redis+blob')
      : tcpRedis
  }

  if (hasUpstashRest) {
    const upstash = new UpstashRedisAdapter(
      config.storage.upstashUrl!,
      config.storage.upstashToken!
    )
    return blob
      ? new TieredStorageAdapter(upstash, blob, 'upstash+blob')
      : upstash
  }

  if (blob) {
    return blob
  }

  const isServerless = Boolean(process.env.VERCEL)
  if (isServerless || config.nodeEnv === 'test') {
    if (isServerless) {
      console.warn(
        '⚠️ No REDIS_URL, UPSTASH_REDIS_REST_URL, or BLOB_READ_WRITE_TOKEN configured; using ephemeral memory storage.'
      )
    }
    return new MemoryStorageAdapter({ persistFilePath: null })
  }

  const localStorePath = path.resolve(process.cwd(), '.data', 'local-kv.json')
  return new MemoryStorageAdapter({ persistFilePath: localStorePath })
}

export function createStateEventBus(config: AppConfig): StateEventBus {
  if (config.storage.redisUrl) {
    return new RedisPubSubBus(config.storage.redisUrl)
  }
  return new NoopEventBus()
}

export function extractBlobAdapter(
  storage: KVStorageAdapter
): VercelBlobAdapter | null {
  if (storage instanceof VercelBlobAdapter) {
    return storage
  }
  if (
    storage instanceof TieredStorageAdapter &&
    storage.durable instanceof VercelBlobAdapter
  ) {
    return storage.durable
  }
  return null
}

export type {
  KVStorageAdapter,
  StateEventBus,
  StatePubSubEvent,
  StorageBackendName,
} from './types.js'
export { MemoryStorageAdapter } from './memoryAdapter.js'
export { UpstashRedisAdapter } from './redisAdapter.js'
export { VercelBlobAdapter } from './blobAdapter.js'
export {
  NoopEventBus,
  RedisPubSubBus,
  TcpRedisAdapter,
} from './tcpRedisAdapter.js'
export { TieredStorageAdapter } from './tieredAdapter.js'
