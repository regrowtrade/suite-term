"""Cartera simulada local para el modo DRY RUN.

Ejecuta entradas, recompras límite, cobertura y TP con precios
públicos de mercado en una cartera virtual persistida en SQLite. Nunca
importa binance_service ni escribe fuera de SQLite: sus resultados se
etiquetan como simulación en la terminal.
"""
import asyncio
import json
import time
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation, ROUND_DOWN, ROUND_HALF_UP

import database as db
import journal
import sessions
from config import DRY_RUN_BALANCE
from strategy import calculate_clean_tp

STATE_KEY = "sim:state"
RESET_PHRASE = "REINICIAR SIMULACION"
CENT = Decimal("0.00000001")
DEFAULT_FEE_RATE = Decimal("0.0005")
ROLE_LABELS = {"entry": "Entrada", "rebuy": "Recompra", "coverage": "Cobertura", "tp": "Auto-TP"}
gate = asyncio.Lock()


class SimulationCorrupt(ValueError):
    pass


@asynccontextmanager
async def _transaction():
    """Cartera, contador y diario se confirman o revierten juntos, sin I/O de red."""
    async with gate:
        with db.get_connection() as conn:
            yield conn


def _d(value):
    try:
        number = Decimal(str(value))
    except (InvalidOperation, ValueError, TypeError) as exc:
        raise ValueError("Número simulado inválido.") from exc
    if not number.is_finite():
        raise ValueError("Número simulado inválido.")
    return number


def _q(value):
    return _d(value).quantize(CENT, rounding=ROUND_HALF_UP)


def _fmt(value):
    number = _d(value)
    text = format(number, "f")
    if "." in text:
        text = text.rstrip("0").rstrip(".")
    return text or "0"


def _iso(ms=None):
    return datetime.fromtimestamp((ms if ms is not None else time.time() * 1000) / 1000, timezone.utc).isoformat()


def _now_ms():
    return int(time.time() * 1000)


def default_state():
    balance = _fmt(_d(DRY_RUN_BALANCE))
    return {
        "version": 1,
        "initial_balance": balance,
        "balance": balance,
        "fee_rate": str(DEFAULT_FEE_RATE),
        "seq": 0,
        "positions": [],
        "orders": [],
        "trades": [],
        "last_prices": {},
    }


def _validate_state(state):
    if not isinstance(state, dict) or state.get("version") != 1:
        raise SimulationCorrupt("Estado de simulación ilegible.")
    for key in ("positions", "orders", "trades"):
        if not isinstance(state.get(key), list):
            raise SimulationCorrupt("Estado de simulación ilegible.")
    if not isinstance(state.get("last_prices"), dict):
        raise SimulationCorrupt("Estado de simulación ilegible.")
    try:
        fee = _d(state.get("fee_rate"))
        _d(state.get("balance"))
        initial = _d(state.get("initial_balance"))
        if type(state["seq"]) is not int or state["seq"] < 0:
            raise ValueError
    except (KeyError, ValueError, TypeError) as exc:
        raise SimulationCorrupt("Estado de simulación ilegible.") from exc
    if fee != DEFAULT_FEE_RATE or initial <= 0:
        raise SimulationCorrupt("Estado de simulación ilegible.")
    seen = set()
    for pos in state["positions"]:
        try:
            if (not isinstance(pos, dict) or not pos.get("symbol") or pos["symbol"] in seen
                    or pos.get("direction") not in ("LONG", "SHORT") or not pos.get("entry_client_id")
                    or min(_d(pos[k]) for k in ("qty", "avg_price", "leverage")) <= 0):
                raise ValueError
            seen.add(pos["symbol"])
            _mark_price(state, pos)
        except (KeyError, ValueError, TypeError) as exc:
            raise SimulationCorrupt("Estado de simulación ilegible.") from exc
    ids = set()
    try:
        for order in state["orders"]:
            if (not isinstance(order, dict) or type(order["id"]) is not int
                    or not 0 < order["id"] <= state["seq"] or order["id"] in ids
                    or order["status"] not in ("NEW", "FILLED", "CANCELED")
                    or order["role"] not in ROLE_LABELS or _d(order["quantity"]) <= 0):
                raise ValueError
            ids.add(order["id"])
            if order["status"] == "NEW":
                if order["symbol"] not in seen or order["role"] == "entry":
                    raise ValueError
                if _d(order["trigger_price"] if order["role"] == "coverage" else order["price"]) <= 0:
                    raise ValueError
        for pos in state["positions"]:
            coverage = _orders_for(state, pos["symbol"], "coverage", open_only=True)
            if pos.get("auto_protect"):
                if (len(coverage) != 1 or coverage[0]["trigger_price"] != pos["trigger_price"]
                        or _d(coverage[0]["quantity"]) != _d(pos["qty"])):
                    raise ValueError
            elif pos.get("trigger_price") or _orders_for(state, pos["symbol"], open_only=True):
                raise ValueError
    except (KeyError, ValueError, TypeError) as exc:
        raise SimulationCorrupt("Órdenes simuladas sin verificar.") from exc
    return state


def _read_state():
    raw = db.get_setting(STATE_KEY)
    if raw is None:
        return None
    try:
        state = json.loads(raw)
    except (TypeError, ValueError) as exc:
        raise SimulationCorrupt("Estado de simulación ilegible.") from exc
    return _validate_state(state)


def _load_or_create():
    state = _read_state()
    if state is None:
        state = default_state()
        _save_state(state)
    return state


def _save_state(state, connection=None):
    # Acotar histórico sin eliminar órdenes abiertas.
    if len(state["orders"]) > 200:
        past = sorted((o for o in state["orders"] if o["status"] != "NEW"),
                      key=lambda o: (o["updated_at"], o["id"]))[-200:]
        state["orders"] = past + [o for o in state["orders"] if o["status"] == "NEW"]
    db.set_setting(STATE_KEY, json.dumps(state, allow_nan=False), connection=connection)


def _position(state, symbol):
    return next((pos for pos in state["positions"] if pos["symbol"] == symbol), None)


def _mark_price(state, pos):
    cached = state["last_prices"].get(pos["symbol"])
    if isinstance(cached, dict) and isinstance(cached.get("time"), int) and _d(cached.get("price")) > 0:
        return _d(cached["price"])
    raise SimulationCorrupt("Precio de la cartera virtual ilegible.")


def _fresh_mark(state, pos):
    row = state["last_prices"][pos["symbol"]]
    if row.get("source") != "market" or not -1500 <= _now_ms() - row["time"] < 10000:
        raise ValueError(f"{pos['symbol']}: espera una cotización pública reciente para cerrar.")
    return _mark_price(state, pos)


def _reserved_plan(state, pos):
    qty = _d(pos["qty"])
    cost = qty * _d(pos["avg_price"])
    for order in _orders_for(state, pos["symbol"], "rebuy", open_only=True):
        qty += _d(order["quantity"])
        cost += _d(order["quantity"]) * _d(order["price"])
    opposite = qty * _d(pos["trigger_price"]) if pos.get("trigger_price") else Decimal(0)
    return (cost + opposite) / _d(pos["leverage"]), abs(cost - opposite)


def _sign(direction):
    return Decimal(1) if direction == "LONG" else Decimal(-1)


def _unrealized(pos, mark):
    return (_d(mark) - _d(pos["avg_price"])) * _d(pos["qty"]) * _sign(pos["direction"])


def _account_snapshot(state):
    wallet = _d(state["balance"])
    initial_margin = Decimal(0)
    unrealized = Decimal(0)
    for pos in state["positions"]:
        mark = _mark_price(state, pos)
        initial_margin += _reserved_plan(state, pos)[0]
        unrealized += _unrealized(pos, mark)
    margin_balance = wallet + unrealized
    available = max(Decimal(0), margin_balance - initial_margin)
    return {
        "walletBalance": float(_q(wallet)),
        "availableBalance": float(_q(available)),
        "availableExact": _fmt(available),
        "marginBalance": float(_q(margin_balance)),
        "initialMargin": float(_q(initial_margin)),
        "unrealizedProfit": float(_q(unrealized)),
        "marginRatio": round(float(initial_margin / margin_balance * 100), 2) if margin_balance > 0 else None,
    }


def _exposure(state):
    gross = net = risk = Decimal(0)
    unknown = False
    for pos in state["positions"]:
        mark = _mark_price(state, pos)
        notional = _d(pos["qty"]) * mark
        gross += notional
        net += notional * _sign(pos["direction"])
        trigger = pos.get("trigger_price")
        if not trigger or _d(trigger) <= 0:
            unknown = True
        else:
            risk += _reserved_plan(state, pos)[1]
    return {
        "gross": _fmt(gross),
        "net": _fmt(net),
        "open": None if unknown else _fmt(risk),
    }


def _order_view(order):
    return {
        "id": int(order["id"]),
        "symbol": order["symbol"],
        "kind": order.get("kind", "order"),
        "role": order.get("role", "entry"),
        "role_label": ROLE_LABELS.get(order.get("role"), "Orden"),
        "side": order.get("side"),
        "position_side": order.get("position_side"),
        "type": order.get("type"),
        "status": order.get("status"),
        "price": order.get("price"),
        "trigger_price": order.get("trigger_price"),
        "quantity": order.get("quantity"),
        "executed_qty": order.get("executed_qty"),
        "average_price": order.get("average_price"),
        "reduce_only": bool(order.get("reduce_only", False)),
        "close_position": bool(order.get("close_position", False)),
        "created_at": order.get("created_at"),
        "updated_at": order.get("updated_at"),
    }


def _orders_for(state, symbol, role=None, open_only=False):
    rows = [
        order for order in state["orders"]
        if order.get("symbol") == symbol and (role is None or order.get("role") == role)
        and (not open_only or order.get("status") == "NEW")
    ]
    return rows


def _positions_snapshot(state):
    result = []
    for pos in state["positions"]:
        symbol, direction = pos["symbol"], pos["direction"]
        mark = _mark_price(state, pos)
        qty = _d(pos["qty"])
        avg = _d(pos["avg_price"])
        unrealized = _unrealized(pos, mark)
        leverage = int(_d(pos["leverage"]))
        open_orders = [o for o in state["orders"] if o.get("symbol") == symbol and o.get("status") == "NEW"]
        coverage = next((o for o in open_orders if o.get("role") == "coverage"), None)
        tp_order = next((o for o in open_orders if o.get("role") == "tp"), None)
        trigger = _d(pos["trigger_price"]) if pos.get("trigger_price") else None
        protection = None
        if trigger:
            entry_orders = _orders_for(state, symbol, "entry")
            buy_orders = _orders_for(state, symbol, "rebuy")
            protection = {
                "confirmed": coverage is not None,
                "exit_strategy": None,
                "symbol": symbol,
                "direction": direction,
                "risk_pct": float(pos.get("risk_pct", 0) or 0),
                "risk_usd": float(_q(_reserved_plan(state, pos)[1])),
                "dist_pct": float(pos.get("dist_pct", 0) or 0),
                "num_recompras": int(pos.get("num_recompras", 0) or 0),
                "entry_price": float(_d(pos.get("entry_price", avg))),
                "entry_qty": float(_d(pos.get("entry_qty", qty))),
                "total_qty": float(qty),
                "avg_price": float(avg),
                "trigger_price": float(trigger),
                "entry_order_ids": [int(o["id"]) for o in entry_orders],
                "recompra_order_ids": [int(o["id"]) for o in buy_orders],
                "protection_order_id": int(coverage["id"]) if coverage else None,
                "working_type": pos.get("working_type", "MARK_PRICE"),
                "rearm_pending": 0,
                "clean_tp_enabled": 1 if tp_order else 0,
                "status": "ACTIVE",
                "created_at": pos["opened_at"],
                "updated_at": _iso(int(pos.get("updated_at", _now_ms()))),
            }
        tp = None
        if tp_order and avg > 0:
            tp_price = _d(tp_order["price"])
            pct = ((tp_price / avg) - 1) * 100 if direction == "LONG" else (1 - (tp_price / avg)) * 100
            tp = {
                "confirmed": True,
                "symbol": symbol,
                "side": direction,
                "take_profit": float(_q(pct)),
                "order_id": int(tp_order["id"]),
                "entry_price": float(avg),
                "mode": "clean",
                "status": "ACTIVE",
            }
        leg = {
            "symbol": symbol,
            "side": direction,
            "positionSide": direction,
            "amount": float(qty),
            "entryPrice": float(avg),
            "markPrice": float(mark),
            "liquidationPrice": None,
            "unrealizedProfit": float(_q(unrealized)),
            "leverage": leverage,
            "notional": float(_q(abs(qty * mark))),
        }
        result.append({
            "symbol": symbol,
            "long": leg if direction == "LONG" else None,
            "short": leg if direction == "SHORT" else None,
            "unrealizedProfit": float(_q(unrealized)),
            "markPrice": float(mark),
            "leverage": leverage,
            "phase": "PROTECTED" if protection and protection["confirmed"] else "UNPROTECTED",
            "protection": protection,
            "hedge": None,
            "tp": tp,
            "openOrdersCount": len(open_orders),
            "simulated": True,
        })
    return result


def snapshot_view():
    state = _load_or_create()
    now = _now_ms()
    prices = {p["symbol"]: state["last_prices"][p["symbol"]] for p in state["positions"]}
    stale = [symbol for symbol, row in prices.items() if not -1500 <= now - row["time"] < 10000]
    account = _account_snapshot(state)
    positions = _positions_snapshot(state)
    orders = sorted(state["orders"], key=lambda o: (o.get("updated_at") or 0, o.get("id") or 0), reverse=True)
    trades = sorted(state["trades"], key=lambda t: t.get("closed_at") or "", reverse=True)
    return {
        "account": account,
        "positions": positions,
        "exposure": _exposure(state),
        "active_counts": {
            "positions": len(positions),
            "protections": sum(1 for p in positions if p.get("protection")),
            "hedges": 0,
            "tp_monitors": sum(1 for p in positions if p.get("tp")),
        },
        "simulation": {
            "stale_symbols": stale,
            "awaiting_quotes": [sym for sym, row in prices.items() if row.get("source") != "market"],
            "oldest_price_at": min((row["time"] for row in prices.values()), default=None),
            "initial_balance": str(state["initial_balance"]),
            "balance": str(state["balance"]),
            "equity": _fmt(_d(account["marginBalance"])),
            "available": _fmt(_d(account["availableBalance"])),
            "fee_rate": str(state["fee_rate"]),
            "open_orders": [_order_view(o) for o in orders if o.get("status") == "NEW"],
            "history": [_order_view(o) for o in orders if o.get("status") != "NEW"][:20],
            "trades": trades[:20],
        },
    }


def account_summary():
    return _account_snapshot(_load_or_create())


def exposure():
    return _exposure(_load_or_create())


def active_symbols():
    try:
        state = _read_state()
    except SimulationCorrupt:
        return []
    if not state:
        return []
    return sorted({pos["symbol"] for pos in state["positions"]})


def _new_order(state, now_ms, **fields):
    state["seq"] = int(state.get("seq", 0)) + 1
    order = {
        "id": state["seq"],
        "created_at": now_ms,
        "updated_at": now_ms,
        "executed_qty": "0",
        "average_price": None,
        **fields,
    }
    state["orders"].append(order)
    return order


def _resize_orders(state, pos, now_ms):
    symbol = pos["symbol"]
    qty = _d(pos["qty"])
    trigger = pos.get("trigger_price")
    avg = _d(pos["avg_price"])
    for order in _orders_for(state, symbol, "coverage", open_only=True):
        order["quantity"] = _fmt(qty)
        order["updated_at"] = now_ms
    for order in _orders_for(state, symbol, "tp", open_only=True):
        if trigger:
            clean = calculate_clean_tp(pos["direction"], float(avg), float(_d(trigger)), rr=1.5)
        else:
            clean = None
        if clean and _d(clean["price"]) > 0:
            order["price"] = _fmt(_q(clean["price"]))
            order["quantity"] = _fmt(qty)
            order["updated_at"] = now_ms
        else:
            order["status"] = "CANCELED"
            order["updated_at"] = now_ms
    pos["updated_at"] = now_ms


def _record_trade(state, pos, close_qty, exit_price, reason, now_ms):
    before = _d(pos["qty"])
    avg = _d(pos["avg_price"])
    close = _d(close_qty)
    mark = _d(exit_price)
    fee_rate = _d(state["fee_rate"])
    gross = (mark - avg) * close if pos["direction"] == "LONG" else (avg - mark) * close
    exit_fee = mark * close * fee_rate
    fees_paid = _d(pos.get("fees_paid", "0"))
    fee_share = fees_paid * close / before if before > 0 else Decimal(0)
    net = gross - exit_fee - fee_share
    state["balance"] = _fmt(_q(_d(state["balance"]) + gross - exit_fee))
    state["seq"] = int(state.get("seq", 0)) + 1
    trade = {
        "id": f"sim-trade-{state['seq']}",
        "symbol": pos["symbol"],
        "direction": pos["direction"],
        "qty": _fmt(close),
        "entry_price": _fmt(avg),
        "exit_price": _fmt(mark),
        "gross_pnl": _fmt(_q(gross)),
        "fees": _fmt(_q(exit_fee + fee_share)),
        "net_pnl": _fmt(_q(net)),
        "reason": reason,
        "opened_at": pos["opened_at"],
        "closed_at": _iso(now_ms),
    }
    state["trades"].append(trade)
    state["trades"] = state["trades"][-200:]
    return trade, fee_share, exit_fee


def _cancel_remaining(state, symbol, now_ms, reason="CANCELED"):
    for order in state["orders"]:
        if order.get("symbol") == symbol and order.get("status") == "NEW":
            order["status"] = "CANCELED"
            order["updated_at"] = now_ms


def _apply_full_close(state, pos, exit_price, reason, now_ms, account, *, order=None, connection):
    qty = _d(pos["qty"])
    trade, _, _ = _record_trade(state, pos, qty, exit_price, reason, now_ms)
    if order is not None:
        order["status"] = "FILLED"
        order["executed_qty"] = _fmt(qty)
        order["average_price"] = _fmt(exit_price)
        order["updated_at"] = now_ms
    state["positions"].remove(pos)
    state["last_prices"].pop(pos["symbol"], None)
    _cancel_remaining(state, pos["symbol"], now_ms)
    label = {"TP": "TP simulado ejecutado", "SL": "Cobertura simulada ejecutada",
             "MANUAL": "Cierre simulado ejecutado"}.get(reason, f"Cierre simulado {reason}")
    detail = f"{pos['direction']} {_fmt(qty)} {pos['symbol']} @ {_fmt(exit_price)} · neto {trade['net_pnl']} USDT (simulación)."
    journal.record(
        account, "SIMULATION", "warning" if reason == "SL" else "success", label, detail,
        symbol=pos["symbol"], payload={"event": f"SIM_CLOSE_{reason}", "trade": trade}, connection=connection,
    )
    return {
        "severity": "warning" if reason == "SL" else "success",
        "title": label, "message": detail, "symbol": pos["symbol"],
        "payload": {"event": f"SIM_CLOSE_{reason}", "net_pnl": trade["net_pnl"]},
    }


def _process_tick(state, pos, price, now_ms, account, connection):
    """Procesa un precio para una posición existente. Devuelve eventos."""
    events = []
    symbol = pos["symbol"]
    price = _d(price)
    state["last_prices"][symbol] = {"price": _fmt(price), "time": now_ms, "source": "market"}
    pos["updated_at"] = now_ms
    fee_rate = _d(state["fee_rate"])

    # Recompras límite: primero se llenan si el precio cruza su nivel.
    for order in list(_orders_for(state, symbol, "rebuy", open_only=True)):
        limit_price = _d(order["price"])
        crosses = price <= limit_price if order["side"] == "BUY" else price >= limit_price
        if not crosses:
            continue
        fill_qty = _d(order["quantity"])
        if fill_qty <= 0:
            continue
        fee = limit_price * fill_qty * fee_rate
        state["balance"] = _fmt(_q(_d(state["balance"]) - fee))
        before_qty = _d(pos["qty"])
        before_avg = _d(pos["avg_price"])
        new_qty = before_qty + fill_qty
        new_avg = (before_qty * before_avg + fill_qty * limit_price) / new_qty
        pos["qty"] = _fmt(new_qty)
        pos["avg_price"] = _fmt(new_avg)
        pos["fees_paid"] = _fmt(_d(pos.get("fees_paid", "0")) + fee)
        order["status"] = "FILLED"
        order["executed_qty"] = _fmt(fill_qty)
        order["average_price"] = _fmt(limit_price)
        order["updated_at"] = now_ms
        _resize_orders(state, pos, now_ms)
        detail = f"{_fmt(fill_qty)} {symbol} @ {_fmt(limit_price)} · promedio {_fmt(new_avg)} (simulación)."
        journal.record(
            account, "SIMULATION", "info", "Recompra simulada ejecutada", detail,
            symbol=symbol, payload={"event": "SIM_REBUY_FILLED", "price": _fmt(limit_price), "qty": _fmt(fill_qty)},
            connection=connection,
        )
        events.append({
            "severity": "info", "title": "Recompra simulada ejecutada", "message": detail,
            "symbol": symbol, "payload": {"event": "SIM_REBUY_FILLED"},
        })

    trigger = pos.get("trigger_price")
    if trigger:
        trigger_price = _d(trigger)
        stop_hit = price <= trigger_price if pos["direction"] == "LONG" else price >= trigger_price
        if stop_hit:
            exit_price = min(price, trigger_price) if pos["direction"] == "LONG" else max(price, trigger_price)
            coverage = next(iter(_orders_for(state, symbol, "coverage", open_only=True)), None)
            events.append(_apply_full_close(
                state, pos, exit_price, "SL", now_ms, account, order=coverage, connection=connection,
            ))
            return events

    tp_order = next(iter(_orders_for(state, symbol, "tp", open_only=True)), None)
    if tp_order:
        tp_price = _d(tp_order["price"])
        tp_hit = price >= tp_price if pos["direction"] == "LONG" else price <= tp_price
        if tp_hit:
            events.append(_apply_full_close(
                state, pos, tp_price, "TP", now_ms, account, order=tp_order, connection=connection,
            ))
    return events


async def open_entry(plan, req, client_id, account="Simulación"):
    async with _transaction() as conn:
        state = _load_or_create()
        symbol = plan["symbol"]
        if _position(state, symbol):
            raise ValueError(f"Ya hay una posición simulada en {symbol}.")
        direction = req.direction
        entry = _d(plan["entry_price"])
        entry_qty = _d(plan["entry_qty"])
        leverage = int(plan["leverage"])
        if entry <= 0 or entry_qty <= 0 or leverage < 1:
            raise ValueError("Plan simulado inválido.")
        now = _now_ms()
        fee_rate = _d(state["fee_rate"])
        entry_fee = entry * entry_qty * fee_rate
        state["balance"] = _fmt(_q(_d(state["balance"]) - entry_fee))
        if _d(state["balance"]) < 0:
            raise ValueError("Saldo simulado insuficiente.")
        pos = {
            "symbol": symbol,
            "direction": direction,
            "entry_price": _fmt(entry),
            "entry_qty": _fmt(entry_qty),
            "qty": _fmt(entry_qty),
            "avg_price": _fmt(entry),
            "leverage": str(leverage),
            "risk_pct": _fmt(req.risk_pct),
            "dist_pct": _fmt(req.dist_pct),
            "trigger_price": _fmt(plan["trigger_price"]) if req.auto_protect and plan.get("trigger_price") else None,
            "working_type": req.working_type,
            "auto_protect": bool(req.auto_protect),
            "num_recompras": int(req.num_recompras) if req.auto_protect else 0,
            "opened_at": _iso(now),
            "updated_at": now,
            "fees_paid": _fmt(entry_fee),
            "entry_client_id": client_id,
        }
        state["positions"].append(pos)
        state["last_prices"][symbol] = {"price": _fmt(entry), "time": now, "source": "fill"}
        side = "BUY" if direction == "LONG" else "SELL"
        opposite = "SELL" if direction == "LONG" else "BUY"
        _new_order(
            state, now, symbol=symbol, kind="order", role="entry", side=side, position_side=direction,
            type=req.order_type, status="FILLED", price=_fmt(entry), trigger_price=None,
            quantity=_fmt(entry_qty), executed_qty=_fmt(entry_qty), average_price=_fmt(entry),
        )
        if req.auto_protect:
            for index, level in enumerate(plan["levels"][1:], 1):
                _new_order(
                    state, now, symbol=symbol, kind="order", role="rebuy", side=side, position_side=direction,
                    type="LIMIT", status="NEW", price=_fmt(level["price"]), trigger_price=None,
                    quantity=_fmt(level["qty"]),
                )
            if pos["trigger_price"]:
                _new_order(
                    state, now, symbol=symbol, kind="algo", role="coverage", side=opposite,
                    position_side=("SHORT" if direction == "LONG" else "LONG"), type="STOP_MARKET",
                    status="NEW", price=None, trigger_price=pos["trigger_price"],
                    quantity=_fmt(entry_qty),
                )
            clean_tp = plan.get("clean_tp")
            if clean_tp and _d(clean_tp.get("price", 0)) > 0:
                _new_order(
                    state, now, symbol=symbol, kind="order", role="tp", side=opposite,
                    position_side=direction, type="LIMIT", status="NEW", price=_fmt(_q(clean_tp["price"])),
                    trigger_price=None, quantity=_fmt(entry_qty), reduce_only=True,
                )
        if not sessions.record_entry(account, client_id, symbol, connection=conn):
            raise ValueError("Solicitud simulada repetida o sesión sin verificar.")
        _save_state(state, conn)
        detail = f"{direction} {_fmt(entry_qty)} {symbol} @ {_fmt(entry)} · {leverage}x · cartera virtual."
        journal.record(
            account, "SIMULATION", "success", "Entrada simulada abierta", detail,
            symbol=symbol, payload={"event": "SIM_ENTRY_OPENED", "client_id": client_id}, connection=conn,
        )
        opened = next(item for item in _positions_snapshot(state) if item["symbol"] == symbol)
    return {"opened": True, "position": opened}


async def preview_close(target, account="Simulación"):
    async with gate:
        state = _load_or_create()
        positions = state["positions"]
        if not positions:
            raise ValueError("No hay posiciones simuladas para cerrar.")
        scope = target.get("scope")
        symbol = target.get("symbol")
        leg = target.get("leg")
        percent = target.get("percent")
        quantity = target.get("quantity")
        if scope == "CANCEL":
            raise ValueError("La simulación no tiene entradas pendientes que cancelar.")
        if scope == "LEG":
            if not symbol or not leg or (percent is None) == (quantity is None):
                raise ValueError("Indica símbolo, pata y porcentaje o cantidad.")
            matches = [p for p in positions if p["symbol"] == symbol and p["direction"] == leg]
        elif scope == "SYMBOL":
            if not symbol or leg or percent is not None or quantity is not None:
                raise ValueError("Alcance de cierre simulado ambiguo.")
            matches = [p for p in positions if p["symbol"] == symbol]
        elif scope == "ACCOUNT":
            if symbol or leg or percent is not None or quantity is not None:
                raise ValueError("Alcance de cierre simulado ambiguo.")
            matches = list(positions)
        else:
            raise ValueError("Alcance de cierre simulado inválido.")
        if not matches:
            raise ValueError("No hay posiciones simuladas para esta acción.")
        rows = []
        fee_rate = _d(state["fee_rate"])
        for pos in matches:
            before = _d(pos["qty"])
            if scope == "LEG":
                if quantity is not None:
                    close = _d(quantity)
                    if close > before:
                        raise ValueError(f"{pos['symbol']}: la cantidad supera la posición simulada.")
                else:
                    close = (before * _d(percent) / 100).quantize(CENT, rounding=ROUND_DOWN)
                if close <= 0:
                    raise ValueError(f"{pos['symbol']}: cantidad de cierre simulada inválida.")
            else:
                close = before
            after = before - close
            mark = _fresh_mark(state, pos)
            avg = _d(pos["avg_price"])
            gross = (mark - avg) * close if pos["direction"] == "LONG" else (avg - mark) * close
            fee = mark * close * fee_rate
            entry_fee = _d(pos["fees_paid"]) * close / before
            net = gross - fee - entry_fee
            rows.append({
                "symbol": pos["symbol"],
                "leg": pos["direction"],
                "entry_client_id": pos["entry_client_id"],
                "before": _fmt(before),
                "close": _fmt(close),
                "after": _fmt(after),
                "mark_price": _fmt(mark),
                "average_price": _fmt(avg),
                "estimated_pnl": _fmt(_q(net)),
                "estimated_fee": _fmt(_q(fee)),
                "entry_fee": _fmt(_q(entry_fee)),
            })
        return {
            "mode": "SIM", "scope": scope, "rows": rows,
            "total_estimated_pnl": _fmt(_q(sum(_d(row["estimated_pnl"]) for row in rows))),
        }


async def execute_close(rows, account="Simulación", *, scope=None):
    async with _transaction() as conn:
        state = _load_or_create()
        if scope == "ACCOUNT" and len(state["positions"]) != len(rows):
            raise ValueError("La cartera simulada cambió. Vuelve a preparar el cierre.")
        now = _now_ms()
        results = []
        for row in rows:
            pos = _position(state, row["symbol"])
            if (not pos or pos["direction"] != row["leg"] or _d(pos["qty"]) != _d(row["before"])
                    or pos["entry_client_id"] != row["entry_client_id"] or pos["avg_price"] != row["average_price"]):
                raise ValueError("La posición simulada cambió. Vuelve a preparar el cierre.")
            close = _d(row["close"])
            before = _d(row["before"])
            if close <= 0 or close > before:
                raise ValueError("Cantidad de cierre simulada inválida.")
            exit_price = _d(row["mark_price"])
            if _fresh_mark(state, pos) != exit_price:
                raise ValueError("El precio simulado cambió. Vuelve a preparar el cierre.")
            if close == before:
                trade, _, _ = _record_trade(state, pos, close, exit_price, "MANUAL", now)
                state["positions"].remove(pos)
                state["last_prices"].pop(pos["symbol"], None)
                _cancel_remaining(state, pos["symbol"], now)
            else:
                trade, fee_share, _ = _record_trade(state, pos, close, exit_price, "MANUAL", now)
                pos["qty"] = _fmt(before - close)
                pos["fees_paid"] = _fmt(_d(pos.get("fees_paid", "0")) - fee_share)
                pos["updated_at"] = now
                _resize_orders(state, pos, now)
            detail = (
                f"{row['leg']} {row['close']} {row['symbol']} @ {row['mark_price']} · "
                f"neto {trade['net_pnl']} USDT (simulación)."
            )
            journal.record(
                account, "SIMULATION", "info",
                "Cierre simulado parcial" if close < before else "Cierre simulado ejecutado",
                detail, symbol=row["symbol"], payload={"event": "SIM_CLOSE_MANUAL", "trade": trade},
                connection=conn,
            )
            results.append({
                "symbol": row["symbol"], "leg": row["leg"], "close": row["close"],
                "after": row["after"], "realized_pnl": trade["net_pnl"],
                "message": detail,
            })
        _save_state(state, conn)
        return {
            "status": "VERIFIED", "updated_at": _iso(now), "rows": results,
            "message": f"Cierre simulado verificado para {len(results)} {'posición' if len(results) == 1 else 'posiciones'}.",
        }


async def process_quotes(quotes, account="Simulación"):
    """Actualiza precios y ejecuta recompras/cobertura/TP simulados."""
    async with _transaction() as conn:
        state = _load_or_create()
        events = []
        changed = False
        now = _now_ms()
        for quote in quotes:
            if not isinstance(quote, dict):
                continue
            symbol = quote.get("symbol")
            pos = _position(state, symbol)
            if not pos:
                continue
            try:
                price = _d(quote.get("price"))
            except ValueError:
                continue
            timestamp = quote.get("time")
            previous = state["last_prices"][symbol]
            if (price <= 0 or type(timestamp) is not int or not -1500 <= now - timestamp < 10000
                    or timestamp < previous["time"]
                    or (timestamp == previous["time"] and previous.get("source") == "market")):
                continue
            changed = True
            events.extend(_process_tick(state, pos, price, timestamp, account, conn))
        if changed:
            _save_state(state, conn)
        return events


async def reset(confirmation, account="Simulación"):
    if confirmation != RESET_PHRASE:
        raise PermissionError("Confirmación de reinicio incorrecta.")
    async with _transaction() as conn:
        state = default_state()
        _save_state(state, conn)
        sessions.reset(account, state["initial_balance"], sessions.RESET_PHRASE, connection=conn)
        journal.record(
            account, "SIMULATION", "warning", "Cartera simulada reiniciada",
            f"Saldo inicial {state['initial_balance']} USDT · comisión simulada {state['fee_rate']}.",
            payload={"event": "SIM_RESET"}, connection=conn,
        )
    return snapshot_view()
