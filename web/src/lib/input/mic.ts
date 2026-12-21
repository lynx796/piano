/** Microphone input: getUserMedia -> AudioWorklet -> NoteDetector -> note bus. Audio never leaves the device. */
import { audio, toPerfMs } from '../audio/context'
import { NoteDetector, type DetectorEvent, type SelfSoundProfile } from '../audio/detector'
import { ownNotesAt } from '../audio/sampler'
import { noteBus } from './bus'

export interface Calibration {
  a4: number
  noise: number[] | null
  latencyMs: number
  profile: SelfSoundProfile | null
  volume: number | null
  at: number
}

export class Mic {
  detector: NoteDetector | null = null
  private stream: MediaStream | null = null
  private node: AudioWorkletNode | null = null
  private src: MediaStreamAudioSourceNode | null = null
  private sink: GainNode | null = null
  selfFilter = true
  appVolume = 0.9
  /** Raw frame hook (calibration). */
  onFrame: ((d: NoteDetector, events: DetectorEvent[], time: number) => void) | null = null
  /** When false, detected notes are not forwarded to the note bus (calibration uses onFrame instead). */
  emit = true
  level = 0

  get running(): boolean {
    return !!this.stream
  }

  async start(cal: Calibration | null): Promise<void> {
    if (this.stream) return
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('This browser cannot use the microphone (HTTPS needed).')
    const ctx = audio()
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    })
    await ctx.audioWorklet.addModule('/worklets/capture.js')
    this.src = ctx.createMediaStreamSource(this.stream)
    this.node = new AudioWorkletNode(ctx, 'capture', { numberOfInputs: 1, numberOfOutputs: 1 })
    this.sink = ctx.createGain()
    this.sink.gain.value = 0
    this.src.connect(this.node)
    this.node.connect(this.sink)
    this.sink.connect(ctx.destination) // keeps the worklet running in all browsers; silent
    const d = new NoteDetector(ctx.sampleRate, {
      a4: cal?.a4 ?? 440,
      latencyMs: cal?.latencyMs ?? 0,
    })
    if (cal?.noise) d.learnNoise(Float32Array.from(cal.noise))
    if (cal?.profile) d.setSelfProfile(cal.profile)
    this.detector = d
    const inputLatency = ((ctx as AudioContext & { baseLatency?: number }).baseLatency ?? 0) * 1000
    this.node.port.onmessage = (e: MessageEvent<{ samples: Float32Array; endTime: number }>) => {
      const { samples, endTime } = e.data
      const t0 = toPerfMs(endTime) - (samples.length / ctx.sampleRate) * 1000 - inputLatency
      let peak = 0
      for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]))
      this.level = this.level * 0.8 + peak * 0.2
      if (this.selfFilter) {
        const now = performance.now()
        d.setMask(ownNotesAt(now).map((n) => {
          const age = Math.max(0, now - n.startMs) / 1000
          const sustain = now <= n.endMs ? 1 : Math.exp(-(now - n.endMs) / 250)
          return { midi: n.midi, level: Math.min(1, n.velocity * this.appVolume * Math.exp(-age / 3) * sustain * 1.4) }
        }))
      }
      const events = d.process(samples, t0)
      this.onFrame?.(d, events, t0)
      if (!this.emit) return
      for (const ev of events) noteBus.emit({ ...ev, source: 'mic' })
    }
  }

  setExpected(midis: number[]): void {
    this.detector?.setExpected(midis)
  }

  stop(): void {
    this.node?.port.close()
    this.node?.disconnect()
    this.src?.disconnect()
    this.sink?.disconnect()
    this.stream?.getTracks().forEach((t) => t.stop())
    this.stream = null
    this.node = null
    this.detector = null
  }
}

export const mic = new Mic()
