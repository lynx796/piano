"""Build the starter library: starter/src/*.abc -> starter/dist/{index.json, pieces/<id>/score.musicxml|mid}.

Run with the server's Python environment:  server/.venv/bin/python starter/build.py
"""

from __future__ import annotations

import hashlib
import json
import re
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT.parent / "server"))

import music21  # noqa: E402
from music21 import instrument, layout, metadata, stream  # noqa: E402

from worker import difficulty  # noqa: E402

SRC = ROOT / "src"
DIST = ROOT / "dist"


def to_grand_staff(parsed: stream.Score, title: str, composer: str) -> stream.Score:
    """ABC voices become separate parts; join them into one piano part with a brace (grand staff)."""
    out = stream.Score()
    out.metadata = metadata.Metadata(title=title, composer=composer)
    staves = []
    for i, p in enumerate(parsed.parts):
        ps = stream.PartStaff(id=f"P1-Staff{i + 1}")
        for el in p.getElementsByClass(stream.Measure):
            ps.append(el)
        if i == 0:
            ps.insert(0, instrument.Piano())
        staves.append(ps)
        out.insert(0, ps)
    if len(staves) > 1:
        out.insert(0, layout.StaffGroup(staves, name="Piano", abbreviation="Pno.", symbol="brace"))
    return out


def check_bars(score: stream.Score, name: str) -> None:
    for p in score.parts:
        measures = list(p.getElementsByClass(stream.Measure))
        for i, m in enumerate(measures):
            ts = m.getContextByClass("TimeSignature")
            if ts is None:
                continue
            if i in (0, len(measures) - 1):  # pickup and final bar may be short
                continue
            if abs(m.duration.quarterLength - ts.barDuration.quarterLength) > 1e-6:
                raise SystemExit(f"{name}: bar {i + 1} in {p.id} is {m.duration.quarterLength} quarters, "
                                 f"expected {ts.barDuration.quarterLength}")


def main() -> None:
    if DIST.exists():
        shutil.rmtree(DIST)
    (DIST / "pieces").mkdir(parents=True)
    index = []
    for src in sorted(SRC.glob("*.abc")):
        text = src.read_text()
        pid = src.stem
        ref = float(re.search(r"^%piano-difficulty\s+([\d.]+)", text, re.M).group(1))  # type: ignore[union-attr]
        title = re.search(r"^T:(.*)$", text, re.M).group(1).strip()  # type: ignore[union-attr]
        composer = (m.group(1).strip() if (m := re.search(r"^C:(.*)$", text, re.M)) else "")
        parsed = music21.converter.parse(text, format="abc")
        check_bars(parsed, pid)
        score = to_grand_staff(parsed, title, composer)
        d = DIST / "pieces" / pid
        d.mkdir()
        score.write("musicxml", fp=str(d / "score.musicxml"))
        # Re-read the written file so features match exactly what the app renders.
        reread = music21.converter.parse(str(d / "score.musicxml"))
        reread.write("midi", fp=str(d / "score.mid"))
        features, auto = difficulty.analyze(reread)
        version = int(hashlib.sha256(text.encode()).hexdigest()[:7], 16)
        index.append({"id": pid, "title": title, "composer": composer, "difficultyRef": ref,
                      "difficultyAuto": auto, "features": features, "version": version})
        print(f"{pid:28s} ref {ref:3.1f}  auto {auto:4.2f}")
    (DIST / "index.json").write_text(json.dumps(index, indent=2))
    err = [abs(e["difficultyRef"] - e["difficultyAuto"]) for e in index]
    print(f"mean |auto - ref| = {sum(err) / len(err):.2f}")


if __name__ == "__main__":
    main()
