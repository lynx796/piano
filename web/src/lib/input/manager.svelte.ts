/** Chooses and runs the note input: MIDI, microphone or the on-screen keyboard (always available). */
import { kvGet } from '../data/local'
import type { Stamped } from '../data/api'
import { connectMidi, midiSupported, type MidiConnection } from './midi'
import { mic, type Calibration } from './mic'

export type ActiveInput = 'none' | 'mic' | 'midi' | 'keyboard'

class InputManager {
  active = $state<ActiveInput>('none')
  midiInputs = $state<string[]>([])
  error = $state<string | null>(null)
  readonly midiAvailable = midiSupported()
  private midi: MidiConnection | null = null

  async calibration(): Promise<Calibration | null> {
    return (await kvGet<Stamped<Calibration>>('calibration'))?.value ?? null
  }

  async start(pref: 'auto' | 'mic' | 'midi' | 'keyboard', opts: { selfFilter: boolean; volume: number }): Promise<void> {
    this.error = null
    let want = pref
    if (want === 'auto' || want === 'midi') {
      if (this.midiAvailable) {
        try {
          if (!this.midi) this.midi = await connectMidi((names) => (this.midiInputs = names))
          this.midiInputs = this.midi.inputs
        } catch (e) {
          if (want === 'midi') this.error = e instanceof Error ? e.message : String(e)
        }
      }
      if (want === 'auto') want = this.midiInputs.length ? 'midi' : 'mic'
    }
    if (want === 'midi') {
      mic.stop()
      this.active = this.midiInputs.length ? 'midi' : 'keyboard'
      if (!this.midiInputs.length) this.error = 'No MIDI device connected. Use the microphone or the on-screen keyboard.'
      return
    }
    if (want === 'mic') {
      try {
        mic.selfFilter = opts.selfFilter
        mic.appVolume = opts.volume
        await mic.start(await this.calibration())
        this.active = 'mic'
      } catch (e) {
        this.error = `Microphone unavailable: ${e instanceof Error ? e.message : String(e)}`
        this.active = 'keyboard'
      }
      return
    }
    mic.stop()
    this.active = 'keyboard'
  }

  setExpected(midis: number[]): void {
    mic.setExpected(midis)
  }

  stop(): void {
    mic.stop()
    this.active = 'none'
  }
}

export const inputs = new InputManager()
