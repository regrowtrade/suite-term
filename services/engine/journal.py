"""Diario operativo local del motor.

Guarda decisiones y eventos relevantes por cuenta y modo en SQLite. No
sustituye a la sincronización con Neon y no envía nada a Binance.
"""
import json
import logging
from contextlib import nullcontext
from datetime import datetime, timezone
from uuid import uuid4

import database as db

logger = logging.getLogger("regrow_engine")

RECORDED_CATEGORIES = {"ENTRY", "PROTECTION", "HEDGE", "TP", "SAFETY", "RISK", "SESSION", "SIMULATION"}
MAX_ENTRIES = 500


def record(account, category, severity, title, detail, *, symbol=None, payload=None, created_at=None, connection=None):
    now = created_at or datetime.now(timezone.utc).isoformat()
    payload_json = json.dumps(payload or {}, allow_nan=False, default=str)
    entry_id = uuid4().hex
    with (nullcontext(connection) if connection is not None else db.get_connection()) as conn:
        conn.execute(
            """INSERT INTO journal_entries
               (id, account, category, severity, symbol, title, detail, payload, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (entry_id, account, category, severity, symbol, title, detail, payload_json, now),
        )
        conn.execute(
            """DELETE FROM journal_entries WHERE account=? AND id NOT IN (
                   SELECT id FROM journal_entries WHERE account=?
                   ORDER BY created_at DESC, rowid DESC LIMIT ?
               )""",
            (account, account, MAX_ENTRIES),
        )
    return entry_id


def recent(account, limit=30):
    with db.get_connection() as conn:
        rows = conn.execute(
            """SELECT id, account, category, severity, symbol, title, detail, payload, created_at
               FROM journal_entries WHERE account=?
               ORDER BY created_at DESC, rowid DESC LIMIT ?""",
            (account, int(limit)),
        ).fetchall()
    result = []
    for row in rows:
        item = dict(row)
        try:
            item["payload"] = json.loads(item["payload"])
        except (TypeError, ValueError):
            item["payload"] = {}
        result.append(item)
    return result


def record_engine_event(account, event):
    """Registra eventos del EventBus; los del simulador ya se guardan directamente."""
    category = str(event.get("category") or "SYSTEM")
    if category not in RECORDED_CATEGORIES or category == "SIMULATION":
        return None
    try:
        return record(
            account, category, str(event.get("severity") or "info"),
            str(event.get("title") or "Evento")[:240],
            str(event.get("message") or "")[:2000],
            symbol=event.get("symbol"),
            payload=event.get("payload") if isinstance(event.get("payload"), dict) else {},
            created_at=event.get("created_at"),
        )
    except Exception as exc:
        logger.warning("No se pudo guardar el evento en el diario: %s", exc)
        return None
