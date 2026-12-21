import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { NoteDetector, type DetectorEvent, type DetectorOptions } from '../src/lib/audio/detector'

export const SR = 48000
export const ROOT = resolve(__dirname, '../..')

export function hasFfmpeg(): boolean {
  return spawnSync('ffmpeg', ['-version']).status === 0
}

/** Decode any audio file to mono float32 at SR. */
export function decode(path: string, sr = SR): Float32Array {
  const p = spawnSync('ffmpeg', ['-loglevel', 'error', '-i', path, '-ac', '1', '-ar', String(sr), '-f', 'f32le', '-'], {
    maxBuffer: 1 << 30,
  })
  if (p.status !== 0) throw new Error(`ffmpeg failed for ${path}: ${p.stderr}`)
  const b = p.stdout as Buffer
  return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4).slice()
}

const sampleCache = new Map<number, Float32Array>()
const SAMPLE_POINTS: [string, number][] = []
for (let o = 0; o <= 7; o++) for (const [n, pc] of [['C', 0], ['Ds', 3], ['Fs', 6], ['A', 9]] as const) {
  const m = 12 * (o + 1) + pc
  if (m >= 21) SAMPLE_POINTS.push([`${n}${o}`, m])
}
SAMPLE_POINTS.push(['C8', 108])

/** A piano note rendered from the app's own samples (resampled for pitch), like the browser sampler does. */
export function pianoNote(midi: number, seconds = 1.2, gain = 0.5): Float32Array {
  const [name, base] = SAMPLE_POINTS.reduce((a, b) => (Math.abs(b[1] - midi) < Math.abs(a[1] - midi) ? b : a))
  let src = sampleCache.get(base)
  if (!src) {
    src = decode(resolve(ROOT, `web/public/samples/salamander/${name}.mp3`))
    sampleCache.set(base, src)
  }
  const rate = Math.pow(2, (midi - base) / 12)
  const n = Math.floor(seconds * SR)
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const x = i * rate
    const j = Math.floor(x)
    if (j + 1 >= src.length) break
    const env = i > n - 2400 ? (n - i) / 2400 : 1
    out[i] = gain * env * (src[j] + (src[j + 1] - src[j]) * (x - j))
  }
  return out
}

export function mix(len: number, parts: { at: number; data: Float32Array }[], noise = 0.0015): Float32Array {
  const out = new Float32Array(Math.floor(len * SR))
  let seed = 1234567
  for (let i = 0; i < out.length; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    out[i] = noise * ((seed / 0x7fffffff) * 2 - 1)
  }
  for (const p of parts) {
    const o = Math.floor(p.at * SR)
    for (let i = 0; i < p.data.length && o + i < out.length; i++) out[o + i] += p.data[i]
  }
  return out
}

export function runDetector(
  audio: Float32Array,
  opts: Partial<DetectorOptions> = {},
  expectedAt?: (ms: number) => number[],
): DetectorEvent[] {
  const d = new NoteDetector(SR, opts)
  const ev: DetectorEvent[] = []
  const chunk = 1024
  for (let i = 0; i + chunk <= audio.length; i += chunk) {
    const t = (i / SR) * 1000
    if (expectedAt) d.setExpected(expectedAt(t))
    ev.push(...d.process(audio.subarray(i, i + chunk), t))
  }
  return ev
}

export const recording = (name: string) => resolve(ROOT, 'recordings', name)
export const haveRecording = (name: string) => existsSync(recording(name))
