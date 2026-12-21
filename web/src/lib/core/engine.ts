/**
 * Practice engines. Pure logic: they get note events and the current time, and report results.
 * No audio, DOM or timers in here, so everything is unit-testable.
 */
import type { Hand, Step, Timeline } from './types'
import { msPerBeat } from './types'

export type TimingClass = 'ok' | 'early' | 'late'

export interface StepResult {
  step: number
  measure: number
  /** Expected notes for this step (active hands). */
  expected: number[]
  /** Notes played correctly. */
  hits: number[]
  missed: number[]
  wrong: number[]
  together: boolean
  spreadMs: number
  timing: { devMs: number; cls: TimingClass } | null
}

export interface EngineOptions {
  hands: Set<Hand>
  tempoFactor: number
  /** Step index range [from, to] inclusive, for loops. */
  from?: number
  to?: number
}

export function stepsFor(tl: Timeline, hands: Set<Hand>, from = 0, to = tl.steps.length - 1): Step[] {
  return tl.steps.slice(from, to + 1).filter((s) => s.notes.some((n) => hands.has(n.hand)))
}

export function expectedOf(s: Step, hands: Set<Hand>): number[] {
  return [...new Set(s.notes.filter((n) => hands.has(n.hand)).map((n) => n.midi))].sort((a, b) => a - b)
}

/** Early/late classification of an interval against the written one. */
export function classifyTiming(actualMs: number, writtenMs: number): { devMs: number; cls: TimingClass } {
  const dev = actualMs - writtenMs
  const tol = Math.max(110, writtenMs * 0.22)
  return { devMs: Math.round(dev), cls: dev < -tol ? 'early' : dev > tol ? 'late' : 'ok' }
}

// ---------------------------------------------------------------------------------------------------------------
// Wait mode: the cursor moves the moment the expected notes are played; wrong notes block until replayed.
// ---------------------------------------------------------------------------------------------------------------

export interface WaitOptions extends EngineOptions {
  chordWindowMs: number
}

export type WaitEvent =
  | { kind: 'advance'; result: StepResult; nextIndex: number }
  | { kind: 'wrong'; midi: number }
  | { kind: 'partial'; collected: number[] }
  | { kind: 'finished' }

export class WaitEngine {
  readonly steps: Step[]
  index = 0
  results: StepResult[] = []
  private collected = new Map<number, number>()
  private wrongThisStep: number[] = []
  private held = new Set<number>()
  /** Notes of the previous step that may still sound (mic decay / held keys); never counted as wrong. */
  private previous = new Set<number>()
  private prevOnset: number | null = null
  private prevBeat: number | null = null

  constructor(
    readonly tl: Timeline,
    readonly opts: WaitOptions,
  ) {
    this.steps = stepsFor(tl, opts.hands, opts.from, opts.to)
  }

  get finished(): boolean {
    return this.index >= this.steps.length
  }

  get current(): Step | undefined {
    return this.steps[this.index]
  }

  expected(): number[] {
    const s = this.current
    return s ? expectedOf(s, this.opts.hands) : []
  }

  noteOff(midi: number): void {
    this.held.delete(midi)
  }

  noteOn(midi: number, t: number): WaitEvent[] {
    if (this.finished) return []
    this.held.add(midi)
    const exp = this.expected()
    if (exp.includes(midi)) {
      if (!this.collected.has(midi)) this.collected.set(midi, t)
      if (this.collected.size === exp.length) return this.complete(exp)
      return [{ kind: 'partial', collected: [...this.collected.keys()] }]
    }
    if (this.previous.has(midi) && this.collected.size === 0) return [] // re-sounding of the last chord
    // A wrong note blocks: what was collected so far must be played again.
    this.wrongThisStep.push(midi)
    this.collected.clear()
    return [{ kind: 'wrong', midi }]
  }

  private complete(exp: number[]): WaitEvent[] {
    const times = [...this.collected.values()]
    const first = Math.min(...times)
    const spread = Math.max(...times) - first
    const step = this.current!
    let timing: StepResult['timing'] = null
    if (this.prevOnset !== null && this.prevBeat !== null) {
      const written = (step.beat - this.prevBeat) * msPerBeat(this.tl.bpm, this.opts.tempoFactor)
      timing = classifyTiming(first - this.prevOnset, written)
    }
    const result: StepResult = {
      step: step.i,
      measure: step.measure,
      expected: exp,
      hits: exp,
      missed: [],
      wrong: this.wrongThisStep,
      together: spread <= this.opts.chordWindowMs,
      spreadMs: Math.round(spread),
      timing,
    }
    this.results.push(result)
    this.prevOnset = first
    this.prevBeat = step.beat
    this.previous = new Set(exp)
    this.collected.clear()
    this.wrongThisStep = []
    this.index++
    const out: WaitEvent[] = [{ kind: 'advance', result, nextIndex: this.index }]
    if (this.finished) out.push({ kind: 'finished' })
    return out
  }

  /** Manual skip (e.g. the mic keeps mishearing). Recorded as missed. */
  skip(): WaitEvent[] {
    const step = this.current
    if (!step) return []
    const exp = this.expected()
    const result: StepResult = {
      step: step.i, measure: step.measure, expected: exp, hits: [...this.collected.keys()],
      missed: exp.filter((m) => !this.collected.has(m)), wrong: this.wrongThisStep, together: true, spreadMs: 0,
      timing: null,
    }
    this.results.push(result)
    this.collected.clear()
    this.wrongThisStep = []
    this.prevOnset = null
    this.prevBeat = null
    this.index++
    const out: WaitEvent[] = [{ kind: 'advance', result, nextIndex: this.index }]
    if (this.finished) out.push({ kind: 'finished' })
    return out
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Follow mode: the score runs at the set tempo; notes are matched within a tolerance window.
// ---------------------------------------------------------------------------------------------------------------

interface Pending {
  stepPos: number
  midi: number
  due: number
  matchedAt: number | null
}

export interface FollowOptions extends EngineOptions {
  /** Max distance (ms) between a played note and its written time to count as hit. */
  toleranceMs?: number
}

export class FollowEngine {
  readonly steps: Step[]
  readonly startBeat: number
  readonly endTime: number
  readonly tolMs: number
  private pending: Pending[] = []
  private closed = new Set<number>() // step positions already turned into results
  private stepWrong = new Map<number, number[]>()
  results: StepResult[] = []
  wrongNotes: { midi: number; time: number }[] = []

  constructor(
    readonly tl: Timeline,
    readonly opts: FollowOptions,
    /** Clock time (ms) at which the first step of the range is due. */
    readonly startAt: number,
  ) {
    this.steps = stepsFor(tl, opts.hands, opts.from, opts.to)
    this.startBeat = this.steps[0]?.beat ?? 0
    const mpb = msPerBeat(tl.bpm, opts.tempoFactor)
    this.tolMs = opts.toleranceMs ?? Math.min(260, Math.max(140, mpb * 0.3))
    this.steps.forEach((s, pos) => {
      for (const midi of expectedOf(s, opts.hands)) {
        this.pending.push({ stepPos: pos, midi, due: this.timeOf(s.beat), matchedAt: null })
      }
    })
    const last = this.steps[this.steps.length - 1]
    this.endTime = last ? this.timeOf(last.beat) + this.tolMs : startAt
  }

  timeOf(beat: number): number {
    return this.startAt + (beat - this.startBeat) * msPerBeat(this.tl.bpm, this.opts.tempoFactor)
  }

  beatAt(t: number): number {
    return this.startBeat + (t - this.startAt) / msPerBeat(this.tl.bpm, this.opts.tempoFactor)
  }

  /** Position (index into this.steps) of the step the cursor should be on at time t, or -1 before the start. */
  positionAt(t: number): number {
    const b = this.beatAt(t) + 1e-6
    let lo = 0
    let hi = this.steps.length - 1
    if (!this.steps.length || b < this.steps[0].beat) return -1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (this.steps[mid].beat <= b) lo = mid
      else hi = mid - 1
    }
    return lo
  }

  noteOn(midi: number, t: number): { hit: boolean; devMs?: number; stepPos?: number } {
    let best: Pending | null = null
    for (const p of this.pending) {
      if (p.matchedAt !== null || p.midi !== midi || this.closed.has(p.stepPos)) continue
      if (Math.abs(t - p.due) <= this.tolMs && (!best || Math.abs(t - p.due) < Math.abs(t - best.due))) best = p
    }
    if (best) {
      best.matchedAt = t
      return { hit: true, devMs: Math.round(t - best.due), stepPos: best.stepPos }
    }
    this.wrongNotes.push({ midi, time: t })
    const pos = Math.max(0, this.positionAt(t))
    this.stepWrong.set(pos, [...(this.stepWrong.get(pos) ?? []), midi])
    return { hit: false }
  }

  /** Close steps whose window has passed. Returns newly produced results. */
  tick(t: number): StepResult[] {
    const out: StepResult[] = []
    this.steps.forEach((s, pos) => {
      if (this.closed.has(pos)) return
      const due = this.timeOf(s.beat)
      if (t < due + this.tolMs) return
      const ps = this.pending.filter((p) => p.stepPos === pos)
      const hits = ps.filter((p) => p.matchedAt !== null)
      const times = hits.map((p) => p.matchedAt!)
      const devs = hits.map((p) => p.matchedAt! - p.due)
      const meanDev = devs.length ? devs.reduce((a, b) => a + b, 0) / devs.length : 0
      const spread = times.length ? Math.max(...times) - Math.min(...times) : 0
      const tol = Math.max(70, this.tolMs * 0.45)
      const r: StepResult = {
        step: s.i,
        measure: s.measure,
        expected: ps.map((p) => p.midi),
        hits: hits.map((p) => p.midi),
        missed: ps.filter((p) => p.matchedAt === null).map((p) => p.midi),
        wrong: this.stepWrong.get(pos) ?? [],
        together: spread <= 120,
        spreadMs: Math.round(spread),
        timing: hits.length
          ? { devMs: Math.round(meanDev), cls: meanDev < -tol ? 'early' : meanDev > tol ? 'late' : 'ok' }
          : null,
      }
      this.closed.add(pos)
      this.results.push(r)
      out.push(r)
    })
    return out
  }

  finished(t: number): boolean {
    return t >= this.endTime
  }
}
