<script lang="ts">
  import type { Summary } from '../core/review'
  import { store } from '../data/store.svelte'
  import Difficulty from './Difficulty.svelte'

  let { pieceId, summary, tempoPct, onagain, onloop, onclose }: {
    pieceId: string
    summary: Summary
    tempoPct: number
    onagain: () => void
    onloop: (measure: number) => void
    onclose: () => void
  } = $props()

  const piece = $derived(store.pieces.find((p) => p.id === pieceId))
  const rating = $derived(store.ratings[pieceId])
  const worst = $derived([...summary.perMeasure].sort((a, b) => a.accuracy - b.accuracy)[0])
  const pct = (v: number) => `${Math.round(v * 100)}%`

  function color(acc: number): string {
    return acc >= 0.95 ? 'var(--ok)' : acc >= 0.7 ? 'var(--warn)' : 'var(--bad)'
  }
</script>

<div class="overlay" role="dialog" aria-label="Review">
  <div class="card panel stack">
    <div class="row">
      <h2 class="grow">Review</h2>
      <button class="ghost" onclick={onclose} aria-label="Close">✕</button>
    </div>
    <div class="row big">
      <div><strong>{pct(summary.accuracy)}</strong><small>accuracy</small></div>
      <div><strong>{pct(summary.cleanRatio)}</strong><small>clean steps</small></div>
      <div><strong>{tempoPct}%</strong><small>tempo</small></div>
      {#if summary.meanAbsDevMs != null}<div><strong>±{summary.meanAbsDevMs} ms</strong><small>timing</small></div>{/if}
    </div>
    <div class="row">
      <span class="badge ok">{summary.hits}/{summary.notes} notes</span>
      {#if summary.missed}<span class="badge bad">{summary.missed} missed</span>{/if}
      {#if summary.wrong}<span class="badge bad">{summary.wrong} wrong</span>{/if}
      {#if summary.early}<span class="badge warn">{summary.early} early</span>{/if}
      {#if summary.late}<span class="badge warn">{summary.late} late</span>{/if}
      {#if summary.notTogether}<span class="badge warn">{summary.notTogether} chords not together</span>{/if}
    </div>

    <div>
      <small>Per bar (tap to loop it)</small>
      <div class="bars">
        {#each summary.perMeasure as m (m.measure)}
          <button class="bar" style="--h:{Math.max(8, m.accuracy * 100)}%; --c:{color(m.accuracy)}" onclick={() => onloop(m.measure)} title="Bar {m.measure + 1}: {pct(m.accuracy)}">
            <span class="fill"></span>
            <span class="lbl">{m.measure + 1}</span>
          </button>
        {/each}
      </div>
    </div>

    {#if store.token}
      <div class="stack rate">
        <div class="row">
          <span>How hard was this for you?</span>
          {#each [1, 2, 3, 4, 5] as v (v)}
            <button class={{ on: rating?.manual === v }} onclick={() => store.rate(pieceId, v)}>{v}</button>
          {/each}
        </div>
        <Difficulty auto={piece?.difficultyAuto ?? null} manual={rating?.manual ?? null} predicted={rating?.predicted ?? null} />
      </div>
    {/if}

    <div class="row">
      <button class="primary" onclick={onagain}>Again</button>
      {#if worst && worst.accuracy < 1}<button onclick={() => onloop(worst.measure)}>Loop bar {worst.measure + 1}</button>{/if}
      <button onclick={onclose}>Close</button>
    </div>
    <small class="muted">The notes in the score stay coloured: green clean, orange timing, red wrong or missed.</small>
  </div>
</div>

<style>
  .overlay {
    position: fixed;
    inset: auto 0 0 0;
    display: flex;
    justify-content: center;
    padding: 12px;
    z-index: 20;
    pointer-events: none;
  }
  .panel {
    pointer-events: auto;
    width: min(720px, 100%);
    max-height: 70vh;
    overflow: auto;
    box-shadow: 0 10px 40px rgba(0, 0, 0, 0.2);
  }
  .big > div {
    display: flex;
    flex-direction: column;
    min-width: 90px;
  }
  .big strong {
    font-size: 1.5rem;
  }
  .bars {
    display: flex;
    gap: 3px;
    align-items: flex-end;
    height: 70px;
    overflow-x: auto;
    padding-top: 4px;
  }
  .bar {
    position: relative;
    min-width: 22px;
    min-height: 0;
    height: 100%;
    padding: 0;
    border: none;
    background: #f1f1ee;
    display: flex;
    align-items: flex-end;
  }
  .fill {
    width: 100%;
    height: var(--h);
    background: var(--c);
    border-radius: 3px 3px 0 0;
  }
  .lbl {
    position: absolute;
    bottom: 2px;
    width: 100%;
    font-size: 9px;
    color: #fff;
    text-align: center;
  }
  .rate button {
    min-width: 44px;
  }
</style>
