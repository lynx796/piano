"""Rule-based difficulty estimate (1–5) from a MusicXML score.

The raw features are stored too, so a personal model (in the browser) can learn from them.
"""

from __future__ import annotations

import math
from collections import defaultdict
from typing import Any

FEATURE_VERSION = 1
DEFAULT_BPM = 100.0


def _hand_parts(score: Any) -> dict[str, list[Any]]:
    """Map parts (each staff is a part in music21) to hands by mean pitch: highest R, lowest L."""
    parts = [p for p in score.parts if p.flatten().notes]
    if not parts:
        return {"R": [], "L": []}
    if len(parts) == 1:
        return {"R": parts, "L": []}

    def mean_pitch(p: Any) -> float:
        ps = [x.pitch.midi for n in p.flatten().notes for x in (n.notes if n.isChord else [n])]
        return sum(ps) / len(ps)

    ranked = sorted(parts, key=mean_pitch, reverse=True)
    return {"R": ranked[:-1], "L": ranked[-1:]}


def extract_features(score: Any) -> dict[str, float]:
    from music21 import key, tempo

    hands = _hand_parts(score)
    # onset time (quarters) -> list of midi pitches, per hand
    onsets: dict[str, dict[float, list[int]]] = {"R": defaultdict(list), "L": defaultdict(list)}
    durations: list[float] = []
    offbeat = 0
    total_notes = 0
    for hand, parts in hands.items():
        for p in parts:
            for n in p.flatten().notes:
                if n.duration.isGrace:
                    continue
                pitches = [x.pitch.midi for x in (n.notes if n.isChord else [n])
                           if not (x.tie is not None and x.tie.type in ("stop", "continue"))]
                if not pitches:
                    continue
                off = float(n.getOffsetInHierarchy(score))
                onsets[hand][round(off, 4)].extend(pitches)
                durations.append(float(n.duration.quarterLength))
                total_notes += len(pitches)
                if abs(off - round(off)) > 1e-3:
                    offbeat += 1

    marks = score.flatten().getElementsByClass(tempo.MetronomeMark)
    bpm = float(marks[0].getQuarterBPM()) if marks and marks[0].getQuarterBPM() else DEFAULT_BPM
    total_q = float(score.highestTime) or 1.0
    seconds = total_q * 60.0 / bpm
    all_times = sorted(set(onsets["R"]) | set(onsets["L"]))
    events = len(all_times) or 1

    max_chord = max((len(v) for h in onsets.values() for v in h.values()), default=1)
    chord_sizes = [len(v) for h in onsets.values() for v in h.values()]
    both = sum(1 for t in all_times if t in onsets["R"] and t in onsets["L"]) / events
    hands_used = sum(1 for h in onsets.values() if h)

    leaps = intervals = 0
    hand_range = 0
    for h in onsets.values():
        tops = [max(h[t]) if h is onsets["R"] else min(h[t]) for t in sorted(h)]
        for a, b in zip(tops, tops[1:]):
            intervals += 1
            if abs(a - b) > 7:
                leaps += 1
        pitches = [x for v in h.values() for x in v]
        if pitches:
            hand_range = max(hand_range, max(pitches) - min(pitches))

    ks = score.flatten().getElementsByClass(key.KeySignature)
    fifths = int(ks[0].sharps) if ks else 0
    scale_pcs = {(fifths * 7 + i) % 12 for i in (0, 2, 4, 5, 7, 9, 11)}  # major scale of the key signature
    acc = sum(1 for h in onsets.values() for v in h.values() for m in v if m % 12 not in scale_pcs)

    simple = {0.5, 1.0, 2.0, 4.0, 3.0}  # eighth, quarter, half, whole, dotted half
    complex_rhythm = sum(1 for d in durations if not any(abs(d - x) < 1e-3 for x in simple))

    measures = len(score.parts[0].getElementsByClass("Measure")) if score.parts else 0

    return {
        "featureVersion": FEATURE_VERSION,
        "bpm": round(bpm, 2),
        "seconds": round(seconds, 2),
        "measures": measures,
        "notes": total_notes,
        "onsetsPerSecond": round(events / seconds, 3),
        "notesPerSecond": round(total_notes / seconds, 3),
        "maxChord": max_chord,
        "meanChord": round(sum(chord_sizes) / len(chord_sizes), 3) if chord_sizes else 1.0,
        "handsUsed": hands_used,
        "bothHandsRatio": round(both, 3),
        "leapRate": round(leaps / intervals, 3) if intervals else 0.0,
        "handRange": hand_range,
        "accidentalRate": round(acc / total_notes, 3) if total_notes else 0.0,
        "keyFifthsAbs": abs(fifths),
        "rhythmComplexity": round(complex_rhythm / len(durations), 3) if durations else 0.0,
        "offbeatRate": round(offbeat / len(durations), 3) if durations else 0.0,
        "shortestNote": round(min(durations), 4) if durations else 1.0,
    }


def estimate(f: dict[str, float]) -> float:
    d = (
        0.55
        + 0.32 * min(f["onsetsPerSecond"], 8.0)
        + 0.30 * min(f["maxChord"] - 1, 4)
        + 1.10 * f["bothHandsRatio"]
        + 0.45 * (f["handsUsed"] >= 2)
        + 1.60 * f["leapRate"]
        + 2.50 * f["accidentalRate"]
        + 0.10 * f["keyFifthsAbs"]
        + 1.30 * f["rhythmComplexity"]
        + 0.35 * f["offbeatRate"]
        + 0.12 * math.log2(max(f["measures"], 8) / 8)
    )
    return round(min(5.0, max(1.0, d)), 2)


def analyze(score: Any) -> tuple[dict[str, float], float]:
    f = extract_features(score)
    return f, estimate(f)
