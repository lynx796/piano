// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ScoreEditor } from '../src/lib/core/xmledit'

const XML = `<?xml version="1.0"?><score-partwise version="3.1"><part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
<part id="P1"><measure number="1"><attributes><divisions>2</divisions><key><fifths>-1</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><staves>2</staves></attributes>
<note><pitch><step>C</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type><staff>1</staff></note>
<note><pitch><step>D</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type><staff>1</staff></note>
<note><rest/><duration>4</duration><voice>1</voice><type>half</type><staff>1</staff></note>
<backup><duration>8</duration></backup>
<note><pitch><step>F</step><octave>3</octave></pitch><duration>8</duration><voice>2</voice><type>whole</type><staff>2</staff></note>
<note><chord/><pitch><step>A</step><octave>3</octave></pitch><duration>8</duration><voice>2</voice><type>whole</type><staff>2</staff></note>
</measure></part></score-partwise>`

describe('MusicXML editor', () => {
  it('lists notes with onsets, staves and pitches', () => {
    const e = new ScoreEditor(XML)
    const n = e.notes(0, 0)
    expect(n.map((x) => x.midi)).toEqual([72, 74, null, 53, 57])
    expect(n.map((x) => x.onset)).toEqual([0, 2, 4, 0, 0])
    expect(n[3].staff).toBe(2)
    expect(e.measureProblems(0, 0)).toEqual([])
  })

  it('changes pitch with key-aware spelling', () => {
    const e = new ScoreEditor(XML)
    e.setPitch(0, 0, 0, 70) // B flat in F major: no accidental needed
    let n = e.notes(0, 0)[0]
    expect(n.label).toBe('B♭4')
    expect(e.serialize()).not.toMatch(/<accidental>flat/)
    e.setPitch(0, 0, 0, 71) // B natural: needs a natural sign
    n = e.notes(0, 0)[0]
    expect(n.midi).toBe(71)
    expect(e.serialize()).toMatch(/<accidental>natural<\/accidental>/)
  })

  it('turns notes into rests and back, adds and removes chord tones, undoes', () => {
    const e = new ScoreEditor(XML)
    e.toRest(0, 0, 1)
    expect(e.notes(0, 0)[1].rest).toBe(true)
    e.toNote(0, 0, 2, 67)
    expect(e.notes(0, 0)[2].midi).toBe(67)
    e.addChordTone(0, 0, 0, 76)
    const n = e.notes(0, 0)
    expect(n[1]).toMatchObject({ midi: 76, chord: true, onset: 0 })
    expect(e.measureProblems(0, 0)).toEqual([])
    e.toRest(0, 0, 4) // F3: first note of the LH chord -> removed, A3 keeps the timing
    const lh = e.notes(0, 0).filter((x) => x.staff === 2)
    expect(lh.map((x) => x.midi)).toEqual([57])
    expect(lh[0].chord).toBe(false)
    e.undo()
    expect(e.notes(0, 0).filter((x) => x.staff === 2).length).toBe(2)
  })

  it('changes durations and reports bar problems', () => {
    const e = new ScoreEditor(XML)
    e.setDuration(0, 0, 0, 'half', false)
    expect(e.notes(0, 0)[0].duration).toBe(4)
    expect(e.measureProblems(0, 0)).toEqual([{ staff: 1, voice: '1', diff: 2 }])
    e.setDuration(0, 0, 3, 'half', true) // LH chord: both notes change
    expect(e.notes(0, 0).filter((x) => x.staff === 2).map((x) => x.duration)).toEqual([6, 6])
    expect(new ScoreEditor(e.serialize()).notes(0, 0).length).toBe(5)
  })

  it('handles a real starter score', () => {
    const xml = readFileSync(resolve(process.cwd(), '../starter/dist/pieces/minuet-in-g/score.musicxml'), 'utf8')
    const e = new ScoreEditor(xml)
    expect(e.measureCount()).toBeGreaterThanOrEqual(8)
    for (let m = 1; m < e.measureCount(); m++) expect(e.measureProblems(0, m), `bar ${m + 1}`).toEqual([])
    const first = e.notes(0, 1).find((n) => !n.rest)!
    e.setPitch(0, 1, first.index, (first.midi ?? 60) + 2)
    expect(e.notes(0, 1).find((n) => n.index === first.index)!.midi).toBe((first.midi ?? 60) + 2)
  })
})
