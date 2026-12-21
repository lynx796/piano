import { describe, expect, it } from 'vitest'
import { JSDOM } from 'jsdom'
import { generateDrill, levelParams, nextLevel } from '../src/lib/core/drills'

function parse(xml: string) {
  const doc = new JSDOM(xml, { contentType: 'text/xml' }).window.document
  expect(doc.getElementsByTagName('parsererror').length).toBe(0)
  return doc
}

describe('sight-reading drills', () => {
  it('produces valid MusicXML whose bars add up, at every level', () => {
    for (let level = 1; level <= 10; level += 0.5) {
      for (let seed = 1; seed < 15; seed++) {
        const d = generateDrill({ level, seed })
        const doc = parse(d.xml)
        const p = levelParams(level)
        const measures = [...doc.getElementsByTagName('measure')]
        expect(measures.length).toBe(p.bars)
        for (const m of measures) {
          // Sum durations per staff (chords count once; backup resets).
          const staffSums = new Map<string, number>()
          for (const n of [...m.getElementsByTagName('note')]) {
            if (n.getElementsByTagName('chord').length) continue
            const staff = n.getElementsByTagName('staff')[0]?.textContent ?? '1'
            staffSums.set(staff, (staffSums.get(staff) ?? 0) + Number(n.getElementsByTagName('duration')[0].textContent))
          }
          for (const sum of staffSums.values()) expect(sum, `level ${level} seed ${seed}`).toBe(p.beats * 4)
        }
      }
    }
  })

  it('is reproducible from the seed and harder at higher levels', () => {
    expect(generateDrill({ level: 4, seed: 7 }).xml).toBe(generateDrill({ level: 4, seed: 7 }).xml)
    expect(generateDrill({ level: 1, seed: 1 }).hands).toBe('R')
    expect(generateDrill({ level: 9, seed: 1 }).hands).toBe('both')
    expect(generateDrill({ level: 1, seed: 3 }).xml).not.toContain('<chord/>')
    expect(generateDrill({ level: 9, seed: 3 }).xml).toContain('<chord/>')
  })

  it('adapts the level', () => {
    expect(nextLevel(3, 1, 1)).toBe(3.5)
    expect(nextLevel(3, 0.4, 0.6)).toBe(2.5)
    expect(nextLevel(3, 0.8, 0.9)).toBe(3)
    expect(nextLevel(10, 1, 1)).toBe(10)
    expect(nextLevel(1, 0, 0)).toBe(1)
  })
})
