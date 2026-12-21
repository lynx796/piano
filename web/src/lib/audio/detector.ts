/**
 * Polyphonic piano note detector for the microphone.
 *
 * Per frame: magnitude spectrum -> log compression -> iterative harmonic-sum estimation (pick the strongest
 * candidate, attenuate its partials, repeat). Over time: per-note onset/offset logic with hysteresis, a slowly
 * tracked noise floor, and priors from the practice engine (the notes that are expected next get a lower
 * threshold). Notes the app itself is playing can be masked (self-sound filtering).
 *
 * Pure TypeScript with no Web Audio dependency, so it runs the same in the browser and in unit tests.
 */
import { FFT } from './fft'

export const MIDI_LO = 21
export const MIDI_HI = 108

export interface DetectorEvent {
  type: 'on' | 'off'
  midi: number
  velocity: number
  time: number // ms on the caller's clock
}

export interface DetectorOptions {
  /** Base detection threshold (compressed-salience units, above the noise floor). */
  threshold: number
  /** Multiplier on the threshold for expected notes (< 1 makes them easier to detect). */
  expectedFactor: number
  /** Multiplier for notes that are not expected (> 1 makes stray detections rarer). */
  unexpectedFactor: number
  maxPolyphony: number
  /** Ignore everything below this frame energy (silence gate). */
  gate: number
  /** Tuning reference for A4 in Hz (from the tuning check). */
  a4: number
  /** Latency compensation (ms) subtracted from event times. */
  latencyMs: number
  /** Further notes in a frame must reach this share of the strongest one. */
  relFloor: number
  /** Extra threshold factor for very high notes (few partials, easily faked by overtones). */
  highFactor: number
}

export const DEFAULT_DETECTOR_OPTIONS: DetectorOptions = {
  threshold: 1.2,
  expectedFactor: 0.7,
  unexpectedFactor: 1.15,
  maxPolyphony: 6,
  gate: 0.0012,
  a4: 440,
  latencyMs: 0,
  relFloor: 0.4,
  highFactor: 2.2,
}

/** Something the app is sounding right now, to be masked from the mic (self-sound filtering). */
export interface MaskNote {
  midi: number
  /** 0..1 estimate of how loud it currently is at the mic. */
  level: number
}

/** Learned self-sound calibration: per-note salience at the mic when the app plays it at velocity 0.7. */
export interface SelfSoundProfile {
  /** salience[midi - MIDI_LO] of the note's own fundamental slot. */
  self: number[]
  /** salience the note leaks into other note slots: leak[midi - MIDI_LO] = list of [otherMidi, salience]. */
  leak: [number, number][][]
  delayMs: number
  volume: number
}

interface NoteTrack {
  on: boolean
  peak: number
  onsetAt: number
  offAt: number
  belowFrames: number
  history: number[] // recent levels (newest last)
}

export class NoteDetector {
  readonly n: number
  readonly hop: number
  readonly opts: DetectorOptions
  private fft: FFT
  private buf: Float32Array
  private bufFill = 0
  private bufTime = 0 // time (ms) of buf[0]
  private mag: Float32Array
  private comp: Float32Array
  private prevComp: Float32Array
  private resid: Float32Array
  private prefix: Float32Array
  private white: Float32Array
  private partials: { lo: number; hi: number; w: number; f: number; sigma: number }[][] = []
  private pkF = new Float32Array(512)
  private pkA = new Float32Array(512)
  private pkR = new Float32Array(512) // residual amplitudes during iterative estimation
  private pkN = 0
  private weightSum: number[] = []
  private tracks: NoteTrack[] = []
  private noise: Float32Array
  private fluxHist: number[] = []
  private spikeAge = 1000
  private expected = new Set<number>()
  private mask: MaskNote[] = []
  private profile: SelfSoundProfile | null = null
  /** Exposed for calibration and the debug view. */
  lastSalience: Float32Array
  lastEnergy = 0
  frames = 0

  constructor(
    readonly sampleRate: number,
    opts: Partial<DetectorOptions> = {},
  ) {
    this.opts = { ...DEFAULT_DETECTOR_OPTIONS, ...opts }
    this.n = sampleRate > 32000 ? 4096 : 2048
    this.hop = this.n / 8
    this.fft = new FFT(this.n)
    this.buf = new Float32Array(this.n)
    this.mag = new Float32Array(this.n / 2)
    this.comp = new Float32Array(this.n / 2)
    this.prevComp = new Float32Array(this.n / 2)
    this.resid = new Float32Array(this.n / 2)
    this.prefix = new Float32Array(this.n / 2 + 1)
    this.white = new Float32Array(this.n / 2)
    this.noise = new Float32Array(MIDI_HI - MIDI_LO + 1).fill(0.05)
    this.lastSalience = new Float32Array(MIDI_HI - MIDI_LO + 1)
    for (let m = MIDI_LO; m <= MIDI_HI; m++) this.tracks.push({ on: false, peak: 0, onsetAt: 0, offAt: -1e9, belowFrames: 0, history: [] })
    this.buildPartials()
  }

  private buildPartials(): void {
    const binHz = this.sampleRate / this.n
    const nyq = Math.min(this.sampleRate / 2, 6000)
    this.partials = []
    this.weightSum = []
    for (let m = MIDI_LO; m <= MIDI_HI; m++) {
      const f0 = this.opts.a4 * Math.pow(2, (m - 69) / 12)
      const list: { lo: number; hi: number; w: number; f: number; sigma: number }[] = []
      // Piano strings are slightly inharmonic: partial k sits at k*f0*sqrt(1 + B k^2).
      const B = m < 40 ? 0.0002 : m < 70 ? 0.0004 : 0.001
      const K = m < 45 ? 10 : m < 70 ? 8 : 6
      for (let k = 1; k <= K; k++) {
        const fk = k * f0 * Math.sqrt(1 + B * k * k)
        if (fk > nyq) break
        const tol = Math.pow(2, (k === 1 ? 0.45 : 0.35) / 12)
        let lo = Math.floor(fk / tol / binHz)
        let hi = Math.ceil((fk * tol) / binHz)
        const c = Math.round(fk / binHz)
        lo = Math.max(1, Math.min(lo, c - 1))
        hi = Math.max(hi, c + 1)
        // Low notes have weak fundamentals on a piano: weigh partials evenly there.
        const w = m < 48 ? 1 / Math.pow(k, 0.35) : 1 / Math.pow(k, 0.7)
        const res = 1200 * Math.log2(1 + (0.22 * binHz) / fk)
        const sigma = Math.sqrt((k === 1 ? 35 : 28) ** 2 + res * res)
        list.push({ lo, hi, w, f: fk, sigma })
      }
      this.partials.push(list)
      this.weightSum.push(list.reduce((a, p) => a + p.w, 0))
    }
  }

  setTuning(a4: number): void {
    this.opts.a4 = a4
    this.buildPartials()
  }

  setExpected(midis: Iterable<number>): void {
    this.expected = new Set(midis)
  }

  setMask(mask: MaskNote[]): void {
    this.mask = mask
  }

  setSelfProfile(p: SelfSoundProfile | null): void {
    this.profile = p
  }

  /** Seed the noise floor from a recording of silence (calibration step 1). */
  learnNoise(levels: Float32Array): void {
    for (let i = 0; i < this.noise.length; i++) this.noise[i] = Math.max(0.02, levels[i])
  }

  noiseFloor(): Float32Array {
    return this.noise.slice()
  }

  reset(): void {
    this.bufFill = 0
    for (const t of this.tracks) (t.on = false), (t.history = []), (t.peak = 0)
  }

  /** Feed samples (any length). `time` is the clock time (ms) of samples[0]. */
  process(samples: Float32Array, time: number): DetectorEvent[] {
    const out: DetectorEvent[] = []
    let i = 0
    if (this.bufFill === 0) this.bufTime = time
    const msPerSample = 1000 / this.sampleRate
    while (i < samples.length) {
      const take = Math.min(this.n - this.bufFill, samples.length - i)
      this.buf.set(samples.subarray(i, i + take), this.bufFill)
      this.bufFill += take
      i += take
      if (this.bufFill === this.n) {
        const frameEnd = this.bufTime + this.n * msPerSample
        this.frame(frameEnd, out)
        this.buf.copyWithin(0, this.hop)
        this.bufFill = this.n - this.hop
        this.bufTime += this.hop * msPerSample
      }
    }
    return out
  }

  /** Spectral whitening: keep only what sticks out above the local spectral mean (peaks = partials). */
  private whiten(): void {
    const c = this.comp
    const L = c.length
    const pre = this.prefix
    pre[0] = 0
    for (let k = 0; k < L; k++) pre[k + 1] = pre[k] + c[k]
    const binHz = this.sampleRate / this.n
    for (let k = 0; k < L; k++) {
      const half = Math.max(3, Math.round(Math.max(40, k * binHz * 0.08) / binHz))
      const lo = Math.max(0, k - half)
      const hi = Math.min(L, k + half + 1)
      const mean = (pre[hi] - pre[lo]) / (hi - lo)
      this.white[k] = Math.max(0, c[k] - mean * 1.05)
    }
    c.set(this.white)
  }

  /** Spectral peaks of the whitened spectrum, with parabolic interpolation for precise frequencies. */
  private findPeaks(): void {
    const w = this.comp
    const binHz = this.sampleRate / this.n
    let n = 0
    for (let k = 2; k < w.length - 2 && n < this.pkF.length; k++) {
      const b = w[k]
      if (b < 0.04 || b < w[k - 1] || b <= w[k + 1]) continue
      const a = w[k - 1]
      const c = w[k + 1]
      const den = a - 2 * b + c
      const p = den !== 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den)) : 0
      this.pkF[n] = (k + p) * binHz
      this.pkA[n] = b - 0.25 * (a - c) * p
      n++
    }
    this.pkN = n
    this.pkR.set(this.pkA.subarray(0, n))
  }

  /** Best peak match for one partial: amplitude x closeness (Gaussian in cents). Returns [value, peakIndex]. */
  private matchPartial(amp: Float32Array, f: number, sigma: number): [number, number] {
    const F = this.pkF
    let lo = 0
    let hi = this.pkN - 1
    if (hi < 0) return [0, -1]
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (F[mid] < f) lo = mid + 1
      else hi = mid
    }
    let best = 0
    let bi = -1
    for (let j = Math.max(0, lo - 2); j <= Math.min(this.pkN - 1, lo + 1); j++) {
      const cents = 1200 * Math.log2(F[j] / f)
      if (Math.abs(cents) > 3 * sigma) continue
      const v = amp[j] * Math.exp(-(cents * cents) / (2 * sigma * sigma))
      if (v > best) (best = v), (bi = j)
    }
    return [best, bi]
  }

  private salienceOf(spec: Float32Array, idx: number): number {
    const amp = spec === this.resid ? this.pkR : this.pkA
    let s = 0
    for (const p of this.partials[idx]) s += p.w * this.matchPartial(amp, p.f, p.sigma)[0]
    return s / this.weightSum[idx]
  }

  private fundamental(spec: Float32Array, idx: number): number {
    return this.partialAt(spec, idx, 1)
  }

  private partialAt(spec: Float32Array, idx: number, k: number): number {
    const p = this.partials[idx][k - 1]
    if (!p) return 0
    return this.matchPartial(spec === this.resid ? this.pkR : this.pkA, p.f, p.sigma)[0]
  }

  /**
   * Octave errors: an overtone (octave, octave + fifth, two octaves) of the real note often wins the harmonic
   * sum. Switch to the lower candidate only if it has real odd partials (1st, 3rd) of its own; a "ghost" below
   * the real note only sees the real note's partials at its even positions.
   */
  private preferLowerOctave(idx: number, sal: number): number {
    for (const d of [12, 19, 24]) {
      const sub = idx - d
      if (sub < 0) continue
      const ms = sub + MIDI_LO
      const mi = idx + MIDI_LO
      // Never trade an expected note for an unexpected one below it.
      if (this.expected.size && this.expected.has(mi) && !this.expected.has(ms)) continue
      const subSal = this.salienceOf(this.resid, sub) - this.noise[sub]
      if (subSal < 0.7 * sal) continue
      // Bass strings have weak fundamentals: judge low candidates by their 3rd and 5th partials instead.
      const low = ms < 48
      const odd = low
        ? (this.partialAt(this.resid, sub, 3) + this.partialAt(this.resid, sub, 5)) / 2
        : (this.partialAt(this.resid, sub, 1) + this.partialAt(this.resid, sub, 3)) / 2
      const even = (this.partialAt(this.resid, sub, 2) + this.partialAt(this.resid, sub, 4)) / 2
      if (even > 0 && odd >= 0.45 * even && (low || this.fundamental(this.resid, sub) > 0.2)) return sub
    }
    return idx
  }

  /**
   * Remove a found note's partials from the residual. A partial shared with another note keeps whatever is
   * clearly above this note's typical partial level, so the other note can still be found.
   */
  private attenuate(_spec: Float32Array, idx: number, amount: number): void {
    const matches: [number, number][] = []
    for (const p of this.partials[idx]) {
      const [v, j] = this.matchPartial(this.pkR, p.f, p.sigma * 1.5)
      if (j >= 0) matches.push([j, v])
    }
    if (!matches.length) return
    const vals = matches.map(([j]) => this.pkR[j]).sort((a, b) => a - b)
    const typical = vals[Math.floor(vals.length / 2)]
    for (const [j] of matches) {
      const a = this.pkR[j]
      this.pkR[j] = Math.max(a * (1 - amount), a - typical * 1.1)
    }
  }

  private frame(frameEnd: number, out: DetectorEvent[]): void {
    this.frames++
    // Energy gate
    let e = 0
    for (let k = 0; k < this.n; k++) e += this.buf[k] * this.buf[k]
    e = Math.sqrt(e / this.n)
    this.lastEnergy = e
    const time = frameEnd - (this.n / this.sampleRate) * 1000 * 0.62 - this.opts.latencyMs

    this.fft.magnitudes(this.buf, this.mag)
    // Log compression, relative to a fixed reference so loud/quiet playing both work.
    let flux = 0
    for (let k = 0; k < this.mag.length; k++) {
      const c = Math.log1p(this.mag[k] * 8)
      const d = c - this.prevComp[k]
      if (d > 0 && k > 3) flux += d
      this.comp[k] = c
    }
    this.prevComp.set(this.comp)
    this.whiten()
    this.findPeaks()
    this.fluxHist.push(flux)
    if (this.fluxHist.length > 60) this.fluxHist.shift()
    const sorted = [...this.fluxHist].sort((a, b) => a - b)
    const fluxMed = sorted[Math.floor(sorted.length / 2)] || 1
    // The broadband attack shows up a few frames before the pitch is clear: keep it "recent" for one window.
    if (flux > fluxMed * 1.8 + 2) this.spikeAge = 0
    else this.spikeAge++
    const fluxSpike = this.spikeAge <= 9

    // Self-sound masking with a calibrated profile: subtract the app's own expected partial energy.
    this.resid.set(this.comp)
    const levels = this.lastSalience
    levels.fill(0)
    const selected: number[] = []
    if (e >= this.opts.gate) {
      for (let iter = 0; iter < this.opts.maxPolyphony; iter++) {
        let best = -1
        let bestScore = 0
        let bestSal = 0
        for (let idx = 0; idx < this.partials.length; idx++) {
          if (selected.includes(idx)) continue
          const m = idx + MIDI_LO
          let sal = this.salienceOf(this.resid, idx) - this.noise[idx]
          // Expected notes may share partials with other chord notes that were removed first: judge them
          // mostly on the full spectrum.
          if (this.expected.has(m)) sal = Math.max(sal, 0.8 * (this.salienceOf(this.comp, idx) - this.noise[idx]))
          if (sal <= 0) continue
          const f = this.factorFor(m)
          const score = sal / f
          if (score > bestScore) (bestScore = score), (best = idx), (bestSal = sal)
        }
        if (best < 0 || bestScore < this.opts.threshold) break
        const rel = this.expected.has(best + MIDI_LO) ? this.opts.relFloor * 0.4 : this.opts.relFloor
        if (selected.length && bestSal < rel * levels[selected[0]]) break
        best = this.preferLowerOctave(best, bestSal)
        bestSal = Math.max(bestSal, this.salienceOf(this.resid, best) - this.noise[best])
        if (selected.includes(best)) {
          this.attenuate(this.resid, best, 0.85)
          continue
        }
        // Upper-octave ghost of a note already found (its partials are that note's even partials).
        const ghostOf = [12, 19, 24].map((d) => best - d).find((b) => b >= 0 && selected.includes(b))
        if (ghostOf !== undefined && bestSal < 0.85 * levels[ghostOf] && !this.expected.has(best + MIDI_LO)) {
          this.attenuate(this.resid, best, 0.9)
          continue
        }
        selected.push(best)
        levels[best] = bestSal
        this.attenuate(this.resid, best, 0.9)
      }
    }
    // Slowly track the noise floor from frames without detections.
    if (!selected.length) {
      for (let idx = 0; idx < this.noise.length; idx++) {
        const s = this.salienceOf(this.comp, idx)
        const nf = this.noise[idx]
        this.noise[idx] = s < nf ? nf * 0.97 + s * 0.03 : nf * 0.999 + s * 0.001
      }
    }

    // Per-note temporal logic.
    for (let idx = 0; idx < this.tracks.length; idx++) {
      const t = this.tracks[idx]
      const m = idx + MIDI_LO
      const lv = levels[idx]
      t.history.push(lv)
      if (t.history.length > 6) t.history.shift()
      const prev = t.history.length > 3 ? t.history[t.history.length - 4] : 0
      if (!t.on) {
        // A new onset needs a broadband attack (flux spike) or a jump from (near) silence for this note.
        const fresh = prev < 0.15 * lv && time - t.offAt > 120
        if (lv > 0 && (fluxSpike || (fresh && lv > prev * 1.6 + 0.3))) {
          // Require the note to be present in two consecutive frames to avoid one-frame blips.
          const last = t.history[t.history.length - 2] ?? 0
          if (last > 0 || this.expected.has(m)) {
            t.on = true
            t.peak = lv
            t.onsetAt = time
            t.belowFrames = 0
            out.push({ type: 'on', midi: m, velocity: Math.min(1, 0.25 + lv / 4), time })
          }
        }
      } else {
        t.peak = Math.max(t.peak, lv)
        const reattack = lv > prev * 1.7 + 0.5 && fluxSpike && time - t.onsetAt > 150 && prev < 0.7 * t.peak
        if (reattack) {
          out.push({ type: 'off', midi: m, velocity: 0, time })
          out.push({ type: 'on', midi: m, velocity: Math.min(1, 0.25 + lv / 4), time })
          t.onsetAt = time
          t.peak = lv
          t.belowFrames = 0
        } else if (lv < t.peak * 0.18 || lv === 0) {
          if (++t.belowFrames >= 4) {
            t.on = false
            t.offAt = time
            out.push({ type: 'off', midi: m, velocity: 0, time })
          }
        } else t.belowFrames = 0
      }
    }
  }

  private factorFor(m: number): number {
    let f = this.expected.size === 0 ? 1 : this.expected.has(m) ? this.opts.expectedFactor : this.opts.unexpectedFactor
    if (this.tracks[m - MIDI_LO].on) f *= 0.55 // hysteresis: a sounding note stays on until it really fades
    if (m > 84 && !this.expected.has(m)) f *= this.opts.highFactor
    // Sub-harmonic ghosts: an unexpected note an octave (or octave + fifth, two octaves) below an expected one.
    if (this.expected.size && !this.expected.has(m)) {
      for (const d of [12, 19, 24]) if (this.expected.has(m + d)) f *= 1.8
    }
    // Mask notes the app is playing (and their strongest overtone slots).
    for (const k of this.mask) {
      const d = m - k.midi
      if (d === 0 || d === 12 || d === 19 || d === 24) {
        const base = this.profile ? this.profileLeak(k.midi, m) : d === 0 ? 2.5 : 1.6
        f *= 1 + base * k.level
      }
    }
    return f
  }

  private profileLeak(own: number, m: number): number {
    const p = this.profile!
    const idx = own - MIDI_LO
    if (m === own) return Math.max(0.5, (p.self[idx] ?? 1) * 1.2)
    const leak = p.leak[idx]?.find(([o]) => o === m)?.[1] ?? 0
    return Math.max(0.3, leak * 1.5)
  }

  /** Salience of every note on the current full frame (calibration: noise floor, self-sound profile). */
  rawSalience(): Float32Array {
    const out = new Float32Array(this.partials.length)
    for (let idx = 0; idx < out.length; idx++) out[idx] = this.salienceOf(this.comp, idx)
    return out
  }

  /** Deviation (cents) of a sounding note's partials from equal temperament at the current A4 (tuning check). */
  measureCents(midi: number): number | null {
    const idx = midi - MIDI_LO
    const list = this.partials[idx]
    if (!list) return null
    const devs: number[] = []
    for (let k = 0; k < Math.min(4, list.length); k++) {
      const p = list[k]
      const [v, j] = this.matchPartial(this.pkA, p.f, p.sigma)
      if (j < 0 || v < 0.3) continue
      devs.push(1200 * Math.log2(this.pkF[j] / p.f))
    }
    if (!devs.length) return null
    devs.sort((a, b) => a - b)
    return devs[Math.floor(devs.length / 2)]
  }

  activeNotes(): number[] {
    return this.tracks.flatMap((t, i) => (t.on ? [i + MIDI_LO] : []))
  }
}
