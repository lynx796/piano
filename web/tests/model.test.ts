import { describe, expect, it } from 'vitest'
import { predict, train, type TrainingRow } from '../src/lib/core/model'

function row(leap: number, chord: number, auto: number, manual: number, ratedAt = 1_000_000): TrainingRow {
  return { features: { leapRate: leap, maxChord: chord, onsetsPerSecond: 2 }, auto, manual, ratedAt }
}

describe('personal difficulty model', () => {
  it('needs at least five ratings', () => {
    expect(train([row(0, 1, 2, 2), row(0, 1, 2, 2)])).toBeNull()
  })

  it('learns that leaps feel harder than the estimate says', () => {
    const rows = [
      row(0.0, 1, 2, 2), row(0.1, 1, 2, 2.3), row(0.4, 1, 2, 3.2), row(0.5, 1, 2, 3.5),
      row(0.0, 2, 2.5, 2.5), row(0.3, 2, 2.5, 3.4), row(0.05, 1, 1.5, 1.6),
    ]
    const m = train(rows, { now: 1_000_000 })!
    expect(m).not.toBeNull()
    const easy = predict(m, { leapRate: 0, maxChord: 1, onsetsPerSecond: 2 }, 2)
    const leapy = predict(m, { leapRate: 0.45, maxChord: 1, onsetsPerSecond: 2 }, 2)
    expect(leapy).toBeGreaterThan(easy + 0.8)
    expect(leapy).toBeLessThanOrEqual(5)
  })

  it('weighs recent ratings more', () => {
    const day = 86400
    const now = 1000 * day
    // old ratings say +1, recent say 0
    const old = Array.from({ length: 5 }, (_, i) => row(0.1 * i, 1, 2, 3, now - 400 * day))
    const recent = Array.from({ length: 5 }, (_, i) => row(0.1 * i, 1, 2, 2, now))
    const m = train([...old, ...recent], { now })!
    expect(predict(m, { leapRate: 0.2, maxChord: 1, onsetsPerSecond: 2 }, 2)).toBeLessThan(2.4)
  })
})
