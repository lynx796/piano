import { mount } from 'svelte'
import './app.css'
import App from './App.svelte'
import { store } from './lib/data/store.svelte'
import { noteBus } from './lib/input/bus'
import { inputs } from './lib/input/manager.svelte'

// Hooks for the end-to-end tests (only with ?e2e in the URL).
if (new URLSearchParams(location.search).has('e2e')) {
  const events: unknown[] = []
  noteBus.on((e) => events.push(e))
  Object.assign(window, { __piano: { store, noteBus, inputs, events } })
}

const app = mount(App, {
  target: document.getElementById('app')!,
})

export default app
