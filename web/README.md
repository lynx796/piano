# Web app (PWA)

Svelte 5 + TypeScript + Vite. Sheet music via OpenSheetMusicDisplay, sound via vendored Salamander Grand Piano
samples (CC BY 3.0, see `public/samples/salamander/LICENSE.txt`). Note detection runs on the device; see
`src/lib/audio/detector.ts`.

```sh
npm ci
npm run dev          # http://localhost:5173, proxies /api to the server on :8000
npm run check        # svelte-check + tsc
npx vitest run       # unit tests (detector tests use ../recordings/ if present, else skip those)
npm run build && npx playwright test   # end-to-end: starts the API server, Chromium + WebKit (iPad)
```

`scripts/tuning/` holds detector tuning probes against private recordings (not run by default).
