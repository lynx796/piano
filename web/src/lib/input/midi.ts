/** Web MIDI input (desktop Chrome/Edge/Firefox, or iPad browsers that add Web MIDI). */
import { noteBus } from './bus'

export function midiSupported(): boolean {
  return typeof navigator !== 'undefined' && 'requestMIDIAccess' in navigator
}

export interface MidiConnection {
  inputs: string[]
  close(): void
}

export async function connectMidi(onChange?: (inputs: string[]) => void): Promise<MidiConnection> {
  if (!midiSupported()) throw new Error('This browser has no Web MIDI support')
  const access = await navigator.requestMIDIAccess({ sysex: false })
  const handler = (ev: MIDIMessageEvent) => {
    const d = ev.data
    if (!d || d.length < 3) return
    const status = d[0] & 0xf0
    const time = ev.timeStamp || performance.now()
    if (status === 0x90 && d[2] > 0) {
      noteBus.emit({ type: 'on', midi: d[1], velocity: d[2] / 127, time, source: 'midi' })
    } else if (status === 0x80 || (status === 0x90 && d[2] === 0)) {
      noteBus.emit({ type: 'off', midi: d[1], velocity: 0, time, source: 'midi' })
    }
  }
  const attach = () => {
    for (const input of access.inputs.values()) input.onmidimessage = handler
    const names = [...access.inputs.values()].map((i) => i.name ?? 'MIDI input')
    onChange?.(names)
    return names
  }
  const inputs = attach()
  access.onstatechange = () => attach()
  return {
    inputs,
    close() {
      for (const input of access.inputs.values()) input.onmidimessage = null
      access.onstatechange = null
    },
  }
}
