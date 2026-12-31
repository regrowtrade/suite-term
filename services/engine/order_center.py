"""Lectura autoritativa de órdenes abiertas e historial para la terminal.

La clasificación propia/externa usa los registros persistidos del motor. Una
lectura incompleta de Binance se rechaza: nunca se presenta como lista vacía.
Este módulo no envía ni cancela órdenes.
"""
import asyncio
import json
import re
import time

from fastapi import HTTPException

import binance_service as exchange
import database as db
import risk_manager as risk
import manual_exits
from config import BINANCE_CONFIGURED, DRY_RUN

SYMBOL_RE = re.compile(r"^[A-Z0-9]{2,20}USDT$")

ROLE_LABELS = {
    "entry": "Entrada",
    "rebuy": "Recompra",
    "coverage": "Cobertura",
    "grid": "Grilla de desmonte",
    "hedge_tp": "TP de desmonte",
    "hedge_sl": "SL de desmonte",
    "tp": "Auto-TP",
    "manual_tp": "TP manual",
    "manual_sl": "SL manual",
    "external": "Externa",
    "unknown": "Propia sin clasificar",
}


def _int(value):
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, str) and value.isdigit():
        return int(value)
    return None


def _text(value):
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (str, int, float)):
        text = str(value).strip()
        return text or None
    return None


def _flag(value):
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        lowered = value.strip().lower()
        if lowered == "true":
            return True
        if lowered == "false":
            return False
    return None


def _timestamp(raw, *keys):
    for key in keys:
        value = _int(raw.get(key))
        if value is not None:
            return value
    return None


def _add_role(mapping, key, role):
    if key is None:
        return
    previous = mapping.get(key)
    if previous is not None and previous != role:
        mapping[key] = "unknown"
    else:
        mapping[key] = role


def _parse_entries(symbol):
    rows = db.symbol_entry_operations(symbol)
    entries, order_roles, client_roles = [], {}, {}
    for row in rows:
        order = {}
        if row.get("result"):
            try:
                payload = json.loads(row["result"])
                if isinstance(payload, dict) and isinstance(payload.get("order"), dict):
                    order = payload["order"]
            except (TypeError, ValueError):
                order = {}
        order_id = _int(order.get("orderId"))
        if order_id is not None:
            _add_role(order_roles, order_id, "entry")
        client_id = row.get("client_id")
        if client_id:
            _add_role(client_roles, client_id, "entry")
        entries.append({
            "client_id": client_id,
            "status": row.get("status"),
            "updated_at": row.get("updated_at"),
            "order_id": order_id,
            "order_status": order.get("status") if isinstance(order.get("status"), str) else None,
            "executed_qty": _text(order.get("executedQty")),
            "quantity": _text(order.get("origQty")),
        })
    return entries, order_roles, client_roles


def _ownership(symbol, protection, hedge, tp, entries):
    order_roles, algo_roles, order_clients, algo_clients = {}, {}, {}, {}
    for entry in entries:
        if entry["order_id"] is not None:
            _add_role(order_roles, entry["order_id"], "entry")
        if entry["client_id"]:
            _add_role(order_clients, entry["client_id"], "entry")

    if protection:
        for order_id in protection.get("entry_order_ids") or []:
            _add_role(order_roles, _int(order_id), "entry")
        for order_id in protection.get("recompra_order_ids") or []:
            _add_role(order_roles, _int(order_id), "rebuy")
        _add_role(algo_roles, _int(protection.get("protection_order_id")), "coverage")
        pending = protection.get("pending_order")
        if isinstance(pending, str) and ":" in pending:
            kind, client_id = pending.split(":", 1)
            target = algo_clients if kind == "stop" else order_clients
            _add_role(target, client_id, "coverage" if kind == "stop" else "rebuy")

    if hedge:
        for order_id in hedge.get("order_ids") or []:
            _add_role(order_roles, _int(order_id), "grid")
        _add_role(order_roles, _int(hedge.get("tp_order_id")), "hedge_tp")
        _add_role(algo_roles, _int(hedge.get("sl_order_id")), "hedge_sl")

    if tp:
        _add_role(order_roles, _int(tp.get("order_id")), "tp")
        client_id = tp.get("pending_client_id")
        if client_id:
            _add_role(order_clients, client_id, "tp")

    # Intenciones de desmonte pendientes de acuse: propias, aunque aún no tengan ID.
    for kind, role in (("sl", "hedge_sl"), ("limit", "grid")):
        try:
            raw = db.get_setting(risk.hedge_key(symbol, kind))
            pending = json.loads(raw) if raw else None
        except (TypeError, ValueError):
            pending = None
        if isinstance(pending, dict) and pending.get("id"):
            target = algo_clients if kind == "sl" else order_clients
            _add_role(target, pending["id"], role)

    return order_roles, algo_roles, order_clients, algo_clients


def _order_item(raw, symbol, order_roles, order_clients):
    order_id = _int(raw.get("orderId"))
    if order_id is None or raw.get("symbol") != symbol:
        raise RuntimeError("Respuesta de órdenes sin confirmar.")
    client_id = raw.get("clientOrderId") if isinstance(raw.get("clientOrderId"), str) else None
    role = order_roles.get(order_id) or (order_clients.get(client_id) if client_id else None)
    owner = "own" if role else "external"
    role = role or "external"
    return {
        "kind": "order",
        "id": order_id,
        "client_id": client_id,
        "symbol": symbol,
        "side": raw.get("side") if isinstance(raw.get("side"), str) else None,
        "position_side": raw.get("positionSide") if isinstance(raw.get("positionSide"), str) else None,
        "type": (raw.get("type") or raw.get("origType")) if isinstance(raw.get("type") or raw.get("origType"), str) else None,
        "status": raw.get("status") if isinstance(raw.get("status"), str) else None,
        "price": _text(raw.get("price")),
        "trigger_price": _text(raw.get("stopPrice")),
        "quantity": _text(raw.get("origQty")),
        "executed_qty": _text(raw.get("executedQty")),
        "average_price": _text(raw.get("avgPrice")),
        "reduce_only": _flag(raw.get("reduceOnly")),
        "close_position": _flag(raw.get("closePosition")),
        "created_at": _timestamp(raw, "time", "updateTime"),
        "updated_at": _timestamp(raw, "updateTime", "time"),
        "owner": owner,
        "role": role,
        "role_label": ROLE_LABELS[role],
    }


def _algo_item(raw, symbol, algo_roles, algo_clients):
    algo_id = _int(raw.get("algoId"))
    if algo_id is None or raw.get("symbol") != symbol:
        raise RuntimeError("Respuesta de órdenes condicionales sin confirmar.")
    client_id = raw.get("clientAlgoId") if isinstance(raw.get("clientAlgoId"), str) else None
    role = algo_roles.get(algo_id) or (algo_clients.get(client_id) if client_id else None)
    owner = "own" if role else "external"
    role = role or "external"
    order_type = raw.get("orderType") or raw.get("type") or raw.get("algoType")
    return {
        "kind": "algo",
        "id": algo_id,
        "client_id": client_id,
        "symbol": symbol,
        "side": raw.get("side") if isinstance(raw.get("side"), str) else None,
        "position_side": raw.get("positionSide") if isinstance(raw.get("positionSide"), str) else None,
        "type": order_type if isinstance(order_type, str) else None,
        "status": raw.get("algoStatus") if isinstance(raw.get("algoStatus"), str) else None,
        "price": _text(raw.get("price")),
        "trigger_price": _text(raw.get("triggerPrice")),
        "quantity": _text(raw.get("quantity") if raw.get("quantity") is not None else raw.get("totalQty")),
        "executed_qty": _text(raw.get("executedQty")),
        "average_price": _text(raw.get("avgPrice") if raw.get("avgPrice") is not None else raw.get("actualPrice")),
        "reduce_only": _flag(raw.get("reduceOnly")),
        "close_position": _flag(raw.get("closePosition")),
        "created_at": _timestamp(raw, "bookTime", "createTime", "time", "updateTime"),
        "updated_at": _timestamp(raw, "updateTime", "triggerTime", "bookTime", "createTime"),
        "owner": owner,
        "role": role,
        "role_label": ROLE_LABELS[role],
    }


def _require_symbol(symbol):
    normalized = exchange.normalize_symbol(symbol)
    if not SYMBOL_RE.fullmatch(normalized):
        raise ValueError("Símbolo inválido.")
    return normalized


def classify_orders(symbol, open_orders, open_algos, history_orders, history_algos, *,
                    protection=None, hedge=None, tp=None, entries=None):
    """Clasifica listas ya leídas de Binance. No oculta elementos desconocidos."""
    normalized = _require_symbol(symbol)
    local_entries = entries if entries is not None else _parse_entries(normalized)[0]
    order_roles, algo_roles, order_clients, algo_clients = _ownership(
        normalized, protection, hedge, tp, local_entries,
    )

    def orders(items):
        if not isinstance(items, list):
            raise RuntimeError("Respuesta de órdenes sin confirmar.")
        return [_order_item(raw, normalized, order_roles, order_clients) for raw in items]

    registered = manual_exits.registry(normalized, history=True)

    def algos(items):
        if not isinstance(items, list):
            raise RuntimeError("Respuesta de órdenes condicionales sin confirmar.")
        result = []
        for raw in items:
            item = _algo_item(raw, normalized, algo_roles, algo_clients)
            record = manual_exits.owned(raw, registered)
            if record:
                role = "manual_" + record["role"]
                item.update(owner="own", role=role, role_label=ROLE_LABELS[role])
            result.append(item)
        return result

    open_items = orders(open_orders)
    algo_items = algos(open_algos)
    open_order_ids = {item["id"] for item in open_items}
    open_algo_ids = {item["id"] for item in algo_items}
    history = [
        *[item for item in orders(history_orders) if item["id"] not in open_order_ids],
        *[item for item in algos(history_algos) if item["id"] not in open_algo_ids],
    ]
    history.sort(key=lambda item: item.get("updated_at") or item.get("created_at") or 0, reverse=True)
    return {
        "symbol": normalized,
        "open_orders": open_items,
        "open_algos": algo_items,
        "history": history[:12],
        "entries": local_entries,
    }


async def fetch_symbol_orders(symbol: str) -> dict:
    """Lee Binance y clasifica sin confundir una lectura fallida con «sin órdenes»."""
    normalized = _require_symbol(symbol)
    dry = db.is_dry_run_mode(DRY_RUN)
    if dry:
        return {
            "symbol": normalized, "dry_run": True, "as_of": int(time.time() * 1000),
            "open_orders": [], "open_algos": [], "history": [], "entries": [],
        }
    if not BINANCE_CONFIGURED:
        raise HTTPException(503, "Binance no está configurado para consultar órdenes.")
    started = int(time.time() * 1000)
    filters = await asyncio.to_thread(exchange.binance_cache.get_filters, normalized)
    if not filters:
        raise ValueError(f"Símbolo {normalized} no disponible en Binance Futures.")
    try:
        open_orders, open_algos, history_orders, history_algos = await asyncio.gather(
            exchange.async_get_all_open_orders(normalized),
            exchange.async_open_algos(normalized),
            exchange.async_get_all_orders(normalized, 20),
            exchange.async_get_all_algo_orders(normalized, 20),
        )
    except Exception as exc:
        raise HTTPException(503, "No se pudieron verificar las órdenes en Binance.") from exc

    entries, _, _ = _parse_entries(normalized)
    try:
        result = classify_orders(
            normalized, open_orders, open_algos, history_orders, history_algos,
            protection=db.get_protection(normalized), hedge=db.get_hedge(normalized),
            tp=db.get_tp_monitor(normalized), entries=entries,
        )
    except RuntimeError as exc:
        raise HTTPException(503, str(exc)) from exc
    if not 0 <= time.time() * 1000 - started < 12000:
        raise HTTPException(503, "Lectura de órdenes caducada.")
    return {"dry_run": False, "as_of": started, **result}
