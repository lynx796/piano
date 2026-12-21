"""Runtime configuration, read from environment variables (see .env.example)."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path


def _int(name: str, default: int) -> int:
    raw = os.environ.get(name, "").strip()
    return int(raw) if raw else default


@dataclass(frozen=True)
class Settings:
    data_dir: Path = field(default_factory=lambda: Path(os.environ.get("PIANO_DATA_DIR", "./data")).resolve())
    static_dir: Path | None = field(
        default_factory=lambda: Path(p).resolve() if (p := os.environ.get("PIANO_STATIC_DIR")) else None
    )
    starter_dir: Path = field(
        default_factory=lambda: Path(
            os.environ.get("PIANO_STARTER_DIR", str(Path(__file__).resolve().parents[2] / "starter" / "dist"))
        ).resolve()
    )
    # "admin": only requests carrying PIANO_ADMIN_TOKEN may create access tokens. "open": anyone may.
    token_creation: str = field(default_factory=lambda: os.environ.get("PIANO_TOKEN_CREATION", "admin").strip().lower())
    admin_token: str = field(default_factory=lambda: os.environ.get("PIANO_ADMIN_TOKEN", "").strip())
    max_pieces: int = field(default_factory=lambda: _int("PIANO_MAX_PIECES", 50))
    max_imports_per_day: int = field(default_factory=lambda: _int("PIANO_MAX_IMPORTS_PER_DAY", 5))
    max_upload_mb: int = field(default_factory=lambda: _int("PIANO_MAX_UPLOAD_MB", 30))
    # Tokens unused for this many days are deleted with their data. 0 disables expiry.
    token_expiry_days: int = field(default_factory=lambda: _int("PIANO_TOKEN_EXPIRY_DAYS", 0))

    @property
    def db_path(self) -> Path:
        return self.data_dir / "piano.sqlite3"

    @property
    def uploads_dir(self) -> Path:
        return self.data_dir / "uploads"

    @property
    def pieces_dir(self) -> Path:
        return self.data_dir / "pieces"


def load() -> Settings:
    s = Settings()
    if s.token_creation not in {"admin", "open"}:
        raise ValueError("PIANO_TOKEN_CREATION must be 'admin' or 'open'")
    s.data_dir.mkdir(parents=True, exist_ok=True)
    s.uploads_dir.mkdir(parents=True, exist_ok=True)
    s.pieces_dir.mkdir(parents=True, exist_ok=True)
    return s
