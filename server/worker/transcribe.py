"""Audio -> MIDI with Spotify's Basic Pitch (Apache-2.0, runs locally on CPU via ONNX)."""

from __future__ import annotations

from pathlib import Path

import numpy as np


def estimate_bpm(onsets: list[float]) -> float:
    """Rough beat estimate from inter-onset intervals (good enough to give the quantiser a sane grid)."""
    if len(onsets) < 8:
        return 100.0
    on = np.sort(np.asarray(onsets))
    iois = np.diff(on)
    iois = iois[(iois > 0.08) & (iois < 2.0)]
    if len(iois) < 4:
        return 100.0
    best_bpm, best_score = 100.0, -1.0
    for bpm in np.arange(50, 181, 1.0):
        beat = 60.0 / bpm
        score = 0.0
        for sub in (1.0, 0.5, 2.0, 1 / 3):
            ratio = iois / (beat * sub)
            score += np.mean(np.exp(-((ratio - np.round(ratio)) ** 2) / 0.02) * (np.round(ratio) >= 1)) * (
                1.0 if sub == 1.0 else 0.5)
        # Octave errors (half/double tempo) fit equally well; prefer moderate tempi.
        score *= np.exp(-(np.log2(bpm / 100.0) ** 2) / (2 * 0.5 ** 2))
        if score > best_score:
            best_bpm, best_score = float(bpm), score
    return best_bpm


def audio_to_midi(wav: Path, midi_out: Path) -> None:
    import pretty_midi
    from basic_pitch import ICASSP_2022_MODEL_PATH
    from basic_pitch.inference import predict

    _, midi, _ = predict(
        str(wav),
        ICASSP_2022_MODEL_PATH,
        onset_threshold=0.5,
        frame_threshold=0.3,
        minimum_note_length=80,
        minimum_frequency=27.5,
        maximum_frequency=4186.0,
        melodia_trick=True,
    )
    notes = [n for inst in midi.instruments for n in inst.notes]
    if not notes:
        from worker.convert import ImportError_

        raise ImportError_("No notes were heard in this recording")
    bpm = estimate_bpm([n.start for n in notes])
    out = pretty_midi.PrettyMIDI(initial_tempo=bpm)
    piano = pretty_midi.Instrument(program=0, name="Piano")
    piano.notes = sorted(notes, key=lambda n: (n.start, n.pitch))
    out.instruments.append(piano)
    out.write(str(midi_out))
