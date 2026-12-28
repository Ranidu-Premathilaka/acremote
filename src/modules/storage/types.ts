export type StorageBackendName =
  | 'redis+blob'
  | 'upstash+blob'
  | 'tcp-redis'
  | 'upstash-redis'
  | 'vercel-blob'
  | 'local-file'
  | 'memory'

export interface KVStorageAdapter {
  readonly name: StorageBackendName
  get<T>(key: string): Promise<T | null>
  set<T>(key: string, value: T, ttlSeconds?: number): Promise<void>
  delete(key: string): Promise<void>
  close?(): Promise<void>
}

export interface StoredEnvelope<T> {
  v: T
  exp?: number // Unix epoch ms
}
