import { describe, expect, it } from 'vitest'
import { FollowEngine, WaitEngine } from '../src/lib/core/engine'
import { summarize, SpeedUpLoop } from '../src/lib/core/review'
import type { Hand, Timeline } from '../src/lib/core/types'

// C4 D4 | [C3+E4] (chord across hands) | F4, quarter notes at 60 bpm => 1000 ms per beat
const tl: Timeline = {
  bpm: 60,
  totalBeats: 4,
  measureStarts: [0, 2],
  timeSigs: [{ num: 2, den: 4 }, { num: 2, den: 4 }],
  steps: [
    { i: 0, beat: 0, measure: 0, notes: [{ midi: 60, hand: 'R', durBeats: 1 }] },
    { i: 1, beat: 1, measure: 0, notes: [{ midi: 62, hand: 'R', durBeats: 1 }] },
    { i: 2, beat: 2, measure: 1, notes: [{ midi: 64, hand: 'R', durBeats: 1 }, { midi: 48, hand: 'L', durBeats: 1 }] },
    { i: 3, beat: 3, measure: 1, notes: [{ midi: 65, hand: 'R', durBeats: 1 }] },
  ],
}
const both = new Set<Hand>(['L', 'R'])

describe('WaitEngine', () => {
  it('advances on the right note, early or late, and judges rhythm', () => {
    const e = new WaitEngine(tl, { hands: both, tempoFactor: 1, chordWindowMs: 100 })
    expect(e.expected()).toEqual([60])
    expect(e.noteOn(60, 0)[0].kind).toBe('advance')
    const ev = e.noteOn(62, 400) // 600 ms early
    expect(ev[0].kind).toBe('advance')
    expect(e.results[1].timing?.cls).toBe('early')
    expect(e.expected()).toEqual([48, 64])
  })

  it('needs every chord note, flags spread chords, and blocks on wrong notes', () => {
    const e = new WaitEngine(tl, { hands: both, tempoFactor: 1, chordWindowMs: 100 })
    e.noteOn(60, 0)
    e.noteOn(62, 1000)
    expect(e.noteOn(64, 2000)[0].kind).toBe('partial')
    expect(e.noteOn(66, 2050)[0]).toEqual({ kind: 'wrong', midi: 66 })
    // collected notes were reset by the wrong note
    expect(e.noteOn(48, 2100)[0].kind).toBe('partial')
    const ev = e.noteOn(64, 2400)
    expect(ev[0].kind).toBe('advance')
    const r = e.results[2]
    expect(r.wrong).toEqual([66])
    expect(r.together).toBe(false)
    expect(r.spreadMs).toBe(300)
  })

  it('ignores the previous chord ringing on, and honours hand selection', () => {
    const e = new WaitEngine(tl, { hands: new Set<Hand>(['L']), tempoFactor: 1, chordWindowMs: 100 })
    expect(e.steps.map((s) => s.i)).toEqual([2])
    expect(e.noteOn(48, 0).at(-1)?.kind).toBe('finished')
    const r = new WaitEngine(tl, { hands: both, tempoFactor: 1, chordWindowMs: 100 })
    r.noteOn(60, 0)
    expect(r.noteOn(60, 50)).toEqual([]) // re-trigger of the last note is not a mistake
  })

  it('tempo factor scales the written interval', () => {
    const e = new WaitEngine(tl, { hands: both, tempoFactor: 0.5, chordWindowMs: 100 })
    e.noteOn(60, 0)
    e.noteOn(62, 2000) // at half speed a beat is 2000 ms
    expect(e.results[1].timing).toEqual({ devMs: 0, cls: 'ok' })
  })
})

describe('FollowEngine', () => {
  it('matches notes in the window and reports misses, wrong notes and timing', () => {
    const e = new FollowEngine(tl, { hands: both, tempoFactor: 1, toleranceMs: 200 }, 10_000)
    expect(e.positionAt(9_000)).toBe(-1)
    expect(e.positionAt(11_500)).toBe(1)
    expect(e.noteOn(60, 10_050)).toMatchObject({ hit: true, devMs: 50 })
    expect(e.noteOn(70, 11_000).hit).toBe(false)
    // skip D4 entirely, play the chord, F4 late but inside the window
    e.noteOn(64, 12_000)
    e.noteOn(48, 12_020)
    e.noteOn(65, 13_190)
    const out = e.tick(14_000)
    expect(out).toHaveLength(4)
    const s = summarize(e.results)
    expect(s.hits).toBe(4)
    expect(s.missed).toBe(1)
    expect(s.wrong).toBe(1)
    expect(s.late).toBe(1)
    expect(e.finished(14_000)).toBe(true)
  })
})

describe('summary and speed-up loop', () => {
  it('raises tempo only after clean passes, up to the target', () => {
    const loop = new SpeedUpLoop(0.8, 0.9, 0.05)
    const e = new WaitEngine(tl, { hands: both, tempoFactor: 0.8, chordWindowMs: 100 })
    const beat = 1250
    e.noteOn(60, 0)
    e.noteOn(62, beat)
    e.noteOn(64, 2 * beat)
    e.noteOn(48, 2 * beat + 10)
    e.noteOn(65, 3 * beat)
    const clean = summarize(e.results)
    expect(clean.cleanRatio).toBe(1)
    expect(loop.passFinished(clean)).toEqual({ factor: 0.85, raised: true, done: false })
    expect(loop.passFinished(clean).factor).toBe(0.9)
    expect(loop.passFinished(clean)).toEqual({ factor: 0.9, raised: false, done: true })
    const dirty = { ...clean, wrong: 1 }
    expect(new SpeedUpLoop(0.5).passFinished(dirty).raised).toBe(false)
  })
})
