import type { ACAction, ACStateRecord } from '../../shared/protocol.js'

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

export interface StatePubSubEvent {
  instanceId: string
  record: ACStateRecord
  actions: ACAction[]
}

export interface PubSubDiagnostics {
  isRealtime: boolean
  subscribed: boolean
  publishedCount: number
  receivedCount: number
  lastError: string | null
}

export interface StateEventBus {
  readonly isRealtime: boolean
  publish(event: StatePubSubEvent): Promise<void>
  subscribe(handler: (event: StatePubSubEvent) => void): () => void
  getDiagnostics(): PubSubDiagnostics
  close(): Promise<void>
}
