"""Job runner. Stays tiny (sqlite only); each job runs in a fresh subprocess that exits when done."""

from __future__ import annotations

import logging
import os
import subprocess
import sys
import time

from app import config, db
from app.main import expire_tokens

POLL_S = float(os.environ.get("PIANO_WORKER_POLL_S", "2"))
JOB_TIMEOUT_S = int(os.environ.get("PIANO_JOB_TIMEOUT_S", "1800"))
log = logging.getLogger("worker")


def claim(conn) -> tuple[int, str, str] | None:  # type: ignore[no-untyped-def]
    with db.tx(conn):
        r = conn.execute("SELECT id, piece_id, kind FROM jobs WHERE status = 'queued' ORDER BY id LIMIT 1").fetchone()
        if r is None:
            return None
        conn.execute("UPDATE jobs SET status = 'running', started_at = ? WHERE id = ?", (db.now(), r["id"]))
    return r["id"], r["piece_id"], r["kind"]


def run_once(s: config.Settings) -> bool:
    conn = db.connect(s.db_path)
    try:
        job = claim(conn)
        if job is None:
            return False
        job_id, piece_id, kind = job
        log.info("job %s: %s %s", job_id, kind, piece_id)
        try:
            p = subprocess.run([sys.executable, "-m", "worker.convert", piece_id, kind], capture_output=True,
                               text=True, timeout=JOB_TIMEOUT_S)
            ok, err = p.returncode == 0, (p.stderr or "").strip()[-1000:]
        except subprocess.TimeoutExpired:
            ok, err = False, f"Import took longer than {JOB_TIMEOUT_S} s"
            conn.execute("UPDATE pieces SET status = 'error', error = ? WHERE id = ?", (err, piece_id))
        if not ok:
            row = conn.execute("SELECT status FROM pieces WHERE id = ?", (piece_id,)).fetchone()
            if row is not None and row["status"] != "error":  # crashed without a user-facing message
                conn.execute("UPDATE pieces SET status = 'error', error = ? WHERE id = ?",
                             ("Import failed unexpectedly. Try again or use another file format.", piece_id))
            log.warning("job %s failed: %s", job_id, err)
        conn.execute("UPDATE jobs SET status = ?, finished_at = ?, error = ? WHERE id = ?",
                     ("done" if ok else "error", db.now(), None if ok else err, job_id))
        return True
    finally:
        conn.close()


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    s = config.load()
    db.init(s.db_path)
    conn = db.connect(s.db_path)
    # Crash recovery: anything left running by a previous worker goes back to the queue.
    conn.execute("UPDATE jobs SET status = 'queued' WHERE status = 'running'")
    conn.close()
    last_expiry = 0.0
    log.info("worker ready")
    while True:
        if time.time() - last_expiry > 86400:
            c = db.connect(s.db_path)
            n = expire_tokens(c, s)
            c.close()
            if n:
                log.info("expired %d unused tokens", n)
            last_expiry = time.time()
        if not run_once(s):
            time.sleep(POLL_S)


if __name__ == "__main__":
    main()
