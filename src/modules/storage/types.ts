export interface KVStorageAdapter {
  readonly name: 'upstash-redis' | 'vercel-blob' | 'local-file' | 'memory'
  get<T>(key: string): Promise<T | null>
  set<T>(key: string, value: T, ttlSeconds?: number): Promise<void>
  delete(key: string): Promise<void>
}

export interface StoredEnvelope<T> {
  v: T
  exp?: number // Unix epoch ms
}
