export type Hand = 'L' | 'R'

/** A note onset in the score. Tied continuations are not separate onsets. */
export interface TLNote {
  midi: number
  hand: Hand
  /** Sounding duration in quarter beats, including tied continuations. */
  durBeats: number
  finger?: number
}

/** All notes that start at the same moment (a cursor position). */
export interface Step {
  i: number
  /** Start, in quarter beats from the beginning (repeats expanded). */
  beat: number
  /** 0-based measure index. */
  measure: number
  notes: TLNote[]
}

export interface TimeSig {
  num: number
  den: number
}

export interface Timeline {
  steps: Step[]
  /** Quarter-note tempo written in the score. */
  bpm: number
  totalBeats: number
  /** Start beat of every measure (enrolled order). */
  measureStarts: number[]
  timeSigs: TimeSig[]
}

export type NoteEventType = 'on' | 'off'

/** The single stream every input (mic or MIDI) produces and every mode consumes. */
export interface NoteEvent {
  type: NoteEventType
  midi: number
  velocity: number
  /** Milliseconds on the shared clock (performance.now()). */
  time: number
  source: 'mic' | 'midi' | 'keyboard' | 'test'
}

export const NOTE_NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B']

export function noteName(midi: number, withOctave = true): string {
  const n = NOTE_NAMES[((midi % 12) + 12) % 12]
  return withOctave ? `${n}${Math.floor(midi / 12) - 1}` : n
}

export function isBlackKey(midi: number): boolean {
  return [1, 3, 6, 8, 10].includes(((midi % 12) + 12) % 12)
}

export function msPerBeat(bpm: number, tempoFactor: number): number {
  return 60000 / (bpm * tempoFactor)
}

/** Clicks per bar for a time signature, and the beat length of one click in quarter beats. */
export function clickGrid(ts: TimeSig): { clicks: number; clickBeats: number } {
  const unit = 4 / ts.den
  if (ts.den === 8 && ts.num % 3 === 0 && ts.num > 3) return { clicks: ts.num / 3, clickBeats: unit * 3 }
  return { clicks: ts.num, clickBeats: unit }
}
