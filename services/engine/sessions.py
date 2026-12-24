"""Sesión operativa por cuenta y día UTC.

Mantiene una línea base de saldo de billetera, el número de entradas
confirmadas y el reinicio explícito de sesión. No envía órdenes ni modifica
configuraciones de Binance.
"""
import json
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
from uuid import uuid4

import database as db

RESET_PHRASE = "NUEVA SESION"


def _d(value):
    number = Decimal(str(value))
    if not number.is_finite():
        raise ValueError("Saldo de sesión inválido.")
    return number


def _fmt(value):
    text = format(_d(value), "f")
    return text.rstrip("0").rstrip(".") if "." in text else text


def _today():
    return datetime.now(timezone.utc).date().isoformat()


def _key(account):
    return "session:" + account


def _new_session(wallet):
    now = datetime.now(timezone.utc)
    return {
        "id": uuid4().hex,
        "date": now.date().isoformat(),
        "started_at": now.isoformat(),
        "baseline_wallet": _fmt(wallet),
    }


def _read(account):
    raw = db.get_setting(_key(account))
    if raw is None:
        return None
    try:
        data = json.loads(raw)
        if not isinstance(data, dict) or not data.get("id") or not data.get("date"):
            raise ValueError
        baseline = _d(data.get("baseline_wallet"))
        if baseline <= 0:
            raise ValueError
        datetime.fromisoformat(data["started_at"])
    except (ValueError, TypeError, KeyError, InvalidOperation):
        return "CORRUPT"
    return {
        "id": str(data["id"]),
        "date": str(data["date"]),
        "started_at": str(data["started_at"]),
        "baseline_wallet": str(baseline),
    }


def _save(account, session):
    db.set_setting(_key(account), json.dumps(session, allow_nan=False))


def view(account, wallet=None):
    """Devuelve el estado de sesión. Crea una sesión nueva al cambiar el día UTC.

    Si no hay saldo disponible, no inventa una línea base: devuelve los datos
    existentes con `current_wallet` nulo y el estado sin confirmar.
    """
    session = _read(account)
    error = None
    wallet = None if wallet is None else _d(wallet)
    if session == "CORRUPT":
        return {
            "status": "corrupt", "error": "El estado de sesión no se puede leer.",
            "baseline_wallet": None, "current_wallet": None, "pnl": None, "loss": None,
            "entries": None, "id": None, "date": None, "started_at": None,
        }
    if wallet is not None and wallet > 0:
        if session is None or session["date"] != _today():
            session = _new_session(wallet)
            _save(account, session)
    if session is None:
        return {
            "status": "uninitialized", "error": None,
            "baseline_wallet": None, "current_wallet": None, "pnl": None, "loss": None,
            "entries": 0, "id": None, "date": _today(), "started_at": None,
        }
    entries = entry_count(session["id"])
    baseline = _d(session["baseline_wallet"])
    if wallet is None:
        status = "unverified"
        current = pnl = loss = None
    else:
        status = "active"
        current = wallet
        pnl = current - baseline
        loss = max(Decimal(0), baseline - current)
    return {
        "status": status,
        "error": error,
        "id": session["id"],
        "date": session["date"],
        "started_at": session["started_at"],
        "baseline_wallet": _fmt(baseline),
        "current_wallet": None if current is None else _fmt(current),
        "pnl": None if pnl is None else _fmt(pnl),
        "loss": None if loss is None else _fmt(loss),
        "entries": entries,
    }


def entry_count(session_id):
    if not session_id:
        return 0
    with db.get_connection() as conn:
        row = conn.execute(
            "SELECT count(*) FROM session_entries WHERE session_id=?", (session_id,),
        ).fetchone()
    return int(row[0])


def record_entry(account, client_id, symbol):
    """Cuenta una entrada confirmada una sola vez por sesión."""
    session = _read(account)
    if not isinstance(session, dict):
        return False
    now = datetime.now(timezone.utc).isoformat()
    with db.get_connection() as conn:
        conn.execute(
            """INSERT OR IGNORE INTO session_entries (session_id, client_id, symbol, created_at)
               VALUES (?, ?, ?, ?)""",
            (session["id"], str(client_id), symbol, now),
        )
        conn.commit()
    return True


def reset(account, wallet, confirmation):
    """Inicia una sesión nueva en el mismo día. Exige confirmación explícita."""
    if confirmation != RESET_PHRASE:
        raise PermissionError("Confirmación de sesión incorrecta.")
    if wallet is None:
        raise ValueError("El saldo de la billetera no está confirmado.")
    wallet_value = _d(wallet)
    if wallet_value <= 0:
        raise ValueError("El saldo de la billetera debe ser positivo.")
    session = _new_session(wallet_value)
    _save(account, session)
    return view(account, wallet_value)
