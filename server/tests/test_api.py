from __future__ import annotations

import io
import json
import zipfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import config, tokens
from app.main import create_app

ADMIN = "test-admin-secret"


def make_starter(dirpath: Path) -> None:
    (dirpath / "pieces" / "twinkle").mkdir(parents=True)
    (dirpath / "pieces" / "twinkle" / "score.musicxml").write_text("<score-partwise/>")
    (dirpath / "index.json").write_text(json.dumps([
        {"id": "twinkle", "title": "Twinkle", "composer": "Trad.", "difficultyAuto": 1.2,
         "difficultyRef": 1, "features": {"notesPerSecond": 1.5}, "version": 1}
    ]))


@pytest.fixture()
def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> TestClient:
    starter = tmp_path / "starter"
    make_starter(starter)
    monkeypatch.setenv("PIANO_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("PIANO_STARTER_DIR", str(starter))
    monkeypatch.setenv("PIANO_ADMIN_TOKEN", ADMIN)
    monkeypatch.setenv("PIANO_TOKEN_CREATION", "admin")
    monkeypatch.setenv("PIANO_MAX_IMPORTS_PER_DAY", "3")
    return TestClient(create_app(config.load()))


def new_token(client: TestClient) -> str:
    r = client.post("/api/tokens", headers={"X-Admin-Token": ADMIN})
    assert r.status_code == 200, r.text
    return r.json()["token"]


def auth(t: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {t}"}


def test_token_format_and_hashing() -> None:
    t = tokens.generate()
    assert t.startswith("pnt_")
    assert len(tokens.normalize(t) or "") == 52
    # tolerant of case, dashes and whitespace, but stable
    assert tokens.hash_token(t) == tokens.hash_token(" " + t.upper().replace("-", " ") + " ")
    assert tokens.hash_token("pnt_short") is None
    assert tokens.generate() != tokens.generate()


def test_token_creation_requires_admin(client: TestClient) -> None:
    assert client.post("/api/tokens").status_code == 403
    assert client.post("/api/tokens", headers={"X-Admin-Token": "wrong"}).status_code == 403
    t = new_token(client)
    assert client.get("/api/me", headers=auth(t)).status_code == 200
    assert client.get("/api/me", headers=auth(tokens.generate())).status_code == 401
    assert client.get("/api/me").status_code == 401


def test_raw_token_is_never_stored(client: TestClient, tmp_path: Path) -> None:
    t = new_token(client)
    raw = (tmp_path / "data" / "piano.sqlite3").read_bytes()
    assert tokens.normalize(t).encode() not in raw  # type: ignore[union-attr]
    assert t.encode() not in raw


def test_anonymous_sees_only_starter(client: TestClient) -> None:
    r = client.get("/api/pieces")
    assert [p["id"] for p in r.json()] == ["twinkle"]
    assert r.json()[0]["starter"] is True
    assert client.get("/api/pieces/twinkle/score.musicxml").status_code == 200


def test_upload_is_private_and_queued(client: TestClient) -> None:
    a, b = new_token(client), new_token(client)
    r = client.post("/api/pieces", headers=auth(a),
                    files={"file": ("song.abc", b"X:1\nK:C\nCDEF|\n", "text/plain")}, data={"title": "Song"})
    assert r.status_code == 202, r.text
    pid = r.json()["id"]
    assert r.json()["status"] == "queued" and r.json()["sourceKind"] == "abc"
    assert pid in [p["id"] for p in client.get("/api/pieces", headers=auth(a)).json()]
    assert pid not in [p["id"] for p in client.get("/api/pieces", headers=auth(b)).json()]
    assert pid not in [p["id"] for p in client.get("/api/pieces").json()]
    assert client.get(f"/api/pieces/{pid}", headers=auth(b)).status_code == 404
    job = client.app.state.conn.execute("SELECT * FROM jobs WHERE piece_id = ?", (pid,)).fetchone()
    assert job["status"] == "queued"


def test_upload_rejects_bad_type_and_enforces_daily_quota(client: TestClient) -> None:
    t = new_token(client)
    assert client.post("/api/pieces", headers=auth(t), files={"file": ("x.exe", b"MZ")}).status_code == 415
    for _ in range(3):
        assert client.post("/api/pieces", headers=auth(t), files={"file": ("a.mid", b"MThd")}).status_code == 202
    assert client.post("/api/pieces", headers=auth(t), files={"file": ("a.mid", b"MThd")}).status_code == 429


def test_starter_is_read_only(client: TestClient) -> None:
    t = new_token(client)
    assert client.delete("/api/pieces/twinkle", headers=auth(t)).status_code == 403
    assert client.put("/api/pieces/twinkle/score.musicxml", headers=auth(t),
                      content=b"<score-partwise/>").status_code == 403


def test_sync_merges_idempotently_and_last_write_wins(client: TestClient) -> None:
    t = new_token(client)
    session = {"id": "s-00000001", "pieceId": "twinkle", "mode": "wait", "startedAt": 100.0, "durationS": 60,
               "data": {"accuracy": 0.9}}
    body = {
        "sessions": [session],
        "ratings": [{"pieceId": "twinkle", "manual": 2, "ratedAt": 10}],
        "settings": {"value": {"tempo": 80}, "updatedAt": 10},
        "pieceState": [{"pieceId": "twinkle", "value": {"loop": [1, 4]}, "updatedAt": 10}],
    }
    r = client.post("/api/sync", headers=auth(t), json=body)
    assert r.status_code == 200, r.text
    # replaying is harmless; older writes lose
    older = {
        "sessions": [session],
        "ratings": [{"pieceId": "twinkle", "manual": 5, "ratedAt": 5}],
        "settings": {"value": {"tempo": 40}, "updatedAt": 5},
        "pieceState": [{"pieceId": "twinkle", "value": {"loop": [9, 9]}, "updatedAt": 5}],
    }
    st = client.post("/api/sync", headers=auth(t), json=older).json()
    assert len(st["sessions"]) == 1
    assert st["ratings"][0]["manual"] == 2
    assert st["settings"]["value"] == {"tempo": 80}
    assert st["pieceState"][0]["value"] == {"loop": [1, 4]}
    # predictions are stored independently of the manual rating
    st = client.post("/api/sync", headers=auth(t), json={"ratings": [
        {"pieceId": "twinkle", "manual": None, "ratedAt": 0, "predicted": 2.7, "predictedAt": 20,
         "modelVersion": "ridge-1"}]}).json()
    assert st["ratings"][0]["manual"] == 2 and st["ratings"][0]["predicted"] == 2.7


def test_rotate_moves_everything_and_invalidates_old(client: TestClient) -> None:
    t = new_token(client)
    pid = client.post("/api/pieces", headers=auth(t), files={"file": ("a.abc", b"X:1")}).json()["id"]
    client.post("/api/sync", headers=auth(t), json={"ratings": [{"pieceId": pid, "manual": 3, "ratedAt": 1}]})
    new = client.post("/api/tokens/rotate", headers=auth(t)).json()["token"]
    assert client.get("/api/me", headers=auth(t)).status_code == 401
    assert pid in [p["id"] for p in client.get("/api/pieces", headers=auth(new)).json()]
    assert client.get("/api/sync", headers=auth(new)).json()["ratings"][0]["manual"] == 3


def test_delete_token_removes_data(client: TestClient, tmp_path: Path) -> None:
    t = new_token(client)
    pid = client.post("/api/pieces", headers=auth(t), files={"file": ("a.abc", b"X:1")}).json()["id"]
    assert (tmp_path / "data" / "uploads" / pid).exists()
    assert client.delete("/api/tokens/me", headers=auth(t)).status_code == 200
    assert not (tmp_path / "data" / "uploads" / pid).exists()
    assert client.app.state.conn.execute("SELECT COUNT(*) FROM pieces WHERE id = ?", (pid,)).fetchone()[0] == 0


def test_export_zip(client: TestClient) -> None:
    t = new_token(client)
    client.post("/api/sync", headers=auth(t), json={"ratings": [{"pieceId": "twinkle", "manual": 1, "ratedAt": 1}]})
    r = client.get("/api/export", headers=auth(t))
    z = zipfile.ZipFile(io.BytesIO(r.content))
    assert {"data.json", "difficulty.csv"} <= set(z.namelist())
    csv_text = z.read("difficulty.csv").decode()
    assert "notesPerSecond" in csv_text.splitlines()[0] and "twinkle" in csv_text


def test_open_token_creation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PIANO_DATA_DIR", str(tmp_path / "d"))
    monkeypatch.setenv("PIANO_STARTER_DIR", str(tmp_path / "none"))
    monkeypatch.setenv("PIANO_TOKEN_CREATION", "open")
    c = TestClient(create_app(config.load()))
    assert c.post("/api/tokens").status_code == 200
