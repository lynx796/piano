import { describe, expect, it } from 'vitest'
import { decode, hasFfmpeg, haveRecording, mix, pianoNote, recording, runDetector } from './audio-helpers'

const ff = hasFfmpeg()

function onsets(ev: { type: string; midi: number; time: number }[]) {
  return ev.filter((e) => e.type === 'on')
}

describe.skipIf(!ff)('note detector on synthesized piano', () => {
  it('finds single notes across the range with accurate timing', () => {
    for (const m of [36, 48, 60, 67, 72, 84]) {
      const ev = onsets(runDetector(mix(2, [{ at: 0.5, data: pianoNote(m) }])))
      expect(ev.map((e) => e.midi), `note ${m}`).toEqual([m])
      expect(Math.abs(ev[0].time - 500), `timing ${m}`).toBeLessThan(60)
    }
  })

  // Known limitation: without priors (free play) low dense chords are harder. Every practice mode supplies
  // priors (see the next test), so this only guards against regressions and false extras.
  it('finds triad notes without priors (no more than one extra note)', () => {
    for (const chord of [[60, 64, 67], [53, 57, 60], [55, 59, 62], [48, 52, 55]]) {
      const ev = onsets(runDetector(mix(2, chord.map((m) => ({ at: 0.4, data: pianoNote(m, 1.2, 0.35) })))))
      const found = new Set(ev.map((e) => e.midi))
      expect(chord.filter((m) => found.has(m)).length, `chord ${chord}`).toBeGreaterThanOrEqual(chord[0] >= 52 ? 2 : 1)
      expect([...found].filter((m) => !chord.includes(m)).length, `chord ${chord} extras`).toBeLessThanOrEqual(1)
    }
  })

  it('with priors (practice modes) finds every chord note quickly and nothing else', () => {
    for (const chord of [[60, 64, 67], [53, 57, 60], [55, 59, 62], [48, 52, 55], [43, 59, 62, 67]]) {
      const ev = onsets(runDetector(mix(2, chord.map((m) => ({ at: 0.4, data: pianoNote(m, 1.2, 0.35) }))), {}, () => chord))
      expect([...new Set(ev.map((e) => e.midi))].sort((a, b) => a - b), `chord ${chord}`).toEqual(chord)
      for (const m of chord) {
        const first = ev.find((e) => e.midi === m)!
        expect(Math.abs(first.time - 400), `onset of ${m} in ${chord}`).toBeLessThan(130)
      }
    }
  })

  it('detects a repeated note twice and a quiet note', () => {
    const ev = onsets(runDetector(mix(2.5, [
      { at: 0.3, data: pianoNote(64, 0.5) }, { at: 0.9, data: pianoNote(64, 0.5) }, { at: 1.6, data: pianoNote(62, 0.6, 0.12) },
    ])))
    expect(ev.map((e) => e.midi)).toEqual([64, 64, 62])
  })

  it('expected-note priors reject sub-octave ghosts in chords', () => {
    const chord = [60, 64, 67]
    const ev = onsets(runDetector(mix(2, chord.map((m) => ({ at: 0.4, data: pianoNote(m, 1.2, 0.4) }))), {}, () => chord))
    expect(ev.every((e) => chord.includes(e.midi))).toBe(true)
  })
})

const REC2 = 'reference-2-chromatic-chords.m4a'
const sections: [number, number, number[]][] = [
  [50, 54.5, [60, 64, 67]], [55, 58.5, [60, 64, 67]], [61, 64.2, [48, 52, 55]], [64.5, 67.8, [48, 52, 55]],
  [70.5, 73.5, [65, 69, 72]], [73.5, 76.8, [65, 69, 72]], [78.5, 81.5, [67, 70, 74]], [81.5, 84.8, [67, 70, 74]],
]
const inSection = (ms: number) => sections.find(([a, b]) => ms >= a * 1000 && ms < b * 1000)

describe.skipIf(!ff || !haveRecording(REC2))('note detector on the real iPad recording (local only)', () => {
  const audio = ff && haveRecording(REC2) ? decode(recording(REC2)) : new Float32Array()

  it('Wait-mode situation: every played chord note found, no false wrong notes', () => {
    const ev = onsets(runDetector(audio, {}, (ms) => inSection(ms)?.[2] ?? []))
    let found = 0
    let wrong = 0
    for (const [a, b, truth] of sections) {
      const inS = ev.filter((e) => e.time >= a * 1000 && e.time < b * 1000)
      for (const t of truth) if (inS.some((e) => e.midi === t)) found++
      wrong += inS.filter((e) => !truth.includes(e.midi)).length
    }
    expect(found).toBe(24)
    expect(wrong).toBeLessThanOrEqual(1)
  })

  it('still reports notes that were played but not expected (real wrong notes)', () => {
    const ev = onsets(runDetector(audio, {}, (ms) => {
      const s = inSection(ms)
      return s ? (s[2][0] === 65 ? [60, 64, 67] : [65, 69, 72]) : []
    }))
    let found = 0
    for (const [a, b, truth] of sections) {
      const inS = ev.filter((e) => e.time >= a * 1000 && e.time < b * 1000)
      for (const t of truth) if (inS.some((e) => e.midi === t)) found++
    }
    expect(found).toBeGreaterThanOrEqual(20)
  })
})
