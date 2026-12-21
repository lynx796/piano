<script lang="ts">
  import { onDestroy, onMount } from 'svelte'
  import { store } from '../data/store.svelte'
  import { ScoreView } from '../score/ScoreView'
  import { PracticeSession, type SessionConfig } from '../practice/session'
  import { SpeedUpLoop, type Summary } from '../core/review'
  import type { StepResult } from '../core/engine'
  import type { Hand, Timeline } from '../core/types'
  import { noteName } from '../core/types'
  import { loadSamples, samplesLoaded } from '../audio/sampler'
  import { setMasterVolume, unlock } from '../audio/context'
  import { inputs } from '../input/manager.svelte'
  import Keyboard from './Keyboard.svelte'
  import Review from './Review.svelte'
  import { go } from './router.svelte'

  let { id }: { id: string } = $props()

  let host: HTMLDivElement
  let view = $state.raw<ScoreView | null>(null)
  let tl = $state<Timeline | null>(null)
  let loadError = $state<string | null>(null)
  let running = $state(false)
  let session: PracticeSession | null = null
  let hints = $state<{ midi: number; hand: Hand; finger?: number }[]>([])
  let flash = $state<Record<number, string>>({})
  let beat = $state<{ n: number; countIn: boolean } | null>(null)
  let feedback = $state<{ text: string; cls: string } | null>(null)
  let review = $state<{ summary: Summary; results: StepResult[]; tempoPct: number } | null>(null)
  let speedLoop: SpeedUpLoop | null = null
  let speedMsg = $state<string | null>(null)
  let measures = $state(0)
  let loopFrom = $state(1)
  let loopTo = $state(1)
  let loopOn = $state(false)
  let tempoPct = $state(100)
  let soundReady = $state(samplesLoaded())
  let fbTimer = 0

  const piece = $derived(store.pieces.find((p) => p.id === id))
  const s = $derived(store.settings)
  const handsSet = $derived(new Set<Hand>(s.hands === 'both' ? ['L', 'R'] : [s.hands]))
  const kbRange = $derived.by(() => {
    if (!tl || !tl.steps.length) return { lo: 48, hi: 84 }
    let lo = 108
    let hi = 21
    for (const st of tl.steps) for (const n of st.notes) (lo = Math.min(lo, n.midi)), (hi = Math.max(hi, n.midi))
    lo = Math.max(21, Math.min(lo - 2, 60 - 12))
    hi = Math.min(108, Math.max(hi + 2, lo + 24))
    return { lo, hi }
  })
  const writtenBpm = $derived(tl ? Math.round(tl.bpm) : 0)

  onMount(async () => {
    try {
      const xml = await store.score(id)
      view = new ScoreView(host)
      view.setOptions({ noteNames: s.noteNames, fingering: s.fingering, zoom: s.zoom })
      tl = await view.load(xml)
      measures = view.measureCount
      const ps = store.pieceState(id)
      tempoPct = ps.tempoPct
      if (ps.loop) {
        loopFrom = ps.loop.from + 1
        loopTo = ps.loop.to + 1
      } else {
        loopFrom = 1
        loopTo = Math.min(measures, 4)
      }
    } catch (e) {
      loadError = e instanceof Error ? e.message : String(e)
    }
    loadSamples().then(() => (soundReady = true)).catch(() => {})
    window.addEventListener('resize', onResize)
  })

  onDestroy(() => {
    session?.stop()
    view?.dispose()
    window.removeEventListener('resize', onResize)
  })

  let resizeTimer = 0
  function onResize() {
    clearTimeout(resizeTimer)
    resizeTimer = window.setTimeout(() => view?.render(), 250)
  }

  $effect(() => {
    view?.setOptions({ noteNames: s.noteNames, fingering: s.fingering, zoom: s.zoom })
  })

  function showFeedback(text: string, cls: string, ms = 900) {
    feedback = { text, cls }
    clearTimeout(fbTimer)
    fbTimer = window.setTimeout(() => (feedback = null), ms)
  }

  function stepRange(): [number, number] {
    if (!tl || !view) return [0, 0]
    if (loopOn) {
      const r = view.stepRangeForMeasures(loopFrom - 1, loopTo - 1)
      if (r) return r
    }
    return [0, tl.steps.length - 1]
  }

  async function start(factorOverride?: number) {
    if (!tl || !view) return
    await unlock()
    setMasterVolume(s.volume)
    if (!soundReady) await loadSamples().catch(() => {})
    if (inputs.active === 'none' && s.mode !== 'listen') await inputs.start(s.input, { selfFilter: s.selfFilter, volume: s.volume })
    review = null
    speedMsg = null
    const [from, to] = stepRange()
    let factor = (factorOverride ?? tempoPct) / 100
    if (s.speedUp && loopOn && factorOverride === undefined) {
      speedLoop = new SpeedUpLoop(s.speedUpStartPct / 100, tempoPct / 100, s.speedUpStepPct / 100)
      factor = speedLoop.factor
    }
    const cfg: SessionConfig = {
      mode: s.mode, hands: handsSet, tempoFactor: factor, fromStep: from, toStep: to,
      countInBars: s.countIn ? s.countInBars : 0, metronome: s.metronome, metronomeVolume: s.metronomeVolume,
      chordWindowMs: s.chordWindowMs, accompany: s.accompany, guide: s.guide, guideVolume: s.guideVolume,
      handColors: { R: s.colorR, L: s.colorL },
    }
    session = new PracticeSession(view, tl, cfg, {
      onExpected: (notes) => {
        hints = notes
        inputs.setExpected(notes.map((n) => n.midi))
      },
      onBeat: (n, countIn) => {
        beat = { n, countIn }
        window.setTimeout(() => (beat = null), 180)
      },
      onFeedback: (f) => {
        if (f.kind === 'wrong' && f.midi !== undefined) {
          flash = { ...flash, [f.midi]: '#d64545' }
          const m = f.midi
          window.setTimeout(() => {
            const { [m]: _, ...rest } = flash
            flash = rest
          }, 400)
          showFeedback(`wrong: ${noteName(f.midi)}`, 'bad')
        } else if (f.kind === 'early') showFeedback(`early ${Math.abs(f.devMs ?? 0)} ms`, 'warn')
        else if (f.kind === 'late') showFeedback(`late ${Math.abs(f.devMs ?? 0)} ms`, 'warn')
        else if (f.kind === 'not-together') showFeedback('chord not together', 'warn')
        else if (f.kind === 'miss') showFeedback('missed', 'bad', 600)
        else if (f.kind === 'ok') showFeedback('✓', 'ok', 400)
      },
      onFinished: (summary, results) => void finished(summary, results, factor, cfg),
    })
    running = true
    session.start()
  }

  async function finished(summary: Summary, results: StepResult[], factor: number, cfg: SessionConfig) {
    running = false
    hints = []
    if (s.mode !== 'listen' && results.length) {
      await store.addSession({
        pieceId: id, kind: 'practice', mode: s.mode, startedAt: (session?.startedAt ?? Date.now()) / 1000,
        durationS: Math.round((Date.now() - (session?.startedAt ?? Date.now())) / 1000),
        data: {
          accuracy: summary.accuracy, cleanRatio: summary.cleanRatio, notes: summary.notes, hits: summary.hits,
          missed: summary.missed, wrong: summary.wrong, early: summary.early, late: summary.late,
          notTogether: summary.notTogether, meanAbsDevMs: summary.meanAbsDevMs, tempoPct: Math.round(factor * 100),
          hands: s.hands, input: inputs.active, loop: loopOn ? [loopFrom - 1, loopTo - 1] : null,
          perMeasure: summary.perMeasure.map((m) => [m.measure, Math.round(m.accuracy * 100)]),
        },
      })
    }
    if (speedLoop && s.mode !== 'listen') {
      const next = speedLoop.passFinished(summary)
      if (next.done) speedMsg = `Target tempo reached cleanly (${Math.round(next.factor * 100)} %). 🎉`
      else {
        speedMsg = next.raised
          ? `Clean! Next pass at ${Math.round(next.factor * 100)} %.`
          : `Not clean yet — again at ${Math.round(next.factor * 100)} %.`
        window.setTimeout(() => {
          if (!running && speedLoop) void start(next.factor * 100)
        }, 1800)
        return
      }
    }
    if (s.mode !== 'listen') review = { summary, results, tempoPct: Math.round(factor * 100) }
    else view?.showStep(cfg.fromStep)
  }

  function stop() {
    speedLoop = null
    session?.stop()
    session = null
    running = false
    hints = []
    view?.clearColors()
  }

  function setTempo(v: number) {
    tempoPct = v
    void store.savePieceState(id, { tempoPct: v })
  }

  function saveLoop() {
    loopFrom = Math.max(1, Math.min(measures, loopFrom))
    loopTo = Math.max(loopFrom, Math.min(measures, loopTo))
    void store.savePieceState(id, { loop: loopOn ? { from: loopFrom - 1, to: loopTo - 1 } : null })
  }

  function loopMeasure(m: number) {
    loopOn = true
    loopFrom = m + 1
    loopTo = m + 1
    saveLoop()
    review = null
  }

  async function switchInput(pref: 'mic' | 'midi' | 'keyboard') {
    await store.saveSettings({ input: pref })
    await inputs.start(pref, { selfFilter: s.selfFilter, volume: s.volume })
  }
</script>

<div class="practice">
  <div class="toolbar">
    <button class="ghost" onclick={() => go('/')} aria-label="Back to library">←</button>
    <strong class="title">{piece?.title ?? view?.info.title ?? ''}</strong>
    <div class="row group">
      <select value={s.mode} onchange={(e) => store.saveSettings({ mode: (e.currentTarget as HTMLSelectElement).value as 'wait' })} disabled={running} aria-label="Mode">
        <option value="wait">Wait</option>
        <option value="follow">Follow</option>
        <option value="listen">Listen</option>
      </select>
      <select value={s.hands} onchange={(e) => store.saveSettings({ hands: (e.currentTarget as HTMLSelectElement).value as 'both' })} disabled={running} aria-label="Hands">
        <option value="both">Both hands</option>
        <option value="R">Right hand</option>
        <option value="L">Left hand</option>
      </select>
      {#if !running}
        <button class="primary" onclick={() => start()} disabled={!tl}>▶ Start</button>
      {:else}
        <button class="primary" onclick={stop}>■ Stop</button>
        {#if s.mode === 'wait'}<button onclick={() => session?.skip()} title="Skip this note">Skip</button>{/if}
      {/if}
    </div>
    <div class="row group">
      <label class="tempo">
        <span>{tempoPct}%</span>
        <input type="range" min="25" max="150" step="5" value={tempoPct} oninput={(e) => setTempo(Number((e.currentTarget as HTMLInputElement).value))} disabled={running} />
        <small>{Math.round((writtenBpm * tempoPct) / 100)} bpm</small>
      </label>
    </div>
    <div class="row group toggles">
      <button class={{ on: s.metronome }} onclick={() => store.saveSettings({ metronome: !s.metronome })} disabled={running} title="Metronome">𝅘𝅥 Metronome</button>
      <button class={{ on: s.countIn }} onclick={() => store.saveSettings({ countIn: !s.countIn })} disabled={running} title="Count-in">1-2-3</button>
      <button class={{ on: s.accompany }} onclick={() => store.saveSettings({ accompany: !s.accompany })} disabled={running} title="App plays the other hand">Other hand</button>
      {#if s.mode === 'follow'}
        <button class={{ on: s.guide }} onclick={() => store.saveSettings({ guide: !s.guide })} disabled={running} title="Play your part quietly as a guide">Guide</button>
      {/if}
      <button class={{ on: s.showKeyboard }} onclick={() => store.saveSettings({ showKeyboard: !s.showKeyboard })}>Keyboard</button>
      <button class={{ on: s.noteNames }} onclick={() => store.saveSettings({ noteNames: !s.noteNames })}>Names</button>
      <button class={{ on: s.fingering }} onclick={() => store.saveSettings({ fingering: !s.fingering })}>Fingering</button>
      <button onclick={() => store.saveSettings({ zoom: Math.max(0.5, Math.round((s.zoom - 0.1) * 10) / 10) })} aria-label="Zoom out">−</button>
      <button onclick={() => store.saveSettings({ zoom: Math.min(2, Math.round((s.zoom + 0.1) * 10) / 10) })} aria-label="Zoom in">+</button>
    </div>
    <div class="row group">
      <label><input type="checkbox" bind:checked={loopOn} onchange={saveLoop} disabled={running} /> Loop bars</label>
      <input class="num" type="number" min="1" max={measures} bind:value={loopFrom} onchange={saveLoop} disabled={running || !loopOn} aria-label="Loop from bar" />
      <span>–</span>
      <input class="num" type="number" min="1" max={measures} bind:value={loopTo} onchange={saveLoop} disabled={running || !loopOn} aria-label="Loop to bar" />
      <button class={{ on: s.speedUp }} onclick={() => store.saveSettings({ speedUp: !s.speedUp })} disabled={running || !loopOn || s.mode === 'listen'} title="Speed up after each clean pass">Speed-up</button>
    </div>
    <div class="row group input">
      <span class="badge {inputs.active === 'mic' ? 'ok' : inputs.active === 'midi' ? 'info' : ''}">
        {inputs.active === 'none' ? 'input: –' : `input: ${inputs.active}`}
      </span>
      <button onclick={() => switchInput('mic')} class={{ on: inputs.active === 'mic' }} disabled={running}>Mic</button>
      {#if inputs.midiAvailable}<button onclick={() => switchInput('midi')} class={{ on: inputs.active === 'midi' }} disabled={running}>MIDI</button>{/if}
      <button onclick={() => switchInput('keyboard')} class={{ on: inputs.active === 'keyboard' }} disabled={running}>Screen</button>
    </div>
  </div>
  {#if inputs.error}<p class="error pad">{inputs.error}</p>{/if}
  {#if speedMsg}<p class="pad"><span class="badge info">{speedMsg}</span></p>{/if}

  <div class="score-wrap">
    {#if loadError}<p class="error pad">Could not load this piece: {loadError}</p>{/if}
    <div class="score" bind:this={host}></div>
    {#if beat}
      <div class={["beat", { count: beat.countIn }]}>{beat.countIn ? beat.n : '•'}</div>
    {/if}
    {#if feedback}<div class="feedback badge {feedback.cls}">{feedback.text}</div>{/if}
  </div>

  {#if s.showKeyboard}
    <div class="kbwrap">
      <Keyboard lo={kbRange.lo} hi={kbRange.hi} {hints} {flash} names={s.keyNames || s.noteNames} colorR={s.colorR} colorL={s.colorL} />
    </div>
  {/if}

  {#if review}
    <Review
      pieceId={id}
      summary={review.summary}
      tempoPct={review.tempoPct}
      onagain={() => start()}
      onloop={loopMeasure}
      onclose={() => (review = null)}
    />
  {/if}
</div>

<style>
  .practice {
    display: flex;
    flex-direction: column;
    height: 100dvh;
    overflow: hidden;
  }
  .toolbar {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 14px;
    align-items: center;
    padding: 8px 12px;
    background: var(--panel);
    border-bottom: 1px solid var(--line);
  }
  .title {
    max-width: 30ch;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .group {
    gap: 6px;
  }
  .toggles button {
    min-height: 38px;
    padding: 0 10px;
    font-size: 0.9rem;
  }
  .tempo input {
    width: 150px;
  }
  .num {
    width: 64px;
  }
  .score-wrap {
    position: relative;
    flex: 1;
    overflow: auto;
    background: #fff;
    -webkit-overflow-scrolling: touch;
  }
  .score {
    min-height: 100%;
  }
  .beat {
    position: absolute;
    top: 12px;
    right: 16px;
    width: 64px;
    height: 64px;
    border-radius: 50%;
    background: rgba(47, 111, 237, 0.18);
    color: var(--accent);
    display: grid;
    place-items: center;
    font-size: 1.6rem;
    font-weight: 800;
    pointer-events: none;
  }
  .beat.count {
    width: 120px;
    height: 120px;
    font-size: 3.5rem;
    background: rgba(47, 111, 237, 0.9);
    color: #fff;
    right: calc(50% - 60px);
    top: 30%;
  }
  .feedback {
    position: absolute;
    left: 16px;
    top: 12px;
    font-size: 1rem;
    padding: 6px 12px;
  }
  .kbwrap {
    padding: 6px 8px calc(6px + env(safe-area-inset-bottom));
    background: var(--panel);
    border-top: 1px solid var(--line);
  }
  .pad {
    padding: 0 12px;
  }
</style>
