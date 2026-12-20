"""Each browser gets its own copy of the practice business, stored as one JSON document in SQLite.

Workspaces are deleted WORKSPACE_TTL_DAYS after their last change (default 7). Changes to one workspace happen one at a time.
"""

from __future__ import annotations

import json
import os
import re
import sqlite3
import threading
import time
from contextlib import contextmanager
from pathlib import Path

from app import seed

ROOT = Path(__file__).resolve().parent.parent
DATA = Path(os.getenv("DATA_DIR") or ROOT / "data")
TTL_DAYS = float(os.getenv("WORKSPACE_TTL_DAYS", "7"))
WORKSPACE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")
_locks: dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


class BadWorkspace(ValueError):
    pass


def _con() -> sqlite3.Connection:
    DATA.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(DATA / "agent.db", timeout=15)
    con.execute("CREATE TABLE IF NOT EXISTS workspaces (id TEXT PRIMARY KEY, updated REAL NOT NULL, state TEXT NOT NULL)")
    return con


def check(ws: str | None) -> str:
    if not ws or not WORKSPACE.match(ws):
        raise BadWorkspace("Missing or invalid workspace.")
    return ws


def cleanup(now: float | None = None) -> None:
    with _con() as con:
        con.execute("DELETE FROM workspaces WHERE updated < ?", ((now or time.time()) - TTL_DAYS * 86400,))


def _lock(ws: str) -> threading.Lock:
    with _locks_guard:
        if len(_locks) > 5000:
            _locks.clear()
        return _locks.setdefault(ws, threading.Lock())


def load(ws: str) -> dict:
    check(ws)
    with _con() as con:
        row = con.execute("SELECT state FROM workspaces WHERE id = ?", (ws,)).fetchone()
    if row:
        return json.loads(row[0])
    state = seed.build()
    save(ws, state)
    return state


def save(ws: str, state: dict) -> None:
    with _con() as con:
        con.execute("INSERT INTO workspaces (id, updated, state) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET updated = excluded.updated, state = excluded.state",
                    (ws, time.time(), json.dumps(state, ensure_ascii=False)))


@contextmanager
def editing(ws: str):
    """Load, change and save one workspace, one request at a time."""
    check(ws)
    with _lock(ws):
        state = load(ws)
        yield state
        save(ws, state)


def reset(ws: str) -> dict:
    check(ws)
    with _lock(ws):
        state = seed.build()
        save(ws, state)
        return state


def delete(ws: str) -> None:
    check(ws)
    with _lock(ws), _con() as con:
        con.execute("DELETE FROM workspaces WHERE id = ?", (ws,))
