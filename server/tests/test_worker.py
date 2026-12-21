from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import config
from app.main import create_app
from worker import run
from worker.transcribe import estimate_bpm

ADMIN = "adm"
ABC = b"""X:1
T:Little Tune
C:Someone
M:4/4
L:1/4
K:C
V:1 clef=treble
C D E F | G2 G2 | A A G2 |]
V:2 clef=bass
C,4 | G,,4 | C,4 |]
"""


@pytest.fixture()
def env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):  # type: ignore[no-untyped-def]
    monkeypatch.setenv("PIANO_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("PIANO_STARTER_DIR", str(tmp_path / "none"))
    monkeypatch.setenv("PIANO_ADMIN_TOKEN", ADMIN)
    monkeypatch.setenv("MSCORE_BIN", "definitely-not-installed")
    monkeypatch.chdir(Path(__file__).resolve().parents[1])
    s = config.load()
    c = TestClient(create_app(s))
    t = c.post("/api/tokens", headers={"X-Admin-Token": ADMIN}).json()["token"]
    return s, c, {"Authorization": f"Bearer {t}"}


def test_abc_import_end_to_end(env) -> None:  # type: ignore[no-untyped-def]
    s, c, h = env
    pid = c.post("/api/pieces", headers=h, files={"file": ("little.abc", ABC)}).json()["id"]
    assert run.run_once(s) is True
    p = c.get(f"/api/pieces/{pid}", headers=h).json()
    assert p["status"] == "ready", p
    assert p["title"] == "Little Tune" and p["composer"] == "Someone"
    assert 1 <= p["difficultyAuto"] <= 5
    assert p["features"]["handsUsed"] == 2
    xml = c.get(f"/api/pieces/{pid}/score.musicxml", headers=h)
    assert xml.status_code == 200 and b"<score-partwise" in xml.content
    assert c.get(f"/api/pieces/{pid}/score.mid", headers=h).content[:4] == b"MThd"
    assert run.run_once(s) is False  # queue empty


def test_midi_import_with_music21_fallback(env, tmp_path: Path) -> None:  # type: ignore[no-untyped-def]
    import music21

    s, c, h = env
    sc = music21.converter.parse(ABC.decode(), format="abc")
    midi = tmp_path / "x.mid"
    sc.write("midi", fp=str(midi))
    pid = c.post("/api/pieces", headers=h, files={"file": ("x.mid", midi.read_bytes())}).json()["id"]
    run.run_once(s)
    assert c.get(f"/api/pieces/{pid}", headers=h).json()["status"] == "ready"


def test_bad_file_reports_error(env) -> None:  # type: ignore[no-untyped-def]
    s, c, h = env
    pid = c.post("/api/pieces", headers=h, files={"file": ("broken.musicxml", b"this is not xml")}).json()["id"]
    run.run_once(s)
    p = c.get(f"/api/pieces/{pid}", headers=h).json()
    assert p["status"] == "error" and p["error"]
    assert c.post(f"/api/pieces/{pid}/retry", headers=h).json()["status"] == "queued"


def test_editor_save_triggers_reanalysis(env) -> None:  # type: ignore[no-untyped-def]
    s, c, h = env
    pid = c.post("/api/pieces", headers=h, files={"file": ("little.abc", ABC)}).json()["id"]
    run.run_once(s)
    xml = c.get(f"/api/pieces/{pid}/score.musicxml", headers=h).content
    edited = xml.replace(b"<step>C</step>", b"<step>D</step>", 1)
    r = c.put(f"/api/pieces/{pid}/score.musicxml", headers=h, content=edited)
    assert r.json()["status"] == "processing" and r.json()["version"] == 2
    run.run_once(s)
    assert c.get(f"/api/pieces/{pid}", headers=h).json()["status"] == "ready"


def test_bpm_estimate() -> None:
    beat = 60 / 90
    onsets = [i * beat for i in range(32)] + [i * beat + beat / 2 for i in range(0, 32, 4)]
    assert abs(estimate_bpm(onsets) - 90) <= 3


def test_prepare_image_flattens_transparency(tmp_path: Path) -> None:
    from PIL import Image

    from worker.convert import prepare_image

    im = Image.new("RGBA", (800, 600), (0, 0, 0, 0))  # fully transparent, like a MuseScore PNG export
    for x in range(100, 700):
        im.putpixel((x, 300), (0, 0, 0, 255))  # one black "staff line"
    src = tmp_path / "in.png"
    im.save(src)
    out = Image.open(prepare_image(src, tmp_path))
    assert out.mode == "L"
    assert max(out.size) == 1600
    assert out.getpixel((10, 10)) == 255  # background became white, not black
    assert out.getpixel((800, 600)) < 128  # the line survived
