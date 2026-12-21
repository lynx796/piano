"""Import pipelines: anything -> MusicXML (canonical) + MIDI + difficulty.

Run as a subprocess per job (``python -m worker.convert <piece_id> <kind>``) so heavy libraries and tools
are loaded only while a job runs and all their memory is freed afterwards.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path
from xml.etree import ElementTree as ET

from app import config, db

MSCORE = os.environ.get("MSCORE_BIN", "mscore3")
AUDIVERIS = os.environ.get("AUDIVERIS_BIN", "audiveris")
TOOL_TIMEOUT_S = int(os.environ.get("PIANO_TOOL_TIMEOUT_S", "900"))


class ImportError_(Exception):
    """A user-facing import failure."""


def _run(cmd: list[str], *, cwd: Path | None = None, env: dict[str, str] | None = None,
         user_msg: str | None = None) -> None:
    try:
        p = subprocess.run(cmd, cwd=cwd, env={**os.environ, **(env or {})}, capture_output=True, text=True,
                           timeout=TOOL_TIMEOUT_S)
    except FileNotFoundError as e:
        raise ImportError_(f"Tool not installed on the server: {cmd[0]}") from e
    except subprocess.TimeoutExpired as e:
        raise ImportError_(f"{Path(cmd[0]).name} took longer than {TOOL_TIMEOUT_S} s") from e
    if p.returncode != 0:
        tail = (p.stderr or p.stdout or "").strip().splitlines()[-8:]
        # Details go to the worker log (stderr of this job); the user gets a readable message.
        print(f"{Path(cmd[0]).name} exited {p.returncode}: " + " | ".join(tail)[:2000], file=sys.stderr)
        raise ImportError_(user_msg or f"{Path(cmd[0]).name} could not convert this file.")


def have_mscore() -> bool:
    return shutil.which(MSCORE) is not None


def mscore_convert(src: Path, dest: Path) -> None:
    _run([MSCORE, "-o", str(dest), str(src)], env={"QT_QPA_PLATFORM": "offscreen", "XDG_RUNTIME_DIR": "/tmp"})
    if not dest.exists():
        raise ImportError_("MuseScore produced no output")


def unpack_mxl(src: Path, dest: Path) -> None:
    with zipfile.ZipFile(src) as z:
        names = z.namelist()
        root = None
        if "META-INF/container.xml" in names:
            c = ET.fromstring(z.read("META-INF/container.xml"))
            for el in c.iter():
                if el.tag.endswith("rootfile") and el.get("full-path"):
                    root = el.get("full-path")
                    break
        if root is None:
            root = next((n for n in names if n.endswith((".xml", ".musicxml")) and not n.startswith("META-INF")),
                        None)
        if root is None:
            raise ImportError_("No score found inside the .mxl file")
        dest.write_bytes(z.read(root))


def _music21_to_musicxml(src: Path, dest: Path) -> None:
    import music21

    try:
        s = music21.converter.parse(str(src))
    except Exception as e:  # noqa: BLE001 - music21 raises many types
        raise ImportError_(f"Could not read the file: {e}"[:300]) from e
    s.write("musicxml", fp=str(dest))


def _midi_to_musicxml(src: Path, dest: Path) -> None:
    if have_mscore():
        mscore_convert(src, dest)
        return
    import music21

    s = music21.converter.parse(str(src), quantizePost=True, quarterLengthDivisors=(4, 3))
    s.write("musicxml", fp=str(dest))


def prepare_image(src: Path, work: Path) -> Path:
    """Photos and screenshots: apply EXIF rotation, flatten transparency onto white, grayscale."""
    from PIL import Image, ImageOps

    try:
        im = Image.open(src)
        im = ImageOps.exif_transpose(im)
    except Exception as e:  # noqa: BLE001 - any decoder error means an unusable upload
        raise ImportError_("This image could not be read. Use PNG or JPEG.") from e
    if im.mode in ("RGBA", "LA", "P"):
        im = im.convert("RGBA")
        bg = Image.new("RGBA", im.size, (255, 255, 255, 255))
        bg.alpha_composite(im)
        im = bg
    im = im.convert("L")
    # Audiveris wants roughly 300 dpi; tiny phone screenshots are scaled up.
    if max(im.size) < 1600:
        f = 1600 / max(im.size)
        im = im.resize((round(im.width * f), round(im.height * f)), Image.LANCZOS)
    out = work / "page.png"
    im.save(out)
    return out


def _omr_to_musicxml(src: Path, dest: Path, work: Path) -> None:
    out = work / "omr"
    out.mkdir()
    _run([AUDIVERIS, "-batch", "-export", "-output", str(out), "--", str(src)],
         user_msg="Sheet music recognition failed. Clean, printed scores (300 dpi scans or PDFs) work best.")
    mxls = sorted(out.rglob("*.mxl"))
    if not mxls:
        raise ImportError_("No music was recognised in this file. Clean, printed scores work best.")
    if len(mxls) == 1:
        unpack_mxl(mxls[0], dest)
        return
    # One .mxl per movement/page set: join them in order.
    import music21

    parts = [music21.converter.parse(str(m)) for m in mxls]
    first = parts[0]
    for extra in parts[1:]:
        for i, p in enumerate(extra.parts):
            if i < len(first.parts):
                offset = first.parts[i].highestTime
                for m in p.getElementsByClass("Measure"):
                    first.parts[i].insert(offset + m.offset, m)
    first.write("musicxml", fp=str(dest))


def _audio_to_musicxml(src: Path, dest: Path, work: Path) -> None:
    wav = work / "audio.wav"
    _run(["ffmpeg", "-loglevel", "error", "-y", "-i", str(src), "-ac", "1", "-ar", "22050", str(wav)])
    midi = work / "transcribed.mid"
    from worker import transcribe

    transcribe.audio_to_midi(wav, midi)
    _midi_to_musicxml(midi, dest)


def to_musicxml(kind: str, src: Path, dest: Path, work: Path) -> None:
    if kind == "musicxml":
        if src.suffix.lower() == ".mxl":
            unpack_mxl(src, dest)
        else:
            shutil.copyfile(src, dest)
    elif kind == "midi":
        _midi_to_musicxml(src, dest)
    elif kind in ("abc", "humdrum", "mei"):
        _music21_to_musicxml(src, dest)
    elif kind == "musescore":
        mscore_convert(src, dest)
    elif kind == "pdf":
        _omr_to_musicxml(src, dest, work)
    elif kind == "image":
        _omr_to_musicxml(prepare_image(src, work), dest, work)
    elif kind == "audio":
        _audio_to_musicxml(src, dest, work)
    else:
        raise ImportError_(f"Unknown source kind {kind}")


def analyze_and_export(score_path: Path, midi_path: Path) -> tuple[dict, float, dict]:
    """Parse the canonical MusicXML once: difficulty features + MIDI + metadata."""
    import music21

    from worker import difficulty

    try:
        score = music21.converter.parse(str(score_path), format="musicxml")
    except Exception as e:  # noqa: BLE001
        raise ImportError_(f"The converted score is not valid MusicXML: {e}"[:300]) from e
    if not score.flatten().notes:
        raise ImportError_("The score contains no notes")
    features, auto = difficulty.analyze(score)
    score.write("midi", fp=str(midi_path))
    meta = {}
    if score.metadata is not None:
        meta = {"title": score.metadata.title or score.metadata.movementName or "",
                "composer": score.metadata.composer or ""}
    return features, auto, meta


def process(piece_id: str, job_kind: str, s: config.Settings) -> None:
    conn = db.connect(s.db_path)
    try:
        r = conn.execute("SELECT * FROM pieces WHERE id = ?", (piece_id,)).fetchone()
        if r is None:
            return
        conn.execute("UPDATE pieces SET status = 'processing', updated_at = ? WHERE id = ?", (db.now(), piece_id))
        out_dir = s.pieces_dir / piece_id
        out_dir.mkdir(parents=True, exist_ok=True)
        score = out_dir / "score.musicxml"
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            if job_kind == "import":
                srcs = list((s.uploads_dir / piece_id).glob("source.*"))
                if not srcs:
                    raise ImportError_("Uploaded file is missing")
                staged = work / "score.musicxml"
                to_musicxml(r["source_kind"], srcs[0], staged, work)
                shutil.copyfile(staged, score)
            features, auto, meta = analyze_and_export(score, out_dir / "score.mid")
        title = r["title"]
        composer = r["composer"]
        if job_kind == "import":
            # Prefer metadata from the score when the user gave none (title defaults to the file name).
            meta_title = (meta.get("title") or "").strip()
            if meta_title.lower().endswith((".xml", ".musicxml", ".mxl", ".mid", ".midi", ".pdf", ".png", ".jpg")) \
                    or meta_title.lower() in ("score", "untitled", "title", "page"):
                meta_title = ""
            if meta_title and r["source_name"] and r["title"] == Path(r["source_name"]).stem:
                title = meta_title[:200]
            if meta.get("composer") and not composer:
                composer = meta["composer"][:200]
        conn.execute(
            "UPDATE pieces SET status = 'ready', error = NULL, features = ?, difficulty_auto = ?, title = ?,"
            " composer = ?, updated_at = ? WHERE id = ?",
            (json.dumps(features), auto, title, composer, db.now(), piece_id))
    except ImportError_ as e:
        conn.execute("UPDATE pieces SET status = 'error', error = ?, updated_at = ? WHERE id = ?",
                     (str(e), db.now(), piece_id))
        raise
    finally:
        conn.close()


def main(argv: list[str]) -> int:
    piece_id, job_kind = argv[1], argv[2]
    try:
        process(piece_id, job_kind, config.load())
    except ImportError_ as e:
        print(f"import failed: {e}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
