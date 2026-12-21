/** Sampled piano (Salamander Grand, one sample every minor third, pitch-shifted in between). */
import { audio, masterOut, toCtxTime } from './context'

const SAMPLE_NAMES: [string, number][] = []
for (let o = 0; o <= 7; o++) {
  for (const [n, pc] of [['C', 0], ['Ds', 3], ['Fs', 6], ['A', 9]] as const) {
    const midi = 12 * (o + 1) + pc
    if (midi < 21) continue
    SAMPLE_NAMES.push([`${n}${o}`, midi])
  }
}
SAMPLE_NAMES.push(['C8', 108])

const buffers = new Map<number, AudioBuffer>()
let loading: Promise<void> | null = null

export function samplesLoaded(): boolean {
  return buffers.size === SAMPLE_NAMES.length
}

export function loadSamples(base = '/samples/salamander/'): Promise<void> {
  if (!loading) {
    loading = Promise.all(
      SAMPLE_NAMES.map(async ([name, midi]) => {
        const res = await fetch(`${base}${name}.mp3`)
        if (!res.ok) throw new Error(`sample ${name}: ${res.status}`)
        const data = await res.arrayBuffer()
        buffers.set(midi, await audio().decodeAudioData(data))
      }),
    ).then(() => undefined)
    loading.catch(() => (loading = null))
  }
  return loading
}

function nearest(midi: number): [number, AudioBuffer] | null {
  let best: number | null = null
  for (const m of buffers.keys()) if (best === null || Math.abs(m - midi) < Math.abs(best - midi)) best = m
  return best === null ? null : [best, buffers.get(best)!]
}

/** A sounding note produced by the app itself (used to ignore our own sound on the mic). */
export interface OwnNote {
  midi: number
  startMs: number
  endMs: number
  velocity: number
}

const ownNotes: OwnNote[] = []

export function ownNotesAt(perfMs: number, releaseMs = 600): OwnNote[] {
  while (ownNotes.length && ownNotes[0].endMs + 5000 < perfMs) ownNotes.shift()
  return ownNotes.filter((n) => n.startMs - 30 <= perfMs && perfMs <= n.endMs + releaseMs)
}

export interface PlayOptions {
  /** performance.now() time to start; default now. */
  atMs?: number
  durationS?: number
  velocity?: number // 0..1
  gain?: number
  out?: AudioNode
}

export function playNote(midi: number, o: PlayOptions = {}): () => void {
  const c = audio()
  const s = nearest(midi)
  if (!s) return () => {}
  const [sampleMidi, buf] = s
  const atMs = o.atMs ?? performance.now()
  const when = Math.max(c.currentTime, toCtxTime(atMs))
  const dur = Math.max(0.08, o.durationS ?? 0.8)
  const vel = Math.max(0.05, Math.min(1, o.velocity ?? 0.75))
  const src = c.createBufferSource()
  src.buffer = buf
  src.playbackRate.value = Math.pow(2, (midi - sampleMidi) / 12)
  const g = c.createGain()
  const peak = (o.gain ?? 1) * (0.15 + 0.85 * vel * vel)
  g.gain.setValueAtTime(0, when)
  g.gain.linearRampToValueAtTime(peak, when + 0.004)
  g.gain.setTargetAtTime(peak * 0.6, when + 0.05, Math.max(0.3, dur))
  const release = when + dur
  g.gain.setTargetAtTime(0, release, 0.12)
  src.connect(g)
  g.connect(o.out ?? masterOut())
  src.start(when)
  src.stop(release + 1.2)
  ownNotes.push({ midi, startMs: atMs, endMs: atMs + dur * 1000, velocity: vel })
  return () => {
    const t = c.currentTime
    g.gain.cancelScheduledValues(t)
    g.gain.setTargetAtTime(0, t, 0.05)
    src.stop(t + 0.4)
  }
}
