"""SQLite storage. One file, WAL mode, shared by the API and the import worker."""

from __future__ import annotations

import sqlite3
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

SCHEMA = """
CREATE TABLE IF NOT EXISTS tokens (
    hash            TEXT PRIMARY KEY,
    created_at      REAL NOT NULL,
    last_used_at    REAL NOT NULL,
    settings        TEXT,               -- JSON
    settings_at     REAL NOT NULL DEFAULT 0,
    model           TEXT,               -- JSON: personal difficulty model
    model_at        REAL NOT NULL DEFAULT 0,
    calibration     TEXT,               -- JSON: optional backup of device calibration
    calibration_at  REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS pieces (
    id                TEXT PRIMARY KEY,
    owner_hash        TEXT REFERENCES tokens(hash) ON DELETE CASCADE,  -- NULL = starter library
    title             TEXT NOT NULL,
    composer          TEXT NOT NULL DEFAULT '',
    source_name       TEXT,
    source_kind       TEXT,
    status            TEXT NOT NULL,      -- queued | processing | ready | error
    error             TEXT,
    difficulty_auto   REAL,
    features          TEXT,               -- JSON
    difficulty_ref    REAL,               -- hand-set reference (starter library only)
    created_at        REAL NOT NULL,
    updated_at        REAL NOT NULL,
    version           INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS pieces_owner ON pieces(owner_hash);

CREATE TABLE IF NOT EXISTS jobs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    piece_id    TEXT NOT NULL REFERENCES pieces(id) ON DELETE CASCADE,
    kind        TEXT NOT NULL,            -- import | reanalyze
    status      TEXT NOT NULL,            -- queued | running | done | error
    created_at  REAL NOT NULL,
    started_at  REAL,
    finished_at REAL,
    error       TEXT
);
CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status, id);

CREATE TABLE IF NOT EXISTS ratings (
    token_hash            TEXT NOT NULL REFERENCES tokens(hash) ON DELETE CASCADE,
    piece_id              TEXT NOT NULL,
    difficulty_manual     REAL,
    rated_at              REAL NOT NULL DEFAULT 0,
    difficulty_predicted  REAL,
    predicted_at          REAL NOT NULL DEFAULT 0,
    model_version         TEXT,
    PRIMARY KEY (token_hash, piece_id)
);

CREATE TABLE IF NOT EXISTS sessions (
    id          TEXT PRIMARY KEY,         -- client-generated UUID, so syncing is idempotent
    token_hash  TEXT NOT NULL REFERENCES tokens(hash) ON DELETE CASCADE,
    piece_id    TEXT,
    kind        TEXT NOT NULL,            -- practice | drill
    mode        TEXT,
    started_at  REAL NOT NULL,
    duration_s  REAL NOT NULL,
    data        TEXT NOT NULL             -- JSON: results summary + per-measure review
);
CREATE INDEX IF NOT EXISTS sessions_token ON sessions(token_hash, started_at);

CREATE TABLE IF NOT EXISTS piece_state (
    token_hash  TEXT NOT NULL REFERENCES tokens(hash) ON DELETE CASCADE,
    piece_id    TEXT NOT NULL,
    value       TEXT NOT NULL,            -- JSON: loops, bookmarks, per-piece settings
    updated_at  REAL NOT NULL,
    PRIMARY KEY (token_hash, piece_id)
);

CREATE TABLE IF NOT EXISTS imports_log (
    token_hash  TEXT NOT NULL,
    at          REAL NOT NULL
);
"""


def connect(path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(path, timeout=15, isolation_level=None, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    conn.execute("PRAGMA busy_timeout=15000")
    return conn


class LocalConn:
    """One SQLite connection per thread (FastAPI runs sync endpoints in a thread pool)."""

    def __init__(self, path: Path) -> None:
        self._path = path
        self._local = threading.local()

    def _get(self) -> sqlite3.Connection:
        c = getattr(self._local, "conn", None)
        if c is None:
            c = connect(self._path)
            self._local.conn = c
        return c

    def execute(self, sql: str, params: tuple | list = ()) -> sqlite3.Cursor:
        return self._get().execute(sql, params)

    def executescript(self, sql: str) -> sqlite3.Cursor:
        return self._get().executescript(sql)


def init(path: Path) -> None:
    conn = connect(path)
    try:
        conn.executescript(SCHEMA)
    finally:
        conn.close()


@contextmanager
def tx(conn: "sqlite3.Connection | LocalConn") -> Iterator[object]:
    conn.execute("BEGIN IMMEDIATE")
    try:
        yield conn
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    else:
        conn.execute("COMMIT")


def now() -> float:
    return time.time()
