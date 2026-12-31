import sqlite3
import json
import os
from contextlib import nullcontext
from datetime import datetime, timezone
from uuid import uuid4
from config import BASE_DIR, ENGINE_DB_FILE, logger

DB_FILE = ENGINE_DB_FILE
_UNSET = object()


class ClosingConnection(sqlite3.Connection):
    def __exit__(self, *args):
        try:
            return super().__exit__(*args)
        finally:
            self.close()


def get_connection():
    conn = sqlite3.connect(DB_FILE, factory=ClosingConnection)
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    """Inicializa todas las tablas de persistencia local del motor."""
    with get_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS manual_exits (
                client_id TEXT PRIMARY KEY, account TEXT NOT NULL, symbol TEXT NOT NULL,
                direction TEXT NOT NULL, role TEXT NOT NULL, algo_id TEXT, active INTEGER DEFAULT 1
            )
        """)
        cursor.execute("CREATE INDEX IF NOT EXISTS manual_by_account ON manual_exits(account, symbol, active)")
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS active_hedges (
                symbol TEXT PRIMARY KEY,
                lado TEXT NOT NULL,
                direction TEXT NOT NULL,
                new_dist REAL NOT NULL,
                sl_price REAL,
                tp_side TEXT NOT NULL,
                tp_pos_side TEXT NOT NULL,
                order_ids TEXT NOT NULL,
                tp_order_id INTEGER,
                sl_order_id INTEGER,
                status TEXT NOT NULL DEFAULT 'ACTIVE',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
        """)
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS tp_monitors (
                symbol TEXT PRIMARY KEY,
                side TEXT NOT NULL,
                take_profit REAL NOT NULL,
                order_id INTEGER,
                entry_price REAL,
                filled_qty REAL NOT NULL DEFAULT 0,
                order_filled_qty REAL NOT NULL DEFAULT 0,
                pending_client_id TEXT,
                mode TEXT NOT NULL DEFAULT 'manual',
                status TEXT NOT NULL DEFAULT 'ACTIVE',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
        """)
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS protections (
                symbol TEXT PRIMARY KEY,
                direction TEXT NOT NULL,
                risk_pct REAL NOT NULL,
                risk_usd REAL NOT NULL,
                dist_pct REAL NOT NULL,
                num_recompras INTEGER NOT NULL,
                entry_price REAL NOT NULL,
                entry_qty REAL NOT NULL,
                total_qty REAL NOT NULL,
                avg_price REAL NOT NULL,
                trigger_price REAL NOT NULL,
                entry_order_ids TEXT NOT NULL DEFAULT '[]',
                recompra_order_ids TEXT NOT NULL,
                protection_order_id INTEGER,
                working_type TEXT,
                tp_filled_at_start REAL NOT NULL DEFAULT 0,
                rearm_pending INTEGER NOT NULL DEFAULT 0,
                pending_order TEXT,
                clean_tp_enabled INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'ACTIVE',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
        """)
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )
        """)
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS notifications (
                id TEXT PRIMARY KEY,
                category TEXT NOT NULL,
                severity TEXT NOT NULL,
                symbol TEXT,
                title TEXT NOT NULL,
                message TEXT NOT NULL,
                payload TEXT NOT NULL DEFAULT '{}',
                is_read INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            )
        """)
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS market_alerts (
                id TEXT PRIMARY KEY,
                symbol TEXT NOT NULL,
                alert_type TEXT NOT NULL,
                var_30m REAL,
                var_2m REAL,
                quote_volume REAL NOT NULL,
                price REAL NOT NULL,
                vet_bucket TEXT NOT NULL,
                created_at TEXT NOT NULL
            )
        """)
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS trade_cycles (
                symbol TEXT PRIMARY KEY,
                cycle_id TEXT NOT NULL,
                direction TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'OPEN',
                entry_price REAL NOT NULL,
                entry_qty REAL NOT NULL,
                risk_pct REAL,
                risk_usd REAL,
                trigger_price REAL,
                take_profit REAL,
                rebuy_count INTEGER NOT NULL DEFAULT 0,
                started_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
        """)
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS sync_queue (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                event_type TEXT NOT NULL,
                payload TEXT NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                event_id TEXT
            )
        """)
        columns = {row["name"] for row in cursor.execute("PRAGMA table_info(sync_queue)")}
        if "event_id" not in columns:
            cursor.execute("ALTER TABLE sync_queue ADD COLUMN event_id TEXT")
        cursor.execute("UPDATE sync_queue SET event_id=lower(hex(randomblob(16))) WHERE event_id IS NULL")
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS entry_operations (
                client_id TEXT PRIMARY KEY,
                symbol TEXT NOT NULL,
                request TEXT NOT NULL,
                plan TEXT NOT NULL,
                status TEXT NOT NULL,
                result TEXT,
                updated_at TEXT NOT NULL
            )
        """)
        cursor.execute("""
            CREATE UNIQUE INDEX IF NOT EXISTS entry_in_progress
            ON entry_operations(symbol) WHERE status IN ('SUBMITTING', 'ACCEPTED', 'PROTECTING', 'REVIEW')
        """)
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS exit_strategy_state (
                symbol TEXT PRIMARY KEY,
                cycle_id TEXT NOT NULL,
                revision INTEGER NOT NULL DEFAULT 0,
                state TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
        """)
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS safety_actions (
                id TEXT PRIMARY KEY, account TEXT NOT NULL, kind TEXT NOT NULL,
                status TEXT NOT NULL, payload TEXT NOT NULL, updated_at TEXT NOT NULL
            )
        """)
        cursor.execute("CREATE INDEX IF NOT EXISTS safety_status ON safety_actions(account,status)")
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS session_entries (
                session_id TEXT NOT NULL,
                client_id TEXT NOT NULL,
                symbol TEXT,
                created_at TEXT NOT NULL,
                PRIMARY KEY (session_id, client_id)
            )
        """)
        cursor.execute("CREATE INDEX IF NOT EXISTS session_client ON session_entries(client_id)")
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS journal_entries (
                id TEXT PRIMARY KEY,
                account TEXT NOT NULL,
                category TEXT NOT NULL,
                severity TEXT NOT NULL,
                symbol TEXT,
                title TEXT NOT NULL,
                detail TEXT NOT NULL,
                payload TEXT NOT NULL DEFAULT '{}',
                created_at TEXT NOT NULL
            )
        """)
        cursor.execute("""
            CREATE INDEX IF NOT EXISTS journal_account_time
            ON journal_entries(account, created_at DESC)
        """)
        conn.commit()
    logger.info("Base de datos SQLite del motor inicializada correctamente.")


# ─── Active Hedges (Desmonte de Cobertura) ────────────────────────────────────

def save_hedge(symbol: str, lado: str, direction: str, new_dist: float,
               sl_price: float | None, tp_side: str, tp_pos_side: str, order_ids: list):
    now = datetime.now(timezone.utc).isoformat()
    order_ids_json = json.dumps(order_ids)
    with get_connection() as conn:
        conn.execute("""
            INSERT INTO active_hedges (
                symbol, lado, direction, new_dist, sl_price,
                tp_side, tp_pos_side, order_ids, status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)
            ON CONFLICT(symbol) DO UPDATE SET
                lado=excluded.lado,
                direction=excluded.direction,
                new_dist=excluded.new_dist,
                sl_price=excluded.sl_price,
                tp_side=excluded.tp_side,
                tp_pos_side=excluded.tp_pos_side,
                order_ids=excluded.order_ids,
                tp_order_id=NULL,
                sl_order_id=NULL,
                status='ACTIVE',
                created_at=excluded.created_at,
                updated_at=excluded.updated_at
        """, (symbol, lado, direction, new_dist, sl_price, tp_side, tp_pos_side, order_ids_json, now, now))
        conn.commit()


def _confirm_hedge_intent(conn, symbol, key):
    if not key:
        return
    if conn.execute("SELECT changes()").fetchone()[0] != 1:
        raise RuntimeError("No se pudo registrar la orden de desmonte.")
    if conn.execute("""
        DELETE FROM settings WHERE key=? AND json_extract(value, '$.generation') = (
            SELECT created_at FROM active_hedges WHERE symbol=? AND status='ACTIVE'
        )
    """, (key, symbol)).rowcount != 1:
        raise RuntimeError("Intención de desmonte no encontrada.")


def update_hedge_orders(symbol: str, tp_order_id=_UNSET, sl_order_id=_UNSET, *, intent_key=None):
    now = datetime.now(timezone.utc).isoformat()
    with get_connection() as conn:
        if tp_order_id is not _UNSET and sl_order_id is not _UNSET:
            conn.execute(
                "UPDATE active_hedges SET tp_order_id=?, sl_order_id=?, updated_at=? WHERE symbol=?",
                (tp_order_id, sl_order_id, now, symbol),
            )
        elif tp_order_id is not _UNSET:
            conn.execute(
                "UPDATE active_hedges SET tp_order_id=?, updated_at=? WHERE symbol=?",
                (tp_order_id, now, symbol),
            )
        elif sl_order_id is not _UNSET:
            conn.execute(
                "UPDATE active_hedges SET sl_order_id=?, updated_at=? WHERE symbol=?",
                (sl_order_id, now, symbol),
            )
        _confirm_hedge_intent(conn, symbol, intent_key)
        conn.commit()


def mark_hedge_status(symbol: str, status: str):
    now = datetime.now(timezone.utc).isoformat()
    with get_connection() as conn:
        conn.execute(
            "UPDATE active_hedges SET status=?, updated_at=? WHERE symbol=?",
            (status, now, symbol),
        )
        conn.commit()


def confirm_stop_move(symbol, previous_id, new_id, price, key):
    with get_connection() as conn:
        changed = conn.execute("""
            UPDATE active_hedges SET sl_order_id=?, sl_price=?, updated_at=?
            WHERE symbol=? AND status='ACTIVE' AND sl_order_id=?
        """, (new_id, float(price), datetime.now(timezone.utc).isoformat(), symbol, previous_id))
        if changed.rowcount != 1:
            raise RuntimeError("El desmonte cambió durante el ajuste del SL.")
        _confirm_hedge_intent(conn, symbol, key)
        conn.commit()


def update_grid_orders(symbol: str, order_ids: list, *, intent_key=None):
    with get_connection() as conn:
        conn.execute(
            "UPDATE active_hedges SET order_ids=?, updated_at=? WHERE symbol=?",
            (json.dumps(order_ids), datetime.now(timezone.utc).isoformat(), symbol),
        )
        _confirm_hedge_intent(conn, symbol, intent_key)
        conn.commit()


def get_active_hedges() -> list[dict]:
    with get_connection() as conn:
        rows = conn.execute("SELECT * FROM active_hedges WHERE status='ACTIVE'").fetchall()
        result = []
        for r in rows:
            d = dict(r)
            d["order_ids"] = json.loads(d["order_ids"])
            result.append(d)
        return result


def get_hedge(symbol: str) -> dict | None:
    with get_connection() as conn:
        row = conn.execute("SELECT * FROM active_hedges WHERE symbol=?", (symbol,)).fetchone()
        if row:
            d = dict(row)
            d["order_ids"] = json.loads(d["order_ids"])
            return d
        return None


# ─── Take Profit Monitors ─────────────────────────────────────────────────────

def save_tp_monitor(symbol: str, take_profit: float, side: str, mode: str = "manual"):
    now = datetime.now(timezone.utc).isoformat()
    with get_connection() as conn:
        conn.execute("""
            INSERT INTO tp_monitors (symbol, side, take_profit, mode, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?)
            ON CONFLICT(symbol) DO UPDATE SET
                side=excluded.side,
                take_profit=excluded.take_profit,
                mode=excluded.mode,
                order_id=NULL,
                entry_price=NULL,
                order_filled_qty=0,
                pending_client_id=NULL,
                status='ACTIVE',
                created_at=excluded.created_at,
                updated_at=excluded.updated_at
        """, (symbol, side, take_profit, mode, now, now))
        conn.commit()


def update_tp_monitor(symbol: str, order_id: int | None, entry_price: float | None = None,
                      pending_client_id: str | None = None):
    now = datetime.now(timezone.utc).isoformat()
    with get_connection() as conn:
        conn.execute("""
            UPDATE tp_monitors SET order_id=?, entry_price=?, pending_client_id=?, order_filled_qty=0,
                updated_at=? WHERE symbol=?
        """, (order_id, entry_price, pending_client_id, now, symbol))
        conn.commit()


def update_tp_percentage(symbol: str, take_profit: float):
    with get_connection() as conn:
        conn.execute("UPDATE tp_monitors SET take_profit=? WHERE symbol=?", (take_profit, symbol))
        conn.commit()


def confirm_manual_tp(symbol, order_id, pct):
    with get_connection() as conn:
        changed = conn.execute("""
            UPDATE tp_monitors SET take_profit=?, mode='manual', updated_at=?
            WHERE symbol=? AND status='ACTIVE' AND order_id=? AND pending_client_id IS NULL
        """, (float(pct), datetime.now(timezone.utc).isoformat(), symbol, order_id))
        if changed.rowcount != 1:
            raise RuntimeError("El monitor de TP cambió durante la modificación.")
        conn.execute("UPDATE protections SET clean_tp_enabled=0 WHERE symbol=? AND status='ACTIVE'", (symbol,))
        conn.commit()


def record_tp_fill(symbol: str, order_id: int, executed_qty: float):
    with get_connection() as conn:
        conn.execute("""
            UPDATE tp_monitors
            SET filled_qty=filled_qty + (? - order_filled_qty), order_filled_qty=?
            WHERE symbol=? AND order_id=? AND order_filled_qty < ?
        """, (executed_qty, executed_qty, symbol, order_id, executed_qty))
        conn.commit()


def mark_tp_status(symbol: str, status: str):
    now = datetime.now(timezone.utc).isoformat()
    with get_connection() as conn:
        conn.execute(
            "UPDATE tp_monitors SET status=?, updated_at=? WHERE symbol=?",
            (status, now, symbol),
        )
        conn.commit()


def get_tp_monitor(symbol: str) -> dict | None:
    with get_connection() as conn:
        row = conn.execute("SELECT * FROM tp_monitors WHERE symbol=?", (symbol,)).fetchone()
        return dict(row) if row else None


def get_active_tp_monitors() -> list[dict]:
    with get_connection() as conn:
        rows = conn.execute("SELECT * FROM tp_monitors WHERE status='ACTIVE'").fetchall()
        return [dict(r) for r in rows]


# ─── Protections (Cobertura de Protección) ────────────────────────────────────

def create_exit_strategy_state(symbol: str, cycle_id: str, state: dict) -> bool:
    """Crea un estado sin sobrescribir una operación anterior por accidente."""
    now = datetime.now(timezone.utc).isoformat()
    with get_connection() as conn:
        result = conn.execute("""
            INSERT INTO exit_strategy_state (symbol, cycle_id, state, updated_at)
            VALUES (?, ?, ?, ?) ON CONFLICT(symbol) DO NOTHING
        """, (symbol, cycle_id, json.dumps(state, allow_nan=False), now))
        conn.commit()
        return result.rowcount == 1


def get_exit_strategy_state(symbol: str) -> dict | None:
    with get_connection() as conn:
        row = conn.execute("SELECT * FROM exit_strategy_state WHERE symbol=?", (symbol,)).fetchone()
        if not row:
            return None
        result = dict(row)
        result["state"] = json.loads(result["state"])
        return result


def update_exit_strategy_state(symbol: str, cycle_id: str, revision: int, state: dict, **protection) -> bool:
    """Actualiza solo la revisión leída, evitando pisar una intención concurrente."""
    now = datetime.now(timezone.utc).isoformat()
    with get_connection() as conn:
        result = conn.execute("""
            UPDATE exit_strategy_state SET state=?, revision=revision+1, updated_at=?
            WHERE symbol=? AND cycle_id=? AND revision=?
        """, (json.dumps(state, allow_nan=False), now, symbol, cycle_id, revision))
        if result.rowcount != 1:
            return False
        if protection:
            allowed = {"recompra_order_ids", "protection_order_id", "trigger_price", "clean_tp_enabled",
                       "entry_price", "entry_qty", "entry_order_ids", "avg_price", "total_qty"}
            if protection.keys() - allowed:
                raise ValueError("Campo de protección inválido")
            for key in ("recompra_order_ids", "entry_order_ids"):
                if key in protection:
                    protection[key] = json.dumps(protection[key])
            fields = ", ".join(f"{key}=?" for key in protection)
            changed = conn.execute(
                f"UPDATE protections SET {fields}, updated_at=? WHERE symbol=? AND status='ACTIVE'",
                (*protection.values(), now, symbol),
            )
            if changed.rowcount != 1:
                raise RuntimeError("La protección ya no está activa.")
        return True

def save_protection(symbol: str, direction: str, risk_pct: float, risk_usd: float,
                    dist_pct: float, num_recompras: int, entry_price: float, entry_qty: float,
                    total_qty: float, avg_price: float, trigger_price: float,
                    entry_order_ids: list, recompra_order_ids: list, protection_order_id: int | None = None,
                    working_type: str | None = None, tp_filled_at_start: float = 0,
                    clean_tp_enabled: bool = False, exit_state: dict | None = None):
    now = datetime.now(timezone.utc).isoformat()
    entry_json = json.dumps(entry_order_ids)
    recompra_json = json.dumps(recompra_order_ids)
    with get_connection() as conn:
        conn.execute("""
            INSERT INTO protections (
                symbol, direction, risk_pct, risk_usd, dist_pct, num_recompras,
                entry_price, entry_qty, total_qty, avg_price, trigger_price,
                entry_order_ids, recompra_order_ids, protection_order_id, working_type,
                tp_filled_at_start, clean_tp_enabled, status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)
            ON CONFLICT(symbol) DO UPDATE SET
                direction=excluded.direction,
                risk_pct=excluded.risk_pct,
                risk_usd=excluded.risk_usd,
                dist_pct=excluded.dist_pct,
                num_recompras=excluded.num_recompras,
                entry_price=excluded.entry_price,
                entry_qty=excluded.entry_qty,
                total_qty=excluded.total_qty,
                avg_price=excluded.avg_price,
                trigger_price=excluded.trigger_price,
                entry_order_ids=excluded.entry_order_ids,
                recompra_order_ids=excluded.recompra_order_ids,
                protection_order_id=excluded.protection_order_id,
                working_type=excluded.working_type,
                tp_filled_at_start=excluded.tp_filled_at_start,
                clean_tp_enabled=excluded.clean_tp_enabled,
                rearm_pending=0,
                pending_order=NULL,
                status='ACTIVE',
                created_at=excluded.created_at,
                updated_at=excluded.updated_at
        """, (
            symbol, direction, risk_pct, risk_usd, dist_pct, num_recompras,
            entry_price, entry_qty, total_qty, avg_price, trigger_price,
            entry_json, recompra_json, protection_order_id, working_type,
            tp_filled_at_start, int(clean_tp_enabled), now, now,
        ))
        # La protección y su generación se publican juntas, también al reutilizar un símbolo.
        conn.execute("DELETE FROM exit_strategy_state WHERE symbol=?", (symbol,))
        if exit_state:
            conn.execute("""
                INSERT INTO exit_strategy_state (symbol, cycle_id, state, updated_at)
                VALUES (?, ?, ?, ?)
            """, (symbol, uuid4().hex, json.dumps(exit_state, allow_nan=False), now))
        conn.commit()


def update_protection_orders(symbol: str, protection_order_id=_UNSET, recompra_order_ids=_UNSET,
                             rearm_pending=_UNSET, working_type=_UNSET, pending_order=_UNSET,
                             clean_tp_enabled=_UNSET):
    fields = {
        "protection_order_id": protection_order_id,
        "recompra_order_ids": json.dumps(recompra_order_ids) if recompra_order_ids is not _UNSET else _UNSET,
        "rearm_pending": rearm_pending,
        "working_type": working_type,
        "pending_order": pending_order,
        "clean_tp_enabled": clean_tp_enabled,
    }
    changes = {key: value for key, value in fields.items() if value is not _UNSET}
    changes["updated_at"] = datetime.now(timezone.utc).isoformat()
    assignments = ", ".join(f"{key}=?" for key in changes)
    with get_connection() as conn:
        conn.execute(f"UPDATE protections SET {assignments} WHERE symbol=?", (*changes.values(), symbol))
        conn.commit()


def mark_protection_status(symbol: str, status: str):
    now = datetime.now(timezone.utc).isoformat()
    with get_connection() as conn:
        conn.execute("UPDATE protections SET status=?, updated_at=? WHERE symbol=?", (status, now, symbol))
        conn.commit()


_PROTECTION_QUERY = """
    SELECT p.*, e.state AS exit_strategy, e.cycle_id AS exit_cycle, e.revision AS exit_revision
    FROM protections p LEFT JOIN exit_strategy_state e ON p.symbol=e.symbol
"""


def _decode_protection(row):
    data = dict(row)
    for key in ("entry_order_ids", "recompra_order_ids", "exit_strategy"):
        if data[key] is not None:
            data[key] = json.loads(data[key])
    return data


def get_protection(symbol: str) -> dict | None:
    with get_connection() as conn:
        row = conn.execute(_PROTECTION_QUERY + " WHERE p.symbol=?", (symbol,)).fetchone()
        return _decode_protection(row) if row else None


def get_active_protections() -> list[dict]:
    with get_connection() as conn:
        rows = conn.execute(_PROTECTION_QUERY + " WHERE p.status='ACTIVE'").fetchall()
        return [_decode_protection(row) for row in rows]


# ─── Settings ─────────────────────────────────────────────────────────────────

def get_setting(key: str, default=None):
    with get_connection() as conn:
        row = conn.execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
        return row["value"] if row else default


def set_setting(key: str, value, *, connection=None):
    with (nullcontext(connection) if connection is not None else get_connection()) as conn:
        conn.execute("""
            INSERT INTO settings (key, value) VALUES (?, ?)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value
        """, (key, str(value)))


def is_dry_run_mode(default_env: bool) -> bool:
    raw = get_setting("dry_run_mode")
    if raw is None:
        return default_env
    return str(raw).strip().lower() in ("1", "true", "yes", "on")


def set_dry_run_mode(enabled: bool) -> bool:
    set_setting("dry_run_mode", "1" if enabled else "0")
    return is_dry_run_mode(enabled)


def get_entry_operation(client_id: str) -> dict | None:
    with get_connection() as conn:
        row = conn.execute("SELECT * FROM entry_operations WHERE client_id=?", (client_id,)).fetchone()
    return dict(row) if row else None


def save_action(action):
    action["updated_at"] = datetime.now(timezone.utc).isoformat()
    with get_connection() as conn:
        conn.execute("""
            INSERT INTO safety_actions VALUES (?,?,?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET status=excluded.status, payload=excluded.payload,
                updated_at=excluded.updated_at WHERE account=excluded.account
        """, (action["id"], action["account"], action["kind"], action["status"],
              json.dumps(action, allow_nan=False), action["updated_at"]))


def safety_actions(account, *, pending=False, action_id=None):
    query = "SELECT payload FROM safety_actions WHERE account=?"
    args = [account]
    if pending:
        query += " AND status IN ('EXECUTING','REVIEW','PARTIAL')"
    if action_id:
        query += " AND id=?"
        args.append(action_id)
    query += " ORDER BY updated_at DESC"
    if not pending:
        query += " LIMIT 10"
    with get_connection() as conn:
        return [json.loads(row[0]) for row in conn.execute(query, args)]


def tracked_entries():
    with get_connection() as conn:
        rows = conn.execute("""
            SELECT symbol,client_id,plan,result FROM entry_operations
            WHERE status='DONE' AND json_extract(result,'$.order.status') IN ('NEW','PARTIALLY_FILLED')
        """)
        return [dict(row) for row in rows]


def get_pending_entries() -> list[dict]:
    with get_connection() as conn:
        rows = conn.execute("""
            SELECT * FROM entry_operations WHERE status IN ('SUBMITTING', 'ACCEPTED', 'PROTECTING', 'REVIEW')
        """).fetchall()
    return [dict(row) for row in rows]


def symbol_entry_operations(symbol: str, limit: int = 10) -> list[dict]:
    with get_connection() as conn:
        rows = conn.execute("""
            SELECT client_id, symbol, status, result, updated_at
            FROM entry_operations WHERE symbol=? ORDER BY updated_at DESC LIMIT ?
        """, (symbol, limit)).fetchall()
    return [dict(row) for row in rows]


def reserve_entry(client_id: str, symbol: str, request: str, plan: dict):
    with get_connection() as conn:
        conn.execute("""
            INSERT INTO entry_operations VALUES (?, ?, ?, ?, 'SUBMITTING', NULL, ?)
        """, (client_id, symbol, request, json.dumps(plan), datetime.now(timezone.utc).isoformat()))


def update_entry(client_id: str, status: str, result: dict):
    with get_connection() as conn:
        conn.execute("""
            UPDATE entry_operations SET status=?, result=?, updated_at=? WHERE client_id=?
        """, (status, json.dumps(result), datetime.now(timezone.utc).isoformat(), client_id))


# ─── Notifications (reemplaza el historial de Telegram) ───────────────────────

def save_notification(event_id: str, category: str, severity: str, symbol: str | None,
                      title: str, message: str, payload: dict | None = None,
                      created_at: str | None = None):
    ts = created_at or datetime.now(timezone.utc).isoformat()
    with get_connection() as conn:
        conn.execute("""
            INSERT OR REPLACE INTO notifications (
                id, category, severity, symbol, title, message, payload, is_read, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
        """, (event_id, category, severity, symbol, title, message, json.dumps(payload or {}), ts))
        # Conservar las últimas 300 notificaciones
        conn.execute("""
            DELETE FROM notifications WHERE id NOT IN (
                SELECT id FROM notifications ORDER BY created_at DESC LIMIT 300
            )
        """)
        conn.commit()


def get_notifications(limit: int = 60) -> list[dict]:
    with get_connection() as conn:
        rows = conn.execute(
            "SELECT * FROM notifications ORDER BY created_at DESC LIMIT ?", (limit,)
        ).fetchall()
        out = []
        for r in rows:
            d = dict(r)
            d["payload"] = json.loads(d.get("payload") or "{}")
            d["is_read"] = bool(d.get("is_read", 0))
            out.append(d)
        return out


def mark_notifications_read(notification_ids: list[str] | None = None):
    with get_connection() as conn:
        if notification_ids:
            placeholders = ",".join("?" for _ in notification_ids)
            conn.execute(f"UPDATE notifications SET is_read=1 WHERE id IN ({placeholders})", notification_ids)
        else:
            conn.execute("UPDATE notifications SET is_read=1")
        conn.commit()


# ─── Market Alerts (Radar de Volatilidad) ─────────────────────────────────────

def save_market_alert(alert_id: str, symbol: str, alert_type: str, var_30m: float | None,
                      var_2m: float | None, quote_volume: float, price: float,
                      vet_bucket: str, created_at: str | None = None):
    ts = created_at or datetime.now(timezone.utc).isoformat()
    with get_connection() as conn:
        conn.execute("""
            INSERT OR REPLACE INTO market_alerts (
                id, symbol, alert_type, var_30m, var_2m, quote_volume, price, vet_bucket, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """, (alert_id, symbol, alert_type, var_30m, var_2m, quote_volume, price, vet_bucket, ts))
        conn.execute("""
            DELETE FROM market_alerts WHERE id NOT IN (
                SELECT id FROM market_alerts ORDER BY created_at DESC LIMIT 500
            )
        """)
        conn.commit()


def get_recent_market_alerts(limit: int = 80) -> list[dict]:
    with get_connection() as conn:
        rows = conn.execute(
            "SELECT * FROM market_alerts ORDER BY created_at DESC LIMIT ?", (limit,)
        ).fetchall()
        return [dict(r) for r in rows]


# ─── Trade Cycles & Sync Queue (Puente Motor -> Journal) ──────────────────────

def upsert_trade_cycle(symbol: str, cycle_id: str, direction: str, entry_price: float,
                       entry_qty: float, risk_pct: float | None = None,
                       risk_usd: float | None = None, trigger_price: float | None = None,
                       take_profit: float | None = None, status: str = "OPEN",
                       rebuy_count: int = 0, *, event: tuple[str, dict] | None = None):
    now = datetime.now(timezone.utc).isoformat()
    with get_connection() as conn:
        conn.execute("""
            INSERT INTO trade_cycles (
                symbol, cycle_id, direction, status, entry_price, entry_qty,
                risk_pct, risk_usd, trigger_price, take_profit, rebuy_count, started_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(symbol) DO UPDATE SET
                cycle_id=excluded.cycle_id,
                direction=excluded.direction,
                status=excluded.status,
                entry_price=excluded.entry_price,
                entry_qty=excluded.entry_qty,
                risk_pct=COALESCE(excluded.risk_pct, trade_cycles.risk_pct),
                risk_usd=COALESCE(excluded.risk_usd, trade_cycles.risk_usd),
                trigger_price=COALESCE(excluded.trigger_price, trade_cycles.trigger_price),
                take_profit=COALESCE(excluded.take_profit, trade_cycles.take_profit),
                rebuy_count=excluded.rebuy_count,
                updated_at=excluded.updated_at
        """, (symbol, cycle_id, direction, status, entry_price, entry_qty,
               risk_pct, risk_usd, trigger_price, take_profit, rebuy_count, now, now))
        if event:
            _enqueue_sync_event(conn, *event)


def get_trade_cycle(symbol: str) -> dict | None:
    with get_connection() as conn:
        row = conn.execute("SELECT * FROM trade_cycles WHERE symbol=?", (symbol,)).fetchone()
        return dict(row) if row else None


def enqueue_sync_event(event_type: str, payload: dict):
    with get_connection() as conn:
        _enqueue_sync_event(conn, event_type, payload)


def _enqueue_sync_event(conn, event_type: str, payload: dict):
    conn.execute(
        "INSERT INTO sync_queue (event_type, payload, created_at, event_id) VALUES (?, ?, ?, ?)",
        (event_type, json.dumps(payload), datetime.now(timezone.utc).isoformat(), uuid4().hex),
    )


def close_trade_cycle(symbol: str, payload: dict):
    with get_connection() as conn:
        _enqueue_sync_event(conn, "CYCLE_CLOSED", payload)
        conn.execute("DELETE FROM trade_cycles WHERE symbol=?", (symbol,))


def journal_has_pending_trades() -> bool:
    with get_connection() as conn:
        return bool(conn.execute("""
            SELECT EXISTS(SELECT 1 FROM trade_cycles)
                OR EXISTS(SELECT 1 FROM sync_queue WHERE event_type != 'MARKET_ALERT')
        """).fetchone()[0])


def get_sync_queue_status() -> dict:
    with get_connection() as conn:
        row = conn.execute("""
            SELECT count(*) AS pending, min(created_at) AS oldest_at, max(attempts) AS max_attempts
            FROM sync_queue
        """).fetchone()
    return dict(row)


def get_pending_sync_events(limit: int = 25) -> list[dict]:
    with get_connection() as conn:
        rows = conn.execute(
            "SELECT * FROM sync_queue ORDER BY id ASC LIMIT ?", (limit,)
        ).fetchall()
        out = []
        for r in rows:
            d = dict(r)
            d["payload"] = json.loads(d["payload"])
            out.append(d)
        return out


def delete_sync_event(row_id: int):
    with get_connection() as conn:
        conn.execute("DELETE FROM sync_queue WHERE id=?", (row_id,))
        conn.commit()


def increment_sync_attempt(row_id: int):
    with get_connection() as conn:
        conn.execute("UPDATE sync_queue SET attempts = attempts + 1 WHERE id=?", (row_id,))
        conn.commit()


def save_sync_payload(row_id: int, payload: dict):
    with get_connection() as conn:
        conn.execute("UPDATE sync_queue SET payload=? WHERE id=?", (json.dumps(payload), row_id))
