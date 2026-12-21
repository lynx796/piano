import type { NoteEvent } from '../core/types'

type Listener = (e: NoteEvent) => void

/** The single note stream: mic, MIDI and the on-screen keyboard all emit here. */
class NoteBus {
  private listeners = new Set<Listener>()
  readonly down = new Set<number>()

  on(fn: Listener): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  emit(e: NoteEvent): void {
    if (e.type === 'on') this.down.add(e.midi)
    else this.down.delete(e.midi)
    for (const l of this.listeners) l(e)
  }
}

export const noteBus = new NoteBus()
