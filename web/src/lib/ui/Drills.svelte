<script lang="ts">
  import { onDestroy, onMount } from 'svelte'
  import { store } from '../data/store.svelte'
  import { ScoreView } from '../score/ScoreView'
  import { PracticeSession } from '../practice/session'
  import { generateDrill, nextLevel, type Drill } from '../core/drills'
  import type { Summary } from '../core/review'
  import type { Hand, Timeline } from '../core/types'
  import { loadSamples } from '../audio/sampler'
  import { setMasterVolume, unlock } from '../audio/context'
  import { inputs } from '../input/manager.svelte'
  import Keyboard from './Keyboard.svelte'
  import { go } from './router.svelte'

  let host: HTMLDivElement
  let view: ScoreView | null = null
  let tl = $state.raw<Timeline | null>(null)
  let drill = $state<Drill | null>(null)
  let session: PracticeSession | null = null
  let running = $state(false)
  let result = $state<{ summary: Summary; from: number; to: number } | null>(null)
  let hints = $state<{ midi: number; hand: Hand; finger?: number }[]>([])
  let beat = $state<number | null>(null)
  let streak = $state(0)
  let err = $state<string | null>(null)

  const s = $derived(store.settings)

  onMount(async () => {
    view = new ScoreView(host)
    view.setOptions({ noteNames: s.noteNames, fingering: false, zoom: s.zoom })
    await newDrill()
    void loadSamples().catch(() => {})
  })
  onDestroy(() => {
    session?.stop()
    view?.dispose()
  })

  async function newDrill() {
    result = null
    try {
      drill = generateDrill({ level: s.drillLevel })
      tl = await view!.load(drill.xml)
    } catch (e) {
      err = e instanceof Error ? e.message : String(e)
    }
  }

  async function start() {
    if (!tl || !view || !drill) return
    await unlock()
    setMasterVolume(s.volume)
    if (inputs.active === 'none') await inputs.start(s.input, { selfFilter: s.selfFilter, volume: s.volume })
    result = null
    const hands = new Set<Hand>(drill.hands === 'both' ? ['L', 'R'] : [drill.hands])
    session = new PracticeSession(view, tl, {
      mode: s.drillMode, hands, tempoFactor: 1, fromStep: 0, toStep: tl.steps.length - 1, countInBars: 1,
      metronome: s.drillMode === 'follow', metronomeVolume: s.metronomeVolume, chordWindowMs: s.chordWindowMs,
      accompany: false, guide: false, guideVolume: 0, handColors: { R: s.colorR, L: s.colorL },
    }, {
      onExpected: (n) => {
        hints = s.showKeyboard && s.drillLevel < 3 ? n : [] // hints only at the very first levels
        inputs.setExpected(n.map((x) => x.midi))
      },
      onBeat: (n, countIn) => {
        if (!countIn) return
        beat = n
        window.setTimeout(() => (beat = null), 200)
      },
      onFeedback: () => {},
      onFinished: (summary) => void finished(summary),
    })
    running = true
    session.start()
  }

  async function finished(summary: Summary) {
    running = false
    hints = []
    const from = s.drillLevel
    // Wait mode trains note reading (rhythm is shown, not graded); Follow mode also needs clean timing.
    const to = nextLevel(from, s.drillMode === 'wait' ? summary.accuracy : summary.cleanRatio, summary.accuracy)
    streak = to >= from && summary.accuracy >= 0.95 ? streak + 1 : 0
    result = { summary, from, to }
    await store.saveSettings({ drillLevel: to })
    await store.addSession({
      pieceId: null, kind: 'drill', mode: s.drillMode, startedAt: (session?.startedAt ?? Date.now()) / 1000,
      durationS: Math.round((Date.now() - (session?.startedAt ?? Date.now())) / 1000),
      data: { level: from, nextLevel: to, seed: drill?.seed ?? 0, accuracy: summary.accuracy, cleanRatio: summary.cleanRatio,
        notes: summary.notes, wrong: summary.wrong, missed: summary.missed, input: inputs.active },
    })
  }
</script>

<div class="drills">
  <div class="toolbar row">
    <button class="ghost" onclick={() => go('/')}>←</button>
    <strong>Sight-reading</strong>
    <span class="badge info">level {s.drillLevel}</span>
    {#if streak > 1}<span class="badge ok">{streak} in a row</span>{/if}
    <span class="grow"></span>
    <select value={s.drillMode} onchange={(e) => store.saveSettings({ drillMode: (e.currentTarget as HTMLSelectElement).value as 'wait' })} disabled={running}>
      <option value="wait">Wait (accuracy)</option>
      <option value="follow">Follow (in time)</option>
    </select>
    <label>Level <input type="range" min="1" max="10" step="0.5" value={s.drillLevel} onchange={(e) => { void store.saveSettings({ drillLevel: Number((e.currentTarget as HTMLInputElement).value) }).then(newDrill) }} disabled={running} /></label>
    {#if running}
      <button class="primary" onclick={() => ((running = false), session?.stop())}>■ Stop</button>
    {:else}
      <button onclick={newDrill}>New phrase</button>
      <button class="primary" onclick={start} disabled={!tl}>▶ Play</button>
    {/if}
  </div>
  {#if err}<p class="error">{err}</p>{/if}
  <div class="score-wrap">
    <div class="score" bind:this={host}></div>
    {#if beat}<div class="beat">{beat}</div>{/if}
  </div>
  {#if result}
    <div class="result card row">
      <strong>{Math.round(result.summary.accuracy * 100)}%</strong>
      <span>{result.summary.hits}/{result.summary.notes} notes{result.summary.wrong ? `, ${result.summary.wrong} wrong` : ''}</span>
      <span class="badge {result.to > result.from ? 'ok' : result.to < result.from ? 'warn' : ''}">
        {result.to > result.from ? `level up → ${result.to}` : result.to < result.from ? `level ↓ ${result.to}` : `stay at ${result.to}`}
      </span>
      <span class="grow"></span>
      <button onclick={start}>Again</button>
      <button class="primary" onclick={async () => { await newDrill(); await start() }}>Next phrase</button>
    </div>
  {/if}
  {#if s.showKeyboard}
    <div class="kbwrap"><Keyboard lo={36} hi={84} {hints} names={s.keyNames} colorR={s.colorR} colorL={s.colorL} /></div>
  {/if}
</div>

<style>
  .drills {
    display: flex;
    flex-direction: column;
    height: 100dvh;
  }
  .toolbar {
    padding: 8px 12px;
    background: var(--panel);
    border-bottom: 1px solid var(--line);
  }
  .score-wrap {
    flex: 1;
    overflow: auto;
    background: #fff;
    position: relative;
  }
  .beat {
    position: absolute;
    top: 30%;
    left: calc(50% - 60px);
    width: 120px;
    height: 120px;
    border-radius: 50%;
    background: rgba(47, 111, 237, 0.9);
    color: #fff;
    display: grid;
    place-items: center;
    font-size: 3.5rem;
    font-weight: 800;
  }
  .result {
    margin: 8px 12px;
  }
  .result strong {
    font-size: 1.6rem;
  }
  .kbwrap {
    padding: 6px 8px calc(6px + env(safe-area-inset-bottom));
    background: var(--panel);
    border-top: 1px solid var(--line);
  }
</style>
