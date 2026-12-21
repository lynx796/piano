/**
 * Basic MusicXML editing on the DOM: list the notes of a measure and change pitch, duration,
 * turn notes into rests and back, add or remove chord tones. Works on partwise MusicXML as
 * produced by the import pipeline.
 */

export interface EditNote {
  /** Index of the <note> element within the measure (stable while the measure isn't edited). */
  index: number
  staff: number
  voice: string
  onset: number // in divisions from measure start
  duration: number
  type: string
  dots: number
  rest: boolean
  chord: boolean
  midi: number | null
  label: string
}

const STEP_PC: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }
const SHARP_NAMES = ['C', 'C', 'D', 'D', 'E', 'F', 'F', 'G', 'G', 'A', 'A', 'B']
const SHARP_ALTER = [0, 1, 0, 1, 0, 0, 1, 0, 1, 0, 1, 0]
const FLAT_NAMES = ['C', 'D', 'D', 'E', 'E', 'F', 'G', 'G', 'A', 'A', 'B', 'B']
const FLAT_ALTER = [0, -1, 0, -1, 0, 0, -1, 0, -1, 0, -1, 0]

export const DURATION_TYPES = ['whole', 'half', 'quarter', 'eighth', '16th', '32nd'] as const
const TYPE_QUARTERS: Record<string, number> = { whole: 4, half: 2, quarter: 1, eighth: 0.5, '16th': 0.25, '32nd': 0.125, breve: 8 }

function child(el: Element, name: string): Element | null {
  for (const c of Array.from(el.children)) if (c.tagName === name) return c
  return null
}

function text(el: Element, name: string): string | null {
  return child(el, name)?.textContent ?? null
}

function ensure(doc: Document, el: Element, name: string, before?: string[]): Element {
  let c = child(el, name)
  if (c) return c
  c = doc.createElement(name)
  const ref = before?.map((b) => child(el, b)).find((x) => x)
  el.insertBefore(c, ref ?? null)
  return c
}

export class ScoreEditor {
  doc: Document
  private undoStack: string[] = []

  constructor(xml: string) {
    this.doc = new DOMParser().parseFromString(xml, 'application/xml')
    if (this.doc.getElementsByTagName('parsererror').length) throw new Error('The score is not valid MusicXML.')
    if (!this.doc.getElementsByTagName('score-partwise').length) throw new Error('Only partwise MusicXML can be edited.')
  }

  serialize(): string {
    return new XMLSerializer().serializeToString(this.doc)
  }

  private snapshot(): void {
    this.undoStack.push(this.serialize())
    if (this.undoStack.length > 50) this.undoStack.shift()
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0
  }

  undo(): void {
    const prev = this.undoStack.pop()
    if (prev) this.doc = new DOMParser().parseFromString(prev, 'application/xml')
  }

  parts(): Element[] {
    return Array.from(this.doc.getElementsByTagName('part'))
  }

  measureCount(): number {
    return Math.max(0, ...this.parts().map((p) => Array.from(p.children).filter((c) => c.tagName === 'measure').length))
  }

  private measure(part: number, m: number): Element {
    const el = Array.from(this.parts()[part].children).filter((c) => c.tagName === 'measure')[m]
    if (!el) throw new Error(`No measure ${m + 1}`)
    return el
  }

  /** Key signature (fifths) in force at a measure, for spelling new pitches. */
  fifthsAt(part: number, m: number): number {
    let f = 0
    const ms = Array.from(this.parts()[part].children).filter((c) => c.tagName === 'measure')
    for (let i = 0; i <= m && i < ms.length; i++) {
      for (const k of Array.from(ms[i].getElementsByTagName('fifths'))) f = Number(k.textContent ?? 0)
    }
    return f
  }

  divisionsAt(part: number, m: number): number {
    let d = 1
    const ms = Array.from(this.parts()[part].children).filter((c) => c.tagName === 'measure')
    for (let i = 0; i <= m && i < ms.length; i++) {
      for (const k of Array.from(ms[i].getElementsByTagName('divisions'))) d = Number(k.textContent ?? 1)
    }
    return d
  }

  /** Expected measure length in divisions (from the time signature). */
  measureLength(part: number, m: number): number {
    let beats = 4
    let type = 4
    const ms = Array.from(this.parts()[part].children).filter((c) => c.tagName === 'measure')
    for (let i = 0; i <= m && i < ms.length; i++) {
      const t = ms[i].getElementsByTagName('time')[0]
      if (t) {
        beats = Number(text(t, 'beats') ?? 4)
        type = Number(text(t, 'beat-type') ?? 4)
      }
    }
    return Math.round(this.divisionsAt(part, m) * beats * (4 / type))
  }

  notes(part: number, m: number): EditNote[] {
    const out: EditNote[] = []
    let t = 0
    let last = 0
    let idx = 0
    for (const el of Array.from(this.measure(part, m).children)) {
      if (el.tagName === 'backup') t -= Number(text(el, 'duration') ?? 0)
      else if (el.tagName === 'forward') t += Number(text(el, 'duration') ?? 0)
      else if (el.tagName === 'note') {
        const chord = !!child(el, 'chord')
        const grace = !!child(el, 'grace')
        const dur = grace ? 0 : Number(text(el, 'duration') ?? 0)
        const onset = chord ? last : t
        const pitch = child(el, 'pitch')
        let midi: number | null = null
        let label = 'rest'
        if (pitch) {
          const step = text(pitch, 'step') ?? 'C'
          const alter = Number(text(pitch, 'alter') ?? 0)
          const octave = Number(text(pitch, 'octave') ?? 4)
          midi = 12 * (octave + 1) + STEP_PC[step] + alter
          label = `${step}${alter > 0 ? '♯'.repeat(alter) : alter < 0 ? '♭'.repeat(-alter) : ''}${octave}`
        }
        out.push({
          index: idx, staff: Number(text(el, 'staff') ?? 1), voice: text(el, 'voice') ?? '1', onset, duration: dur,
          type: text(el, 'type') ?? '', dots: el.getElementsByTagName('dot').length, rest: !!child(el, 'rest'), chord, midi, label,
        })
        if (!chord) {
          last = t
          t += dur
        }
        idx++
      }
    }
    return out
  }

  private noteEl(part: number, m: number, index: number): Element {
    const el = Array.from(this.measure(part, m).children).filter((c) => c.tagName === 'note')[index]
    if (!el) throw new Error('Note not found')
    return el
  }

  private writePitch(el: Element, midi: number, fifths: number): void {
    const pc = ((midi % 12) + 12) % 12
    const flats = fifths < 0
    const step = (flats ? FLAT_NAMES : SHARP_NAMES)[pc]
    const alter = (flats ? FLAT_ALTER : SHARP_ALTER)[pc]
    const octave = Math.floor((midi - alter) / 12) - 1
    const doc = this.doc
    let pitch = child(el, 'pitch')
    const rest = child(el, 'rest')
    if (!pitch) {
      pitch = doc.createElement('pitch')
      if (rest) el.replaceChild(pitch, rest)
      else el.insertBefore(pitch, child(el, 'duration'))
    }
    pitch.textContent = ''
    const s = doc.createElement('step')
    s.textContent = step
    pitch.appendChild(s)
    if (alter) {
      const a = doc.createElement('alter')
      a.textContent = String(alter)
      pitch.appendChild(a)
    }
    const o = doc.createElement('octave')
    o.textContent = String(octave)
    pitch.appendChild(o)
    // Accidental shown when it differs from the key signature.
    const keyAlter = keyAlterOf(step, fifths)
    const acc = child(el, 'accidental')
    if (alter !== keyAlter) {
      const a = acc ?? ensure(doc, el, 'accidental', ['time-modification', 'stem', 'notehead', 'staff', 'beam', 'notations', 'lyric'])
      a.textContent = alter === 1 ? 'sharp' : alter === -1 ? 'flat' : 'natural'
    } else acc?.remove()
    // Fingering of the old pitch no longer applies.
    for (const f of Array.from(el.getElementsByTagName('fingering'))) f.remove()
  }

  setPitch(part: number, m: number, index: number, midi: number): void {
    this.snapshot()
    this.writePitch(this.noteEl(part, m, index), Math.max(21, Math.min(108, midi)), this.fifthsAt(part, m))
  }

  /** Note -> rest. Removing a chord tone deletes it instead (the chord's other notes stay). */
  toRest(part: number, m: number, index: number): void {
    this.snapshot()
    const el = this.noteEl(part, m, index)
    const notes = Array.from(this.measure(part, m).children).filter((c) => c.tagName === 'note')
    const next = notes[index + 1]
    if (child(el, 'chord')) {
      el.remove()
      return
    }
    if (next && child(next, 'chord')) {
      // The first chord note: promote the next note to carry the chord's timing.
      child(next, 'chord')?.remove()
      el.remove()
      return
    }
    const pitch = child(el, 'pitch')
    const rest = this.doc.createElement('rest')
    if (pitch) el.replaceChild(rest, pitch)
    for (const n of ['tie', 'accidental', 'stem', 'beam']) for (const c of Array.from(el.getElementsByTagName(n))) c.remove()
    for (const c of Array.from(el.getElementsByTagName('notations'))) c.remove()
  }

  /** Rest -> note at the given pitch. */
  toNote(part: number, m: number, index: number, midi: number): void {
    this.snapshot()
    this.writePitch(this.noteEl(part, m, index), midi, this.fifthsAt(part, m))
  }

  /** Adds a chord tone to a note (same duration, voice and staff). */
  addChordTone(part: number, m: number, index: number, midi: number): void {
    const el = this.noteEl(part, m, index)
    if (child(el, 'rest')) throw new Error('Turn the rest into a note first.')
    this.snapshot()
    // Place it after the last note of this chord.
    const notes = Array.from(this.measure(part, m).children).filter((c) => c.tagName === 'note')
    let lastOfChord = index
    while (notes[lastOfChord + 1] && child(notes[lastOfChord + 1], 'chord')) lastOfChord++
    const first = (() => {
      let i = index
      while (i > 0 && child(notes[i], 'chord')) i--
      return notes[i]
    })()
    const copy = first.cloneNode(true) as Element
    for (const c of Array.from(copy.getElementsByTagName('notations'))) c.remove()
    for (const c of Array.from(copy.getElementsByTagName('lyric'))) c.remove()
    for (const c of Array.from(copy.getElementsByTagName('tie'))) c.remove()
    if (!child(copy, 'chord')) copy.insertBefore(this.doc.createElement('chord'), copy.firstChild)
    this.writePitch(copy, midi, this.fifthsAt(part, m))
    notes[lastOfChord].after(copy)
  }

  /** Changes the written duration of a note (and its whole chord). Bars may need fixing afterwards. */
  setDuration(part: number, m: number, index: number, type: string, dotted: boolean): void {
    this.snapshot()
    const notes = Array.from(this.measure(part, m).children).filter((c) => c.tagName === 'note')
    let start = index
    while (start > 0 && child(notes[start], 'chord')) start--
    let end = start
    while (notes[end + 1] && child(notes[end + 1], 'chord')) end++
    const div = this.divisionsAt(part, m)
    const dur = Math.round(TYPE_QUARTERS[type] * div * (dotted ? 1.5 : 1))
    if (!dur) throw new Error('Duration too short for this score: choose a longer value.')
    for (let i = start; i <= end; i++) {
      const el = notes[i]
      ensure(this.doc, el, 'duration').textContent = String(dur)
      const t = ensure(this.doc, el, 'type', ['dot', 'accidental', 'time-modification', 'stem', 'notehead', 'staff', 'beam', 'notations'])
      t.textContent = type
      for (const d of Array.from(el.getElementsByTagName('dot'))) d.remove()
      if (dotted) t.after(this.doc.createElement('dot'))
      for (const b of Array.from(el.getElementsByTagName('beam'))) b.remove()
      for (const tm of Array.from(el.getElementsByTagName('time-modification'))) tm.remove()
    }
  }

  /** Per staff and voice: how far the measure is from its expected length (0 = fine). */
  measureProblems(part: number, m: number): { staff: number; voice: string; diff: number }[] {
    const expected = this.measureLength(part, m)
    // Sum per voice (independent of <backup>, which the edited bar may no longer match).
    const ends = new Map<string, number>()
    for (const n of this.notes(part, m)) {
      if (n.chord) continue
      const key = `${n.staff}|${n.voice}`
      ends.set(key, (ends.get(key) ?? 0) + n.duration)
    }
    const out: { staff: number; voice: string; diff: number }[] = []
    const isPickup = m === 0
    for (const [key, end] of ends) {
      const [staff, voice] = key.split('|')
      const diff = end - expected
      if (diff !== 0 && !(isPickup && diff < 0)) out.push({ staff: Number(staff), voice, diff })
    }
    return out
  }

  setTitle(title: string): void {
    this.snapshot()
    const work = ensure(this.doc, this.doc.documentElement, 'work', ['movement-number', 'movement-title', 'identification', 'defaults', 'credit', 'part-list'])
    ensure(this.doc, work, 'work-title').textContent = title
  }
}

function keyAlterOf(step: string, fifths: number): number {
  const sharps = ['F', 'C', 'G', 'D', 'A', 'E', 'B']
  const flats = ['B', 'E', 'A', 'D', 'G', 'C', 'F']
  if (fifths > 0 && sharps.slice(0, fifths).includes(step)) return 1
  if (fifths < 0 && flats.slice(0, -fifths).includes(step)) return -1
  return 0
}
