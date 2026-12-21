"""HTTP API + static file server for the piano companion."""

from __future__ import annotations

import csv
import io
import json
import shutil
import sqlite3
import uuid
import zipfile
from pathlib import Path
from typing import Any

from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import config, db, tokens
from .ratelimit import RateLimiter

# Extension -> source kind. The worker decides the conversion pipeline from the kind.
IMPORT_KINDS: dict[str, str] = {
    ".musicxml": "musicxml", ".xml": "musicxml", ".mxl": "musicxml",
    ".mid": "midi", ".midi": "midi",
    ".abc": "abc",
    ".mscz": "musescore", ".mscx": "musescore",
    ".krn": "humdrum", ".mei": "mei",
    ".pdf": "pdf", ".png": "image", ".jpg": "image", ".jpeg": "image",
    ".mp3": "audio", ".wav": "audio", ".m4a": "audio", ".flac": "audio", ".ogg": "audio",
}


class PiecePatch(BaseModel):
    title: str | None = Field(default=None, max_length=200)
    composer: str | None = Field(default=None, max_length=200)


class SessionIn(BaseModel):
    id: str = Field(min_length=8, max_length=64)
    pieceId: str | None = Field(default=None, max_length=64)
    kind: str = Field(default="practice", max_length=16)
    mode: str | None = Field(default=None, max_length=16)
    startedAt: float
    durationS: float = Field(ge=0, le=24 * 3600)
    data: dict[str, Any] = Field(default_factory=dict)


class RatingIn(BaseModel):
    pieceId: str = Field(max_length=64)
    manual: float | None = Field(default=None, ge=1, le=5)
    ratedAt: float = 0
    predicted: float | None = Field(default=None, ge=0, le=6)
    predictedAt: float = 0
    modelVersion: str | None = Field(default=None, max_length=64)


class Stamped(BaseModel):
    value: Any
    updatedAt: float


class PieceStateIn(BaseModel):
    pieceId: str = Field(max_length=64)
    value: Any
    updatedAt: float


class SyncIn(BaseModel):
    sessions: list[SessionIn] = Field(default_factory=list, max_length=2000)
    ratings: list[RatingIn] = Field(default_factory=list, max_length=2000)
    settings: Stamped | None = None
    model: Stamped | None = None
    calibration: Stamped | None = None
    pieceState: list[PieceStateIn] = Field(default_factory=list, max_length=2000)


def create_app(settings: config.Settings | None = None) -> FastAPI:
    s = settings or config.load()
    db.init(s.db_path)
    conn = db.LocalConn(s.db_path)
    sync_starter_library(conn, s)

    app = FastAPI(title="Piano Companion", docs_url=None, redoc_url=None, openapi_url=None)
    app.state.settings = s
    app.state.conn = conn

    create_limit = RateLimiter(10, 3600)
    auth_fail_limit = RateLimiter(30, 60)

    def client_ip(request: Request) -> str:
        return request.headers.get("x-real-ip") or (request.client.host if request.client else "?")

    # ---------- auth ----------

    def _token_row(authorization: str | None, request: Request) -> sqlite3.Row | None:
        if not authorization:
            return None
        if not authorization.lower().startswith("bearer "):
            raise HTTPException(401, "Malformed Authorization header")
        ip = client_ip(request)
        h = tokens.hash_token(authorization[7:])
        row = conn.execute("SELECT * FROM tokens WHERE hash = ?", (h,)).fetchone() if h else None
        if row is None:
            if not auth_fail_limit.allow(ip):
                raise HTTPException(429, "Too many attempts")
            raise HTTPException(401, "Unknown access token")
        if db.now() - row["last_used_at"] > 3600:
            conn.execute("UPDATE tokens SET last_used_at = ? WHERE hash = ?", (db.now(), h))
        return row

    def optional_token(request: Request, authorization: str | None = Header(default=None)) -> sqlite3.Row | None:
        return _token_row(authorization, request)

    def require_token(request: Request, authorization: str | None = Header(default=None)) -> sqlite3.Row:
        row = _token_row(authorization, request)
        if row is None:
            raise HTTPException(401, "Access token required")
        return row

    # ---------- meta ----------

    @app.get("/api/health")
    def health() -> dict[str, Any]:
        return {"ok": True}

    @app.get("/api/config")
    def public_config() -> dict[str, Any]:
        return {
            "tokenCreation": s.token_creation,
            "maxUploadMb": s.max_upload_mb,
            "importKinds": sorted(IMPORT_KINDS),
        }

    # ---------- tokens ----------

    @app.post("/api/tokens")
    def create_token(request: Request, x_admin_token: str | None = Header(default=None)) -> dict[str, str]:
        if not create_limit.allow(client_ip(request)):
            raise HTTPException(429, "Too many tokens created from this address; try again later")
        if s.token_creation == "admin":
            if not s.admin_token or not x_admin_token or not tokens.safe_equal(x_admin_token.strip(), s.admin_token):
                raise HTTPException(403, "Creating access tokens needs the admin token on this server")
        token = tokens.generate()
        t = db.now()
        conn.execute("INSERT INTO tokens (hash, created_at, last_used_at) VALUES (?, ?, ?)",
                     (tokens.hash_token(token), t, t))
        return {"token": token}

    @app.get("/api/me")
    def me(tok: sqlite3.Row = Depends(require_token)) -> dict[str, Any]:
        return {
            "createdAt": tok["created_at"],
            "quota": _quota(tok["hash"]),
        }

    @app.post("/api/tokens/rotate")
    def rotate(tok: sqlite3.Row = Depends(require_token)) -> dict[str, str]:
        new = tokens.generate()
        new_hash = tokens.hash_token(new)
        old = tok["hash"]
        with db.tx(conn):
            conn.execute("PRAGMA defer_foreign_keys = ON")
            conn.execute(
                "INSERT INTO tokens (hash, created_at, last_used_at, settings, settings_at, model, model_at,"
                " calibration, calibration_at) SELECT ?, created_at, ?, settings, settings_at, model, model_at,"
                " calibration, calibration_at FROM tokens WHERE hash = ?", (new_hash, db.now(), old))
            for table, col in (("pieces", "owner_hash"), ("ratings", "token_hash"), ("sessions", "token_hash"),
                               ("piece_state", "token_hash"), ("imports_log", "token_hash")):
                conn.execute(f"UPDATE {table} SET {col} = ? WHERE {col} = ?", (new_hash, old))
            conn.execute("DELETE FROM tokens WHERE hash = ?", (old,))
        return {"token": new}

    @app.delete("/api/tokens/me")
    def delete_token(tok: sqlite3.Row = Depends(require_token)) -> dict[str, bool]:
        ids = [r["id"] for r in conn.execute("SELECT id FROM pieces WHERE owner_hash = ?", (tok["hash"],))]
        with db.tx(conn):
            conn.execute("DELETE FROM tokens WHERE hash = ?", (tok["hash"],))
            conn.execute("DELETE FROM imports_log WHERE token_hash = ?", (tok["hash"],))
        for pid in ids:
            _remove_piece_files(pid)
        return {"deleted": True}

    # ---------- pieces ----------

    def _piece_json(r: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": r["id"],
            "title": r["title"],
            "composer": r["composer"],
            "starter": r["owner_hash"] is None,
            "status": r["status"],
            "error": r["error"],
            "sourceKind": r["source_kind"],
            "sourceName": r["source_name"],
            "difficultyAuto": r["difficulty_auto"],
            "difficultyRef": r["difficulty_ref"],
            "features": json.loads(r["features"]) if r["features"] else None,
            "createdAt": r["created_at"],
            "updatedAt": r["updated_at"],
            "version": r["version"],
        }

    def _get_piece(pid: str, tok: sqlite3.Row | None, *, writable: bool = False) -> sqlite3.Row:
        r = conn.execute("SELECT * FROM pieces WHERE id = ?", (pid,)).fetchone()
        if r is None:
            raise HTTPException(404, "No such piece")
        if r["owner_hash"] is None:
            if writable:
                raise HTTPException(403, "Starter pieces are read-only")
            return r
        if tok is None or r["owner_hash"] != tok["hash"]:
            raise HTTPException(404, "No such piece")
        return r

    @app.get("/api/pieces")
    def list_pieces(tok: sqlite3.Row | None = Depends(optional_token)) -> list[dict[str, Any]]:
        if tok is None:
            rows = conn.execute("SELECT * FROM pieces WHERE owner_hash IS NULL ORDER BY title")
        else:
            rows = conn.execute("SELECT * FROM pieces WHERE owner_hash IS NULL OR owner_hash = ? ORDER BY title",
                                (tok["hash"],))
        return [_piece_json(r) for r in rows]

    @app.get("/api/pieces/{pid}")
    def get_piece(pid: str, tok: sqlite3.Row | None = Depends(optional_token)) -> dict[str, Any]:
        return _piece_json(_get_piece(pid, tok))

    def _piece_file(r: sqlite3.Row, name: str) -> Path:
        base = s.starter_dir / "pieces" / r["id"] if r["owner_hash"] is None else s.pieces_dir / r["id"]
        return base / name

    @app.get("/api/pieces/{pid}/score.musicxml")
    def get_musicxml(pid: str, tok: sqlite3.Row | None = Depends(optional_token)) -> Response:
        r = _get_piece(pid, tok)
        f = _piece_file(r, "score.musicxml")
        if r["status"] not in ("ready", "processing") or not f.exists():
            raise HTTPException(409, "Piece is not ready yet")
        return FileResponse(f, media_type="application/vnd.recordare.musicxml+xml",
                            headers={"Cache-Control": "no-cache", "ETag": f'"{r["version"]}"'})

    @app.get("/api/pieces/{pid}/score.mid")
    def get_midi(pid: str, tok: sqlite3.Row | None = Depends(optional_token)) -> Response:
        r = _get_piece(pid, tok)
        f = _piece_file(r, "score.mid")
        if not f.exists():
            raise HTTPException(404, "No MIDI for this piece yet")
        safe = "".join(c for c in r["title"] if c.isalnum() or c in " -_").strip() or "piece"
        return FileResponse(f, media_type="audio/midi", filename=f"{safe}.mid")

    def _quota(token_hash: str) -> dict[str, int]:
        pieces = conn.execute("SELECT COUNT(*) FROM pieces WHERE owner_hash = ?", (token_hash,)).fetchone()[0]
        imports = conn.execute("SELECT COUNT(*) FROM imports_log WHERE token_hash = ? AND at > ?",
                               (token_hash, db.now() - 86400)).fetchone()[0]
        return {"pieces": pieces, "maxPieces": s.max_pieces,
                "importsToday": imports, "maxImportsPerDay": s.max_imports_per_day,
                "maxUploadMb": s.max_upload_mb}

    @app.post("/api/pieces")
    async def upload_piece(
        file: UploadFile = File(...),
        title: str = Form(default=""),
        composer: str = Form(default=""),
        tok: sqlite3.Row = Depends(require_token),
    ) -> JSONResponse:
        name = Path(file.filename or "upload").name
        ext = Path(name).suffix.lower()
        kind = IMPORT_KINDS.get(ext)
        if kind is None:
            raise HTTPException(415, f"Unsupported file type '{ext}'")
        q = _quota(tok["hash"])
        if q["pieces"] >= q["maxPieces"]:
            raise HTTPException(403, "Piece limit reached for this access token")
        if q["importsToday"] >= q["maxImportsPerDay"]:
            raise HTTPException(429, "Daily import limit reached for this access token")

        pid = uuid.uuid4().hex
        updir = s.uploads_dir / pid
        updir.mkdir(parents=True)
        dest = updir / f"source{ext}"
        limit = s.max_upload_mb * 1024 * 1024
        size = 0
        with dest.open("wb") as out:
            while chunk := await file.read(1024 * 1024):
                size += len(chunk)
                if size > limit:
                    out.close()
                    shutil.rmtree(updir, ignore_errors=True)
                    raise HTTPException(413, f"File is larger than {s.max_upload_mb} MB")
                out.write(chunk)
        if size == 0:
            shutil.rmtree(updir, ignore_errors=True)
            raise HTTPException(400, "Empty file")

        t = db.now()
        with db.tx(conn):
            conn.execute(
                "INSERT INTO pieces (id, owner_hash, title, composer, source_name, source_kind, status,"
                " created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?)",
                (pid, tok["hash"], title.strip()[:200] or Path(name).stem[:200], composer.strip()[:200],
                 name[:255], kind, t, t))
            conn.execute("INSERT INTO jobs (piece_id, kind, status, created_at) VALUES (?, 'import', 'queued', ?)",
                         (pid, t))
            conn.execute("INSERT INTO imports_log (token_hash, at) VALUES (?, ?)", (tok["hash"], t))
        r = conn.execute("SELECT * FROM pieces WHERE id = ?", (pid,)).fetchone()
        return JSONResponse(_piece_json(r), status_code=202)


    @app.patch("/api/pieces/{pid}")
    def patch_piece(pid: str, body: PiecePatch, tok: sqlite3.Row = Depends(require_token)) -> dict[str, Any]:
        r = _get_piece(pid, tok, writable=True)
        title = (body.title.strip() or r["title"]) if body.title is not None else r["title"]
        composer = body.composer.strip() if body.composer is not None else r["composer"]
        conn.execute("UPDATE pieces SET title = ?, composer = ?, updated_at = ? WHERE id = ?",
                     (title, composer, db.now(), pid))
        return _piece_json(conn.execute("SELECT * FROM pieces WHERE id = ?", (pid,)).fetchone())

    @app.put("/api/pieces/{pid}/score.musicxml")
    async def save_musicxml(pid: str, request: Request, tok: sqlite3.Row = Depends(require_token)) -> dict[str, Any]:
        """Save an edited score. MIDI and difficulty are recomputed by the worker afterwards."""
        r = _get_piece(pid, tok, writable=True)
        body = await request.body()
        if len(body) > s.max_upload_mb * 1024 * 1024:
            raise HTTPException(413, "Score too large")
        if b"<score-partwise" not in body[:4096] and b"<score-partwise" not in body:
            raise HTTPException(400, "Not a partwise MusicXML document")
        d = s.pieces_dir / pid
        d.mkdir(parents=True, exist_ok=True)
        tmp = d / "score.musicxml.tmp"
        tmp.write_bytes(body)
        tmp.replace(d / "score.musicxml")
        t = db.now()
        with db.tx(conn):
            conn.execute("UPDATE pieces SET status = 'processing', version = version + 1, updated_at = ?"
                         " WHERE id = ?", (t, pid))
            conn.execute("INSERT INTO jobs (piece_id, kind, status, created_at) VALUES (?, 'reanalyze', 'queued', ?)",
                         (pid, t))
        return _piece_json(conn.execute("SELECT * FROM pieces WHERE id = ?", (r["id"],)).fetchone())

    @app.delete("/api/pieces/{pid}")
    def delete_piece(pid: str, tok: sqlite3.Row = Depends(require_token)) -> dict[str, bool]:
        _get_piece(pid, tok, writable=True)
        with db.tx(conn):
            conn.execute("DELETE FROM pieces WHERE id = ?", (pid,))
            conn.execute("DELETE FROM ratings WHERE piece_id = ? AND token_hash = ?", (pid, tok["hash"]))
            conn.execute("DELETE FROM piece_state WHERE piece_id = ? AND token_hash = ?", (pid, tok["hash"]))
        _remove_piece_files(pid)
        return {"deleted": True}

    @app.post("/api/pieces/{pid}/retry")
    def retry_import(pid: str, tok: sqlite3.Row = Depends(require_token)) -> dict[str, Any]:
        r = _get_piece(pid, tok, writable=True)
        if r["status"] != "error":
            raise HTTPException(409, "Only failed imports can be retried")
        t = db.now()
        with db.tx(conn):
            conn.execute("UPDATE pieces SET status = 'queued', error = NULL, updated_at = ? WHERE id = ?", (t, pid))
            conn.execute("INSERT INTO jobs (piece_id, kind, status, created_at) VALUES (?, 'import', 'queued', ?)",
                         (pid, t))
        return _piece_json(conn.execute("SELECT * FROM pieces WHERE id = ?", (pid,)).fetchone())

    def _remove_piece_files(pid: str) -> None:
        shutil.rmtree(s.pieces_dir / pid, ignore_errors=True)
        shutil.rmtree(s.uploads_dir / pid, ignore_errors=True)

    # ---------- sync (stats, ratings, settings, model, per-piece state) ----------






    def _blob(v: Any, limit: int = 256 * 1024) -> str:
        out = json.dumps(v, separators=(",", ":"))
        if len(out) > limit:
            raise HTTPException(413, "Sync payload item too large")
        return out

    @app.post("/api/sync")
    def sync(body: SyncIn, tok: sqlite3.Row = Depends(require_token)) -> dict[str, Any]:
        h = tok["hash"]
        with db.tx(conn):
            for x in body.sessions:
                conn.execute(
                    "INSERT OR IGNORE INTO sessions (id, token_hash, piece_id, kind, mode, started_at, duration_s, data)"
                    " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    (x.id, h, x.pieceId, x.kind, x.mode, x.startedAt, x.durationS, _blob(x.data, 64 * 1024)))
            for x in body.ratings:
                conn.execute("INSERT OR IGNORE INTO ratings (token_hash, piece_id) VALUES (?, ?)", (h, x.pieceId))
                conn.execute(
                    "UPDATE ratings SET difficulty_manual = ?, rated_at = ? WHERE token_hash = ? AND piece_id = ?"
                    " AND rated_at <= ?", (x.manual, x.ratedAt, h, x.pieceId, x.ratedAt))
                if x.predictedAt:
                    conn.execute(
                        "UPDATE ratings SET difficulty_predicted = ?, predicted_at = ?, model_version = ?"
                        " WHERE token_hash = ? AND piece_id = ? AND predicted_at <= ?",
                        (x.predicted, x.predictedAt, x.modelVersion, h, x.pieceId, x.predictedAt))
            for col in ("settings", "model", "calibration"):
                v = getattr(body, col)
                if v is not None:
                    conn.execute(f"UPDATE tokens SET {col} = ?, {col}_at = ? WHERE hash = ? AND {col}_at <= ?",
                                 (_blob(v.value), v.updatedAt, h, v.updatedAt))
            for x in body.pieceState:
                conn.execute(
                    "INSERT INTO piece_state (token_hash, piece_id, value, updated_at) VALUES (?, ?, ?, ?)"
                    " ON CONFLICT(token_hash, piece_id) DO UPDATE SET value = excluded.value,"
                    " updated_at = excluded.updated_at WHERE excluded.updated_at >= piece_state.updated_at",
                    (h, x.pieceId, _blob(x.value), x.updatedAt))
        return _state(h)

    @app.get("/api/sync")
    def get_state(tok: sqlite3.Row = Depends(require_token)) -> dict[str, Any]:
        return _state(tok["hash"])

    def _state(h: str) -> dict[str, Any]:
        t = conn.execute("SELECT * FROM tokens WHERE hash = ?", (h,)).fetchone()

        def stamped(col: str) -> dict[str, Any] | None:
            return {"value": json.loads(t[col]), "updatedAt": t[f"{col}_at"]} if t[col] else None

        return {
            "sessions": [
                {"id": r["id"], "pieceId": r["piece_id"], "kind": r["kind"], "mode": r["mode"],
                 "startedAt": r["started_at"], "durationS": r["duration_s"], "data": json.loads(r["data"])}
                for r in conn.execute("SELECT * FROM sessions WHERE token_hash = ? ORDER BY started_at", (h,))
            ],
            "ratings": [
                {"pieceId": r["piece_id"], "manual": r["difficulty_manual"], "ratedAt": r["rated_at"],
                 "predicted": r["difficulty_predicted"], "predictedAt": r["predicted_at"],
                 "modelVersion": r["model_version"]}
                for r in conn.execute("SELECT * FROM ratings WHERE token_hash = ?", (h,))
            ],
            "settings": stamped("settings"),
            "model": stamped("model"),
            "calibration": stamped("calibration"),
            "pieceState": [
                {"pieceId": r["piece_id"], "value": json.loads(r["value"]), "updatedAt": r["updated_at"]}
                for r in conn.execute("SELECT * FROM piece_state WHERE token_hash = ?", (h,))
            ],
        }

    # ---------- export ----------

    @app.get("/api/export")
    def export(tok: sqlite3.Row = Depends(require_token)) -> StreamingResponse:
        h = tok["hash"]
        state = _state(h)
        pieces = [_piece_json(r) for r in conn.execute(
            "SELECT * FROM pieces WHERE owner_hash IS NULL OR owner_hash = ?", (h,))]
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
            z.writestr("data.json", json.dumps({"pieces": pieces, **state}, indent=2))
            z.writestr("difficulty.csv", _difficulty_csv(pieces, state["ratings"]))
            for p in pieces:
                if p["starter"]:
                    continue
                for fname in ("score.musicxml", "score.mid"):
                    f = s.pieces_dir / p["id"] / fname
                    if f.exists():
                        z.write(f, f"pieces/{p['id']}/{fname}")
                src = s.uploads_dir / p["id"]
                if src.exists():
                    for f in src.iterdir():
                        z.write(f, f"pieces/{p['id']}/{f.name}")
        buf.seek(0)
        return StreamingResponse(buf, media_type="application/zip",
                                 headers={"Content-Disposition": 'attachment; filename="piano-export.zip"'})

    @app.get("/api/export/difficulty.csv")
    def export_csv(tok: sqlite3.Row = Depends(require_token)) -> Response:
        h = tok["hash"]
        pieces = [_piece_json(r) for r in conn.execute(
            "SELECT * FROM pieces WHERE owner_hash IS NULL OR owner_hash = ?", (h,))]
        return Response(_difficulty_csv(pieces, _state(h)["ratings"]), media_type="text/csv",
                        headers={"Content-Disposition": 'attachment; filename="difficulty.csv"'})

    # ---------- static frontend ----------

    if s.static_dir and s.static_dir.exists():
        index = s.static_dir / "index.html"

        @app.middleware("http")
        async def cache_headers(request: Request, call_next):  # type: ignore[no-untyped-def]
            resp = await call_next(request)
            p = request.url.path
            if p.startswith("/assets/"):
                resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
            elif not p.startswith("/api/"):
                resp.headers["Cache-Control"] = "no-cache"
            if not p.startswith("/api/"):
                resp.headers.update(SECURITY_HEADERS)
            return resp

        app.mount("/", _SpaStatic(directory=s.static_dir, html=True, index=index), name="static")

    return app


# Everything is served from this origin; nothing external is loaded or contacted.
SECURITY_HEADERS = {
    "Content-Security-Policy": (
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; "
        "font-src 'self' data:; connect-src 'self'; media-src 'self' blob:; worker-src 'self'; "
        "manifest-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
    ),
    "Permissions-Policy": "microphone=(self), midi=(self), camera=(), geolocation=(), payment=()",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Opener-Policy": "same-origin",
}


class _SpaStatic(StaticFiles):
    """Static files with a fallback to index.html for client-side routes."""

    def __init__(self, *args: Any, index: Path, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._index = index

    async def get_response(self, path: str, scope):  # type: ignore[no-untyped-def]
        try:
            return await super().get_response(path, scope)
        except Exception as exc:  # starlette raises HTTPException(404)
            if getattr(exc, "status_code", None) == 404 and not path.startswith("api"):
                return FileResponse(self._index, headers={"Cache-Control": "no-cache"})
            raise


def _difficulty_csv(pieces: list[dict[str, Any]], ratings: list[dict[str, Any]]) -> str:
    by_id = {r["pieceId"]: r for r in ratings}
    feature_keys = sorted({k for p in pieces if p["features"] for k in p["features"]})
    out = io.StringIO()
    w = csv.writer(out)
    w.writerow(["piece_id", "title", "composer", "starter", "difficulty_auto", "difficulty_manual", "rated_at",
                "difficulty_predicted", "model_version", *feature_keys])
    for p in pieces:
        r = by_id.get(p["id"], {})
        f = p["features"] or {}
        w.writerow([p["id"], p["title"], p["composer"], int(p["starter"]), p["difficultyAuto"],
                    r.get("manual"), r.get("ratedAt"), r.get("predicted"), r.get("modelVersion"),
                    *[f.get(k) for k in feature_keys]])
    return out.getvalue()


def sync_starter_library(conn: "sqlite3.Connection | db.LocalConn", s: config.Settings) -> None:
    """Load starter/dist/index.json into the pieces table (owner NULL). Idempotent."""
    index = s.starter_dir / "index.json"
    if not index.exists():
        return
    entries = json.loads(index.read_text())
    t = db.now()
    ids = []
    with db.tx(conn):
        for e in entries:
            ids.append(e["id"])
            conn.execute(
                "INSERT INTO pieces (id, owner_hash, title, composer, source_name, source_kind, status,"
                " difficulty_auto, features, difficulty_ref, created_at, updated_at, version)"
                " VALUES (?, NULL, ?, ?, NULL, 'starter', 'ready', ?, ?, ?, ?, ?, ?)"
                " ON CONFLICT(id) DO UPDATE SET title = excluded.title, composer = excluded.composer,"
                " difficulty_auto = excluded.difficulty_auto, features = excluded.features,"
                " difficulty_ref = excluded.difficulty_ref, version = excluded.version,"
                " updated_at = CASE WHEN pieces.version != excluded.version THEN excluded.updated_at"
                " ELSE pieces.updated_at END",
                (e["id"], e["title"], e.get("composer", ""), e.get("difficultyAuto"),
                 json.dumps(e.get("features")), e.get("difficultyRef"), t, t, e.get("version", 1)))
        placeholders = ",".join("?" * len(ids)) or "''"
        conn.execute(f"DELETE FROM pieces WHERE owner_hash IS NULL AND id NOT IN ({placeholders})", ids)


def expire_tokens(conn: "sqlite3.Connection | db.LocalConn", s: config.Settings) -> int:
    if s.token_expiry_days <= 0:
        return 0
    cutoff = db.now() - s.token_expiry_days * 86400
    old = [r["hash"] for r in conn.execute("SELECT hash FROM tokens WHERE last_used_at < ?", (cutoff,))]
    for h in old:
        ids = [r["id"] for r in conn.execute("SELECT id FROM pieces WHERE owner_hash = ?", (h,))]
        conn.execute("DELETE FROM tokens WHERE hash = ?", (h,))
        for pid in ids:
            shutil.rmtree(s.pieces_dir / pid, ignore_errors=True)
            shutil.rmtree(s.uploads_dir / pid, ignore_errors=True)
    return len(old)
