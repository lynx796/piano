/** IndexedDB storage: everything needed to practise offline, plus an outbox of changes to sync. */
import { openDB, type DBSchema, type IDBPDatabase } from 'idb'
import type { PieceMeta, PieceStateRecord, RatingRecord, SessionRecord } from './api'

interface PianoDB extends DBSchema {
  kv: { key: string; value: unknown }
  pieces: { key: string; value: PieceMeta }
  scores: { key: string; value: { id: string; version: number; xml: string; pinned: boolean; cachedAt: number } }
  sessions: { key: string; value: SessionRecord }
  ratings: { key: string; value: RatingRecord }
  pieceState: { key: string; value: PieceStateRecord }
  outbox: { key: string; value: { key: string; kind: 'session' | 'rating' | 'pieceState'; ref: string; at?: number } }
}

let dbp: Promise<IDBPDatabase<PianoDB>> | null = null

export function db(): Promise<IDBPDatabase<PianoDB>> {
  if (!dbp) {
    dbp = openDB<PianoDB>('piano', 1, {
      upgrade(d) {
        d.createObjectStore('kv')
        d.createObjectStore('pieces', { keyPath: 'id' })
        d.createObjectStore('scores', { keyPath: 'id' })
        d.createObjectStore('sessions', { keyPath: 'id' })
        d.createObjectStore('ratings', { keyPath: 'pieceId' })
        d.createObjectStore('pieceState', { keyPath: 'pieceId' })
        d.createObjectStore('outbox', { keyPath: 'key' })
      },
    })
  }
  return dbp
}

export async function kvGet<T>(key: string): Promise<T | undefined> {
  return (await (await db()).get('kv', key)) as T | undefined
}

export async function kvSet(key: string, value: unknown): Promise<void> {
  await (await db()).put('kv', value, key)
}

export async function kvDel(key: string): Promise<void> {
  await (await db()).delete('kv', key)
}

/** Remove everything personal (on "forget token" / token deletion). Cached starter scores stay. */
export async function clearPersonal(): Promise<void> {
  const d = await db()
  const tx = d.transaction(['sessions', 'ratings', 'pieceState', 'outbox', 'pieces', 'scores', 'kv'], 'readwrite')
  await Promise.all([
    tx.objectStore('sessions').clear(),
    tx.objectStore('ratings').clear(),
    tx.objectStore('pieceState').clear(),
    tx.objectStore('outbox').clear(),
  ])
  for (const p of await tx.objectStore('pieces').getAll()) {
    if (!p.starter) {
      await tx.objectStore('pieces').delete(p.id)
      await tx.objectStore('scores').delete(p.id)
    }
  }
  for (const k of ['settings', 'model', 'calibrationBackupAt']) await tx.objectStore('kv').delete(k)
  await tx.done
}
