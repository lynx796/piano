/**
 * Wraps OpenSheetMusicDisplay: renders MusicXML, builds the practice timeline from the cursor walk,
 * moves the cursor, colours notes (hints / review) and overlays note names.
 */
import { OpenSheetMusicDisplay, type GraphicalNote, type Note } from 'opensheetmusicdisplay'
import type { Hand, Step, TimeSig, Timeline, TLNote } from '../core/types'
import { noteName } from '../core/types'

export interface ScoreInfo {
  title: string
  composer: string
}

const SVG_NS = 'http://www.w3.org/2000/svg'

export class ScoreView {
  osmd: OpenSheetMusicDisplay
  timeline: Timeline = { steps: [], bpm: 100, totalBeats: 0, measureStarts: [], timeSigs: [] }
  info: ScoreInfo = { title: '', composer: '' }
  /** Graphical notes per cursor position (rebuilt after every render). */
  private gnotes: GraphicalNote[][] = []
  /** Cursor position of each timeline step. */
  private stepPos: number[] = []
  private pos = 0
  private overlays: SVGElement[] = []
  private colored = new Map<GraphicalNote, string>()
  private staffHand = new Map<number, Hand>()
  private opts = { noteNames: false, fingering: true, zoom: 1 }

  constructor(readonly container: HTMLElement) {
    this.osmd = new OpenSheetMusicDisplay(container, {
      autoResize: false,
      backend: 'svg',
      drawTitle: true,
      drawComposer: true,
      drawCredits: false,
      drawPartNames: false,
      drawFingerings: true,
      fingeringPosition: 'above',
      followCursor: true,
      cursorsOptions: [{ type: 0, color: '#2f6fed', alpha: 0.3, follow: true }],
      pageBackgroundColor: '#ffffff',
    })
  }

  async load(xml: string): Promise<Timeline> {
    await this.osmd.load(xml)
    const sheet = this.osmd.Sheet
    this.info = { title: sheet.TitleString ?? '', composer: sheet.ComposerString ?? '' }
    this.assignHands()
    this.render()
    this.timeline = this.walk(true)
    return this.timeline
  }

  setOptions(o: Partial<typeof this.opts>): void {
    const needRender = (o.fingering !== undefined && o.fingering !== this.opts.fingering) ||
      (o.zoom !== undefined && o.zoom !== this.opts.zoom)
    this.opts = { ...this.opts, ...o }
    if (needRender) this.render()
    else this.drawNoteNames()
  }

  /** Re-render (after resize, zoom or option changes) and rebuild the graphical lookup. */
  render(): void {
    if (!this.osmd.Sheet) return
    this.osmd.setOptions({ drawFingerings: this.opts.fingering })
    this.osmd.Zoom = this.opts.zoom
    const keep = this.pos
    this.osmd.render()
    this.osmd.cursor.show()
    this.walk(false)
    this.colored.clear()
    this.goToPos(keep)
    this.drawNoteNames()
  }

  private assignHands(): void {
    // Lowest-sounding staff = left hand (if there is more than one staff); everything else = right.
    const staves = this.osmd.Sheet.Staves
    if (staves.length <= 1) {
      staves.forEach((_, i) => this.staffHand.set(i, 'R'))
      return
    }
    const sums = staves.map(() => ({ sum: 0, n: 0 }))
    for (const m of this.osmd.Sheet.SourceMeasures) {
      for (const container of m.VerticalSourceStaffEntryContainers) {
        for (const se of container.StaffEntries) {
          if (!se) continue
          const si = staves.indexOf(se.ParentStaff)
          for (const ve of se.VoiceEntries) for (const n of ve.Notes) {
            if (!n.isRest() && n.Pitch) (sums[si].sum += n.halfTone), sums[si].n++
          }
        }
      }
    }
    const means = sums.map((s, i) => ({ i, mean: s.n ? s.sum / s.n : 1e9 }))
    const lowest = means.filter((m) => m.mean < 1e9).sort((a, b) => a.mean - b.mean)[0]?.i
    staves.forEach((_, i) => this.staffHand.set(i, i === lowest ? 'L' : 'R'))
  }

  /** Walk the cursor once over the whole piece (repeats expanded). */
  private walk(buildTimeline: boolean): Timeline {
    const cursor = this.osmd.cursor
    const staves = this.osmd.Sheet.Staves
    cursor.reset()
    this.gnotes = []
    const steps: Step[] = []
    const stepPos: number[] = []
    const measureStarts: number[] = []
    const timeSigs: TimeSig[] = []
    let lastMeasure = -1
    let pos = 0
    let totalBeats = 0
    const it = () => cursor.Iterator
    while (!it().EndReached) {
      this.gnotes.push(cursor.GNotesUnderCursor())
      if (buildTimeline) {
        const beat = it().CurrentEnrolledTimestamp.RealValue * 4
        const measure = it().CurrentMeasureIndex
        const sm = it().CurrentMeasure
        if (measure !== lastMeasure) {
          // enrolled bar start = beat of the cursor position minus its offset in the bar
          const inBar = it().CurrentSourceTimestamp.RealValue * 4 - sm.AbsoluteTimestamp.RealValue * 4
          measureStarts.push(beat - inBar)
          const ts = sm.ActiveTimeSignature
          timeSigs.push({ num: ts?.Numerator ?? 4, den: ts?.Denominator ?? 4 })
          lastMeasure = measure
        }
        const notes: TLNote[] = []
        for (const ve of cursor.VoicesUnderCursor()) {
          if (ve.IsGrace) continue
          for (const n of ve.Notes as Note[]) {
            if (n.isRest() || !n.Pitch || n.IsCueNote || n.PrintObject === false) continue
            const tie = n.NoteTie
            if (tie && tie.StartNote !== n) continue // tied continuation, not a new onset
            const dur = (tie ? tie.Duration.RealValue : n.Length.RealValue) * 4
            const si = staves.indexOf(n.ParentStaff)
            const fingerRaw = (n as unknown as { Fingering?: { value?: string } }).Fingering?.value
            const finger = fingerRaw && /^\d$/.test(fingerRaw) ? Number(fingerRaw) : undefined
            notes.push({ midi: n.halfTone + 12, hand: this.staffHand.get(si) ?? 'R', durBeats: dur, finger })
          }
        }
        const end = beat + Math.max(0, ...notes.map((n) => n.durBeats))
        totalBeats = Math.max(totalBeats, end, beat)
        if (notes.length) {
          steps.push({ i: steps.length, beat, measure, notes })
          stepPos.push(pos)
        }
      }
      cursor.next()
      pos++
    }
    cursor.reset()
    this.pos = 0
    if (buildTimeline) {
      const lastSm = this.osmd.Sheet.SourceMeasures[lastMeasure]
      if (lastSm && measureStarts.length) {
        totalBeats = Math.max(totalBeats, measureStarts[measureStarts.length - 1] + lastSm.Duration.RealValue * 4)
      }
      this.stepPos = stepPos
      const bpm = this.osmd.Sheet.HasBPMInfo ? this.osmd.Sheet.DefaultStartTempoInBpm : 100
      return { steps, bpm: bpm > 0 ? bpm : 100, totalBeats, measureStarts, timeSigs }
    }
    return this.timeline
  }

  private goToPos(target: number): void {
    const cursor = this.osmd.cursor
    if (target < this.pos) {
      cursor.reset()
      this.pos = 0
    }
    while (this.pos < target && !cursor.Iterator.EndReached) {
      cursor.next()
      this.pos++
    }
  }

  /** Move the cursor to a timeline step (or hide it with -1). */
  showStep(stepIndex: number): void {
    const cursor = this.osmd.cursor
    if (stepIndex < 0) {
      cursor.hide()
      return
    }
    if (cursor.hidden) cursor.show()
    const p = this.stepPos[Math.min(stepIndex, this.stepPos.length - 1)] ?? 0
    this.goToPos(p)
  }

  cursorElement(): HTMLElement | null {
    return (this.osmd.cursor?.cursorElement as HTMLElement | undefined) ?? null
  }

  /** Colour the notes of a step (hints, live feedback or review). null resets. */
  colorStep(stepIndex: number, color: string | null, hand?: Hand): void {
    const p = this.stepPos[stepIndex]
    if (p === undefined) return
    for (const gn of this.gnotes[p] ?? []) {
      const si = this.osmd.Sheet.Staves.indexOf(gn.sourceNote.ParentStaff)
      if (hand && this.staffHand.get(si) !== hand) continue
      this.paint(gn, color)
    }
  }

  clearColors(): void {
    for (const gn of [...this.colored.keys()]) this.paint(gn, null)
  }

  private paint(gn: GraphicalNote, color: string | null): void {
    const c = color ?? '#000000'
    const g = gn as unknown as { setColor?: (c: string, o: object) => void; getSVGGElement?: () => SVGGElement }
    try {
      if (g.setColor) g.setColor(c, { applyToNoteheads: true, applyToStem: true, applyToFlag: true, applyToBeams: false })
      else g.getSVGGElement?.()?.querySelectorAll('path').forEach((el) => el.setAttribute('fill', c))
    } catch {
      /* note not drawn (e.g. hidden) */
    }
    if (color) this.colored.set(gn, color)
    else this.colored.delete(gn)
  }

  private drawNoteNames(): void {
    for (const el of this.overlays) el.remove()
    this.overlays = []
    if (!this.opts.noteNames) return
    for (const list of this.gnotes) {
      for (const gn of list) {
        const n = gn.sourceNote
        if (n.isRest() || !n.Pitch) continue
        const g = gn as unknown as { getSVGGElement?: () => SVGGElement; vfnoteIndex?: number }
        const group = g.getSVGGElement?.()
        const svg = group?.ownerSVGElement
        if (!group || !svg) continue
        const heads = group.querySelectorAll('.vf-notehead')
        const head = (heads[g.vfnoteIndex ?? 0] ?? heads[0]) as SVGGraphicsElement | undefined
        if (!head) continue
        const bb = head.getBBox()
        const t = document.createElementNS(SVG_NS, 'text')
        t.textContent = noteName(n.halfTone + 12, false)
        t.setAttribute('x', String(bb.x + bb.width + 1.5))
        t.setAttribute('y', String(bb.y + bb.height * 0.85))
        t.setAttribute('font-size', String(Math.max(7, bb.height * 0.95)))
        t.setAttribute('font-family', 'system-ui, sans-serif')
        t.setAttribute('font-weight', '600')
        t.setAttribute('fill', '#b03060')
        t.setAttribute('paint-order', 'stroke')
        t.setAttribute('stroke', '#fff')
        t.setAttribute('stroke-width', '2')
        t.setAttribute('class', 'note-name')
        svg.appendChild(t)
        this.overlays.push(t)
      }
    }
  }

  /** Step index -> measure index (for loops by measure). */
  stepRangeForMeasures(from: number, to: number): [number, number] | null {
    const idx = this.timeline.steps.filter((s) => s.measure >= from && s.measure <= to).map((s) => s.i)
    return idx.length ? [idx[0], idx[idx.length - 1]] : null
  }

  get measureCount(): number {
    return this.osmd.Sheet?.SourceMeasures.length ?? 0
  }

  dispose(): void {
    try {
      this.osmd.clear()
    } catch {
      /* ignore */
    }
  }
}
