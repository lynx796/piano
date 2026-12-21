import { it } from 'vitest'
import { decode, recording, runDetector } from '../../tests/audio-helpers'
import type { DetectorOptions } from '../../src/lib/audio/detector'
const sections: [number, number, number[]][] = [
  [50, 54.5, [60, 64, 67]], [55, 58.5, [60, 64, 67]], [61, 64.2, [48, 52, 55]], [64.5, 67.8, [48, 52, 55]],
  [70.5, 73.5, [65, 69, 72]], [73.5, 76.8, [65, 69, 72]], [78.5, 81.5, [67, 70, 74]], [81.5, 84.8, [67, 70, 74]],
]
export function score(ev: { type: string; midi: number; time: number }[]) {
  const ons = ev.filter(e => e.type === 'on')
  let tp = 0, fp = 0, rec = 0, tot = 0
  for (const [a, b, truth] of sections) {
    const inS = ons.filter(e => e.time >= a * 1000 && e.time < b * 1000)
    for (const e of inS) truth.includes(e.midi) ? tp++ : fp++
    for (const t of truth) { tot++; if (inS.some(e => e.midi === t)) rec++ }
  }
  // chromatic run: neighbourhood consistency
  const run = ons.filter(e => e.time > 1000 && e.time < 38000)
  let good = 0
  for (const e of run) {
    const nb = run.filter(x => Math.abs(x.time - e.time) < 700 && x !== e).map(x => x.midi).sort((p, q) => p - q)
    const med = nb.length ? nb[Math.floor(nb.length / 2)] : e.midi
    if (Math.abs(e.midi - med) <= 2) good++
  }
  return { prec: tp / Math.max(1, tp + fp), rec: rec / tot, chordFP: fp, runN: run.length, runGood: good / Math.max(1, run.length), total: ons.length }
}
it('grid', () => {
  const a = decode(recording('reference-2-chromatic-chords.m4a'))
  const grid: Partial<DetectorOptions>[] = []
  for (const threshold of [0.8, 1.0, 1.3]) for (const relFloor of [0.35, 0.5]) for (const highFactor of [1.5, 2.2]) grid.push({ threshold, relFloor, highFactor })
  for (const g of grid) {
    const r = score(runDetector(a, g))
    console.log(JSON.stringify(g), Object.entries(r).map(([k, v]) => `${k}=${typeof v === 'number' && v < 1.0001 && v % 1 ? v.toFixed(2) : v}`).join(' '))
  }
}, 600000)
