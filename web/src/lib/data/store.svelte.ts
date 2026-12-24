/**
 * App state (Svelte 5 runes). Offline-first: everything is read from IndexedDB, then refreshed from the server
 * when online. Personal data exists only with an access token; without one nothing is stored on the server.
 */
import { predict, train, type DifficultyModel, type TrainingRow } from '../core/model'
import {
  api, ApiError, setApiToken, type PieceMeta, type PieceStateRecord, type RatingRecord, type ServerConfig,
  type SessionRecord, type Stamped, type SyncState,
} from './api'
import { clearPersonal, db, kvDel, kvGet, kvSet } from './local'

export type Mode = 'wait' | 'follow' | 'listen'
export type HandsSel = 'both' | 'R' | 'L'
export type InputSource = 'auto' | 'mic' | 'midi' | 'keyboard'

export interface Settings {
  mode: Mode
  hands: HandsSel
  showKeyboard: boolean
  noteNames: boolean
  keyNames: boolean
  fingering: boolean
  metronome: boolean
  countIn: boolean
  countInBars: number
  chordWindowMs: number
  /** App plays the hands you are not playing. */
  accompany: boolean
  /** In Follow mode, also play your own hands quietly as a guide. */
  guide: boolean
  guideVolume: number
  volume: number
  metronomeVolume: number
  input: InputSource
  speedUp: boolean
  speedUpStepPct: number
  speedUpStartPct: number
  zoom: number
  colorR: string
  colorL: string
  /** Self-sound filtering (experimental, needs calibration). */
  selfFilter: boolean
  backupCalibration: boolean
  usePracticeInModel: boolean
  drillLevel: number
  drillMode: 'wait' | 'follow'
}

export const DEFAULT_SETTINGS: Settings = {
  mode: 'wait', hands: 'both', showKeyboard: true, noteNames: false, keyNames: false, fingering: true,
  metronome: false, countIn: true, countInBars: 1, chordWindowMs: 100, accompany: true, guide: false,
  guideVolume: 0.35, volume: 0.9, metronomeVolume: 0.6, input: 'auto', speedUp: false, speedUpStepPct: 5,
  speedUpStartPct: 70, zoom: 1, colorR: '#2f6fed', colorL: '#e8762c', selfFilter: true, backupCalibration: false,
  usePracticeInModel: true, drillLevel: 1, drillMode: 'wait',
}

export interface PieceState {
  tempoPct: number
  loop: { from: number; to: number } | null // measure indices, inclusive
  bookmarks: number[]
}

export const DEFAULT_PIECE_STATE: PieceState = { tempoPct: 100, loop: null, bookmarks: [] }

const nowS = () => Date.now() / 1000

class Store {
  ready = $state(false)
  online = $state(typeof navigator === 'undefined' ? true : navigator.onLine)
  token = $state<string | null>(null)
  tokenCreatedAt = $state<number | null>(null)
  quota = $state<Record<string, number> | null>(null)
  config = $state<ServerConfig | null>(null)
  settings = $state<Settings>({ ...DEFAULT_SETTINGS })
  pieces = $state<PieceMeta[]>([])
  ratings = $state<Record<string, RatingRecord>>({})
  sessions = $state<SessionRecord[]>([])
  pieceStates = $state<Record<string, PieceStateRecord>>({})
  model = $state<DifficultyModel | null>(null)
  cached = $state<Record<string, { version: number; pinned: boolean }>>({})
  syncing = $state(false)
  lastSyncAt = $state<number | null>(null)
  lastError = $state<string | null>(null)
  private settingsAt = 0
  private modelAt = 0
  private syncTimer: number | null = null
  private pendingSync: number | null = null

  async init(): Promise<void> {
    window.addEventListener('online', () => {
      this.online = true
      void this.refresh()
    })
    window.addEventListener('offline', () => (this.online = false))
    const d = await db()
    this.token = (await kvGet<string>('token')) ?? null
    setApiToken(this.token)
    const s = await kvGet<Stamped<Partial<Settings>>>('settings')
    if (s && this.token) {
      this.settings = { ...DEFAULT_SETTINGS, ...s.value }
      this.settingsAt = s.updatedAt
    }
    const m = await kvGet<Stamped<DifficultyModel>>('model')
    if (m && this.token) (this.model = m.value), (this.modelAt = m.updatedAt)
    this.pieces = sortPieces(await d.getAll('pieces'))
    for (const r of await d.getAll('ratings')) this.ratings[r.pieceId] = r
    this.sessions = (await d.getAll('sessions')).sort((a, b) => a.startedAt - b.startedAt)
    for (const p of await d.getAll('pieceState')) this.pieceStates[p.pieceId] = p
    for (const sc of await d.getAll('scores')) this.cached[sc.id] = { version: sc.version, pinned: sc.pinned }
    this.ready = true
    void this.refresh()
    this.syncTimer = window.setInterval(() => void this.sync(), 5 * 60 * 1000)
  }

  // ---------------------------------------------------------------- server refresh

  async refresh(): Promise<void> {
    if (!this.online) return
    try {
      this.config ??= await api.config()
      if (this.token) {
        const me = await api.me()
        this.tokenCreatedAt = me.createdAt
        this.quota = me.quota
      }
      await this.refreshPieces()
      await this.sync()
      this.lastError = null
    } catch (e) {
      this.handleError(e)
    }
  }

  async refreshPieces(): Promise<void> {
    const list = await api.pieces()
    const d = await db()
    const tx = d.transaction('pieces', 'readwrite')
    await tx.store.clear()
    for (const p of list) await tx.store.put(p)
    await tx.done
    this.pieces = sortPieces(list)
    this.recomputePredictions()
  }

  private handleError(e: unknown): void {
    if (e instanceof ApiError && e.status === 401 && this.token) {
      this.lastError = 'This access token is not valid on the server (deleted or rotated elsewhere).'
      return
    }
    if (e instanceof TypeError) {
      this.online = false // network failure
      return
    }
    this.lastError = e instanceof Error ? e.message : String(e)
  }

  // ---------------------------------------------------------------- scores (offline cache)

  async score(id: string): Promise<string> {
    const d = await db()
    const meta = this.pieces.find((p) => p.id === id)
    const cached = await d.get('scores', id)
    if (cached && (!this.online || !meta || cached.version === meta.version)) return cached.xml
    try {
      const xml = await api.score(id)
      await d.put('scores', { id, version: meta?.version ?? 1, xml, pinned: cached?.pinned ?? false, cachedAt: nowS() })
      this.cached[id] = { version: meta?.version ?? 1, pinned: cached?.pinned ?? false }
      return xml
    } catch (e) {
      if (cached) return cached.xml
      throw e
    }
  }

  async setPinned(id: string, pinned: boolean): Promise<void> {
    if (pinned) await this.score(id)
    const d = await db()
    const sc = await d.get('scores', id)
    if (sc) {
      sc.pinned = pinned
      await d.put('scores', sc)
      this.cached[id] = { version: sc.version, pinned }
    }
  }

  // ---------------------------------------------------------------- settings & per-piece state

  async saveSettings(patch: Partial<Settings>): Promise<void> {
    this.settings = { ...this.settings, ...patch }
    if (!this.token) return // anonymous: kept for this visit only
    this.settingsAt = nowS()
    await kvSet('settings', { value: $state.snapshot(this.settings), updatedAt: this.settingsAt })
    this.scheduleSync()
  }

  pieceState(id: string): PieceState {
    return { ...DEFAULT_PIECE_STATE, ...(this.pieceStates[id]?.value as Partial<PieceState> | undefined) }
  }

  async savePieceState(id: string, patch: Partial<PieceState>): Promise<void> {
    const rec: PieceStateRecord = { pieceId: id, value: { ...this.pieceState(id), ...patch }, updatedAt: nowS() }
    this.pieceStates[id] = rec
    if (!this.token) return
    const d = await db()
    await d.put('pieceState', $state.snapshot(rec) as PieceStateRecord)
    await d.put('outbox', { key: `ps:${id}`, kind: 'pieceState', ref: id, at: Date.now() + Math.random() })
    this.scheduleSync()
  }

  // ---------------------------------------------------------------- sessions (stats)

  async addSession(rec: Omit<SessionRecord, 'id'>): Promise<SessionRecord> {
    const full: SessionRecord = { id: crypto.randomUUID(), ...rec }
    this.sessions = [...this.sessions, full]
    if (this.token) {
      const d = await db()
      await d.put('sessions', full)
      await d.put('outbox', { key: `s:${full.id}`, kind: 'session', ref: full.id, at: Date.now() + Math.random() })
      this.recomputePredictions()
      this.scheduleSync(2000)
    }
    return full
  }

  // ---------------------------------------------------------------- difficulty ratings & personal model

  async rate(pieceId: string, manual: number | null): Promise<void> {
    const prev = this.ratings[pieceId]
    const rec: RatingRecord = {
      pieceId, manual, ratedAt: nowS(), predicted: prev?.predicted ?? null, predictedAt: prev?.predictedAt ?? 0,
      modelVersion: prev?.modelVersion ?? null,
    }
    this.ratings[pieceId] = rec
    if (!this.token) return
    const d = await db()
    await d.put('ratings', rec)
    await d.put('outbox', { key: `r:${pieceId}`, kind: 'rating', ref: pieceId, at: Date.now() + Math.random() })
    this.retrain()
    this.scheduleSync()
  }

  /** Clean-step ratio of the latest session on a piece, used as an optional model input. */
  practiceSignal(pieceId: string): number | null {
    for (let i = this.sessions.length - 1; i >= 0; i--) {
      const s = this.sessions[i]
      if (s.pieceId === pieceId && typeof s.data.cleanRatio === 'number') return s.data.cleanRatio as number
    }
    return null
  }

  trainingRows(): TrainingRow[] {
    const rows: TrainingRow[] = []
    for (const p of this.pieces) {
      const r = this.ratings[p.id]
      if (!r || r.manual == null || !p.features || p.difficultyAuto == null) continue
      rows.push({ features: p.features, auto: p.difficultyAuto, manual: r.manual, ratedAt: r.ratedAt,
                  cleanRatio: this.practiceSignal(p.id) })
    }
    return rows
  }

  retrain(): void {
    const m = train(this.trainingRows(), { usePractice: this.settings.usePracticeInModel })
    this.model = m
    this.modelAt = nowS()
    if (this.token) void kvSet('model', { value: $state.snapshot(m), updatedAt: this.modelAt })
    this.recomputePredictions(true)
  }

  recomputePredictions(persist = false): void {
    const m = this.model
    for (const p of this.pieces) {
      if (!p.features || p.difficultyAuto == null) continue
      const prev = this.ratings[p.id]
      const predicted = m ? predict(m, p.features, p.difficultyAuto, this.practiceSignal(p.id)) : null
      if (prev?.predicted === predicted && prev?.modelVersion === (m?.version ?? null)) continue
      const rec: RatingRecord = {
        pieceId: p.id, manual: prev?.manual ?? null, ratedAt: prev?.ratedAt ?? 0, predicted,
        predictedAt: nowS(), modelVersion: m?.version ?? null,
      }
      this.ratings[p.id] = rec
      if (persist && this.token) {
        void (async () => {
          const d = await db()
          await d.put('ratings', $state.snapshot(rec) as RatingRecord)
          await d.put('outbox', { key: `r:${p.id}`, kind: 'rating', ref: p.id, at: Date.now() + Math.random() })
        })()
      }
    }
  }

  /** The difficulty used for sorting: predicted if available, else your rating, else the estimate. */
  difficultyOf(p: PieceMeta): number | null {
    const r = this.ratings[p.id]
    return r?.predicted ?? r?.manual ?? p.difficultyAuto
  }

  // ---------------------------------------------------------------- sync

  scheduleSync(delay = 4000): void {
    if (!this.token) return
    if (this.pendingSync !== null) window.clearTimeout(this.pendingSync)
    this.pendingSync = window.setTimeout(() => {
      this.pendingSync = null
      void this.sync()
    }, delay)
  }

  private syncRun: Promise<void> | null = null
  private syncAgain = false

  /** Runs a sync; a call during a running sync runs one more afterwards (and resolves after it). */
  sync(): Promise<void> {
    if (this.syncRun) {
      this.syncAgain = true
      return this.syncRun.then(() => (this.syncRun ? this.syncRun : undefined))
    }
    this.syncRun = (async () => {
      do {
        this.syncAgain = false
        await this.syncOnce()
      } while (this.syncAgain)
    })().finally(() => (this.syncRun = null))
    return this.syncRun
  }

  private async syncOnce(): Promise<void> {
    if (!this.token || !this.online) return
    this.syncing = true
    try {
      const d = await db()
      const outbox = await d.getAll('outbox')
      const body: Partial<SyncState> = { sessions: [], ratings: [], pieceState: [] }
      for (const o of outbox) {
        if (o.kind === 'session') {
          const s = await d.get('sessions', o.ref)
          if (s) body.sessions!.push(s)
        } else if (o.kind === 'rating') {
          const r = await d.get('ratings', o.ref)
          if (r) body.ratings!.push(r)
        } else {
          const p = await d.get('pieceState', o.ref)
          if (p) body.pieceState!.push(p)
        }
      }
      if (this.settingsAt) body.settings = { value: $state.snapshot(this.settings) as unknown as Record<string, unknown>, updatedAt: this.settingsAt }
      if (this.modelAt) body.model = { value: $state.snapshot(this.model), updatedAt: this.modelAt }
      if (this.settings.backupCalibration) {
        const cal = await kvGet<Stamped<unknown>>('calibration')
        if (cal) body.calibration = cal
      }
      const state = await api.sync(body)
      const tx = d.transaction('outbox', 'readwrite')
      for (const o of outbox) {
        // Only remove entries that did not change while the request was running.
        const cur = await tx.store.get(o.key)
        if (cur && cur.at === o.at) await tx.store.delete(o.key)
      }
      await tx.done
      await this.merge(state)
      this.lastSyncAt = Date.now()
    } catch (e) {
      this.handleError(e)
    } finally {
      this.syncing = false
    }
  }

  private async merge(state: SyncState): Promise<void> {
    const d = await db()
    for (const s of state.sessions) await d.put('sessions', s)
    this.sessions = (await d.getAll('sessions')).sort((a, b) => a.startedAt - b.startedAt)
    for (const r of state.ratings) {
      const mine = this.ratings[r.pieceId]
      const merged: RatingRecord = { ...r }
      if (mine && mine.ratedAt > r.ratedAt) (merged.manual = mine.manual), (merged.ratedAt = mine.ratedAt)
      if (mine && mine.predictedAt > r.predictedAt) {
        merged.predicted = mine.predicted
        merged.predictedAt = mine.predictedAt
        merged.modelVersion = mine.modelVersion
      }
      this.ratings[r.pieceId] = merged
      await d.put('ratings', merged)
    }
    for (const p of state.pieceState) {
      const mine = this.pieceStates[p.pieceId]
      if (!mine || mine.updatedAt <= p.updatedAt) {
        this.pieceStates[p.pieceId] = p
        await d.put('pieceState', p)
      }
    }
    if (state.settings && state.settings.updatedAt > this.settingsAt) {
      this.settings = { ...DEFAULT_SETTINGS, ...(state.settings.value as Partial<Settings>) }
      this.settingsAt = state.settings.updatedAt
      await kvSet('settings', state.settings)
    }
    if (state.model && state.model.updatedAt > this.modelAt) {
      this.model = state.model.value as DifficultyModel | null
      this.modelAt = state.model.updatedAt
      await kvSet('model', state.model)
    }
    if (state.calibration && !(await kvGet('calibration'))) await kvSet('calibration', state.calibration)
  }

  // ---------------------------------------------------------------- token management

  async useToken(t: string): Promise<void> {
    setApiToken(t.trim())
    try {
      const me = await api.me()
      this.tokenCreatedAt = me.createdAt
      this.quota = me.quota
    } catch (e) {
      setApiToken(this.token)
      throw e
    }
    this.token = t.trim()
    await kvSet('token', this.token)
    this.settingsAt = 0
    this.modelAt = 0
    await this.refresh()
  }

  async createToken(adminToken?: string): Promise<string> {
    const { token } = await api.createToken(adminToken)
    // Keep what was set up during this visit.
    const settings = $state.snapshot(this.settings)
    await this.useToken(token)
    await this.saveSettings(settings)
    return token
  }

  async rotateToken(): Promise<string> {
    await this.sync()
    const { token } = await api.rotate()
    this.token = token
    setApiToken(token)
    await kvSet('token', token)
    return token
  }

  async forgetToken(): Promise<void> {
    await this.sync()
    this.token = null
    setApiToken(null)
    await kvDel('token')
    await clearPersonal()
    this.sessions = []
    this.ratings = {}
    this.pieceStates = {}
    this.model = null
    this.quota = null
    this.settings = { ...DEFAULT_SETTINGS }
    await this.refreshPieces().catch(() => {})
  }

  async deleteToken(): Promise<void> {
    await api.deleteToken()
    this.token = null
    setApiToken(null)
    await kvDel('token')
    await clearPersonal()
    this.sessions = []
    this.ratings = {}
    this.pieceStates = {}
    this.model = null
    this.settings = { ...DEFAULT_SETTINGS }
    await this.refreshPieces().catch(() => {})
  }

  // ---------------------------------------------------------------- imports

  async upload(file: File, title: string, composer: string): Promise<PieceMeta> {
    const p = await api.upload(file, title, composer)
    await this.refreshPieces()
    this.pollUntilDone(p.id)
    return p
  }

  pollUntilDone(id: string): void {
    const tick = async () => {
      try {
        const p = await api.piece(id)
        const i = this.pieces.findIndex((x) => x.id === id)
        if (i >= 0) this.pieces[i] = p
        if (p.status === 'queued' || p.status === 'processing') {
          window.setTimeout(tick, 2500)
        } else {
          await this.refreshPieces()
          if (this.token) this.quota = (await api.me()).quota
        }
      } catch {
        window.setTimeout(tick, 8000)
      }
    }
    window.setTimeout(tick, 1500)
  }

  async retry(id: string): Promise<void> {
    await api.retry(id)
    await this.refreshPieces()
    this.pollUntilDone(id)
  }

  /** Editor save: stores the new MusicXML on the server and in the local cache. */
  async saveScore(id: string, xml: string): Promise<void> {
    const p = await api.saveScore(id, xml)
    const d = await db()
    const pinned = this.cached[id]?.pinned ?? false
    await d.put('scores', { id, version: p.version, xml, pinned, cachedAt: nowS() })
    this.cached[id] = { version: p.version, pinned }
    await this.refreshPieces()
    this.pollUntilDone(id)
  }

  async deletePiece(id: string): Promise<void> {
    await api.deletePiece(id)
    const d = await db()
    await d.delete('scores', id)
    delete this.cached[id]
    await this.refreshPieces()
  }
}

function sortPieces(list: PieceMeta[]): PieceMeta[] {
  return [...list].sort((a, b) => a.title.localeCompare(b.title))
}

export const store = new Store()
