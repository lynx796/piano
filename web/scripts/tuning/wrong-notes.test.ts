import { it } from 'vitest'
import { decode, recording, runDetector } from '../../tests/audio-helpers'
const sections: [number, number, number[]][] = [
  [50, 54.5, [60, 64, 67]], [55, 58.5, [60, 64, 67]], [61, 64.2, [48, 52, 55]], [64.5, 67.8, [48, 52, 55]],
  [70.5, 73.5, [65, 69, 72]], [73.5, 76.8, [65, 69, 72]], [78.5, 81.5, [67, 70, 74]], [81.5, 84.8, [67, 70, 74]],
]
const wrongExp = [65, 69, 72]
it('wrong', () => {
  const a = decode(recording('reference-2-chromatic-chords.m4a'))
  for (const thr of [1.0, 1.3]) {
    const ev = runDetector(a, { threshold: thr, highFactor: 2.2 }, (ms) => sections.find(([s, b]) => ms >= s * 1000 && ms < b * 1000) ? (sections.find(([s, b]) => ms >= s * 1000 && ms < b * 1000)![2][0] === 65 ? [60, 64, 67] : wrongExp) : []).filter(e => e.type === 'on')
    let found = 0, tot = 0
    for (const [s, b, truth] of sections) {
      const inS = ev.filter(e => e.time >= s * 1000 && e.time < b * 1000)
      for (const t of truth) { tot++; if (inS.some(e => e.midi === t)) found++ }
    }
    console.log('thr', thr, 'played-but-unexpected notes detected', found, '/', tot)
  }
}, 600000)
