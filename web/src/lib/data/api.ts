/** HTTP client for the piano server. Only ever talks to its own origin. */

export interface Features {
  [k: string]: number
}

export interface PieceMeta {
  id: string
  title: string
  composer: string
  starter: boolean
  status: 'queued' | 'processing' | 'ready' | 'error'
  error: string | null
  sourceKind: string | null
  sourceName: string | null
  difficultyAuto: number | null
  difficultyRef: number | null
  features: Features | null
  createdAt: number
  updatedAt: number
  version: number
}

export interface SessionRecord {
  id: string
  pieceId: string | null
  kind: 'practice' | 'drill'
  mode: string | null
  startedAt: number // seconds
  durationS: number
  data: Record<string, unknown>
}

export interface RatingRecord {
  pieceId: string
  manual: number | null
  ratedAt: number
  predicted: number | null
  predictedAt: number
  modelVersion: string | null
}

export interface Stamped<T> {
  value: T
  updatedAt: number
}

export interface PieceStateRecord {
  pieceId: string
  value: Record<string, unknown>
  updatedAt: number
}

export interface SyncState {
  sessions: SessionRecord[]
  ratings: RatingRecord[]
  settings: Stamped<Record<string, unknown>> | null
  model: Stamped<unknown> | null
  calibration: Stamped<unknown> | null
  pieceState: PieceStateRecord[]
}

export interface ServerConfig {
  tokenCreation: 'admin' | 'open'
  maxUploadMb: number
  importKinds: string[]
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

let token: string | null = null

export function setApiToken(t: string | null): void {
  token = t
}

async function req<T>(method: string, path: string, body?: BodyInit | object, extra: HeadersInit = {}): Promise<T> {
  const headers: Record<string, string> = { ...(extra as Record<string, string>) }
  if (token) headers['Authorization'] = `Bearer ${token}`
  let payload: BodyInit | undefined
  if (body instanceof FormData || typeof body === 'string' || body instanceof Blob) payload = body
  else if (body !== undefined) {
    payload = JSON.stringify(body)
    headers['Content-Type'] = 'application/json'
  }
  const res = await fetch(`/api${path}`, { method, headers, body: payload, cache: 'no-store' })
  if (!res.ok) {
    let msg = res.statusText
    try {
      const j = await res.json()
      msg = typeof j.detail === 'string' ? j.detail : JSON.stringify(j.detail)
    } catch {
      /* not json */
    }
    throw new ApiError(res.status, msg)
  }
  const ct = res.headers.get('content-type') ?? ''
  if (ct.includes('application/json')) return (await res.json()) as T
  return (await res.text()) as unknown as T
}

export const api = {
  config: () => req<ServerConfig>('GET', '/config'),
  createToken: (adminToken?: string) =>
    req<{ token: string }>('POST', '/tokens', undefined, adminToken ? { 'X-Admin-Token': adminToken } : {}),
  me: () => req<{ createdAt: number; quota: Record<string, number> }>('GET', '/me'),
  rotate: () => req<{ token: string }>('POST', '/tokens/rotate'),
  deleteToken: () => req<{ deleted: boolean }>('DELETE', '/tokens/me'),
  pieces: () => req<PieceMeta[]>('GET', '/pieces'),
  piece: (id: string) => req<PieceMeta>('GET', `/pieces/${id}`),
  score: (id: string) => req<string>('GET', `/pieces/${id}/score.musicxml`),
  saveScore: (id: string, xml: string) =>
    req<PieceMeta>('PUT', `/pieces/${id}/score.musicxml`, xml, { 'Content-Type': 'application/vnd.recordare.musicxml+xml' }),
  upload: (file: File, title: string, composer: string) => {
    const fd = new FormData()
    fd.append('file', file)
    fd.append('title', title)
    fd.append('composer', composer)
    return req<PieceMeta>('POST', '/pieces', fd)
  },
  patchPiece: (id: string, p: { title?: string; composer?: string }) => req<PieceMeta>('PATCH', `/pieces/${id}`, p),
  deletePiece: (id: string) => req<{ deleted: boolean }>('DELETE', `/pieces/${id}`),
  retry: (id: string) => req<PieceMeta>('POST', `/pieces/${id}/retry`),
  sync: (body: Partial<SyncState>) => req<SyncState>('POST', '/sync', body),
  midiUrl: (id: string) => `/api/pieces/${id}/score.mid`,
  async download(path: string, filename: string): Promise<void> {
    const res = await fetch(`/api${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} })
    if (!res.ok) throw new ApiError(res.status, res.statusText)
    const url = URL.createObjectURL(await res.blob())
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 5000)
  },
}
