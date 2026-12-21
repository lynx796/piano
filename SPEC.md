# Piano Companion — Spec (v1.0, 2026-12-21)

## 0. Decisions so far

| Topic | Decision |
|-------|----------|
| Note input | **The mic is the main input and is tuned first.** The piano is digital, but no cable is wanted. MIDI input is an optional extra for later. On iPad, every browser uses WebKit, which has no Web MIDI. That includes Firefox and Chrome, and it is still the case in the EU (checked Dec 2026; no Gecko or Blink build has shipped). So MIDI would need a third-party browser app that adds Web MIDI, or a desktop Chrome/Firefox. **MIDI input is in (small extra work):** both the mic and MIDI feed one shared `NoteEvent` stream (`{pitch, velocity, on/off, time}`), and all modes, scoring and stats use only that stream. When Web MIDI is available, the app offers MIDI (desktop Chrome, Edge or Firefox, or a Web-MIDI iPad browser). Elsewhere the option is hidden. With MIDI, mic calibration and self-sound filtering are not needed. |
| Skill level | Beginner, easy pieces. Single notes plus simple chords (about 3–4 notes per hand) must be detected reliably. Dense chords with pedal are not a goal. |
| Wait mode | **Wrong notes block progress.** The cursor moves on only when exactly the expected notes are played. |
| Play-along + mic | **Headphones are the default.** Cancelling the app's own playback is an *experimental* option, built only if it works reliably. |
| Fixing imports | A **basic in-app editor**: change a note's pitch, move it, delete or add it, change its duration. MuseScore (free, open source) is the fallback for bigger fixes. |
| Server budget | VPS with 8 GB RAM, shared with SearXNG and others. **What matters is the memory held permanently, not peaks.** At idle, only the small API/static container runs (target < 200 MB). Import tooling (Audiveris/Java, ML models, MuseScore) is **never kept loaded**: the worker container is started per job (or exits when the queue is empty) and frees all its memory afterwards. **Short spikes above 1.5 GB are OK** while a job runs. There is a hard safety limit of ~3 GB (Docker `mem_limit`), and only one job at a time, so the VPS can never be starved. |
| ML location | Server side, or on the iPad itself, either is fine. No third-party APIs. MP3 transcription may run in the browser (Basic Pitch) to spare the server. |
| Offline | **Practice works fully offline** (see 6). Imports and token management need the server. |
| Hosting | **Its own subdomain** (e.g. `piano.<your-domain>`), with a new Nginx `server` block proxying to the container's port. The app is served at the root `/`, so the base path needs no handling. The domain is configured by env var for other deployers. |
| Devices | **The iPad (main) and a laptop with desktop Chrome/Firefox/Edge (secondary, for MIDI).** No phone layout for now. It may open on phones, but is not tuned for them. |
| License | **AGPL-3.0** for the app's own code: GPL family, compatible with Audiveris (AGPL) and MuseScore (GPL), and it also covers people who run modified versions as a public web service. *(You said "GPL". If you meant plain GPL-3.0, that is a one-line change.)* |
| Library | **A plain list** that can be sorted (title, composer, difficulty, last practised) and **a search box** (title and composer). Folders and tags come later, if needed. |
| Users | Mainly one user (you). It must still be **deployable by and for others**: all personal data behind **access tokens**, not accounts (see 5.6), config via env vars, a `docker-compose.yml` and a README. |

## 1. Goal

A piano learning companion that runs mainly on an iPad, as a web app (PWA). No Xcode, no App Store.
It listens through the microphone in real time, shows sheet music and an optional on-screen keyboard,
and guides practice in several modes. It is self-hosted and uses only open-source parts.

## 2. Hard constraints

| # | Constraint |
|---|------------|
| C1 | Runs in Safari on iPadOS and can be added to the Home Screen (PWA, full screen). |
| C2 | Self-hosted on your own VPS, in Docker, behind the Nginx reverse proxy already there. |
| C3 | Everything is open source, or at least self-controlled. **No external services, CDNs, APIs or telemetry at runtime.** All assets (fonts, piano samples, ML models) are served from your own server. |
| C4 | Real-time microphone analysis happens in the browser (the lowest latency, and no audio streaming). |
| C5 | HTTPS is required (Safari needs it for the mic). Nginx already handles TLS. |

## 3. Data model and formats

- **Canonical internal format: MusicXML** (`.musicxml` / compressed `.mxl`).
  - Why not MIDI as the core format? MIDI has no notation: no staves or hands, no note spelling (F♯ vs G♭),
    no beams, ties, fingering, measures or repeats. It cannot drive a good sheet-music display.
  - MusicXML is the standard exchange format (MuseScore, Finale, Sibelius, Dorico all read and write it).
- **MIDI is supported as both import and export.** It is derived from MusicXML when needed.
- **Token** = `{ token_hash (SHA-256), created_at, last_used_at, settings, difficulty_model {weights, version, trained_at}, quotas used }`.
- **Piece** = `{ id, owner_token_hash (null = starter library), title, composer, source file (original PDF/MP3/MIDI), musicxml, midi, created, import status, difficulty_features, difficulty_auto }`.
- **PieceRating** (per token × piece) = `{ difficulty_manual, rated_at, difficulty_predicted, predicted_at, model_version }`.

### 3.1 Difficulty: three separate values

| Field | Where it lives | Who sets it |
|-------|----------------|-------------|
| `difficulty_auto` | per piece | the rule-based heuristic (below). The same for everyone |
| `difficulty_manual` | per token × piece | you, after playing (optional) |
| `difficulty_predicted` | per token × piece | your personal model: the predicted *perceived* difficulty |

- Scale **1–5** (1 = very easy beginner, 5 = advanced), stored as a decimal so the predictions can be fractional. This applies to the starter library and to every import.
- The three values are never merged into one. The UI shows all of them, and sorting and filtering can use any of them (default: predicted if it exists, otherwise auto).
- **`difficulty_features`**: the raw feature values are stored too (not only the final score), so the model can learn from them directly.
- **`difficulty_auto`** is computed from the MusicXML after each import (or edit), with a simple heuristic (no ML), weighted from:
  - notes per second at the written tempo,
  - the largest chord size per hand,
  - how often both hands play at once,
  - jumps and hand range (leaps of more than an octave),
  - accidentals and the key signature,
  - rhythmic complexity (dotted notes, triplets, syncopation),
  - length.
- The heuristic weights are tuned against the starter library, whose difficulty is set by hand.

### 3.2 Perceived-difficulty model (per token)
- **Input:** the feature vector + `difficulty_auto`. Optionally also your practice stats for the piece (accuracy, the number of sessions until a clean run).
- **Target:** your `difficulty_manual` ratings.
- **Model:** small and interpretable, e.g. a ridge regression on the residual (`manual − auto`). It is retrained each time you add a rating. It trains in milliseconds and needs no ML server; it runs in the browser or as a few lines in the API.
- It is **active from about 5 ratings on**. Below that, `difficulty_predicted` is empty and auto is used.
- Ratings are timestamped. Newer ratings weigh more, since your sense of difficulty shifts as you improve.
- There is an "export ratings + features as CSV" button, in case you want to try your own models offline.

## 4. Import pipeline (server side, in Docker)

| Input | Pipeline | Tooling (open source) | Expected quality |
|-------|----------|-----------------------|------------------|
| MusicXML / MXL (`.musicxml`, `.xml`, `.mxl`) | stored as is | — | perfect |
| MIDI (`.mid`, `.midi`) | MIDI → quantise → MusicXML | music21 (light), MuseScore CLI if better quantising is needed | good for clean MIDI |
| ABC notation (`.abc`) | ABC → MusicXML | music21 | perfect. Common for folk tunes and simple pieces |
| MuseScore files (`.mscz`, `.mscx`) | MuseScore → MusicXML | MuseScore CLI (headless, on demand) | perfect. Many free scores online are in this format |
| Humdrum / MEI (`.krn`, `.mei`) | → MusicXML | music21 | good. Niche, but costs almost nothing since music21 reads them already |
| Images (`.png`, `.jpg`) | same as PDF | Audiveris | as PDF. Lets you photograph a page with the iPad |
| PDF / image (sheet music) | OMR → MusicXML | **Audiveris** (AGPL) | good on clean, printed scores; poor on scans and handwriting. Needs a review step |
| Audio (`.mp3`, `.wav`, `.m4a`, `.flac`, `.ogg`) | ffmpeg decode, then | audio → MIDI → quantise → MusicXML | **ByteDance piano_transcription** or **Basic Pitch** (Apache-2.0), then MuseScore/music21 | notes and timing OK for solo piano; the notation (rhythm, hand split) will be rough |

- Imports run as **background jobs** (OMR and transcription take from seconds to minutes) with a status shown in the UI.
- The original upload is always kept, so a piece can be re-imported when the tooling improves.
- Audio import works well only for **solo piano** recordings. A full band or vocal mix will give poor results.

## 5. Practice features (client)

### 5.1 Display
- Sheet music rendered from MusicXML with **OpenSheetMusicDisplay** (BSD-3). It has a cursor API.
- **Optional on-screen piano keyboard** (toggle). It highlights the keys to press next, with a colour per hand (L/R).
- Optionally, a falling-notes ("piano roll") view can come later.
- Landscape and portrait layouts, tuned for iPad.

### 5.2 Modes

| Mode | Behaviour | Mic needed |
|------|-----------|------------|
| **A. Follow (timed)** | The cursor moves through the score at a set tempo. Tempo is adjustable (e.g. 25–150 %). Keys are highlighted if the keyboard is shown. Optional: hits and misses are scored against what the mic hears. | optional |
| **B. Wait** | The cursor moves on **the moment** the correct note or chord is played, whether that is early or late. If nothing is played, it waits indefinitely. Wrong notes block progress. **Chords:** they count as played together if all their notes start within the **chord window** (default 100 ms, **adjustable in the settings**, e.g. 30–300 ms). If the notes are spread wider, the chord still counts, but it is flagged as "not together" in the review. **Rhythm is still judged:** each interval between two of your notes is compared with the written duration at the set tempo, and early or late is shown in real time (the same timing display as Follow mode) and goes into the mistake review. | yes |
| **C. Listen / Play-along** | The app plays the piece (sampled piano). Sub-modes: play the full piece; play **one hand** while you play the other; play quietly as a guide while you play. | optional |

### 5.3 Common controls (all modes)
- Tempo slider, metronome on/off, count-in.
- **Hand selection**: left / right / both.
- **Loop a section** (A–B, measure range).
- Jump to a measure, and restart.
- Transpose? (open question)

### 5.4 Audio engine
- Mic capture: `getUserMedia` → Web Audio `AudioWorklet`. Echo cancellation, noise suppression and AGC are **off**, since they damage music.
- **Detection strategy:**
  - In Wait mode and in scored Follow mode, the app **already knows which notes to expect**. So it checks the spectrum for
    the expected pitches and their harmonics, which is much easier and more reliable than open polyphonic transcription.
  - Single notes: YIN / McLeod pitch detection (e.g. `pitchy`).
  - General polyphonic detection (later, or as a fallback): Basic Pitch running in the browser (TF.js/ONNX, model self-hosted).
- Playback: Tone.js (or a minimal sampler), with **Salamander Grand Piano** samples (CC-BY) self-hosted.
- **Feedback issue:** in mode C the mic also hears the app's own playback. Options: headphones, turning detection off for notes
  the app plays itself, or subtracting the expected notes. (Decision needed: see Q4.)
- **Calibration wizard.** It is stored per device in local storage and can be re-run at any time.
  1. **Mic level + noise floor:** a few seconds of silence.
  2. **Tuning check:** you play a few keys, and the app shows how far off A=440 they are (in cents) and uses that as its reference.
  3. **Self-sound calibration** (optional, only for play-along without headphones):
     - The app plays its piano samples through the iPad speaker, at the current volume, and records them through the mic. To keep it short (~30–40 s), it plays every 2nd–3rd key across the range in use, and fills in the rest by interpolation.
     - From that it learns, per note, a **spectral template**: what that note sounds like after the speaker, the room and the mic. It also measures the **output→input delay**.
     - During play-along, the app knows exactly which notes it is playing and when. It **subtracts the matching templates** (scaled by velocity and decay) from the mic spectrum, or raises the detection threshold on those frequency bins.
     - **Limits:**
       - A note *you* play that the app is also sounding (a unison or octave) stays hard to tell apart. Hands-separate mode is the best case.
       - The calibration has to be redone when the volume, room or iPad position changes. The app warns you if the volume has changed since the last calibration.
       - It is **experimental**. Headphones remain the reliable option.
     - It is built after basic mic detection works (phase 4).

## 5.5 Extra feature ideas (to pick from)

| Feature | What it does | Effort |
|---------|--------------|--------|
| ✅ Count-in | **In.** Optional (toggle). One or two bars of clicks before the start, **also shown visually** (e.g. a beat counter or flashing beats on screen) | small |
| ✅ Metronome | **In.** Can be turned on and off. Clicks steadily at the chosen tempo, separate from the count-in | small |
| ✅ Speed-up loop | **In** (it is cheap). Loops a section and raises the tempo by a few % after each clean pass, up to the target tempo | small |
| ✅ Mistake review | **In**, after mic detection works (phase 2–4). Runs only on the iPad, with no server load. After a run, the score shows missed, wrong and late notes in colour, plus an accuracy per measure | medium |
| ✅ Practice stats | **In.** Stored per access token on the server (a few small records per session). Time practised, accuracy over time, streaks, and the pieces practised most | medium |
| ✅ Starter library | **In.** Shared by all users and read-only. Easy public-domain pieces (MusicXML) bundled with the app, so you can start without importing | small |
| ✅ Note names / fingering | **In.** Each can be turned on and off separately. Shows letter names on the notes or keys, and fingering numbers when the score has them | small |
| ✅ Hands-separate practice | **In.** Learn the right hand, then the left, then both, as a guided step | small (on top of hand selection) |
| ✅ Tuning check | **In**, as part of calibration (5.4). Shows how far off A=440 the instrument is, using the calibration | small |
| ✅ Sight-reading drills | **In** (later phase). The app generates a fresh 2–4 measure phrase at random. You play it once, graded like Wait mode (or Follow mode with the metronome, selectable), then the next phrase comes. **Adaptive:** clean runs make the next phrase slightly harder (range, rhythms, accidentals, both hands, chords); mistakes make it easier. Generated on the iPad by rules (key, hand position, allowed rhythms and intervals) as MusicXML, so no import or server is needed. Results go into the token's stats | medium |

## 5.6 Public deployment and identity: access tokens (no login)

The site is publicly reachable. There are no accounts, emails or passwords. **All personalisation sits behind an access token.**

### Without a token (anonymous)
- The starter library, all practice modes, and the on-screen display and audio settings, with defaults or kept only for the current session.
- Nothing is stored on the server. There are no stats, imports, ratings or difficulty model.

### Access token
- **Created explicitly** by the user ("Create access token" button). The token is shown **once**, with a copy button, a QR code and a sync link (`/#t=…`; the fragment is never sent to the server or written to Nginx logs).
- **Format:** **256 bits from a CSPRNG**, encoded as base32 with a prefix and grouped for readability, e.g. `pnt_k7q2m-4xr9d-…` (~52 characters).
  - This cannot be brute-forced: 2²⁵⁶ possibilities, and 128 bits would already be enough. The lookup endpoint is rate-limited as well.
- **Server side:** only the **SHA-256 hash** of the token is stored. Because the token is high-entropy, no bcrypt/argon2 is needed. A leaked database does not reveal usable tokens.
- **Client side:** the token is kept in the iPad's local storage, so it is entered once per device. A "Forget token on this device" button removes it.
- **What belongs to a token:**
  - imported pieces (source files + MusicXML/MIDI), private to that token,
  - difficulty ratings (`difficulty_manual`) and predictions,
  - **the personal difficulty model** (its weights and version),
  - practice stats, sessions and mistake reviews,
  - settings (tempo defaults, display toggles, hand colours, etc.),
  - loop and section bookmarks per piece.
  - Mic calibration stays **per device** (local storage), since it depends on the room and the hardware. It can optionally be backed up to the token.
- **Token management:**
  - **Rotate:** issues a new token, moves all its data to it, and invalidates the old one (use this if a token has leaked).
  - **Delete:** removes the token and all of its data from the server.
  - **Export:** downloads everything (a ZIP of MusicXML/MIDI + JSON/CSV of stats and ratings).
  - If a token is lost, its data is unreachable (there is no recovery). After N months unused, it can be removed automatically (configurable).
- No names, emails, IPs or audio are stored. The mic is never recorded or uploaded.

### Abuse protection (imports are heavy)
- **Token creation mode** set by env: `TOKEN_CREATION=admin` (default: only someone with the `ADMIN_TOKEN` can create tokens) or `open` (anyone can).
- **Per-token quotas** (env): e.g. at most 50 pieces, 5 imports a day, 30 MB per upload.
- Nginx rate limiting + `client_max_body_size`. One import job at a time (a queue). The worker runs only on demand, with a ~3 GB hard safety limit.
- Uploaded pieces are **never public**. This avoids redistributing copyrighted sheet music.
- No cookies, no tracking, and no cookie banner needed.

## 6. Architecture

```
iPad Safari (PWA)                         VPS
┌──────────────────────────┐   HTTPS   ┌──────── Nginx (existing) ────────┐
│ UI (TS + Svelte/React)   │◄─────────►│  /piano → app container          │
│ OSMD renderer            │           └──────────────┬───────────────────┘
│ AudioWorklet + detector  │                          │
│ Tone.js sampler          │           ┌──────────────▼───────────────────┐
│ Service worker (offline) │           │ api  (Node or Python, REST)      │
└──────────────────────────┘           │  - library CRUD, auth, jobs      │
                                       │ worker (import jobs)             │
                                       │  - Audiveris (Java)              │
                                       │  - piano_transcription/BasicPitch│
                                       │  - MuseScore CLI / music21       │
                                       │ storage: SQLite + files volume   │
                                       └──────────────────────────────────┘
```

- `docker-compose`: `web` (static build + API) and `worker` (heavy import tooling, possibly a separate image because Audiveris+Java+ML is large).
- Nginx: a new `server` block for the subdomain. The upload size limit (`client_max_body_size`) has to be raised for MP3/PDF uploads.
- **Offline practice (in):**
  - A service worker caches the app shell, the piano samples, the OSMD/fonts and the in-browser models.
  - Pieces you have opened are stored in IndexedDB, together with their settings and bookmarks. A "keep offline" pin per piece lets you download pieces ahead of time.
  - Stats, ratings and mistake reviews made offline are queued locally and **synced when the connection is back**. Records are append-only, so there are hardly any conflicts. Settings use last-write-wins.
  - The difficulty model retrains locally. The token's copy updates on sync.
  - Imports, token creation and rotation need the server. The UI shows an offline badge and disables those actions.

## 7. Phasing (agreed)

1. **Base:** Docker/compose, API, access tokens, library (list + search), starter library, MusicXML/MIDI/ABC import, OSMD display, keyboard toggle, note names and fingering, Follow mode (tempo, count-in, metronome), playback mode C (full piece or one hand), looping and the speed-up loop, auto difficulty, **MIDI input**, offline practice.
2. **Mic:** the calibration wizard (level, tuning check), mic detection, Wait mode, scoring and the timing judge, mistake review, practice stats, hands-separate practice.
3. **Imports:** PDF and images (Audiveris), MuseScore files, audio transcription, the basic note editor, manual ratings and the personal difficulty model.
4. **Extras:** sight-reading drills, self-sound calibration and filtering, CSV and full export.

MIDI comes in phase 1 so that every mode can be tested with perfect input before mic detection exists.

## 7.1 Testing and deployment responsibilities

- **Claude implements and tests everything locally** (M1 MacBook, Docker):
  - Unit tests: note matching, the timing judge, the chord window, the difficulty heuristic and model, the token API, sync.
  - Detection tests on **synthesized piano audio** (from the same samples) and on any real recordings that are available.
  - Import pipeline tests in Docker, with sample PDF, MIDI, ABC, MuseScore and MP3 files.
  - Browser end-to-end tests with Playwright in **WebKit** (close to Safari) and Chromium: fake mic input from audio files, fake MIDI, offline mode, the PWA manifest.
- **Not testable locally:** real iPad Safari quirks, your piano and room through the iPad mic, real latency, self-sound calibration on the iPad speaker, and installing to the Home Screen. These are covered in your test pass after deployment.
- **Deployment is done by you** (it needs sudo/root on the VPS). Claude provides `docker-compose.yml`, an Nginx server-block snippet, a `.env.example`, and a step-by-step `DEPLOY.md`.
- Images are built for `linux/amd64` (the VPS) as well as arm64 (local).

## 8. Risks

- **Audiveris RAM:** it is Java and can need 1–2 GB+ on large scores. Since spikes are OK, the main mitigation is the on-demand worker (no permanent memory) plus a heap cap (`-Xmx2g`) under the ~3 GB safety limit. Large PDFs are processed page by page.
- **Wait mode with "wrong notes block":** a false "wrong note" from the mic (an overtone, or the decay of the previous note) would block you unfairly. This needs tolerance tuning and a manual "skip" button.
- **Self-playback cancellation** may not work well enough on iPad speakers, so it stays experimental.

## 9. Open questions

None. The spec is complete for implementation. Only the license variant below needs a final yes.
