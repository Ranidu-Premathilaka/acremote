import { waitUntil } from '@vercel/functions'
import type { KVStorageAdapter, StorageBackendName } from './types.js'

const EPHEMERAL_TTL_THRESHOLD_SECONDS = 900 // <= 15m (e.g. 10m one-time OAuth codes)

/**
 * Read-Through / Write-Through Tiered Storage:
 * - L1 (`fast`): Redis (RAM-only TCP Redis or Upstash REST) for ~2ms reads & writes
 * - L2 (`durable`): Vercel Blob for permanent persistence across Redis RAM resets or outages
 *
 * Behavior:
 * - `get`: Reads L1 Redis first. On cache miss (or transient Redis failure), falls back to
 *   L2 Vercel Blob and automatically re-warms L1 Redis.
 * - `set`: Updates L1 Redis immediately (~2ms) and flushes durable keys to L2 Vercel Blob
 *   asynchronously via Vercel `waitUntil()` so HTTP/Google Home responses never block on Blob I/O.
 */
export class TieredStorageAdapter implements KVStorageAdapter {
  public readonly name: StorageBackendName
  private readonly pendingOps = new Set<Promise<void>>()

  constructor(
    public readonly fast: KVStorageAdapter,
    public readonly durable: KVStorageAdapter,
    name: StorageBackendName = 'redis+blob'
  ) {
    this.name = name
  }

  private scheduleBackground(op: Promise<void>): void {
    const guarded = op
      .catch((err) => {
        console.error('[TieredStorageAdapter] Background L2 sync error:', err)
      })
      .finally(() => {
        this.pendingOps.delete(guarded)
      })

    this.pendingOps.add(guarded)
    waitUntil(guarded)
  }

  async get<T>(key: string): Promise<T | null> {
    let fastErrored = false
    try {
      const cached = await this.fast.get<T>(key)
      if (cached !== null) {
        return cached
      }
    } catch (err) {
      fastErrored = true
      console.warn(
        `[TieredStorageAdapter] L1 read failed for "${key}", falling back to L2:`,
        err
      )
    }

    const persisted = await this.durable.get<T>(key)
    if (persisted !== null && !fastErrored) {
      // Re-warm L1 Redis cache in background so subsequent reads hit RAM
      this.scheduleBackground(this.fast.set(key, persisted))
    }
    return persisted
  }

  async set<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    const isEphemeral =
      typeof ttlSeconds === 'number' &&
      ttlSeconds > 0 &&
      ttlSeconds <= EPHEMERAL_TTL_THRESHOLD_SECONDS

    let fastSucceeded = false
    try {
      await this.fast.set(key, value, ttlSeconds)
      fastSucceeded = true
    } catch (err) {
      console.warn(
        `[TieredStorageAdapter] L1 write failed for "${key}", writing synchronously to L2:`,
        err
      )
    }

    if (!fastSucceeded) {
      // Failover: ensure durable L2 write succeeds synchronously when L1 is unreachable
      await this.durable.set(key, value, ttlSeconds)
      return
    }

    // Short-lived one-time tokens (like 10m OAuth auth codes) live solely in L1 when healthy
    if (isEphemeral) {
      return
    }

    // Durable keys (AC state, OAuth refresh grants) persist to L2 via waitUntil()
    this.scheduleBackground(this.durable.set(key, value, ttlSeconds))
  }

  async delete(key: string): Promise<void> {
    try {
      await this.fast.delete(key)
    } catch (err) {
      console.warn(`[TieredStorageAdapter] L1 delete failed for "${key}":`, err)
    }
    this.scheduleBackground(this.durable.delete(key))
  }

  async flushPendingWrites(): Promise<void> {
    if (this.pendingOps.size > 0) {
      await Promise.allSettled(Array.from(this.pendingOps))
    }
  }

  async close(): Promise<void> {
    await this.flushPendingWrites()
    await this.fast.close?.()
    await this.durable.close?.()
  }
}
