import { it } from 'vitest'
import { decode, recording, runDetector } from '../../tests/audio-helpers'
import { noteName } from '../../src/lib/core/types'
import type { DetectorOptions } from '../../src/lib/audio/detector'
const sections: [number, number, number[]][] = [
  [50, 54.5, [60, 64, 67]], [55, 58.5, [60, 64, 67]], [61, 64.2, [48, 52, 55]], [64.5, 67.8, [48, 52, 55]],
  [70.5, 73.5, [65, 69, 72]], [73.5, 76.8, [65, 69, 72]], [78.5, 81.5, [67, 70, 74]], [81.5, 84.8, [67, 70, 74]],
]
const expectedAt = (ms: number) => sections.find(([a, b]) => ms >= a * 1000 && ms < b * 1000)?.[2] ?? []
it('expect', () => {
  const a = decode(recording('reference-2-chromatic-chords.m4a'))
  for (const g of [{ threshold: 1.3, highFactor: 2.2 }, { threshold: 1.3, highFactor: 2.2, unexpectedFactor: 1.6 }, { threshold: 1.5, highFactor: 2.2, unexpectedFactor: 1.8, expectedFactor: 0.6 }, { threshold: 1.8, highFactor: 2, unexpectedFactor: 1.5, expectedFactor: 0.5 }] as Partial<DetectorOptions>[]) {
    const ev = runDetector(a, g, expectedAt).filter(e => e.type === 'on')
    let fp: string[] = [], rec = 0, tot = 0
    for (const [s, b, truth] of sections) {
      const inS = ev.filter(e => e.time >= s * 1000 && e.time < b * 1000)
      for (const e of inS) if (!truth.includes(e.midi)) fp.push(`${(e.time / 1000).toFixed(1)}:${noteName(e.midi)}`)
      for (const t of truth) { tot++; if (inS.some(e => e.midi === t)) rec++ }
    }
    console.log(JSON.stringify(g), 'recall', rec, '/', tot, 'falseWrong', fp.length, fp.join(' '))
  }
}, 600000)
