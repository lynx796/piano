"""Access tokens: 256 random bits, shown once, stored only as a SHA-256 hash."""

from __future__ import annotations

import base64
import hashlib
import hmac
import secrets

PREFIX = "pnt_"
_RAW_BYTES = 32  # 256 bits
_ALPHABET = set("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")


def generate() -> str:
    """Return a new token, e.g. ``pnt_k7q2m-4xr9d-…`` (52 base32 characters in groups of five)."""
    body = base64.b32encode(secrets.token_bytes(_RAW_BYTES)).decode().rstrip("=").lower()
    return PREFIX + "-".join(body[i : i + 5] for i in range(0, len(body), 5))


def normalize(token: str) -> str | None:
    """Canonical form used for hashing; tolerant of case, spaces, dashes and a missing prefix.

    Returns None when the input cannot be a token.
    """
    t = token.strip()
    if t.lower().startswith(PREFIX):
        t = t[len(PREFIX) :]
    t = "".join(ch for ch in t if ch not in "- \t\r\n").upper()
    if len(t) != 52 or not set(t) <= _ALPHABET:
        return None
    return t


def hash_token(token: str) -> str | None:
    norm = normalize(token)
    if norm is None:
        return None
    return hashlib.sha256(norm.encode()).hexdigest()


def safe_equal(a: str, b: str) -> bool:
    return hmac.compare_digest(a.encode(), b.encode())
