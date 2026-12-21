<script lang="ts">
  import { store } from '../data/store.svelte'
  import type { PieceMeta } from '../data/api'
  import Difficulty from './Difficulty.svelte'
  import { go } from './router.svelte'

  let query = $state('')
  let sort = $state<'title' | 'composer' | 'difficulty' | 'recent'>('title')
  let showImport = $state(false)
  let file = $state<File | null>(null)
  let title = $state('')
  let composer = $state('')
  let busy = $state(false)
  let msg = $state<string | null>(null)

  const lastPractised = $derived.by(() => {
    const m: Record<string, number> = {}
    for (const s of store.sessions) if (s.pieceId) m[s.pieceId] = Math.max(m[s.pieceId] ?? 0, s.startedAt)
    return m
  })

  const list = $derived.by(() => {
    const q = query.trim().toLowerCase()
    let l = store.pieces.filter((p) => !q || p.title.toLowerCase().includes(q) || p.composer.toLowerCase().includes(q))
    const d = (p: PieceMeta) => store.difficultyOf(p) ?? 99
    l = [...l].sort((a, b) =>
      sort === 'composer' ? a.composer.localeCompare(b.composer) || a.title.localeCompare(b.title)
      : sort === 'difficulty' ? d(a) - d(b)
      : sort === 'recent' ? (lastPractised[b.id] ?? 0) - (lastPractised[a.id] ?? 0)
      : a.title.localeCompare(b.title))
    return l
  })

  const accept = $derived((store.config?.importKinds ?? ['.musicxml', '.mxl', '.mid', '.abc', '.pdf', '.mp3']).join(','))

  async function doImport() {
    if (!file) return
    busy = true
    msg = null
    try {
      await store.upload(file, title, composer)
      msg = 'Uploaded. The import runs on the server; the piece appears as soon as it is ready.'
      file = null
      title = ''
      composer = ''
      showImport = false
    } catch (e) {
      msg = e instanceof Error ? e.message : String(e)
    } finally {
      busy = false
    }
  }

  function statusBadge(p: PieceMeta): { text: string; cls: string } | null {
    if (p.status === 'ready') return null
    if (p.status === 'error') return { text: 'import failed', cls: 'bad' }
    return { text: p.status === 'queued' ? 'waiting…' : 'importing…', cls: 'warn' }
  }
</script>

<div class="page">
  <div class="row">
    <h1 class="grow">Library</h1>
    {#if store.token}
      <button class="primary" onclick={() => (showImport = !showImport)} disabled={!store.online}>
        {showImport ? 'Close' : 'Import'}
      </button>
    {/if}
  </div>

  {#if showImport}
    <div class="card stack">
      <h2>Import a piece</h2>
      <p class="muted">
        MusicXML / MXL, MIDI, ABC, MuseScore, Humdrum, MEI, PDF, photos (PNG/JPG) and recordings (MP3, WAV, M4A, FLAC,
        OGG). PDFs, photos and recordings are recognised automatically and will contain mistakes. You can fix them in the
        editor afterwards.
      </p>
      <input type="file" {accept} onchange={(e) => (file = (e.currentTarget as HTMLInputElement).files?.[0] ?? null)} />
      <div class="row">
        <input class="grow" placeholder="Title (optional)" bind:value={title} />
        <input class="grow" placeholder="Composer (optional)" bind:value={composer} />
      </div>
      {#if store.quota}
        <small>
          {store.quota.pieces}/{store.quota.maxPieces} pieces · {store.quota.importsToday}/{store.quota.maxImportsPerDay}
          imports today · max {store.quota.maxUploadMb} MB
        </small>
      {/if}
      <div class="row"><button class="primary" disabled={!file || busy} onclick={doImport}>{busy ? 'Uploading…' : 'Upload'}</button></div>
    </div>
  {/if}
  {#if msg}<p>{msg}</p>{/if}

  <div class="row">
    <input class="grow" type="search" placeholder="Search title or composer" bind:value={query} />
    <select bind:value={sort} aria-label="Sort">
      <option value="title">Title</option>
      <option value="composer">Composer</option>
      <option value="difficulty">Difficulty</option>
      <option value="recent">Last practised</option>
    </select>
  </div>

  {#if !store.token}
    <div class="card">
      <p>
        You are using the app without an access token: the starter library and all practice modes work, but nothing is
        saved. <a href="#/settings">Create or enter an access token</a> to keep stats, ratings and your own pieces.
      </p>
    </div>
  {/if}

  <div class="list">
    {#each list as p (p.id)}
      {const st = $derived(statusBadge(p))}
      {const r = $derived(store.ratings[p.id])}
      <div class="item card">
        <button class="ghost main" disabled={p.status !== 'ready' && p.status !== 'processing'} onclick={() => go(`/play/${p.id}`)}>
          <span class="t">{p.title}</span>
          <span class="c muted">{p.composer || (p.starter ? 'Starter library' : '')}</span>
        </button>
        <div class="meta row">
          {#if st}<span class="badge {st.cls}" title={p.error ?? ''}>{st.text}</span>{/if}
          {#if p.starter}<span class="badge">starter</span>{/if}
          {#if store.cached[p.id]?.pinned}<span class="badge ok">offline</span>{/if}
          <Difficulty auto={p.difficultyAuto} manual={r?.manual ?? null} predicted={r?.predicted ?? null} compact />
        </div>
        {#if p.status === 'error'}
          <p class="error small">{p.error}</p>
          <div class="row">
            <button onclick={() => store.retry(p.id)} disabled={!store.online}>Retry import</button>
          </div>
        {/if}
        <div class="row actions">
          {#if p.status === 'ready'}
            <button onclick={() => store.setPinned(p.id, !store.cached[p.id]?.pinned)}>
              {store.cached[p.id]?.pinned ? 'Unpin' : 'Keep offline'}
            </button>
          {/if}
          {#if !p.starter && store.token}
            <button onclick={() => go(`/edit/${p.id}`)} disabled={p.status !== 'ready' || !store.online}>Edit</button>
            <button class="danger" onclick={() => confirm(`Delete “${p.title}”?`) && store.deletePiece(p.id)} disabled={!store.online}>
              Delete
            </button>
          {/if}
        </div>
      </div>
    {:else}
      <p class="muted">{store.ready ? 'No pieces found.' : 'Loading…'}</p>
    {/each}
  </div>
</div>

<style>
  .list {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
    gap: 12px;
  }
  .item {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px;
  }
  .main {
    flex-direction: column;
    align-items: flex-start;
    padding: 4px 0;
    min-height: auto;
    text-align: left;
  }
  .t {
    font-weight: 650;
    font-size: 1.05rem;
  }
  .c {
    font-size: 0.9rem;
  }
  .actions button {
    min-height: 36px;
    font-size: 0.9rem;
  }
  .small {
    font-size: 0.85rem;
  }
</style>
