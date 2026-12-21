<script lang="ts">
  import { isBlackKey, noteName, type Hand } from '../core/types'
  import { noteBus } from '../input/bus'
  import { playNote } from '../audio/sampler'
  import { unlock } from '../audio/context'

  interface Hint {
    midi: number
    hand: Hand
    finger?: number
  }

  let {
    lo = 48,
    hi = 84,
    hints = [] as Hint[],
    flash = {} as Record<number, string>,
    names = false,
    colorR = '#2f6fed',
    colorL = '#e8762c',
    playable = true,
  } = $props()

  let pressed = $state<Set<number>>(new Set())

  $effect(() => {
    return noteBus.on((e) => {
      const next = new Set(pressed)
      if (e.type === 'on') next.add(e.midi)
      else next.delete(e.midi)
      pressed = next
    })
  })

  // Always start on a white key and end on one.
  const range = $derived.by(() => {
    let a = Math.max(21, lo)
    let b = Math.min(108, hi)
    while (isBlackKey(a)) a--
    while (isBlackKey(b)) b++
    const keys: number[] = []
    for (let m = a; m <= b; m++) keys.push(m)
    return keys
  })
  const whites = $derived(range.filter((m) => !isBlackKey(m)))
  const hintMap = $derived(new Map(hints.map((h) => [h.midi, h])))

  function whiteIndex(m: number): number {
    return whites.findIndex((w) => w === m)
  }

  function down(m: number, ev: PointerEvent) {
    if (!playable) return
    ev.preventDefault()
    void unlock()
    playNote(m, { durationS: 0.6, velocity: 0.7 })
    noteBus.emit({ type: 'on', midi: m, velocity: 0.7, time: performance.now(), source: 'keyboard' })
  }

  function up(m: number) {
    if (!playable) return
    noteBus.emit({ type: 'off', midi: m, velocity: 0, time: performance.now(), source: 'keyboard' })
  }

  function fill(m: number, black: boolean): string {
    if (flash[m]) return flash[m]
    const h = hintMap.get(m)
    if (h) return h.hand === 'L' ? colorL : colorR
    if (pressed.has(m)) return black ? '#4b5563' : '#d1d5db'
    return black ? '#1d2330' : '#ffffff'
  }
</script>

<div class="kb" role="group" aria-label="Piano keyboard">
  <svg viewBox="0 0 {whites.length * 24} 120" preserveAspectRatio="none">
    {#each whites as m, i (m)}
      {const h = $derived(hintMap.get(m))}
      <g
        role="button"
        tabindex="-1"
        aria-label={noteName(m)}
        onpointerdown={(e) => down(m, e)}
        onpointerup={() => up(m)}
        onpointerleave={() => pressed.has(m) && up(m)}
      >
        <rect x={i * 24 + 0.5} y="0.5" width="23" height="119" rx="3" fill={fill(m, false)} stroke="#9ca3af" />
        {#if h?.finger}
          <text x={i * 24 + 12} y="70" class="finger" fill="#fff">{h.finger}</text>
        {/if}
        {#if names || m % 12 === 0}
          <text x={i * 24 + 12} y="110" class="name" fill={h ? '#fff' : '#6b7280'}>{noteName(m, m % 12 === 0)}</text>
        {/if}
      </g>
    {/each}
    {#each range.filter((m) => isBlackKey(m)) as m (m)}
      {const x = $derived(whiteIndex(m - 1) * 24 + 16)}
      {const h = $derived(hintMap.get(m))}
      <g
        role="button"
        tabindex="-1"
        aria-label={noteName(m)}
        onpointerdown={(e) => down(m, e)}
        onpointerup={() => up(m)}
        onpointerleave={() => pressed.has(m) && up(m)}
      >
        <rect {x} y="0.5" width="15" height="74" rx="2" fill={fill(m, true)} stroke="#111827" />
        {#if h?.finger}
          <text x={x + 7.5} y="62" class="finger small" fill="#fff">{h.finger}</text>
        {/if}
        {#if names}
          <text x={x + 7.5} y="40" class="name small" fill="#fff">{noteName(m, false)}</text>
        {/if}
      </g>
    {/each}
  </svg>
</div>

<style>
  .kb {
    width: 100%;
    background: #111827;
    padding: 6px 4px 4px;
    border-radius: 10px;
    touch-action: none;
    user-select: none;
    -webkit-user-select: none;
  }
  svg {
    width: 100%;
    height: clamp(90px, 18vh, 170px);
    display: block;
  }
  .name {
    font-size: 8px;
    text-anchor: middle;
    font-weight: 600;
    pointer-events: none;
  }
  .finger {
    font-size: 13px;
    text-anchor: middle;
    font-weight: 700;
    pointer-events: none;
  }
  .small {
    font-size: 7px;
  }
  .finger.small {
    font-size: 10px;
  }
</style>
