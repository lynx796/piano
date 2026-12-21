# piano

A piano learning companion, built on open source software. It is a self-hosted web app (PWA) for iPad and laptop. It
listens to you play through the microphone (or MIDI) and follows along in the sheet music.

- **Practice modes:** *Wait* (moves on when you hit the right notes; rhythm is shown), *Follow* (in time, adjustable
  tempo), *Listen* (the app plays). Hands separately, the app plays the other hand, count-in, metronome, loop bars,
  speed-up loop, mistake review per bar.
- **Input:** microphone with on-device polyphonic note detection (no audio leaves the device), Web MIDI, or the
  on-screen keyboard. A calibration wizard covers room noise, tuning and the app's own sound.
- **Library:** 12 public-domain starter pieces. Imports from MusicXML/MXL, MIDI, ABC, MuseScore, Humdrum, MEI,
  PDF and photos (Audiveris OMR), and recordings (Basic Pitch). A basic score editor fixes recognition mistakes.
- **Difficulty:** a calculated estimate, your own rating, and a personal model that predicts how hard *you* will
  find a piece. All three are stored separately and can be exported as CSV.
- **Sight-reading drills** that adapt their level, plus practice stats and streaks.
- **No accounts:** long random access tokens (QR / sync link) hold your data. Offline practice syncs later.
- **No external services:** everything runs on your server and in your browser.

See [SPEC.md](SPEC.md) for the full specification and [DEPLOY.md](DEPLOY.md) to run it on a server with Docker.

## Layout

| Path | What |
|------|------|
| `web/` | Svelte 5 + TypeScript PWA: score rendering (OpenSheetMusicDisplay), audio engine, note detector, UI |
| `server/app/` | FastAPI + SQLite: tokens, pieces, sync, export, static files |
| `server/worker/` | Import worker: conversions and difficulty analysis, one subprocess per job |
| `starter/` | Starter library sources (ABC) and the built MusicXML/MIDI |
| `docker/`, `docker-compose.yml`, `deploy/` | Container images, compose stack, Nginx site |

## Development

```sh
# API server (Python 3.12)
cd server && python -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
PIANO_ADMIN_TOKEN=dev .venv/bin/uvicorn --factory app.main:create_app --reload   # :8000
.venv/bin/python -m pytest -q tests

# Web app
cd web && npm ci && npm run dev        # :5173, proxies /api to :8000
npm run check && npx vitest run
npm run build && npx playwright test   # end-to-end, Chromium + WebKit (iPad)
```

## License

AGPL-3.0 (see [LICENSE](LICENSE)). Piano samples: Salamander Grand Piano by Alexander Holm, CC BY 3.0.
