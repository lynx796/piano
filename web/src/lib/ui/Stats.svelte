<script lang="ts">
  import { store } from '../data/store.svelte'

  const DAY = 86400
  const sessions = $derived(store.sessions)
  const dayKey = (t: number) => new Date(t * 1000).toLocaleDateString('sv-SE') // YYYY-MM-DD, local time

  const totals = $derived.by(() => {
    const time = sessions.reduce((a, s) => a + s.durationS, 0)
    const days = new Set(sessions.map((s) => dayKey(s.startedAt)))
    // Streak: consecutive days up to today (or yesterday).
    let streak = 0
    const today = Date.now() / 1000
    for (let d = 0; d < 3650; d++) {
      const k = dayKey(today - d * DAY)
      if (days.has(k)) streak++
      else if (d > 0 || streak > 0) break
    }
    let best = 0
    let run = 0
    const sorted = [...days].sort()
    for (let i = 0; i < sorted.length; i++) {
      const prev = i ? new Date(sorted[i - 1]).getTime() : 0
      run = i && new Date(sorted[i]).getTime() - prev <= DAY * 1000 + 3_600_000 ? run + 1 : 1
      best = Math.max(best, run)
    }
    return { time, sessions: sessions.length, days: days.size, streak, best }
  })

  const last14 = $derived.by(() => {
    const out: { key: string; label: string; min: number }[] = []
    const now = Date.now() / 1000
    for (let d = 13; d >= 0; d--) {
      const t = now - d * DAY
      const key = dayKey(t)
      const min = sessions.filter((s) => dayKey(s.startedAt) === key).reduce((a, s) => a + s.durationS, 0) / 60
      out.push({ key, label: new Date(t * 1000).toLocaleDateString(undefined, { weekday: 'narrow' }), min })
    }
    return out
  })
  const maxMin = $derived(Math.max(5, ...last14.map((d) => d.min)))

  const accuracy = $derived(
    sessions.filter((s) => s.kind === 'practice' && typeof s.data.accuracy === 'number').slice(-40)
      .map((s) => ({ t: s.startedAt, a: s.data.accuracy as number })),
  )
  const accPath = $derived(
    accuracy.map((p, i) => `${i ? 'L' : 'M'}${(i / Math.max(1, accuracy.length - 1)) * 300},${100 - p.a * 100}`).join(' '),
  )

  const top = $derived.by(() => {
    const m = new Map<string, { n: number; time: number; best: number }>()
    for (const s of sessions) {
      if (!s.pieceId) continue
      const e = m.get(s.pieceId) ?? { n: 0, time: 0, best: 0 }
      e.n++
      e.time += s.durationS
      e.best = Math.max(e.best, (s.data.accuracy as number) ?? 0)
      m.set(s.pieceId, e)
    }
    return [...m.entries()].sort((a, b) => b[1].time - a[1].time).slice(0, 8)
      .map(([id, e]) => ({ id, title: store.pieces.find((p) => p.id === id)?.title ?? 'Removed piece', ...e }))
  })

  const fmtTime = (s: number) => (s >= 3600 ? `${(s / 3600).toFixed(1)} h` : `${Math.round(s / 60)} min`)
</script>

<div class="page">
  <h1>Stats</h1>
  {#if !store.token}
    <div class="card"><p>Stats are kept only with an access token. <a href="#/settings">Set one up</a>. This visit's sessions are shown below but not saved.</p></div>
  {/if}
  <div class="tiles">
    <div class="card tile"><strong>{fmtTime(totals.time)}</strong><small>practised</small></div>
    <div class="card tile"><strong>{totals.sessions}</strong><small>sessions</small></div>
    <div class="card tile"><strong>{totals.streak} 🔥</strong><small>day streak</small></div>
    <div class="card tile"><strong>{totals.best}</strong><small>best streak</small></div>
    <div class="card tile"><strong>{totals.days}</strong><small>days practised</small></div>
  </div>

  <div class="card">
    <h2>Last 14 days</h2>
    <svg viewBox="0 0 300 110" class="chart" role="img" aria-label="Minutes practised per day">
      {#each last14 as d, i (d.key)}
        {const h = $derived((d.min / maxMin) * 90)}
        <rect x={i * 21 + 2} y={95 - h} width="16" height={h} rx="2" fill="var(--accent)"><title>{d.key}: {Math.round(d.min)} min</title></rect>
        <text x={i * 21 + 10} y="107" text-anchor="middle" font-size="8" fill="#6b7280">{d.label}</text>
      {/each}
    </svg>
  </div>

  <div class="card">
    <h2>Accuracy (last {accuracy.length} sessions)</h2>
    {#if accuracy.length > 1}
      <svg viewBox="-4 -4 308 108" class="chart" role="img" aria-label="Accuracy over time">
        <line x1="0" x2="300" y1="5" y2="5" stroke="#e5e7eb" />
        <line x1="0" x2="300" y1="50" y2="50" stroke="#e5e7eb" />
        <path d={accPath} fill="none" stroke="var(--ok)" stroke-width="2" />
      </svg>
    {:else}
      <p class="muted">Play a few sessions to see a trend.</p>
    {/if}
  </div>

  <div class="card">
    <h2>Most practised</h2>
    {#each top as t (t.id)}
      <div class="row line"><span class="grow">{t.title}</span><small>{t.n}× · {fmtTime(t.time)} · best {Math.round(t.best * 100)}%</small></div>
    {:else}
      <p class="muted">Nothing yet.</p>
    {/each}
  </div>
</div>

<style>
  .tiles {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
    gap: 12px;
  }
  .tile {
    display: flex;
    flex-direction: column;
  }
  .tile strong {
    font-size: 1.5rem;
  }
  .chart {
    width: 100%;
    max-height: 220px;
  }
  .line {
    padding: 6px 0;
    border-bottom: 1px solid var(--line);
  }
</style>
