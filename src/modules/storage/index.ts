import path from 'node:path'
import type { AppConfig } from '../../config/index.js'
import { VercelBlobAdapter } from './blobAdapter.js'
import { MemoryStorageAdapter } from './memoryAdapter.js'
import { UpstashRedisAdapter } from './redisAdapter.js'
import type { KVStorageAdapter } from './types.js'

/**
 * Auto-detects the best configured durable storage adapter:
 * 1. Upstash Redis (UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN)
 * 2. Vercel Blob (BLOB_READ_WRITE_TOKEN)
 * 3. Local JSON-backed memory store for zero-config local development
 */
export function createStorageAdapter(config: AppConfig): KVStorageAdapter {
  if (config.storage.upstashUrl && config.storage.upstashToken) {
    return new UpstashRedisAdapter(
      config.storage.upstashUrl,
      config.storage.upstashToken
    )
  }

  if (config.storage.blobToken) {
    return new VercelBlobAdapter(config.storage.blobToken)
  }

  const isServerless = Boolean(process.env.VERCEL)
  if (isServerless || config.nodeEnv === 'test') {
    if (isServerless) {
      console.warn(
        '⚠️ No UPSTASH_REDIS_REST_URL or BLOB_READ_WRITE_TOKEN configured on Vercel; falling back to ephemeral memory storage.'
      )
    }
    return new MemoryStorageAdapter({ persistFilePath: null })
  }

  const localStorePath = path.resolve(process.cwd(), '.data', 'local-kv.json')
  return new MemoryStorageAdapter({ persistFilePath: localStorePath })
}

export type { KVStorageAdapter } from './types.js'
export { MemoryStorageAdapter } from './memoryAdapter.js'
export { UpstashRedisAdapter } from './redisAdapter.js'
export { VercelBlobAdapter } from './blobAdapter.js'
