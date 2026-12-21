/**
 * Schedules count-in, metronome clicks and app-played notes ahead of time (lookahead scheduler),
 * all on the performance.now() clock that the engines use.
 */
import type { Hand, Step, Timeline } from '../core/types'
import { clickGrid, msPerBeat } from '../core/types'
import { audio, masterOut, toCtxTime } from './context'
import { playNote } from './sampler'

export function click(atMs: number, accent: boolean, volume = 0.6): void {
  const c = audio()
  const when = Math.max(c.currentTime, toCtxTime(atMs))
  const osc = c.createOscillator()
  const g = c.createGain()
  osc.frequency.value = accent ? 1760 : 1175
  osc.type = 'square'
  g.gain.setValueAtTime(0, when)
  g.gain.linearRampToValueAtTime(0.25 * volume, when + 0.001)
  g.gain.exponentialRampToValueAtTime(0.0001, when + 0.045)
  osc.connect(g)
  g.connect(masterOut())
  osc.start(when)
  osc.stop(when + 0.06)
}

export interface Beat {
  atMs: number
  accent: boolean
  /** 1-based count within the bar, for the visual count-in / metronome. */
  count: number
  countIn: boolean
}

/** Beat grid over the timeline (enrolled bars), from a beat position. */
export function beatsBetween(tl: Timeline, fromBeat: number, toBeat: number): { beat: number; accent: boolean; count: number }[] {
  const out: { beat: number; accent: boolean; count: number }[] = []
  for (let b = 0; b < tl.measureStarts.length; b++) {
    const start = tl.measureStarts[b]
    const end = tl.measureStarts[b + 1] ?? tl.totalBeats
    const { clickBeats } = clickGrid(tl.timeSigs[b] ?? { num: 4, den: 4 })
    let k = 0
    for (let x = start; x < end - 1e-6; x += clickBeats, k++) {
      if (x >= fromBeat - 1e-6 && x < toBeat - 1e-6) out.push({ beat: x, accent: k === 0, count: k + 1 })
    }
  }
  return out
}

export interface TransportOptions {
  tempoFactor: number
  fromStep: number
  toStep: number
  countInBars: number
  metronome: boolean
  metronomeVolume: number
  /** Hands the app plays (accompaniment / listen / guide) and how loud. */
  handGain: Partial<Record<Hand, number>>
  onBeat?: (b: Beat) => void
}

export class Transport {
  readonly startAt: number // perf ms when fromStep is due
  readonly endAt: number
  private timer: number | null = null
  private scheduledUntil: number
  private beats: Beat[] = []
  private notes: { atMs: number; midi: number; durS: number; gain: number }[] = []
  private stops: (() => void)[] = []
  private beatTimers: number[] = []

  constructor(
    readonly tl: Timeline,
    readonly o: TransportOptions,
    nowMs = performance.now(),
  ) {
    const mpb = msPerBeat(tl.bpm, o.tempoFactor)
    const steps = tl.steps.slice(o.fromStep, o.toStep + 1)
    const startBeat = steps[0]?.beat ?? 0
    const lastStep = steps[steps.length - 1]
    const endBeat = lastStep ? lastStep.beat + Math.max(...lastStep.notes.map((n) => n.durBeats), 1) : startBeat
    // Count-in: whole bars of clicks in the first bar's meter.
    const bar = tl.measureStarts.findLastIndex((s) => s <= startBeat + 1e-6)
    const grid = clickGrid(tl.timeSigs[Math.max(0, bar)] ?? { num: 4, den: 4 })
    const countClicks = o.countInBars * grid.clicks
    const countInMs = countClicks * grid.clickBeats * mpb
    this.startAt = nowMs + 300 + countInMs
    this.endAt = this.startAt + (endBeat - startBeat) * mpb
    for (let k = 0; k < countClicks; k++) {
      this.beats.push({
        atMs: this.startAt - countInMs + k * grid.clickBeats * mpb,
        accent: k % grid.clicks === 0,
        count: (k % grid.clicks) + 1,
        countIn: true,
      })
    }
    if (o.metronome) {
      for (const b of beatsBetween(tl, startBeat, endBeat)) {
        this.beats.push({ atMs: this.startAt + (b.beat - startBeat) * mpb, accent: b.accent, count: b.count, countIn: false })
      }
    }
    for (const s of steps) this.addStepNotes(s, startBeat, mpb)
    this.notes.sort((a, b) => a.atMs - b.atMs)
    this.scheduledUntil = nowMs
  }

  private addStepNotes(s: Step, startBeat: number, mpb: number): void {
    for (const n of s.notes) {
      const gain = this.o.handGain[n.hand]
      if (!gain) continue
      this.notes.push({ atMs: this.startAt + (s.beat - startBeat) * mpb, midi: n.midi, durS: (n.durBeats * mpb) / 1000, gain })
    }
  }

  start(): void {
    this.tick()
    this.timer = window.setInterval(() => this.tick(), 25)
  }

  private tick(): void {
    const now = performance.now()
    const horizon = now + 180
    for (const b of this.beats) {
      if (b.atMs > this.scheduledUntil && b.atMs <= horizon) {
        if (b.countIn || this.o.metronome) click(b.atMs, b.accent, this.o.metronomeVolume)
        if (this.o.onBeat) {
          const cb = this.o.onBeat
          this.beatTimers.push(window.setTimeout(() => cb(b), Math.max(0, b.atMs - performance.now())))
        }
      }
    }
    for (const n of this.notes) {
      if (n.atMs > this.scheduledUntil && n.atMs <= horizon) {
        this.stops.push(playNote(n.midi, { atMs: n.atMs, durationS: n.durS, velocity: 0.7, gain: n.gain }))
      }
    }
    this.scheduledUntil = horizon
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer)
    this.timer = null
    this.beatTimers.forEach(clearTimeout)
    this.beatTimers = []
    this.stops.forEach((s) => s())
    this.stops = []
  }
}

/** Free-running metronome (used in Wait mode, where the score waits for you). */
export class Metronome {
  private timer: number | null = null
  private next = 0
  private count = 0

  constructor(
    public bpm: number,
    public clicksPerBar: number,
    public volume = 0.6,
    readonly onBeat?: (count: number) => void,
  ) {}

  start(): void {
    this.next = performance.now() + 100
    this.count = 0
    this.timer = window.setInterval(() => {
      const horizon = performance.now() + 150
      while (this.next <= horizon) {
        const accent = this.count % this.clicksPerBar === 0
        click(this.next, accent, this.volume)
        const c = (this.count % this.clicksPerBar) + 1
        if (this.onBeat) window.setTimeout(() => this.onBeat?.(c), Math.max(0, this.next - performance.now()))
        this.count++
        this.next += 60000 / this.bpm
      }
    }, 25)
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer)
    this.timer = null
  }
}
