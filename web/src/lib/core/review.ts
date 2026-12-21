import type { StepResult } from './engine'

export interface MeasureReview {
  measure: number
  steps: number
  clean: number
  accuracy: number
  wrong: number
  missed: number
  early: number
  late: number
  notTogether: number
}

export interface Summary {
  steps: number
  notes: number
  hits: number
  missed: number
  wrong: number
  early: number
  late: number
  notTogether: number
  /** 0..1: correct notes minus wrong-note penalty, over expected notes. */
  accuracy: number
  /** Share of steps that were clean (all hit, no wrong, on time, together). */
  cleanRatio: number
  meanAbsDevMs: number | null
  perMeasure: MeasureReview[]
}

export function isClean(r: StepResult): boolean {
  return r.missed.length === 0 && r.wrong.length === 0 && r.together && (r.timing === null || r.timing.cls === 'ok')
}

export function summarize(results: StepResult[]): Summary {
  const per = new Map<number, MeasureReview>()
  let notes = 0, hits = 0, missed = 0, wrong = 0, early = 0, late = 0, notTogether = 0, clean = 0
  let devSum = 0, devN = 0
  for (const r of results) {
    const m = per.get(r.measure) ?? {
      measure: r.measure, steps: 0, clean: 0, accuracy: 0, wrong: 0, missed: 0, early: 0, late: 0, notTogether: 0,
    }
    m.steps++
    notes += r.expected.length
    hits += r.hits.length
    missed += r.missed.length
    m.missed += r.missed.length
    wrong += r.wrong.length
    m.wrong += r.wrong.length
    if (r.timing?.cls === 'early') (early++, m.early++)
    if (r.timing?.cls === 'late') (late++, m.late++)
    if (r.timing) (devSum += Math.abs(r.timing.devMs), devN++)
    if (!r.together && r.expected.length > 1) (notTogether++, m.notTogether++)
    if (isClean(r)) (clean++, m.clean++)
    per.set(r.measure, m)
  }
  for (const m of per.values()) m.accuracy = m.steps ? m.clean / m.steps : 1
  const accuracy = notes ? Math.max(0, (hits - 0.5 * wrong) / notes) : 1
  return {
    steps: results.length, notes, hits, missed, wrong, early, late, notTogether,
    accuracy: Math.round(accuracy * 1000) / 1000,
    cleanRatio: results.length ? Math.round((clean / results.length) * 1000) / 1000 : 1,
    meanAbsDevMs: devN ? Math.round(devSum / devN) : null,
    perMeasure: [...per.values()].sort((a, b) => a.measure - b.measure),
  }
}

/** Speed-up loop: after each clean pass raise the tempo a little, up to the target. */
export class SpeedUpLoop {
  constructor(
    public factor: number,
    readonly target = 1,
    readonly increment = 0.05,
    /** A pass counts as clean when at least this share of its steps were clean. */
    readonly cleanThreshold = 0.95,
  ) {}

  /** Returns the tempo factor for the next pass. */
  passFinished(s: Summary): { factor: number; raised: boolean; done: boolean } {
    const clean = s.cleanRatio >= this.cleanThreshold && s.wrong === 0 && s.missed === 0
    if (clean && this.factor < this.target) {
      this.factor = Math.min(this.target, Math.round((this.factor + this.increment) * 100) / 100)
      return { factor: this.factor, raised: true, done: false }
    }
    return { factor: this.factor, raised: false, done: clean && this.factor >= this.target }
  }
}
