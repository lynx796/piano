/**
 * One practice run: ties the score view, an engine (Wait / Follow), the transport (count-in, metronome,
 * app-played hands) and the note input together.
 */
import { FollowEngine, WaitEngine, expectedOf, type StepResult } from '../core/engine'
import { summarize, type Summary } from '../core/review'
import type { Hand, NoteEvent, Timeline } from '../core/types'
import { clickGrid, msPerBeat } from '../core/types'
import { playNote } from '../audio/sampler'
import { Metronome, Transport, click } from '../audio/transport'
import { noteBus } from '../input/bus'
import type { ScoreView } from '../score/ScoreView'

export const COLORS = { hit: '#1f9d55', wrong: '#d64545', timing: '#c77d00', missed: '#d64545' }

export interface SessionConfig {
  mode: 'wait' | 'follow' | 'listen'
  hands: Set<Hand>
  tempoFactor: number
  fromStep: number
  toStep: number
  countInBars: number
  metronome: boolean
  metronomeVolume: number
  chordWindowMs: number
  accompany: boolean
  guide: boolean
  guideVolume: number
  handColors: Record<Hand, string>
}

export interface SessionCallbacks {
  /** Notes to press next, per hand (for the keyboard hint). */
  onExpected(notes: { midi: number; hand: Hand; finger?: number }[]): void
  onBeat(count: number, countIn: boolean): void
  onFeedback(f: { kind: 'hit' | 'wrong' | 'early' | 'late' | 'ok' | 'not-together' | 'miss'; midi?: number; devMs?: number }): void
  onFinished(summary: Summary, results: StepResult[]): void
}

export class PracticeSession {
  private engineWait: WaitEngine | null = null
  private engineFollow: FollowEngine | null = null
  private transport: Transport | null = null
  private metronome: Metronome | null = null
  private raf = 0
  private unsub: (() => void) | null = null
  private lastShown = -2
  private stopped = false
  private accompanyStops: (() => void)[] = []
  private countInTimers: number[] = []
  readonly startedAt = Date.now()

  constructor(
    readonly view: ScoreView,
    readonly tl: Timeline,
    readonly cfg: SessionConfig,
    readonly cb: SessionCallbacks,
  ) {}

  get otherHands(): Set<Hand> {
    return new Set((['L', 'R'] as Hand[]).filter((h) => !this.cfg.hands.has(h)))
  }

  start(): void {
    this.view.clearColors()
    if (this.cfg.mode === 'wait') this.startWait()
    else this.startTimed()
  }

  // ------------------------------------------------------------------------------------------- Wait mode

  private startWait(): void {
    const c = this.cfg
    this.engineWait = new WaitEngine(this.tl, {
      hands: c.hands, tempoFactor: c.tempoFactor, chordWindowMs: c.chordWindowMs, from: c.fromStep, to: c.toStep,
    })
    const begin = () => {
      if (this.stopped) return
      this.showWaitStep()
      this.unsub = noteBus.on((e) => this.onWaitNote(e))
      if (c.metronome) {
        const bar = this.tl.measureStarts.findLastIndex((s) => s <= (this.engineWait!.current?.beat ?? 0) + 1e-6)
        const grid = clickGrid(this.tl.timeSigs[Math.max(0, bar)] ?? { num: 4, den: 4 })
        const clickBpm = (this.tl.bpm * c.tempoFactor) / grid.clickBeats
        this.metronome = new Metronome(clickBpm, grid.clicks, c.metronomeVolume, (n) => this.cb.onBeat(n, false))
        this.metronome.start()
      }
    }
    if (c.countInBars > 0) this.countIn(begin)
    else begin()
  }

  /** Visual + audible count-in for Wait mode (there is no running transport there). */
  private countIn(then: () => void): void {
    const first = this.tl.steps[this.cfg.fromStep]
    const bar = this.tl.measureStarts.findLastIndex((s) => s <= (first?.beat ?? 0) + 1e-6)
    const grid = clickGrid(this.tl.timeSigs[Math.max(0, bar)] ?? { num: 4, den: 4 })
    const ms = grid.clickBeats * msPerBeat(this.tl.bpm, this.cfg.tempoFactor)
    const n = grid.clicks * this.cfg.countInBars
    const t0 = performance.now() + 250
    for (let k = 0; k < n; k++) {
      const at = t0 + k * ms
      click(at, k % grid.clicks === 0, this.cfg.metronomeVolume)
      this.countInTimers.push(window.setTimeout(() => this.cb.onBeat((k % grid.clicks) + 1, true), at - performance.now()))
    }
    this.countInTimers.push(window.setTimeout(then, t0 + n * ms - performance.now()))
  }

  private showWaitStep(): void {
    const e = this.engineWait!
    const s = e.current
    if (!s) return
    this.view.showStep(s.i)
    for (const h of this.cfg.hands) this.view.colorStep(s.i, this.cfg.handColors[h], h)
    this.cb.onExpected(s.notes.filter((n) => this.cfg.hands.has(n.hand)))
  }

  private onWaitNote(ev: NoteEvent): void {
    const e = this.engineWait
    if (!e || this.stopped) return
    if (ev.type === 'off') return e.noteOff(ev.midi)
    const before = e.current
    for (const out of e.noteOn(ev.midi, ev.time)) {
      if (out.kind === 'wrong') this.cb.onFeedback({ kind: 'wrong', midi: out.midi })
      if (out.kind === 'partial') this.cb.onFeedback({ kind: 'hit', midi: ev.midi })
      if (out.kind === 'advance') {
        const r = out.result
        this.paintResult(r)
        if (!r.together && r.expected.length > 1) this.cb.onFeedback({ kind: 'not-together' })
        else if (r.timing && r.timing.cls !== 'ok') this.cb.onFeedback({ kind: r.timing.cls, devMs: r.timing.devMs })
        else this.cb.onFeedback({ kind: 'ok', devMs: r.timing?.devMs })
        if (before && this.cfg.accompany) this.accompanyFrom(before.beat, e.current?.beat ?? null, ev.time)
        this.showWaitStep()
      }
      if (out.kind === 'finished') this.finish()
    }
  }

  /** Wait mode accompaniment: play the other hand's notes from this step up to the next one, in tempo. */
  private accompanyFrom(beat: number, nextBeat: number | null, at: number): void {
    const others = this.otherHands
    if (!others.size) return
    const mpb = msPerBeat(this.tl.bpm, this.cfg.tempoFactor)
    for (const s of this.tl.steps) {
      if (s.beat < beat - 1e-6) continue
      if (nextBeat !== null && s.beat >= nextBeat - 1e-6) break
      if (nextBeat === null && s.beat > beat + 1e-6) break
      for (const n of s.notes) {
        if (!others.has(n.hand)) continue
        this.accompanyStops.push(playNote(n.midi, {
          atMs: at + (s.beat - beat) * mpb, durationS: (n.durBeats * mpb) / 1000, velocity: 0.6, gain: 0.8,
        }))
      }
    }
  }

  skip(): void {
    const e = this.engineWait
    if (!e) return
    for (const out of e.skip()) {
      if (out.kind === 'advance') {
        this.paintResult(out.result)
        this.showWaitStep()
      }
      if (out.kind === 'finished') this.finish()
    }
  }

  // ------------------------------------------------------------------------------------------- Follow / Listen

  private startTimed(): void {
    const c = this.cfg
    const handGain: Partial<Record<Hand, number>> = {}
    if (c.mode === 'listen') (handGain.L = 0.9), (handGain.R = 0.9)
    else {
      if (c.accompany) for (const h of this.otherHands) handGain[h] = 0.8
      if (c.guide) for (const h of c.hands) handGain[h] = c.guideVolume
    }
    this.transport = new Transport(this.tl, {
      tempoFactor: c.tempoFactor, fromStep: c.fromStep, toStep: c.toStep, countInBars: c.countInBars,
      metronome: c.metronome, metronomeVolume: c.metronomeVolume, handGain,
      onBeat: (b) => this.cb.onBeat(b.count, b.countIn),
    })
    if (c.mode === 'follow') {
      this.engineFollow = new FollowEngine(this.tl, {
        hands: c.hands, tempoFactor: c.tempoFactor, from: c.fromStep, to: c.toStep,
      }, this.transport.startAt)
      this.unsub = noteBus.on((e) => this.onFollowNote(e))
    }
    this.view.showStep(c.fromStep)
    this.transport.start()
    const loop = () => {
      if (this.stopped) return
      this.frame(performance.now())
      this.raf = requestAnimationFrame(loop)
    }
    this.raf = requestAnimationFrame(loop)
  }

  private frame(now: number): void {
    const t = this.transport!
    const steps = this.tl.steps.slice(this.cfg.fromStep, this.cfg.toStep + 1)
    const mpb = msPerBeat(this.tl.bpm, this.cfg.tempoFactor)
    const startBeat = steps[0]?.beat ?? 0
    const beatNow = startBeat + (now - t.startAt) / mpb
    let idx = -1
    for (let k = 0; k < steps.length; k++) if (steps[k].beat <= beatNow + 1e-6) idx = k
    const shown = idx < 0 ? 0 : idx
    if (shown !== this.lastShown) {
      this.lastShown = shown
      const s = steps[shown]
      if (s) {
        this.view.showStep(s.i)
        // Hint the notes that are due now (or the first ones during the count-in).
        this.cb.onExpected(s.notes.filter((n) => this.cfg.mode === 'listen' || this.cfg.hands.has(n.hand)))
      }
    }
    if (this.engineFollow) {
      for (const r of this.engineFollow.tick(now)) {
        this.paintResult(r)
        if (r.missed.length) this.cb.onFeedback({ kind: 'miss', midi: r.missed[0] })
      }
    }
    if (now >= t.endAt + 400) this.finish()
  }

  private onFollowNote(ev: NoteEvent): void {
    const e = this.engineFollow
    if (!e || ev.type !== 'on' || this.stopped) return
    const r = e.noteOn(ev.midi, ev.time)
    if (!r.hit) return this.cb.onFeedback({ kind: 'wrong', midi: ev.midi })
    const tol = Math.max(70, e.tolMs * 0.45)
    const kind = (r.devMs ?? 0) < -tol ? 'early' : (r.devMs ?? 0) > tol ? 'late' : 'hit'
    this.cb.onFeedback({ kind, midi: ev.midi, devMs: r.devMs })
  }

  // ------------------------------------------------------------------------------------------- common

  private paintResult(r: StepResult): void {
    const color = r.missed.length || r.wrong.length
      ? COLORS.wrong
      : (r.timing && r.timing.cls !== 'ok') || (!r.together && r.expected.length > 1) ? COLORS.timing : COLORS.hit
    this.view.colorStep(r.step, null)
    for (const h of this.cfg.hands) this.view.colorStep(r.step, color, h)
  }

  results(): StepResult[] {
    return this.engineWait?.results ?? this.engineFollow?.results ?? []
  }

  private finish(): void {
    if (this.stopped) return
    const results = this.results()
    this.stop()
    this.cb.onFinished(summarize(results), results)
  }

  stop(): void {
    this.stopped = true
    cancelAnimationFrame(this.raf)
    this.unsub?.()
    this.transport?.stop()
    this.metronome?.stop()
    this.countInTimers.forEach(clearTimeout)
    this.accompanyStops.forEach((s) => s())
    this.cb.onExpected([])
  }

  /** The expected notes right now (Wait mode). */
  expected(): number[] {
    const s = this.engineWait?.current
    return s ? expectedOf(s, this.cfg.hands) : []
  }
}
