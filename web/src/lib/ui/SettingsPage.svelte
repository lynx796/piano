<script lang="ts">
  import QRCode from 'qrcode'
  import { store } from '../data/store.svelte'
  import { api } from '../data/api'
  import { topInfluences, MIN_RATINGS } from '../core/model'
  import { go } from './router.svelte'

  let enterToken = $state('')
  let adminToken = $state('')
  let shownToken = $state<string | null>(null)
  let qr = $state<string | null>(null)
  let busy = $state(false)
  let msg = $state<string | null>(null)
  let err = $state<string | null>(null)

  const s = $derived(store.settings)
  const ratedCount = $derived(Object.values(store.ratings).filter((r) => r.manual != null).length)

  function syncLink(t: string): string {
    return `${location.origin}/#t=${encodeURIComponent(t)}`
  }

  async function reveal(t: string) {
    shownToken = t
    qr = await QRCode.toDataURL(syncLink(t), { margin: 1, width: 220 })
  }

  async function run(fn: () => Promise<unknown>, ok?: string) {
    busy = true
    err = null
    msg = null
    try {
      await fn()
      if (ok) msg = ok
    } catch (e) {
      err = e instanceof Error ? e.message : String(e)
    } finally {
      busy = false
    }
  }

  const create = () => run(async () => reveal(await store.createToken(adminToken.trim() || undefined)),
    'Access token created. Save it now: it is shown only this once.')
  const use = () => run(async () => {
    await store.useToken(enterToken)
    enterToken = ''
  }, 'Access token accepted on this device.')
  const rotate = () => confirm('Issue a new token and invalidate the current one on all devices?') &&
    run(async () => reveal(await store.rotateToken()), 'New token issued. The old one no longer works anywhere.')
  const forget = () => confirm('Forget the token on this device? Your data stays on the server.') && run(() => store.forgetToken())
  const del = () => confirm('Delete the token and ALL its data on the server? This cannot be undone.') && run(() => store.deleteToken(), 'Deleted.')
  const copy = async (t: string) => {
    await navigator.clipboard.writeText(t)
    msg = 'Copied.'
  }
</script>

<div class="page">
  <h1>Settings</h1>

  <section class="card stack">
    <h2>Access token</h2>
    {#if store.token}
      <p>
        This device uses an access token{store.tokenCreatedAt ? ` (created ${new Date(store.tokenCreatedAt * 1000).toLocaleDateString()})` : ''}.
        Your stats, ratings, pieces and settings belong to it.
      </p>
      <div class="row">
        <button onclick={() => reveal(store.token!)}>Show token / sync link</button>
        <button onclick={rotate} disabled={busy || !store.online}>Rotate</button>
        <button onclick={() => api.download('/export', 'piano-export.zip')} disabled={!store.online}>Export all (ZIP)</button>
        <button onclick={() => api.download('/export/difficulty.csv', 'difficulty.csv')} disabled={!store.online}>Ratings CSV</button>
        <button onclick={forget} disabled={busy}>Forget on this device</button>
        <button class="danger" onclick={del} disabled={busy || !store.online}>Delete token and data</button>
      </div>
      <small class="muted">
        {store.syncing ? 'Syncing…' : store.lastSyncAt ? `Last synced ${new Date(store.lastSyncAt).toLocaleTimeString()}` : 'Not synced yet'}
        {store.online ? '' : ' · offline: changes are kept and synced later'}
      </small>
    {:else}
      <p>
        Without a token the app works, but nothing is saved on the server. A token keeps your stats, ratings, imported
        pieces and settings. It is a long random key, so it cannot be guessed. Keep it like a password.
      </p>
      <div class="row">
        <input class="grow mono" placeholder="Paste an access token (pnt_…)" bind:value={enterToken} autocomplete="off" autocapitalize="off" spellcheck="false" />
        <button class="primary" onclick={use} disabled={!enterToken.trim() || busy || !store.online}>Use token</button>
      </div>
      <hr />
      <div class="row">
        {#if store.config?.tokenCreation !== 'open'}
          <input class="grow mono" type="password" placeholder="Admin token (needed on this server to create tokens)" bind:value={adminToken} autocomplete="off" />
        {/if}
        <button onclick={create} disabled={busy || !store.online || (store.config?.tokenCreation !== 'open' && !adminToken.trim())}>Create new token</button>
      </div>
    {/if}
    {#if shownToken}
      <div class="tokenbox stack">
        <div class="mono">{shownToken}</div>
        <div class="row">
          <button onclick={() => copy(shownToken!)}>Copy token</button>
          <button onclick={() => copy(syncLink(shownToken!))}>Copy sync link</button>
          <button onclick={() => ((shownToken = null), (qr = null))}>Hide</button>
        </div>
        {#if qr}<img src={qr} alt="QR code of the sync link" width="220" height="220" />{/if}
        <small class="muted">Open the sync link or scan the QR code on another device to use the same token there.</small>
      </div>
    {/if}
    {#if msg}<p>{msg}</p>{/if}
    {#if err}<p class="error">{err}</p>{/if}
    {#if store.lastError}<p class="error">{store.lastError}</p>{/if}
  </section>

  <section class="card stack">
    <h2>Practice</h2>
    <label>
      Chord window: <strong>{s.chordWindowMs} ms</strong>
      <input type="range" min="30" max="300" step="10" value={s.chordWindowMs} oninput={(e) => store.saveSettings({ chordWindowMs: Number((e.currentTarget as HTMLInputElement).value) })} />
    </label>
    <small class="muted">Chord notes that start within this time count as played together (strict 30 ms … relaxed 300 ms).</small>
    <label>Count-in bars
      <select value={s.countInBars} onchange={(e) => store.saveSettings({ countInBars: Number((e.currentTarget as HTMLSelectElement).value) })}>
        <option value={1}>1</option><option value={2}>2</option>
      </select>
    </label>
    <label>Speed-up loop: start at
      <input type="number" min="25" max="100" step="5" value={s.speedUpStartPct} onchange={(e) => store.saveSettings({ speedUpStartPct: Number((e.currentTarget as HTMLInputElement).value) })} /> %,
      raise by
      <input type="number" min="1" max="20" value={s.speedUpStepPct} onchange={(e) => store.saveSettings({ speedUpStepPct: Number((e.currentTarget as HTMLInputElement).value) })} /> % per clean pass
    </label>
    <label>Guide volume (Follow mode)
      <input type="range" min="0.05" max="0.8" step="0.05" value={s.guideVolume} oninput={(e) => store.saveSettings({ guideVolume: Number((e.currentTarget as HTMLInputElement).value) })} />
    </label>
    <div class="row">
      <label>Right hand <input type="color" value={s.colorR} onchange={(e) => store.saveSettings({ colorR: (e.currentTarget as HTMLInputElement).value })} /></label>
      <label>Left hand <input type="color" value={s.colorL} onchange={(e) => store.saveSettings({ colorL: (e.currentTarget as HTMLInputElement).value })} /></label>
      <label><input type="checkbox" checked={s.keyNames} onchange={(e) => store.saveSettings({ keyNames: (e.currentTarget as HTMLInputElement).checked })} /> Note names on keys</label>
    </div>
  </section>

  <section class="card stack">
    <h2>Sound and microphone</h2>
    <label>App volume <input type="range" min="0" max="1.2" step="0.05" value={s.volume} oninput={(e) => store.saveSettings({ volume: Number((e.currentTarget as HTMLInputElement).value) })} /></label>
    <label>Metronome volume <input type="range" min="0" max="1" step="0.05" value={s.metronomeVolume} oninput={(e) => store.saveSettings({ metronomeVolume: Number((e.currentTarget as HTMLInputElement).value) })} /></label>
    <label>Preferred input
      <select value={s.input} onchange={(e) => store.saveSettings({ input: (e.currentTarget as HTMLSelectElement).value as 'auto' })}>
        <option value="auto">Automatic (MIDI if connected, else microphone)</option>
        <option value="mic">Microphone</option>
        <option value="midi">MIDI</option>
        <option value="keyboard">On-screen keyboard only</option>
      </select>
    </label>
    <label><input type="checkbox" checked={s.selfFilter} onchange={(e) => store.saveSettings({ selfFilter: (e.currentTarget as HTMLInputElement).checked })} /> Ignore the app's own sound (for playing without headphones, experimental)</label>
    {#if store.token}
      <label><input type="checkbox" checked={s.backupCalibration} onchange={(e) => store.saveSettings({ backupCalibration: (e.currentTarget as HTMLInputElement).checked })} /> Back up this device's calibration to my token</label>
    {/if}
    <div class="row"><button class="primary" onclick={() => go('/calibrate')}>Calibrate microphone…</button></div>
  </section>

  {#if store.token}
    <section class="card stack">
      <h2>Personal difficulty model</h2>
      {#if store.model}
        <p>Trained on {store.model.n} of your ratings ({store.model.version}). It predicts how hard <em>you</em> will find a piece.</p>
        <p class="muted">Strongest influences: {topInfluences(store.model).map((i) => `${i.key} ${i.weight > 0 ? '↑' : '↓'}`).join(', ')}</p>
      {:else}
        <p>Rate at least {MIN_RATINGS} pieces after playing them (you have {ratedCount}). The model then learns where your
          sense of difficulty differs from the calculated one.</p>
      {/if}
      <label><input type="checkbox" checked={s.usePracticeInModel} onchange={(e) => { void store.saveSettings({ usePracticeInModel: (e.currentTarget as HTMLInputElement).checked }); store.retrain() }} /> Also use my practice results as a model input</label>
    </section>
  {/if}

  <section class="card stack">
    <h2>About</h2>
    <p class="muted">
      Open source (AGPL-3.0). Everything runs on this server and in your browser. No external services, no tracking. The
      microphone signal is analysed on this device only and never recorded or uploaded. Piano sound: Salamander Grand
      Piano by Alexander Holm (CC BY 3.0). Sheet music rendering: OpenSheetMusicDisplay (BSD-3).
    </p>
  </section>
</div>

<style>
  .tokenbox {
    background: #f8f7f3;
    border: 1px dashed var(--line);
    border-radius: 10px;
    padding: 12px;
  }
  input[type='number'] {
    width: 80px;
  }
</style>
