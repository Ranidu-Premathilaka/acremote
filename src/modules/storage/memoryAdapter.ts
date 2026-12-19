import fs from 'node:fs'
import path from 'node:path'
import type { KVStorageAdapter, StoredEnvelope } from './types.js'

/**
 * In-memory KV adapter with optional local JSON file persistence for local development.
 * Used automatically when neither Upstash Redis nor Vercel Blob env vars are set.
 */
export class MemoryStorageAdapter implements KVStorageAdapter {
  public readonly name: 'local-file' | 'memory'
  private readonly map = new Map<string, StoredEnvelope<unknown>>()
  private readonly persistFilePath: string | null

  constructor(options?: { persistFilePath?: string | null }) {
    this.persistFilePath = options?.persistFilePath ?? null
    this.name = this.persistFilePath ? 'local-file' : 'memory'

    if (this.persistFilePath) {
      this.loadFromDisk()
    }
  }

  private loadFromDisk(): void {
    if (!this.persistFilePath) return
    try {
      if (!fs.existsSync(this.persistFilePath)) return
      const raw = fs.readFileSync(this.persistFilePath, 'utf8')
      const parsed = JSON.parse(raw) as Record<string, StoredEnvelope<unknown>>
      const now = Date.now()
      for (const [k, env] of Object.entries(parsed)) {
        if (env && (!env.exp || env.exp > now)) {
          this.map.set(k, env)
        }
      }
    } catch {
      // Ignore corrupt local dev store
    }
  }

  private flushToDisk(): void {
    if (!this.persistFilePath) return
    try {
      const dir = path.dirname(this.persistFilePath)
      fs.mkdirSync(dir, { recursive: true })
      const obj: Record<string, StoredEnvelope<unknown>> = {}
      const now = Date.now()
      for (const [k, env] of this.map.entries()) {
        if (!env.exp || env.exp > now) {
          obj[k] = env
        }
      }
      fs.writeFileSync(this.persistFilePath, JSON.stringify(obj, null, 2), 'utf8')
    } catch {
      // Ignore write failures on read-only filesystems
    }
  }

  async get<T>(key: string): Promise<T | null> {
    const entry = this.map.get(key)
    if (!entry) return null
    if (entry.exp && entry.exp <= Date.now()) {
      this.map.delete(key)
      this.flushToDisk()
      return null
    }
    return structuredClone(entry.v) as T
  }

  async set<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    const envelope: StoredEnvelope<T> = {
      v: structuredClone(value),
      ...(ttlSeconds && ttlSeconds > 0
        ? { exp: Date.now() + ttlSeconds * 1000 }
        : {}),
    }
    this.map.set(key, envelope)
    this.flushToDisk()
  }

  async delete(key: string): Promise<void> {
    this.map.delete(key)
    this.flushToDisk()
  }
}
