<script lang="ts">
  import { onMount } from 'svelte'
  import { store } from './lib/data/store.svelte'
  import { router, go } from './lib/ui/router.svelte'
  import Library from './lib/ui/Library.svelte'
  import Practice from './lib/ui/Practice.svelte'
  import SettingsPage from './lib/ui/SettingsPage.svelte'
  import Stats from './lib/ui/Stats.svelte'
  import Calibrate from './lib/ui/Calibrate.svelte'
  import Drills from './lib/ui/Drills.svelte'
  import Editor from './lib/ui/Editor.svelte'

  let linkMsg = $state<string | null>(null)

  // Sync link: #t=<token>. The fragment never reaches the server or its logs.
  async function syncLink(): Promise<boolean> {
    const m = location.hash.match(/^#t=([^&]+)/)
    if (!m) return false
    history.replaceState(null, '', location.pathname + location.search)
    if (!store.ready) await store.init()
    try {
      await store.useToken(decodeURIComponent(m[1]))
      linkMsg = 'Access token added to this device.'
    } catch (e) {
      linkMsg = `That sync link did not work: ${e instanceof Error ? e.message : e}`
    }
    go('/')
    return true
  }

  onMount(() => {
    const onHash = () => void syncLink()
    window.addEventListener('hashchange', onHash)
    void syncLink().then(async (handled) => {
      if (!handled) await store.init()
    })
    return () => window.removeEventListener('hashchange', onHash)
  })

  const parts = $derived(router.parts)
  const inPractice = $derived(parts[0] === 'play' || parts[0] === 'drills')
</script>

{#if !inPractice}
  <header>
    <a class="brand" href="#/">🎹 Piano</a>
    <nav>
      <a href="#/" class={{ active: parts.length === 0 }}>Library</a>
      <a href="#/drills" class={{ active: parts[0] === 'drills' }}>Drills</a>
      <a href="#/stats" class={{ active: parts[0] === 'stats' }}>Stats</a>
      <a href="#/settings" class={{ active: parts[0] === 'settings' || parts[0] === 'calibrate' }}>Settings</a>
    </nav>
    <span class="status">
      {#if !store.online}<span class="badge warn">offline</span>{/if}
      {#if store.token}<span class="badge ok" title="Access token active">token</span>{:else}<span class="badge">no token</span>{/if}
    </span>
  </header>
{/if}
{#if linkMsg}<p class="banner" role="status">{linkMsg} <button class="ghost" onclick={() => (linkMsg = null)}>✕</button></p>{/if}

<main>
  {#if !store.ready}
    <p class="page muted">Loading…</p>
  {:else if parts[0] === 'play' && parts[1]}
    {#key parts[1]}<Practice id={parts[1]} />{/key}
  {:else if parts[0] === 'edit' && parts[1]}
    {#key parts[1]}<Editor id={parts[1]} />{/key}
  {:else if parts[0] === 'settings'}
    <SettingsPage />
  {:else if parts[0] === 'stats'}
    <Stats />
  {:else if parts[0] === 'calibrate'}
    <Calibrate />
  {:else if parts[0] === 'drills'}
    <Drills />
  {:else}
    <Library />
  {/if}
</main>

<style>
  header {
    display: flex;
    align-items: center;
    gap: 16px;
    padding: 8px 16px;
    padding-top: calc(8px + env(safe-area-inset-top));
    background: var(--ink);
    color: #fff;
  }
  .brand {
    color: #fff;
    text-decoration: none;
    font-weight: 700;
  }
  nav {
    display: flex;
    gap: 4px;
    flex: 1;
    overflow-x: auto;
  }
  nav a {
    color: #cbd5e1;
    text-decoration: none;
    padding: 10px 12px;
    border-radius: 8px;
  }
  nav a.active {
    background: rgba(255, 255, 255, 0.12);
    color: #fff;
  }
  main {
    flex: 1;
    display: flex;
    flex-direction: column;
  }
  .banner {
    margin: 0;
    padding: 8px 16px;
    background: #e7eefe;
  }
</style>
