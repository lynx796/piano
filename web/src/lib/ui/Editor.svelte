<script lang="ts">
  import { onDestroy, onMount } from 'svelte'
  import { store } from '../data/store.svelte'
  import { ScoreView } from '../score/ScoreView'
  import { DURATION_TYPES, ScoreEditor, type EditNote } from '../core/xmledit'
  import { noteName } from '../core/types'
  import { playNote } from '../audio/sampler'
  import { loadSamples } from '../audio/sampler'
  import { unlock } from '../audio/context'
  import { go } from './router.svelte'

  let { id }: { id: string } = $props()

  let host: HTMLDivElement
  let view: ScoreView | null = null
  let ed: ScoreEditor | null = null
  let err = $state<string | null>(null)
  let msg = $state<string | null>(null)
  let measure = $state(0)
  let count = $state(0)
  let notes = $state<EditNote[]>([])
  let problems = $state<{ staff: number; voice: string; diff: number }[]>([])
  let selected = $state<number | null>(null)
  let dirty = $state(false)
  let saving = $state(false)
  let restPitch = $state(60)
  let canUndo = $state(false)

  const piece = $derived(store.pieces.find((p) => p.id === id))
  const sel = $derived(notes.find((n) => n.index === selected) ?? null)

  onMount(async () => {
    try {
      const xml = await store.score(id)
      ed = new ScoreEditor(xml)
      view = new ScoreView(host)
      await view.load(xml)
      count = ed.measureCount()
      refresh()
    } catch (e) {
      err = e instanceof Error ? e.message : String(e)
    }
    void loadSamples().catch(() => {})
  })

  onDestroy(() => view?.dispose())

  function refresh() {
    if (!ed) return
    notes = ed.notes(0, measure)
    problems = ed.measureProblems(0, measure)
    canUndo = ed.canUndo
    if (selected !== null && !notes.some((n) => n.index === selected)) selected = null
  }

  let renderTimer = 0
  function changed() {
    dirty = true
    refresh()
    clearTimeout(renderTimer)
    renderTimer = window.setTimeout(async () => {
      try {
        await view?.load(ed!.serialize())
        err = null
      } catch (e) {
        err = `Preview failed: ${e instanceof Error ? e.message : e}`
      }
    }, 300)
  }

  function act(fn: (e: ScoreEditor) => void) {
    if (!ed) return
    try {
      fn(ed)
      changed()
    } catch (e) {
      msg = e instanceof Error ? e.message : String(e)
    }
  }

  function goMeasure(m: number) {
    measure = Math.max(0, Math.min(count - 1, m))
    selected = null
    refresh()
  }

  function audition(midi: number | null) {
    if (midi == null) return
    void unlock()
    playNote(midi, { durationS: 0.5, velocity: 0.7 })
  }

  async function save() {
    if (!ed) return
    saving = true
    msg = null
    try {
      await store.saveScore(id, ed.serialize())
      dirty = false
      msg = 'Saved. The difficulty and MIDI are recalculated on the server.'
    } catch (e) {
      msg = e instanceof Error ? e.message : String(e)
    } finally {
      saving = false
    }
  }

  function leave() {
    if (dirty && !confirm('Discard unsaved changes?')) return
    go('/')
  }

  const fmtDur = (n: EditNote) => `${n.type || n.duration}${'.'.repeat(n.dots)}`
</script>

<div class="editor">
  <div class="toolbar row">
    <button class="ghost" onclick={leave}>←</button>
    <strong class="grow">Edit · {piece?.title ?? ''}</strong>
    <button onclick={() => act((e) => e.undo())} disabled={!canUndo}>Undo</button>
    <button class="primary" onclick={save} disabled={!dirty || saving || !store.online}>{saving ? 'Saving…' : 'Save'}</button>
    <button onclick={() => go(`/play/${id}`)} disabled={dirty}>Practise</button>
  </div>
  {#if err}<p class="error pad">{err}</p>{/if}
  {#if msg}<p class="pad">{msg}</p>{/if}

  <div class="body">
    <div class="score" bind:this={host}></div>
    <aside class="card stack">
      <div class="row">
        <button onclick={() => goMeasure(measure - 1)} disabled={measure <= 0}>‹</button>
        <span class="grow center">Bar <input type="number" min="1" max={count} value={measure + 1} onchange={(e) => goMeasure(Number((e.currentTarget as HTMLInputElement).value) - 1)} /> / {count}</span>
        <button onclick={() => goMeasure(measure + 1)} disabled={measure >= count - 1}>›</button>
      </div>
      {#if problems.length}
        <p class="warnbox">
          {#each problems as p (p.staff + p.voice)}
            Staff {p.staff}{p.voice !== '1' ? `, voice ${p.voice}` : ''}: {p.diff > 0 ? 'too long' : 'too short'} by {Math.abs(p.diff)} units.<br />
          {/each}
          Adjust durations so the bar adds up.
        </p>
      {/if}
      <div class="notes">
        {#each notes as n (n.index)}
          <button class={["note", { on: selected === n.index }]} onclick={() => ((selected = n.index), audition(n.midi))}>
            <span class="badge">{n.staff === 1 ? 'RH' : 'LH'}</span>
            <span class="lbl">{n.chord ? '+ ' : ''}{n.rest ? 'rest' : n.label}</span>
            <small>{fmtDur(n)}</small>
          </button>
        {:else}
          <p class="muted">Empty bar.</p>
        {/each}
      </div>
      {#if sel}
        <hr />
        {#if sel.rest}
          <div class="row">
            <span>Rest → note:</span>
            <button onclick={() => (restPitch -= 1)}>−</button>
            <strong>{noteName(restPitch)}</strong>
            <button onclick={() => (restPitch += 1)}>+</button>
            <button class="primary" onclick={() => act((e) => e.toNote(0, measure, sel.index, restPitch))}>Make note</button>
          </div>
        {:else}
          <div class="row">
            <span>Pitch</span>
            <button onclick={() => act((e) => e.setPitch(0, measure, sel.index, sel.midi! - 12))}>−8va</button>
            <button onclick={() => act((e) => e.setPitch(0, measure, sel.index, sel.midi! - 1))}>−½</button>
            <strong class="pitch">{sel.label}</strong>
            <button onclick={() => act((e) => e.setPitch(0, measure, sel.index, sel.midi! + 1))}>+½</button>
            <button onclick={() => act((e) => e.setPitch(0, measure, sel.index, sel.midi! + 12))}>+8va</button>
          </div>
          <div class="row">
            <button onclick={() => act((e) => e.addChordTone(0, measure, sel.index, sel.midi! + (sel.staff === 1 ? 4 : -3)))}>Add chord tone</button>
            <button class="danger" onclick={() => act((e) => e.toRest(0, measure, sel.index))}>{sel.chord ? 'Remove from chord' : 'Delete (→ rest)'}</button>
          </div>
        {/if}
        <div class="row">
          <span>Duration</span>
          {#each DURATION_TYPES as t (t)}
            <button class={{ on: sel.type === t && !sel.dots }} onclick={() => act((e) => e.setDuration(0, measure, sel.index, t, false))}>{t}</button>
          {/each}
          <button class={{ on: sel.dots > 0 }} onclick={() => act((e) => e.setDuration(0, measure, sel.index, sel.type || 'quarter', sel.dots === 0))}>dotted</button>
        </div>
      {/if}
      <small class="muted">Tap a note to hear and select it. Changes show in the score after a moment. Save when done.</small>
    </aside>
  </div>
</div>

<style>
  .editor {
    display: flex;
    flex-direction: column;
    height: 100dvh;
  }
  .toolbar {
    padding: 8px 12px;
    background: var(--panel);
    border-bottom: 1px solid var(--line);
  }
  .body {
    flex: 1;
    display: grid;
    grid-template-columns: 1fr minmax(320px, 380px);
    gap: 12px;
    padding: 12px;
    overflow: hidden;
  }
  .score {
    overflow: auto;
    background: #fff;
    border-radius: 10px;
  }
  aside {
    overflow: auto;
  }
  .notes {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .note {
    justify-content: flex-start;
    min-height: 38px;
  }
  .lbl {
    flex: 1;
    text-align: left;
    font-weight: 600;
  }
  .pitch {
    min-width: 3.5em;
    text-align: center;
  }
  input[type='number'] {
    width: 70px;
  }
  .center {
    text-align: center;
  }
  .warnbox {
    background: #fdf1dc;
    padding: 8px;
    border-radius: 8px;
    font-size: 0.9rem;
  }
  .pad {
    padding: 0 12px;
  }
  aside button {
    min-height: 38px;
    padding: 0 10px;
  }
  @media (max-width: 900px) {
    .body {
      grid-template-columns: 1fr;
      grid-template-rows: 1fr auto;
    }
    aside {
      max-height: 45vh;
    }
  }
</style>
