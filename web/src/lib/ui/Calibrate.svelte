<script lang="ts">
  import { onDestroy } from 'svelte'
  import { mic, type Calibration } from '../input/mic'
  import { kvGet, kvSet } from '../data/local'
  import type { Stamped } from '../data/api'
  import { store } from '../data/store.svelte'
  import { audio, unlock, setMasterVolume } from '../audio/context'
  import { loadSamples, playNote } from '../audio/sampler'
  import { MIDI_LO, MIDI_HI, type SelfSoundProfile } from '../audio/detector'
  import { noteName } from '../core/types'
  import { inputs } from '../input/manager.svelte'
  import { go } from './router.svelte'

  type Step = 'intro' | 'silence' | 'tuning' | 'self' | 'done'
  let step = $state<Step>('intro')
  let err = $state<string | null>(null)
  let progress = $state(0)
  let level = $state(0)
  let cents = $state<{ midi: number; cents: number }[]>([])
  let cal: Calibration = { a4: 440, noise: null, latencyMs: 0, profile: null, volume: null, at: 0 }
  let existing = $state<Calibration | null>(null)
  let levelTimer = 0

  void kvGet<Stamped<Calibration>>('calibration').then((c) => (existing = c?.value ?? null))

  onDestroy(() => {
    clearInterval(levelTimer)
    mic.onFrame = null
    mic.emit = true
    mic.stop()
    inputs.active = 'none'
  })

  async function begin() {
    err = null
    try {
      await unlock()
      inputs.stop()
      mic.selfFilter = false
      mic.emit = false
      await mic.start(null)
      levelTimer = window.setInterval(() => (level = mic.level), 100)
      await silence()
    } catch (e) {
      err = e instanceof Error ? e.message : String(e)
      step = 'intro'
    }
  }

  function wait(ms: number) {
    return new Promise((r) => setTimeout(r, ms))
  }

  async function silence() {
    step = 'silence'
    const sum = new Float32Array(MIDI_HI - MIDI_LO + 1)
    let n = 0
    mic.onFrame = (d) => {
      const raw = d.rawSalience()
      for (let i = 0; i < sum.length; i++) sum[i] += raw[i]
      n++
    }
    for (let i = 0; i <= 30; i++) {
      progress = i / 30
      await wait(100)
    }
    mic.onFrame = null
    cal.noise = Array.from(sum, (v) => (n ? (v / n) * 1.3 : 0.05))
    mic.detector?.learnNoise(Float32Array.from(cal.noise))
    startTuning()
  }

  function startTuning() {
    step = 'tuning'
    cents = []
    mic.onFrame = (d, events, t) => {
      for (const e of events) {
        if (e.type !== 'on') continue
        // Measure a little after the attack, when the partials are stable.
        const midi = e.midi
        const at = t + 160
        const once = (dd: typeof d, _ev: unknown, tt: number) => {
          if (tt < at) return
          const c = dd.measureCents(midi)
          if (c !== null && Math.abs(c) < 60 && cents.length < 12) cents = [...cents, { midi, cents: c }]
          pending.delete(once)
        }
        pending.add(once)
      }
      for (const fn of [...pending]) fn(d, events, t)
    }
  }
  const pending = new Set<(d: NonNullable<typeof mic.detector>, ev: unknown, t: number) => void>()

  const medianCents = $derived.by(() => {
    if (!cents.length) return null
    const v = cents.map((c) => c.cents).sort((a, b) => a - b)
    return v[Math.floor(v.length / 2)]
  })

  function acceptTuning() {
    mic.onFrame = null
    pending.clear()
    const c = medianCents ?? 0
    cal.a4 = Math.round(440 * Math.pow(2, c / 1200) * 10) / 10
    mic.detector?.setTuning(cal.a4)
    step = 'self'
  }

  async function selfSound() {
    progress = 0
    await loadSamples()
    setMasterVolume(store.settings.volume)
    const notes: number[] = []
    for (let m = 33; m <= 96; m += 3) notes.push(m)
    const self = new Map<number, number>()
    const leak = new Map<number, [number, number][]>()
    const delays: number[] = []
    for (let i = 0; i < notes.length; i++) {
      const m = notes[i]
      const startAt = performance.now() + 120
      const acc = new Float32Array(MIDI_HI - MIDI_LO + 1)
      let frames = 0
      let onsetAt: number | null = null
      mic.onFrame = (d, events, t) => {
        for (const e of events) if (e.type === 'on' && e.midi === m && onsetAt === null) onsetAt = e.time
        if (t > startAt + 150 && t < startAt + 650) {
          const raw = d.rawSalience()
          for (let k = 0; k < acc.length; k++) acc[k] += raw[k]
          frames++
        }
      }
      playNote(m, { atMs: startAt, durationS: 0.6, velocity: 0.7 })
      await wait(1000)
      mic.onFrame = null
      if (frames) {
        const noise = cal.noise ?? []
        const avg = Array.from(acc, (v, k) => Math.max(0, v / frames - (noise[k] ?? 0)))
        self.set(m, avg[m - MIDI_LO])
        leak.set(m, avg.map((v, k) => [k + MIDI_LO, Math.round(v * 100) / 100] as [number, number])
          .filter(([o, v]) => o !== m && v > 0.35).sort((a, b) => b[1] - a[1]).slice(0, 8))
      }
      if (onsetAt !== null) delays.push(onsetAt - startAt)
      progress = (i + 1) / notes.length
    }
    // Fill every note from the nearest measured one.
    const measured = [...self.keys()]
    const profile: SelfSoundProfile = { self: [], leak: [], delayMs: 0, volume: store.settings.volume }
    for (let m = MIDI_LO; m <= MIDI_HI; m++) {
      const near = measured.reduce((a, b) => (Math.abs(b - m) < Math.abs(a - m) ? b : a), measured[0])
      profile.self.push(self.get(near) ?? 1)
      const shift = m - near
      profile.leak.push((leak.get(near) ?? []).map(([o, v]) => [o + shift, v] as [number, number]))
    }
    delays.sort((a, b) => a - b)
    const roundTrip = delays.length ? delays[Math.floor(delays.length / 2)] : 0
    const out = ((audio() as AudioContext & { outputLatency?: number }).outputLatency ?? 0) * 1000
    profile.delayMs = Math.round(roundTrip)
    cal.latencyMs = Math.max(0, Math.round(roundTrip - out))
    cal.profile = profile
    cal.volume = store.settings.volume
    await finish()
  }

  async function finish() {
    mic.onFrame = null
    cal.at = Date.now() / 1000
    await kvSet('calibration', { value: $state.snapshot(cal), updatedAt: cal.at })
    if (store.settings.backupCalibration) void store.sync()
    step = 'done'
    mic.stop()
    clearInterval(levelTimer)
  }
</script>

<div class="page">
  <h1>Microphone calibration</h1>
  {#if existing}
    <p class="muted">Last calibration: {new Date(existing.at * 1000).toLocaleString()} · A4 = {existing.a4} Hz{existing.profile ? ' · self-sound profile ✓' : ''}</p>
  {/if}
  {#if err}<p class="error">{err}</p>{/if}

  {#if step === 'intro'}
    <div class="card stack">
      <p>Place the iPad where you usually practise. The calibration has three short steps:</p>
      <ol>
        <li><strong>Silence</strong> (3 s): learns the background noise of the room.</li>
        <li><strong>Tuning check</strong>: you play a few single notes; the app measures how far your piano is from A = 440 Hz.</li>
        <li><strong>App sound</strong> (optional, ~25 s): the app plays notes through the speaker and learns what they sound like at the mic, so it can ignore its own sound when you play without headphones.</li>
      </ol>
      <p class="muted">Audio is analysed on this device only. Nothing is recorded or uploaded.</p>
      <div class="row"><button class="primary" onclick={begin}>Start</button></div>
    </div>
  {:else if step === 'silence'}
    <div class="card stack">
      <h2>1 · Please stay quiet…</h2>
      <progress max="1" value={progress}></progress>
      <small>Mic level <meter max="0.3" value={level}></meter></small>
    </div>
  {:else if step === 'tuning'}
    <div class="card stack">
      <h2>2 · Tuning check</h2>
      <p>Play 5–10 single notes, one at a time, anywhere in the middle of the keyboard. Let each ring for a moment.</p>
      <small>Mic level <meter max="0.3" value={level}></meter></small>
      <div class="row">
        {#each cents as c, i (i)}<span class="badge">{noteName(c.midi)} {c.cents > 0 ? '+' : ''}{c.cents.toFixed(0)}¢</span>{/each}
      </div>
      {#if medianCents !== null}
        <p>Your instrument is <strong>{medianCents > 0 ? '+' : ''}{medianCents.toFixed(1)} cents</strong> from standard pitch
          (A4 ≈ {(440 * Math.pow(2, medianCents / 1200)).toFixed(1)} Hz). {Math.abs(medianCents) < 8 ? 'That is in tune.' : 'The detector will adjust to it.'}</p>
      {/if}
      <div class="row">
        <button class="primary" onclick={acceptTuning} disabled={cents.length < 3}>Continue</button>
        <button onclick={() => { cents = []; acceptTuning() }}>Skip (assume 440 Hz)</button>
      </div>
    </div>
  {:else if step === 'self'}
    <div class="card stack">
      <h2>3 · App sound (optional)</h2>
      <p>Set the iPad volume to where you practise without headphones, stay quiet, and press start. The app plays about
        20 notes.</p>
      {#if progress > 0 && progress < 1}<progress max="1" value={progress}></progress>{/if}
      <div class="row">
        <button class="primary" onclick={selfSound} disabled={progress > 0 && progress < 1}>Start</button>
        <button onclick={finish}>Skip, I use headphones</button>
      </div>
    </div>
  {:else}
    <div class="card stack">
      <h2>Done ✓</h2>
      <p>A4 = {cal.a4} Hz{cal.profile ? `, app sound learned (round trip ${cal.profile.delayMs} ms)` : ''}.</p>
      <p class="muted">Run it again if you move to another room, change the volume a lot, or move the iPad.</p>
      <div class="row"><button class="primary" onclick={() => go('/')}>Back to library</button></div>
    </div>
  {/if}
</div>

<style>
  progress, meter {
    width: 100%;
    max-width: 400px;
  }
  ol {
    margin: 0;
    padding-left: 1.2rem;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
</style>
