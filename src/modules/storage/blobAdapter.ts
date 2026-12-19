import { BlobNotFoundError, del, head, list, put } from '@vercel/blob'
import type { KVStorageAdapter, StoredEnvelope } from './types.js'

const BLOB_KEY_PREFIX = 'kv-v2/'

function sanitizeKeyToPathname(key: string): string {
  const safe = key.replace(/[^a-zA-Z0-9._/-]/g, '_')
  return `${BLOB_KEY_PREFIX}${safe}.json`
}

/**
 * Fixed Vercel Blob KV storage adapter:
 * - Overwrites deterministically (`addRandomSuffix: false, allowOverwrite: true`)
 * - Uses `head()` metadata `uploadedAt` timestamp as a cache-buster query param so
 *   edge CDN cache (`cacheControlMaxAge: 60` minimum in @vercel/blob v2) never returns stale reads
 * - Avoids cross-instance stale in-memory caching
 */
export class VercelBlobAdapter implements KVStorageAdapter {
  public readonly name = 'vercel-blob' as const

  constructor(private readonly token: string) {}

  async get<T>(key: string): Promise<T | null> {
    const pathname = sanitizeKeyToPathname(key)
    try {
      const meta = await head(pathname, { token: this.token })
      const sep = meta.url.includes('?') ? '&' : '?'
      const bustUrl = `${meta.url}${sep}_ts=${meta.uploadedAt.getTime()}`

      const res = await fetch(bustUrl, {
        cache: 'no-store',
        headers: { 'Cache-Control': 'no-cache, no-store, must-revalidate' },
      })
      if (!res.ok) return null

      const parsed = (await res.json()) as StoredEnvelope<T>
      if (!parsed || typeof parsed !== 'object' || !('v' in parsed)) {
        return null
      }
      if (parsed.exp && parsed.exp <= Date.now()) {
        await this.delete(key)
        return null
      }
      return parsed.v
    } catch (err) {
      if (err instanceof BlobNotFoundError) {
        return null
      }
      console.error(`[VercelBlobAdapter] Error reading key "${key}":`, err)
      return null
    }
  }

  async set<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    const pathname = sanitizeKeyToPathname(key)
    const envelope: StoredEnvelope<T> = {
      v: value,
      ...(ttlSeconds && ttlSeconds > 0
        ? { exp: Date.now() + ttlSeconds * 1000 }
        : {}),
    }

    await put(pathname, JSON.stringify(envelope), {
      access: 'public',
      token: this.token,
      addRandomSuffix: false,
      allowOverwrite: true,
      cacheControlMaxAge: 60,
      contentType: 'application/json',
    })
  }

  async delete(key: string): Promise<void> {
    const pathname = sanitizeKeyToPathname(key)
    try {
      await del(pathname, { token: this.token })
    } catch (err) {
      if (!(err instanceof BlobNotFoundError)) {
        console.error(`[VercelBlobAdapter] Error deleting key "${key}":`, err)
      }
    }
  }

  /**
   * Backward-compatible reader for legacy v1 blobs (e.g. `oauth-refresh/<uuid>.json`)
   * so an existing Google Home account link continues working without re-linking.
   */
  async getLegacyRawJson<T>(legacyPathname: string): Promise<T | null> {
    try {
      const { blobs } = await list({
        prefix: legacyPathname,
        limit: 5,
        token: this.token,
      })
      if (blobs.length === 0) return null
      // Sort newest first (fixing the old v1 bug where blobs[0] was oldest!)
      const newest = [...blobs].sort(
        (a, b) => b.uploadedAt.getTime() - a.uploadedAt.getTime()
      )[0]
      const sep = newest.url.includes('?') ? '&' : '?'
      const res = await fetch(
        `${newest.url}${sep}_ts=${newest.uploadedAt.getTime()}`,
        { cache: 'no-store' }
      )
      if (!res.ok) return null
      return (await res.json()) as T
    } catch {
      return null
    }
  }
}
