"""Cartera simulada local para el modo DRY RUN (Fase 6E: simulación avanzada).

Ejecuta entradas (MARKET o LIMIT pendiente hasta cruce), recompras límite con
llenados parciales configurables, Hedge Mode virtual con ambas patas, trailing,
descarga en break even con rearme, desmonte de cobertura virtual, reducciones
parciales con cobertura residual y comisiones/deslizamiento configurables.

Aislamiento absoluto: nunca importa binance_service ni escribe fuera de SQLite.
Sus aproximaciones se documentan explícitamente y sus resultados se etiquetan
siempre como simulación en la terminal.
"""
import asyncio
import json
import time
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation, ROUND_DOWN, ROUND_HALF_UP
from uuid import uuid4

import database as db
import journal
import sessions
from config import DRY_RUN_BALANCE
from strategy import (
    calculate_clean_tp,
    distancia_pct,
    calcular_ordenes,
    calcular_sl_conservador,
    round_price,
    round_quantity,
)

STATE_KEY = "sim:state"
RESET_PHRASE = "REINICIAR SIMULACION"
CENT = Decimal("0.00000001")
DEFAULT_FEE_RATE = Decimal("0.0005")
MAX_FEE_RATE = Decimal("0.01")
MAX_SLIPPAGE_BPS = Decimal("200")
ROLE_LABELS = {
    "entry": "Entrada",
    "rebuy": "Recompra",
    "coverage": "Cobertura",
    "tp": "Auto-TP",
    "manual_tp": "TP manual",
    "manual_sl": "SL manual",
    "grid": "Grilla desmonte",
    "hedge_sl": "SL desmonte",
    "hedge_tp": "TP desmonte",
}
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


def default_config():
    return {
        "preset": "default",
        "pending_limit": False,
        "hedge_mode": False,
        "slippage_bps": "0",
        "partial_fill_pct": 100,
        "preserve_residual_coverage": False,
        "funding_rate_bps": "0",
        "latency_ms": 0,
    }


STRATEGY_SIM_PRESET = {
    "preset": "strategy",
    "pending_limit": True,
    "hedge_mode": True,
    "slippage_bps": "5",
    "partial_fill_pct": 100,
    "preserve_residual_coverage": True,
    "fee_rate": "0.0005",
    "funding_rate_bps": "0",
    "latency_ms": 0,
}


def _cfg(state):
    raw = state.get("config")
    base = default_config()
    if isinstance(raw, dict):
        for key in base:
            if key in raw:
                base[key] = raw[key]
    return base


def _apply_slippage(price, side, state):
    """Aplica deslizamiento adverso configurado en bps a órdenes de mercado/cobertura/cierre."""
    slip_bps = _d(_cfg(state)["slippage_bps"])
    if slip_bps <= 0:
        return _d(price)
    factor = slip_bps / Decimal("10000")
    return _q(_d(price) * (Decimal(1) + factor)) if side == "BUY" else _q(_d(price) * (Decimal(1) - factor))


def default_state():
    balance = _fmt(_d(DRY_RUN_BALANCE))
    return {
        "version": 1,
        "generation": uuid4().hex,
        "initial_balance": balance,
        "balance": balance,
        "fee_rate": str(DEFAULT_FEE_RATE),
        "config": default_config(),
        "seq": 0,
        "positions": [],
        "orders": [],
        "hedges": {},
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
    if "hedges" in state and not isinstance(state.get("hedges"), dict):
        raise SimulationCorrupt("Estado de simulación ilegible.")
    try:
        fee = _d(state.get("fee_rate"))
        _d(state.get("balance"))
        initial = _d(state.get("initial_balance"))
        if type(state["seq"]) is not int or state["seq"] < 0:
            raise ValueError
        cfg = _cfg(state)
        slip = _d(cfg["slippage_bps"])
        partial = int(cfg["partial_fill_pct"])
        if not Decimal(0) <= slip <= MAX_SLIPPAGE_BPS or not 10 <= partial <= 100:
            raise ValueError
    except (KeyError, ValueError, TypeError) as exc:
        raise SimulationCorrupt("Estado de simulación ilegible.") from exc
    if not Decimal(0) <= fee <= MAX_FEE_RATE or initial <= 0:
        raise SimulationCorrupt("Estado de simulación ilegible.")
    seen_legs = set()
    seen_symbols = set()
    for pos in state["positions"]:
        try:
            if (not isinstance(pos, dict) or not pos.get("symbol")
                    or pos.get("direction") not in ("LONG", "SHORT")
                    or (pos["symbol"], pos["direction"]) in seen_legs
                    or not pos.get("entry_client_id")
                    or min(_d(pos[k]) for k in ("qty", "avg_price", "leverage")) <= 0):
                raise ValueError
            seen_legs.add((pos["symbol"], pos["direction"]))
            seen_symbols.add(pos["symbol"])
            _mark_price(state, pos)
        except (KeyError, ValueError, TypeError) as exc:
            raise SimulationCorrupt("Estado de simulación ilegible.") from exc
    ids = set()
    try:
        for order in state["orders"]:
            if (not isinstance(order, dict) or type(order["id"]) is not int
                    or not 0 < order["id"] <= state["seq"] or order["id"] in ids
                    or order["status"] not in ("NEW", "PARTIALLY_FILLED", "FILLED", "CANCELED")
                    or order["role"] not in ROLE_LABELS or _d(order["quantity"]) <= 0):
                raise ValueError
            ids.add(order["id"])
            if order["status"] in ("NEW", "PARTIALLY_FILLED"):
                if order["role"] == "entry":
                    if _d(order.get("price")) <= 0:
                        raise ValueError
                    continue
                if order["symbol"] not in seen_symbols:
                    raise ValueError
                if order["role"] in ("manual_sl", "manual_tp"):
                    leg = _position(state, order["symbol"], order["position_side"])
                    if (not leg or not order["reduce_only"] or _d(order["quantity"]) > _d(leg["qty"])
                            or order["side"] != ("SELL" if leg["direction"] == "LONG" else "BUY")):
                        raise ValueError
                if _d(order["trigger_price"] if order["kind"] == "algo" else order["price"]) <= 0:
                    raise ValueError
        for pos in state["positions"]:
            sym = pos["symbol"]
            legs_for_sym = [p for p in state["positions"] if p["symbol"] == sym]
            if len(legs_for_sym) > 1:
                continue
            coverage = _orders_for(state, sym, "coverage", open_only=True)
            if pos.get("auto_protect"):
                if len(coverage) != 1 or coverage[0]["trigger_price"] != pos["trigger_price"]:
                    raise ValueError
                if not pos.get("residual_review") and _d(coverage[0]["quantity"]) != _d(pos["qty"]):
                    raise ValueError
            elif pos.get("trigger_price") or [
                o for o in _orders_for(state, sym, open_only=True)
                if o["role"] not in ("entry", "grid", "hedge_sl", "hedge_tp", "manual_sl", "manual_tp")
            ]:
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
    # Acotar histórico sin eliminar órdenes abiertas/parciales.
    if len(state["orders"]) > 200:
        past = sorted((o for o in state["orders"] if o["status"] not in ("NEW", "PARTIALLY_FILLED")),
                      key=lambda o: (o["updated_at"], o["id"]))[-200:]
        state["orders"] = past + [o for o in state["orders"] if o["status"] in ("NEW", "PARTIALLY_FILLED")]
    db.set_setting(STATE_KEY, json.dumps(state, allow_nan=False), connection=connection)


def _positions_for(state, symbol):
    return [pos for pos in state["positions"] if pos["symbol"] == symbol]


def _position(state, symbol, direction=None):
    for pos in state["positions"]:
        if pos["symbol"] == symbol and (direction is None or pos["direction"] == direction):
            return pos
    return None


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
    legs = _positions_for(state, pos["symbol"])
    if len(legs) == 2:
        # En Hedge Mode virtual ambas patas están abiertas: reservar su margen real.
        qty = _d(pos["qty"])
        cost = qty * _d(pos["avg_price"])
        return cost / _d(pos["leverage"]), Decimal(0)
    qty = _d(pos["qty"])
    cost = qty * _d(pos["avg_price"])
    for order in _orders_for(state, pos["symbol"], "rebuy", open_only=True):
        rem = _d(order["quantity"]) - _d(order.get("executed_qty", "0"))
        if rem > 0:
            qty += rem
            cost += rem * _d(order["price"])
    opposite = qty * _d(pos["trigger_price"]) if pos.get("trigger_price") else Decimal(0)
    loss = abs(cost - opposite)
    if pos.get("manual_stop") and not _cfg(state)["hedge_mode"]:
        loss = max(Decimal(0), _sign(pos["direction"]) * (cost - opposite))
    return (cost + opposite) / _d(pos["leverage"]), loss


def _reserved_pending_entry(order):
    plan = order.get("plan") or {}
    rem_entry = _d(order["quantity"]) - _d(order.get("executed_qty", "0"))
    if rem_entry <= 0:
        return Decimal(0), Decimal(0)
    price = _d(order["price"])
    lev = _d(plan.get("leverage", 10))
    cost = rem_entry * price
    qty = rem_entry
    for lvl in (plan.get("levels") or [])[1:]:
        q = _d(lvl["qty"])
        qty += q
        cost += q * _d(lvl["price"])
    trigger = plan.get("trigger_price")
    opposite = qty * _d(trigger) if plan.get("auto_protect") and trigger else Decimal(0)
    return (cost + opposite) / lev, abs(cost - opposite) if plan.get("auto_protect") and trigger else Decimal(0)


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
    for order in state["orders"]:
        if order.get("role") == "entry" and order.get("status") in ("NEW", "PARTIALLY_FILLED"):
            if not _position(state, order["symbol"]):
                initial_margin += _reserved_pending_entry(order)[0]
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
    by_sym = {}
    for pos in state["positions"]:
        by_sym.setdefault(pos["symbol"], []).append(pos)
    for sym, legs in by_sym.items():
        for pos in legs:
            mark = _mark_price(state, pos)
            notional = _d(pos["qty"]) * mark
            gross += notional
            net += notional * _sign(pos["direction"])
        if len(legs) == 2:
            hedge = (state.get("hedges") or {}).get(sym)
            if hedge and hedge.get("status") == "ACTIVE" and hedge.get("perdida_max_usd"):
                risk += _d(hedge["perdida_max_usd"])
            else:
                # Posición cubierta: diferencia bloqueada + desbalance de patas.
                p_long = next((p for p in legs if p["direction"] == "LONG"), None)
                p_short = next((p for p in legs if p["direction"] == "SHORT"), None)
                if p_long and p_short and _d(p_long["qty"]) == _d(p_short["qty"]):
                    locked = (_d(p_short["avg_price"]) - _d(p_long["avg_price"])) * _d(p_long["qty"])
                    risk += max(Decimal(0), -locked)
                else:
                    unknown = True
        else:
            pos = legs[0]
            trigger = pos.get("trigger_price")
            stops = _orders_for(state, sym, "manual_sl", open_only=True)
            if len(stops) == 1 and _d(stops[0]["quantity"]) == _d(pos["qty"]):
                loss = (_d(pos["avg_price"]) - _d(stops[0]["trigger_price"])) * _sign(pos["direction"])
                risk += max(Decimal(0), loss * _d(pos["qty"]))
            elif not trigger or _d(trigger) <= 0 or pos.get("residual_review"):
                unknown = True
            else:
                risk += _reserved_plan(state, pos)[1]
    for order in state["orders"]:
        if order.get("role") == "entry" and order.get("status") in ("NEW", "PARTIALLY_FILLED"):
            if order["symbol"] not in by_sym:
                plan = order.get("plan") or {}
                if plan.get("auto_protect") and plan.get("trigger_price"):
                    risk += _reserved_pending_entry(order)[1]
                else:
                    unknown = True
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
    return [
        order for order in state["orders"]
        if order.get("symbol") == symbol
        and (role is None or order.get("role") == role)
        and (not open_only or order.get("status") in ("NEW", "PARTIALLY_FILLED"))
    ]


def _manual_levels(orders):
    return [{"id": str(o["id"]), "role": o["role"][7:], "direction": o["position_side"],
             "quantity": o["quantity"], "price": o["trigger_price"], "working_type": o["working_type"]}
            for o in orders if o["role"] in ("manual_tp", "manual_sl")]


def _positions_snapshot(state):
    by_sym = {}
    for pos in state["positions"]:
        by_sym.setdefault(pos["symbol"], []).append(pos)
    hedges = state.get("hedges") or {}
    result = []

    for symbol, legs in by_sym.items():
        mark = _mark_price(state, legs[0])
        open_orders = _orders_for(state, symbol, open_only=True)
        leg_map = {"LONG": None, "SHORT": None}
        total_unreal = Decimal(0)
        lev = int(_d(legs[0]["leverage"]))

        for pos in legs:
            direction = pos["direction"]
            qty = _d(pos["qty"])
            avg = _d(pos["avg_price"])
            unreal = _unrealized(pos, mark)
            total_unreal += unreal
            leg_map[direction] = {
                "symbol": symbol,
                "side": direction,
                "positionSide": direction,
                "amount": float(qty),
                "entryPrice": float(avg),
                "markPrice": float(mark),
                "liquidationPrice": None,
                "unrealizedProfit": float(_q(unreal)),
                "leverage": int(_d(pos["leverage"])),
                "notional": float(_q(abs(qty * mark))),
            }

        has_both = bool(leg_map["LONG"] and leg_map["SHORT"])
        hedge_state = hedges.get(symbol)
        if hedge_state and hedge_state.get("status") != "ACTIVE":
            hedge_state = None

        protection = None
        tp = None
        phase = "UNPROTECTED"

        if has_both:
            phase = "DISMANTLING" if hedge_state else "HEDGED"
        else:
            pos = legs[0]
            direction = pos["direction"]
            qty = _d(pos["qty"])
            avg = _d(pos["avg_price"])
            coverage = next((o for o in open_orders if o.get("role") == "coverage"), None)
            tp_order = next((o for o in open_orders if o.get("role") == "tp"), None)
            trigger = _d(pos["trigger_price"]) if pos.get("trigger_price") else None
            if trigger:
                entry_orders = _orders_for(state, symbol, "entry")
                buy_orders = _orders_for(state, symbol, "rebuy")
                cov_qty = _d(coverage["quantity"]) if coverage else qty
                protection = {
                    "confirmed": coverage is not None and not pos.get("residual_review"),
                    "exit_strategy": pos.get("exit_strategy"),
                    "symbol": symbol,
                    "direction": direction,
                    "risk_pct": float(pos.get("risk_pct", 0) or 0),
                    "risk_usd": float(_q(_reserved_plan(state, pos)[1])),
                    "dist_pct": float(pos.get("dist_pct", 0) or 0),
                    "num_recompras": int(pos.get("num_recompras", 0) or 0),
                    "entry_price": float(_d(pos.get("entry_price", avg))),
                    "entry_qty": float(_d(pos.get("entry_qty", qty))),
                    "total_qty": float(cov_qty),
                    "avg_price": float(avg),
                    "trigger_price": float(trigger),
                    "entry_order_ids": [int(o["id"]) for o in entry_orders],
                    "recompra_order_ids": [int(o["id"]) for o in buy_orders],
                    "protection_order_id": int(coverage["id"]) if coverage else None,
                    "working_type": pos.get("working_type", "MARK_PRICE"),
                    "rearm_pending": 1 if pos.get("residual_review") else 0,
                    "clean_tp_enabled": int(bool(tp_order and not tp_order.get("manual"))),
                    "status": "ACTIVE",
                    "created_at": pos["opened_at"],
                    "updated_at": _iso(int(pos.get("updated_at", _now_ms()))),
                }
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
                    "mode": "manual" if tp_order.get("manual") else "clean",
                    "status": "ACTIVE",
                }
            if pos.get("residual_review"):
                phase = "REVIEW"
            elif protection and protection["confirmed"]:
                phase = "PROTECTED"

        hedge_public = None
        if hedge_state:
            grid_orders = _orders_for(state, symbol, "grid")
            filled_count = sum(1 for o in grid_orders if o.get("status") == "FILLED")
            hedge_public = {
                **hedge_state,
                "sl_confirmed": any(o.get("role") == "hedge_sl" and o.get("status") == "NEW" for o in open_orders),
                "filled_count": filled_count,
            }

        result.append({
            "symbol": symbol,
            "long": leg_map["LONG"],
            "short": leg_map["SHORT"],
            "unrealizedProfit": float(_q(total_unreal)),
            "markPrice": float(mark),
            "leverage": lev,
            "phase": phase,
            "protection": protection,
            "hedge": hedge_public,
            "tp": tp,
            "openOrdersCount": len(open_orders),
            "manual_exits": _manual_levels(open_orders),
            "simulated": True,
        })

    # Incluir órdenes LIMIT de entrada pendientes (sin posición aún) en phase PENDING_ENTRY.
    for order in state["orders"]:
        if order.get("role") == "entry" and order.get("status") == "NEW" and order["symbol"] not in by_sym:
            sym = order["symbol"]
            plan = order.get("plan") or {}
            cached = state["last_prices"].get(sym)
            result.append({
                "symbol": sym,
                "long": None,
                "short": None,
                "unrealizedProfit": 0.0,
                "markPrice": float(_d(cached["price"])) if cached else None,
                "leverage": int(plan.get("leverage", 10)),
                "phase": "PENDING_ENTRY",
                "protection": None,
                "hedge": None,
                "tp": None,
                "openOrdersCount": 1,
                "simulated": True,
            })
    return result


def snapshot_view():
    state = _load_or_create()
    now = _now_ms()
    tracked_syms = {p["symbol"] for p in state["positions"]}
    prices = {sym: state["last_prices"][sym] for sym in tracked_syms if sym in state["last_prices"]}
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
            "positions": sum(1 for p in positions if p.get("long") or p.get("short")),
            "protections": sum(1 for p in positions if p.get("protection")),
            "hedges": sum(1 for p in positions if p.get("hedge")),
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
            "config": _cfg(state),
            "open_orders": [_order_view(o) for o in orders if o.get("status") in ("NEW", "PARTIALLY_FILLED")],
            "history": [_order_view(o) for o in orders if o.get("status") not in ("NEW", "PARTIALLY_FILLED")][:20],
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
    syms = {pos["symbol"] for pos in state["positions"]}
    for order in state["orders"]:
        if order.get("role") == "entry" and order.get("status") in ("NEW", "PARTIALLY_FILLED"):
            syms.add(order["symbol"])
    return sorted(syms)


async def update_config(params: dict, account="Simulación"):
    """Configura comisiones, deslizamiento, LIMIT pendiente, Hedge Mode, parciales y perfil de estrategia."""
    async with _transaction() as conn:
        state = _load_or_create()
        cfg = _cfg(state)
        preset = params.get("preset")
        if preset == "strategy":
            cfg.update({k: v for k, v in STRATEGY_SIM_PRESET.items() if k != "fee_rate"})
            state["fee_rate"] = STRATEGY_SIM_PRESET["fee_rate"]
        elif preset == "default":
            cfg = default_config()
            state["fee_rate"] = str(DEFAULT_FEE_RATE)
        elif any(k in params for k in ("pending_limit", "hedge_mode", "preserve_residual_coverage", "slippage_bps", "partial_fill_pct", "funding_rate_bps", "latency_ms", "fee_rate")):
            cfg["preset"] = "custom"
        if "fee_rate" in params and params["fee_rate"] is not None:
            fee = _d(params["fee_rate"])
            if not Decimal(0) <= fee <= MAX_FEE_RATE:
                raise ValueError("La comisión simulada debe estar entre 0 y 1 % (0.01).")
            state["fee_rate"] = _fmt(fee)
        if "slippage_bps" in params and params["slippage_bps"] is not None:
            slip = _d(params["slippage_bps"])
            if not Decimal(0) <= slip <= MAX_SLIPPAGE_BPS:
                raise ValueError("El deslizamiento simulado debe estar entre 0 y 200 bps.")
            cfg["slippage_bps"] = _fmt(slip)
        if "partial_fill_pct" in params and params["partial_fill_pct"] is not None:
            pct = int(params["partial_fill_pct"])
            if not 10 <= pct <= 100:
                raise ValueError("El llenado parcial por tick debe estar entre 10 y 100 %.")
            cfg["partial_fill_pct"] = pct
        if "funding_rate_bps" in params and params["funding_rate_bps"] is not None:
            fr = _d(params["funding_rate_bps"])
            if not Decimal("-50") <= fr <= Decimal("50"):
                raise ValueError("La tasa de funding simulada debe estar entre -50 y +50 bps por periodo.")
            cfg["funding_rate_bps"] = _fmt(fr)
        if "latency_ms" in params and params["latency_ms"] is not None:
            lat = int(params["latency_ms"])
            if not 0 <= lat <= 2000:
                raise ValueError("La latencia simulada debe estar entre 0 y 2000 ms.")
            cfg["latency_ms"] = lat
        for flag in ("pending_limit", "hedge_mode", "preserve_residual_coverage"):
            if flag in params and params[flag] is not None:
                cfg[flag] = bool(params[flag])
        state["config"] = cfg
        _save_state(state, conn)
        journal.record(
            account, "SIMULATION", "info", "Configuración del simulador actualizada",
            f"Perfil {cfg['preset']} · comisión {state['fee_rate']} · deslizamiento {cfg['slippage_bps']} bps · "
            f"LIMIT pendiente={'sí' if cfg['pending_limit'] else 'no'} · "
            f"Hedge Mode={'sí' if cfg['hedge_mode'] else 'no'} · parcial {cfg['partial_fill_pct']}%.",
            payload={"event": "SIM_CONFIG_UPDATED", "config": cfg, "fee_rate": state["fee_rate"]},
            connection=conn,
        )
    return snapshot_view()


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


def _resize_orders(state, pos, now_ms, *, keep_coverage=False):
    symbol = pos["symbol"]
    qty = _d(pos["qty"])
    trigger = pos.get("trigger_price")
    avg = _d(pos["avg_price"])
    if not keep_coverage:
        for order in _orders_for(state, symbol, "coverage", open_only=True):
            order["quantity"] = _fmt(qty)
            order["trigger_price"] = _fmt(_d(trigger)) if trigger else order["trigger_price"]
            order["updated_at"] = now_ms
    for order in _orders_for(state, symbol, open_only=True):
        if order["role"] in ("manual_tp", "manual_sl") and _d(order["quantity"]) > qty:
            order.update(quantity=_fmt(qty), updated_at=now_ms)
    for order in _orders_for(state, symbol, "tp", open_only=True):
        if order.get("manual"):
            order["quantity"] = _fmt(qty)
            order["updated_at"] = now_ms
            continue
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


def _cancel_remaining(state, symbol, now_ms, *, roles=None):
    for order in state["orders"]:
        if (order.get("symbol") == symbol
                and order.get("status") in ("NEW", "PARTIALLY_FILLED")
                and (roles is None or order.get("role") in roles)):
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
    if not _positions_for(state, pos["symbol"]):
        state["last_prices"].pop(pos["symbol"], None)
        _cancel_remaining(state, pos["symbol"], now_ms)
        if pos["symbol"] in (state.get("hedges") or {}):
            state["hedges"][pos["symbol"]]["status"] = "STOPPED"
    label = {
        "TP": "TP simulado ejecutado",
        "SL": "Stop loss simulado ejecutado" if order and order["role"] == "manual_sl" else "Cobertura simulada ejecutada",
        "TRAILING_SL": "Trailing simulado ejecutado",
        "HEDGE_SL": "SL de desmonte simulado ejecutado",
        "MANUAL": "Cierre simulado ejecutado",
    }.get(reason, f"Cierre simulado {reason}")
    detail = f"{pos['direction']} {_fmt(qty)} {pos['symbol']} @ {_fmt(exit_price)} · neto {trade['net_pnl']} USDT (simulación)."
    journal.record(
        account, "SIMULATION", "warning" if "SL" in reason else "success", label, detail,
        symbol=pos["symbol"], payload={"event": f"SIM_CLOSE_{reason}", "trade": trade}, connection=connection,
    )
    return {
        "severity": "warning" if "SL" in reason else "success",
        "title": label, "message": detail, "symbol": pos["symbol"],
        "payload": {"event": f"SIM_CLOSE_{reason}", "net_pnl": trade["net_pnl"]},
    }


def _activate_position_from_plan(state, plan, direction, entry_price, fill_qty, client_id, now_ms, *,
                                 auto_protect, risk_pct, dist_pct, num_recompras, working_type,
                                 trailing, unload):
    symbol = plan["symbol"]
    fee_rate = _d(state["fee_rate"])
    entry_fee = _d(entry_price) * _d(fill_qty) * fee_rate
    state["balance"] = _fmt(_q(_d(state["balance"]) - entry_fee))
    if _d(state["balance"]) < 0:
        raise ValueError("Saldo simulado insuficiente.")
    trigger_str = _fmt(plan["trigger_price"]) if auto_protect and plan.get("trigger_price") else None
    exit_state = None
    if auto_protect and (trailing or unload) and trigger_str:
        exit_state = {
            "trailing": bool(trailing),
            "unload": bool(unload),
            "phase": "WAIT",
            "initial_entry": float(_d(entry_price)),
            "initial_trigger": float(_d(trigger_str)),
            "best_price": float(_d(entry_price)),
            "rebought": False,
            "target": None,
            "target_qty": None,
            "break_even": None,
            "remaining": None,
            "reason": None,
            "pending": None,
        }
    pos = {
        "symbol": symbol,
        "direction": direction,
        "entry_price": _fmt(entry_price),
        "entry_qty": _fmt(plan["entry_qty"]),
        "qty": _fmt(fill_qty),
        "avg_price": _fmt(entry_price),
        "leverage": str(int(plan["leverage"])),
        "risk_pct": _fmt(risk_pct),
        "dist_pct": _fmt(dist_pct),
        "trigger_price": trigger_str,
        "working_type": working_type,
        "auto_protect": bool(auto_protect),
        "num_recompras": int(num_recompras) if auto_protect else 0,
        "planned_rebuys": [{"price": _fmt(l["price"]), "qty": _fmt(l["qty"])} for l in plan["levels"][1:]],
        "exit_strategy": exit_state,
        "residual_review": False,
        "opened_at": _iso(now_ms),
        "updated_at": now_ms,
        "fees_paid": _fmt(entry_fee),
        "entry_client_id": client_id,
    }
    state["positions"].append(pos)
    side = "BUY" if direction == "LONG" else "SELL"
    opposite = "SELL" if direction == "LONG" else "BUY"
    if auto_protect:
        for level in plan["levels"][1:]:
            _new_order(
                state, now_ms, symbol=symbol, kind="order", role="rebuy", side=side, position_side=direction,
                type="LIMIT", status="NEW", price=_fmt(level["price"]), trigger_price=None,
                quantity=_fmt(level["qty"]),
            )
        if pos["trigger_price"]:
            _new_order(
                state, now_ms, symbol=symbol, kind="algo", role="coverage", side=opposite,
                position_side=("SHORT" if direction == "LONG" else "LONG"), type="STOP_MARKET",
                status="NEW", price=None, trigger_price=pos["trigger_price"],
                quantity=_fmt(fill_qty),
            )
        clean_tp = plan.get("clean_tp")
        if clean_tp and _d(clean_tp.get("price", 0)) > 0:
            _new_order(
                state, now_ms, symbol=symbol, kind="order", role="tp", side=opposite,
                position_side=direction, type="LIMIT", status="NEW", price=_fmt(_q(clean_tp["price"])),
                trigger_price=None, quantity=_fmt(fill_qty), reduce_only=True,
            )
    return pos


def _process_pending_entry(state, order, price, now_ms, account, connection):
    events = []
    symbol = order["symbol"]
    limit_price = _d(order["price"])
    crosses = price <= limit_price if order["side"] == "BUY" else price >= limit_price
    if not crosses:
        return events
    import risk_manager as risk
    if risk.equity_block_reason(state=state):
        return events
    total_qty = _d(order["quantity"])
    executed = _d(order.get("executed_qty", "0"))
    remaining = total_qty - executed
    if remaining <= 0:
        return events
    partial_pct = Decimal(str(_cfg(state)["partial_fill_pct"]))
    chunk = min(remaining, _q(total_qty * partial_pct / Decimal("100")))
    if chunk <= 0:
        chunk = remaining
    plan = order.get("plan") or {}
    direction = order["position_side"]
    pos = _position(state, symbol, direction)
    if pos is None:
        pos = _activate_position_from_plan(
            state, plan, direction, limit_price, chunk, order["client_id"], now_ms,
            auto_protect=bool(plan.get("auto_protect")),
            risk_pct=plan.get("risk_pct", 1),
            dist_pct=plan.get("dist_pct", 3),
            num_recompras=plan.get("num_recompras", 0),
            working_type=plan.get("working_type", "MARK_PRICE"),
            trailing=bool(plan.get("trailing")),
            unload=bool(plan.get("unload")),
        )
    else:
        fee = limit_price * chunk * _d(state["fee_rate"])
        state["balance"] = _fmt(_q(_d(state["balance"]) - fee))
        old_qty = _d(pos["qty"])
        old_avg = _d(pos["avg_price"])
        new_qty = old_qty + chunk
        pos["qty"] = _fmt(new_qty)
        pos["avg_price"] = _fmt((old_qty * old_avg + chunk * limit_price) / new_qty)
        pos["fees_paid"] = _fmt(_d(pos.get("fees_paid", "0")) + fee)
        _resize_orders(state, pos, now_ms)
    new_exec = executed + chunk
    order["executed_qty"] = _fmt(new_exec)
    order["average_price"] = _fmt(limit_price)
    order["status"] = "FILLED" if new_exec >= total_qty else "PARTIALLY_FILLED"
    order["updated_at"] = now_ms
    state["last_prices"][symbol] = {"price": _fmt(price), "time": now_ms, "source": "market"}
    detail = f"Entrada LIMIT {direction} {_fmt(chunk)}/{_fmt(total_qty)} {symbol} @ {_fmt(limit_price)} ({order['status']})."
    journal.record(
        account, "SIMULATION", "success", "Entrada LIMIT simulada ejecutada", detail,
        symbol=symbol, payload={"event": "SIM_LIMIT_ENTRY_FILLED", "status": order["status"], "qty": _fmt(chunk)},
        connection=connection,
    )
    events.append({
        "severity": "success", "title": "Entrada LIMIT simulada ejecutada", "message": detail,
        "symbol": symbol, "payload": {"event": "SIM_LIMIT_ENTRY_FILLED", "status": order["status"]},
    })
    return events


def _trigger_virtual_hedge_leg(state, pos, price, now_ms, account, coverage, connection):
    """Abre la pata contraria en Hedge Mode virtual en lugar de cerrar como stop."""
    symbol = pos["symbol"]
    orig_dir = pos["direction"]
    opp_dir = "SHORT" if orig_dir == "LONG" else "LONG"
    opp_side = "SELL" if opp_dir == "SHORT" else "BUY"
    trigger_price = _d(pos["trigger_price"])
    base_exec = min(price, trigger_price) if orig_dir == "LONG" else max(price, trigger_price)
    exec_price = _apply_slippage(base_exec, opp_side, state)
    cov_qty = _d(coverage["quantity"]) if coverage else _d(pos["qty"])
    fee = exec_price * cov_qty * _d(state["fee_rate"])
    state["balance"] = _fmt(_q(_d(state["balance"]) - fee))

    if coverage is not None:
        coverage["status"] = "FILLED"
        coverage["executed_qty"] = _fmt(cov_qty)
        coverage["average_price"] = _fmt(exec_price)
        coverage["updated_at"] = now_ms

    _cancel_remaining(state, symbol, now_ms, roles={"rebuy", "tp", "coverage"})
    pos["auto_protect"] = False
    pos["trigger_price"] = None
    pos["residual_review"] = False
    pos["updated_at"] = now_ms

    opp_pos = {
        "symbol": symbol,
        "direction": opp_dir,
        "entry_price": _fmt(exec_price),
        "entry_qty": _fmt(cov_qty),
        "qty": _fmt(cov_qty),
        "avg_price": _fmt(exec_price),
        "leverage": pos["leverage"],
        "risk_pct": "0",
        "dist_pct": "0",
        "trigger_price": None,
        "working_type": pos.get("working_type", "MARK_PRICE"),
        "auto_protect": False,
        "num_recompras": 0,
        "planned_rebuys": [],
        "exit_strategy": None,
        "residual_review": False,
        "opened_at": _iso(now_ms),
        "updated_at": now_ms,
        "fees_paid": _fmt(fee),
        "entry_client_id": f"{pos['entry_client_id']}-hedge",
    }
    state["positions"].append(opp_pos)
    locked = (exec_price - _d(pos["avg_price"])) * min(cov_qty, _d(pos["qty"])) * _sign(orig_dir)
    detail = (
        f"Cobertura Hedge Mode activada en {symbol}: abierta pata {opp_dir} {_fmt(cov_qty)} @ {_fmt(exec_price)}. "
        f"Resultado cubierto estimado: {_fmt(_q(locked))} USDT (simulación)."
    )
    journal.record(
        account, "SIMULATION", "warning", "Cobertura Hedge Mode activada", detail,
        symbol=symbol, payload={"event": "SIM_HEDGE_TRIGGERED", "locked": _fmt(_q(locked))},
        connection=connection,
    )
    return {
        "severity": "warning", "title": "Cobertura Hedge Mode activada", "message": detail,
        "symbol": symbol, "payload": {"event": "SIM_HEDGE_TRIGGERED", "locked": _fmt(_q(locked))},
    }


def _process_exit_strategy(state, pos, price, now_ms, account, connection):
    events = []
    ex = pos.get("exit_strategy")
    if not isinstance(ex, dict) or not pos.get("auto_protect") or not pos.get("trigger_price"):
        return events
    symbol = pos["symbol"]
    direction = pos["direction"]
    qty = _d(pos["qty"])
    entry_qty = _d(pos["entry_qty"])
    avg = _d(pos["avg_price"])
    fee_rate = _d(state["fee_rate"])

    # 1. Descarga en break even + rearme cuando hay exceso de recompras
    if ex.get("unload") and qty > entry_qty:
        be_factor = Decimal(1) + Decimal("2") * fee_rate if direction == "LONG" else Decimal(1) - Decimal("2") * fee_rate
        be_price = _q(avg * be_factor)
        ex["break_even"] = float(be_price)
        ex["remaining"] = float(qty - entry_qty)
        hit_be = price >= be_price if direction == "LONG" else price <= be_price
        if hit_be:
            excess = qty - entry_qty
            trade, fee_share, _ = _record_trade(state, pos, excess, be_price, "UNLOAD_BE", now_ms)
            pos["qty"] = _fmt(entry_qty)
            pos["fees_paid"] = _fmt(_d(pos.get("fees_paid", "0")) - fee_share)
            ex["phase"] = "REARMED"
            ex["remaining"] = 0
            # Rearmar recompras si la política de equity lo permite.
            import risk_manager as risk
            side = "BUY" if direction == "LONG" else "SELL"
            rearmed = 0
            if not risk.equity_block_reason(state=state):
                _cancel_remaining(state, symbol, now_ms, roles={"rebuy"})
                for lvl in pos.get("planned_rebuys") or []:
                    _new_order(
                        state, now_ms, symbol=symbol, kind="order", role="rebuy", side=side,
                        position_side=direction, type="LIMIT", status="NEW",
                        price=_fmt(lvl["price"]), trigger_price=None, quantity=_fmt(lvl["qty"]),
                    )
                    rearmed += 1
            _resize_orders(state, pos, now_ms)
            detail = (
                f"Descarga BE en {symbol}: reducido {_fmt(excess)} @ {_fmt(be_price)} "
                f"(neto {trade['net_pnl']} USDT); {rearmed} recompra(s) rearmadas (simulación)."
            )
            journal.record(
                account, "SIMULATION", "info", "Descarga en break even y rearme simulados", detail,
                symbol=symbol, payload={"event": "SIM_UNLOAD_BE", "rearmed": rearmed}, connection=connection,
            )
            events.append({
                "severity": "info", "title": "Descarga en break even y rearme simulados",
                "message": detail, "symbol": symbol, "payload": {"event": "SIM_UNLOAD_BE", "rearmed": rearmed},
            })
            return events

    # 2. Trailing a +1.2R -> +1R y seguimiento a 0.2R (solo sin recompras ejecutadas)
    if ex.get("trailing") and not ex.get("rebought") and qty == entry_qty:
        init_entry = _d(ex["initial_entry"])
        init_trigger = _d(ex["initial_trigger"])
        risk_dist = abs(init_entry - init_trigger)
        if risk_dist <= 0:
            return events
        if direction == "LONG":
            best = max(_d(ex.get("best_price", init_entry)), price)
            ex["best_price"] = float(best)
            activate_at = init_entry + Decimal("1.2") * risk_dist
            if best >= activate_at:
                proposed = max(init_entry + risk_dist, best - Decimal("0.2") * risk_dist)
                current_trig = _d(pos["trigger_price"])
                if proposed > current_trig:
                    pos["trigger_price"] = _fmt(_q(proposed))
                    ex["phase"] = "TRAILING"
                    ex["target"] = float(_q(proposed))
                    ex["target_qty"] = float(qty)
                    _cancel_remaining(state, symbol, now_ms, roles={"rebuy", "tp"})
                    _resize_orders(state, pos, now_ms)
                    detail = f"Trailing simulado en {symbol}: cobertura ajustada a {_fmt(_q(proposed))}."
                    journal.record(
                        account, "SIMULATION", "info", "Trailing simulado actualizado", detail,
                        symbol=symbol, payload={"event": "SIM_TRAILING_MOVED", "trigger": _fmt(_q(proposed))},
                        connection=connection,
                    )
                    events.append({
                        "severity": "info", "title": "Trailing simulado actualizado", "message": detail,
                        "symbol": symbol, "payload": {"event": "SIM_TRAILING_MOVED"},
                    })
        else:
            best = min(_d(ex.get("best_price", init_entry)), price)
            ex["best_price"] = float(best)
            activate_at = init_entry - Decimal("1.2") * risk_dist
            if best <= activate_at:
                proposed = min(init_entry - risk_dist, best + Decimal("0.2") * risk_dist)
                current_trig = _d(pos["trigger_price"])
                if proposed < current_trig and proposed > 0:
                    pos["trigger_price"] = _fmt(_q(proposed))
                    ex["phase"] = "TRAILING"
                    ex["target"] = float(_q(proposed))
                    ex["target_qty"] = float(qty)
                    _cancel_remaining(state, symbol, now_ms, roles={"rebuy", "tp"})
                    _resize_orders(state, pos, now_ms)
                    detail = f"Trailing simulado en {symbol}: cobertura ajustada a {_fmt(_q(proposed))}."
                    journal.record(
                        account, "SIMULATION", "info", "Trailing simulado actualizado", detail,
                        symbol=symbol, payload={"event": "SIM_TRAILING_MOVED", "trigger": _fmt(_q(proposed))},
                        connection=connection,
                    )
                    events.append({
                        "severity": "info", "title": "Trailing simulado actualizado", "message": detail,
                        "symbol": symbol, "payload": {"event": "SIM_TRAILING_MOVED"},
                    })
    return events


def _process_virtual_hedge_dismantle(state, symbol, price, now_ms, account, connection):
    events = []
    hedge = (state.get("hedges") or {}).get(symbol)
    if not hedge or hedge.get("status") != "ACTIVE":
        return events
    direction = hedge["direction"]  # 'down' cierra SHORT, 'up' cierra LONG
    target_dir = "SHORT" if direction == "down" else "LONG"
    target_pos = _position(state, symbol, target_dir)

    # 1. Comprobar SL del desmonte
    sl_price = _d(hedge["sl_price"]) if hedge.get("sl_price") else None
    if sl_price:
        sl_hit = price <= sl_price if direction == "down" else price >= sl_price
        if sl_hit:
            for leg in list(_positions_for(state, symbol)):
                close_side = "SELL" if leg["direction"] == "LONG" else "BUY"
                exec_px = _apply_slippage(sl_price, close_side, state)
                events.append(_apply_full_close(state, leg, exec_px, "HEDGE_SL", now_ms, account, connection=connection))
            hedge["status"] = "STOPPED"
            _cancel_remaining(state, symbol, now_ms)
            return events

    # 2. Comprobar niveles de grilla de desmonte
    if target_pos:
        for order in list(_orders_for(state, symbol, "grid", open_only=True)):
            lvl_price = _d(order["price"])
            crosses = price <= lvl_price if order["side"] == "BUY" else price >= lvl_price
            if not crosses:
                continue
            rem_pos = _d(target_pos["qty"])
            fill_qty = min(rem_pos, _d(order["quantity"]) - _d(order.get("executed_qty", "0")))
            if fill_qty <= 0:
                continue
            trade, fee_share, _ = _record_trade(state, target_pos, fill_qty, lvl_price, "HEDGE_GRID", now_ms)
            order["executed_qty"] = _fmt(_d(order.get("executed_qty", "0")) + fill_qty)
            order["average_price"] = _fmt(lvl_price)
            order["status"] = "FILLED"
            order["updated_at"] = now_ms
            if fill_qty >= rem_pos:
                state["positions"].remove(target_pos)
                hedge["status"] = "COMPLETED"
                _cancel_remaining(state, symbol, now_ms, roles={"grid", "hedge_sl", "hedge_tp"})
            else:
                target_pos["qty"] = _fmt(rem_pos - fill_qty)
                target_pos["fees_paid"] = _fmt(_d(target_pos.get("fees_paid", "0")) - fee_share)
                target_pos["updated_at"] = now_ms
            detail = f"Nivel de desmonte simulado en {symbol}: cerrado {_fmt(fill_qty)} {target_dir} @ {_fmt(lvl_price)} (neto {trade['net_pnl']} USDT)."
            journal.record(
                account, "SIMULATION", "info", "Nivel de desmonte simulado ejecutado", detail,
                symbol=symbol, payload={"event": "SIM_HEDGE_GRID_FILLED", "qty": _fmt(fill_qty)}, connection=connection,
            )
            events.append({
                "severity": "info", "title": "Nivel de desmonte simulado ejecutado", "message": detail,
                "symbol": symbol, "payload": {"event": "SIM_HEDGE_GRID_FILLED"},
            })
            if not _position(state, symbol, target_dir):
                break
    return events


def _process_tick(state, pos, price, now_ms, account, connection):
    """Procesa un precio para una posición existente. Devuelve eventos."""
    events = []
    symbol = pos["symbol"]
    price = _d(price)
    state["last_prices"][symbol] = {"price": _fmt(price), "time": now_ms, "source": "market"}
    pos["updated_at"] = now_ms
    fee_rate = _d(state["fee_rate"])
    partial_pct = Decimal(str(_cfg(state)["partial_fill_pct"]))

    for order in _orders_for(state, symbol, open_only=True):
        if order["role"] not in ("manual_tp", "manual_sl"):
            continue
        tp = order["role"] == "manual_tp"
        if (price - _d(order["trigger_price"])) * _sign(pos["direction"]) * (1 if tp else -1) < 0:
            continue
        qty = _d(order["quantity"])
        fill = _apply_slippage(price, order["side"], state)
        reason = "TP" if tp else "SL"
        if qty == _d(pos["qty"]):
            return [_apply_full_close(state, pos, fill, reason, now_ms, account, order=order, connection=connection)]
        trade, fees, _ = _record_trade(state, pos, qty, fill, reason, now_ms)
        pos["qty"] = _fmt(_d(pos["qty"]) - qty)
        pos["fees_paid"] = _fmt(_d(pos["fees_paid"]) - fees)
        order.update(status="FILLED", executed_qty=_fmt(qty), average_price=_fmt(fill), updated_at=now_ms)
        _resize_orders(state, pos, now_ms)
        title = f"{reason} parcial simulado"
        detail = f"{symbol} · {_fmt(qty)} @ {_fmt(fill)} · neto {trade['net_pnl']} USDT"
        journal.record(account, "SIMULATION", "info", title, detail, symbol=symbol,
                       payload={"event": "SIM_EXIT_PARTIAL", "trade": trade}, connection=connection)
        return [{"severity": "info", "title": title, "message": detail, "symbol": symbol,
                 "payload": {"event": "SIM_EXIT_PARTIAL"}}]

    # Recompras límite: llenado total o parcial por tick según configuración.
    for order in list(_orders_for(state, symbol, "rebuy", open_only=True)):
        limit_price = _d(order["price"])
        crosses = price <= limit_price if order["side"] == "BUY" else price >= limit_price
        if not crosses:
            continue
        import risk_manager as risk
        if risk.equity_block_reason(state=state):
            continue
        orig_qty = _d(order["quantity"])
        already = _d(order.get("executed_qty", "0"))
        remaining = orig_qty - already
        if remaining <= 0:
            continue
        fill_qty = min(remaining, _q(orig_qty * partial_pct / Decimal("100")))
        if fill_qty <= 0:
            fill_qty = remaining
        fee = limit_price * fill_qty * fee_rate
        state["balance"] = _fmt(_q(_d(state["balance"]) - fee))
        before_qty = _d(pos["qty"])
        before_avg = _d(pos["avg_price"])
        new_qty = before_qty + fill_qty
        new_avg = (before_qty * before_avg + fill_qty * limit_price) / new_qty
        pos["qty"] = _fmt(new_qty)
        pos["avg_price"] = _fmt(new_avg)
        pos["fees_paid"] = _fmt(_d(pos.get("fees_paid", "0")) + fee)
        if isinstance(pos.get("exit_strategy"), dict):
            pos["exit_strategy"]["rebought"] = True
            pos["exit_strategy"]["phase"] = "REBUY"
        new_exec = already + fill_qty
        order["executed_qty"] = _fmt(new_exec)
        order["average_price"] = _fmt(limit_price)
        order["status"] = "FILLED" if new_exec >= orig_qty else "PARTIALLY_FILLED"
        order["updated_at"] = now_ms
        _resize_orders(state, pos, now_ms)
        detail = f"{_fmt(fill_qty)} {symbol} @ {_fmt(limit_price)} · promedio {_fmt(new_avg)} ({order['status']}, simulación)."
        journal.record(
            account, "SIMULATION", "info", "Recompra simulada ejecutada", detail,
            symbol=symbol, payload={"event": "SIM_REBUY_FILLED", "price": _fmt(limit_price), "qty": _fmt(fill_qty)},
            connection=connection,
        )
        events.append({
            "severity": "info", "title": "Recompra simulada ejecutada", "message": detail,
            "symbol": symbol, "payload": {"event": "SIM_REBUY_FILLED"},
        })

    # Estrategia de salida virtual (trailing / descarga BE + rearme)
    events.extend(_process_exit_strategy(state, pos, price, now_ms, account, connection))

    trigger = pos.get("trigger_price")
    if trigger:
        trigger_price = _d(trigger)
        stop_hit = price <= trigger_price if pos["direction"] == "LONG" else price >= trigger_price
        if stop_hit:
            coverage = next(iter(_orders_for(state, symbol, "coverage", open_only=True)), None)
            in_trailing = isinstance(pos.get("exit_strategy"), dict) and pos["exit_strategy"].get("phase") == "TRAILING"
            if _cfg(state)["hedge_mode"] and not in_trailing:
                events.append(_trigger_virtual_hedge_leg(state, pos, price, now_ms, account, coverage, connection))
                return events
            close_side = "SELL" if pos["direction"] == "LONG" else "BUY"
            base_exit = min(price, trigger_price) if pos["direction"] == "LONG" else max(price, trigger_price)
            exit_price = _apply_slippage(base_exit, close_side, state)
            events.append(_apply_full_close(
                state, pos, exit_price, "TRAILING_SL" if in_trailing else "SL",
                now_ms, account, order=coverage, connection=connection,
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
        import risk_manager as risk
        reason = risk.equity_block_reason(state=state)
        if reason:
            raise ValueError(reason)
        symbol = plan["symbol"]
        if _position(state, symbol) or any(
            o.get("symbol") == symbol and o.get("role") == "entry" and o.get("status") in ("NEW", "PARTIALLY_FILLED")
            for o in state["orders"]
        ):
            raise ValueError(f"Ya hay una posición u orden pendiente simulada en {symbol}.")
        direction = req.direction
        entry = _d(plan["entry_price"])
        entry_qty = _d(plan["entry_qty"])
        leverage = int(plan["leverage"])
        if entry <= 0 or entry_qty <= 0 or leverage < 1:
            raise ValueError("Plan simulado inválido.")
        now = _now_ms()
        side = "BUY" if direction == "LONG" else "SELL"

        # LIMIT pendiente hasta cruce válido si está habilitado en configuración del simulador
        if req.order_type == "LIMIT" and _cfg(state)["pending_limit"]:
            state["last_prices"][symbol] = {"price": _fmt(entry), "time": now, "source": "fill"}
            order = _new_order(
                state, now, symbol=symbol, kind="order", role="entry", side=side, position_side=direction,
                type="LIMIT", status="NEW", price=_fmt(entry), trigger_price=None,
                quantity=_fmt(entry_qty), client_id=client_id, plan=plan,
            )
            if not sessions.record_entry(account, client_id, symbol, connection=conn):
                raise ValueError("Solicitud simulada repetida o sesión sin verificar.")
            _save_state(state, conn)
            detail = f"LIMIT {direction} {_fmt(entry_qty)} {symbol} @ {_fmt(entry)} pendiente de cruce (cartera virtual)."
            journal.record(
                account, "SIMULATION", "info", "Entrada LIMIT simulada pendiente", detail,
                symbol=symbol, payload={"event": "SIM_LIMIT_PENDING", "client_id": client_id, "order_id": order["id"]},
                connection=conn,
            )
            return {"opened": False, "pending": True, "order": _order_view(order)}

        exec_entry = _apply_slippage(entry, side, state) if req.order_type == "MARKET" else entry
        _activate_position_from_plan(
            state, plan, direction, exec_entry, entry_qty, client_id, now,
            auto_protect=bool(req.auto_protect),
            risk_pct=req.risk_pct,
            dist_pct=req.dist_pct,
            num_recompras=req.num_recompras,
            working_type=req.working_type,
            trailing=bool(getattr(req, "trailing", False)),
            unload=bool(getattr(req, "unload", False)),
        )
        state["last_prices"][symbol] = {"price": _fmt(exec_entry), "time": now, "source": "fill"}
        _new_order(
            state, now, symbol=symbol, kind="order", role="entry", side=side, position_side=direction,
            type=req.order_type, status="FILLED", price=_fmt(exec_entry), trigger_price=None,
            quantity=_fmt(entry_qty), executed_qty=_fmt(entry_qty), average_price=_fmt(exec_entry),
        )
        if not sessions.record_entry(account, client_id, symbol, connection=conn):
            raise ValueError("Solicitud simulada repetida o sesión sin verificar.")
        _save_state(state, conn)
        detail = f"{direction} {_fmt(entry_qty)} {symbol} @ {_fmt(exec_entry)} · {leverage}x · cartera virtual."
        journal.record(
            account, "SIMULATION", "success", "Entrada simulada abierta", detail,
            symbol=symbol, payload={"event": "SIM_ENTRY_OPENED", "client_id": client_id}, connection=conn,
        )
        opened = next(item for item in _positions_snapshot(state) if item["symbol"] == symbol)
    return {"opened": True, "position": opened}


async def manual_exits(req, filters, review, execute):
    async with _transaction() as conn:
        state = _load_or_create()
        pos = _position(state, req.symbol, req.direction)
        orders = _orders_for(state, req.symbol, open_only=True)
        levels = _manual_levels(orders)
        if (not pos or pos.get("auto_protect") or len(_positions_for(state, req.symbol)) != 1
                or len(orders) != len(levels) or pos.get("residual_review")):
            raise ValueError("Hay cobertura, recompras u otras órdenes. Revisa la estrategia del par.")
        plan = review(req, filters, pos["avg_price"], pos["qty"], _fresh_mark(state, pos),
                      _d(state["fee_rate"]), pos["entry_client_id"], levels)
        if not execute:
            return plan
        now = _now_ms()
        for change in plan["changes"]:
            if change["id"]:
                old = next(o for o in orders if str(o["id"]) == change["id"])
                old.update(status="CANCELED", updated_at=now)
            if change["action"] == "cancel":
                continue
            _new_order(state, now, symbol=req.symbol, kind="algo", role="manual_" + change["role"],
                       side="SELL" if req.direction == "LONG" else "BUY", position_side=req.direction,
                       type="STOP_MARKET" if change["role"] == "sl" else "TAKE_PROFIT_MARKET",
                       status="NEW", price=None, trigger_price=change["price"], quantity=change["quantity"],
                       reduce_only=True, working_type=req.working_type)
        _save_state(state, conn)
        return plan


async def adjust_exit(req, review, execute):
    async with _transaction() as conn:
        state = _load_or_create()
        symbol = req.symbol
        pos = _position(state, symbol, req.direction)
        role = "coverage" if req.role == "sl" else req.role
        orders = _orders_for(state, symbol, role, open_only=True)
        if (not pos or pos.get("residual_review") or len(orders) != 1 or orders[0]["id"] != req.order_id
                or orders[0]["status"] != "NEW" or req.role == "hedge_tp"):
            raise ValueError("La salida simulada cambió o no está disponible.")
        order = orders[0]
        field = "price" if req.role == "tp" else "trigger_price"
        if _d(order[field]) != req.previous or order["side"] != ("SELL" if req.direction == "LONG" else "BUY"):
            raise ValueError("Cambió el precio o lado de la orden simulada.")
        hedge = state.get("hedges", {}).get(symbol)
        if role == "hedge_sl":
            if not hedge or hedge["status"] != "ACTIVE" or hedge["sl_order_id"] != req.order_id:
                raise ValueError("Desmonte sin verificar.")
        elif len(_positions_for(state, symbol)) != 1 or (hedge and hedge["status"] == "ACTIVE"):
            raise ValueError("Hay otra posición o desmonte en curso.")
        if role == "coverage":
            if (_cfg(state)["hedge_mode"] or pos.get("exit_strategy") or _d(pos["trigger_price"]) != req.previous):
                raise ValueError("Salida automática o gatillo de cobertura. No es un SL manual.")
        version = (pos["entry_client_id"], order["updated_at"], pos.get("trigger_price"),
                   tuple((leg["direction"], leg["qty"], leg["avg_price"]) for leg in _positions_for(state, symbol)))
        plan = review(req, _fresh_mark(state, pos), pos["avg_price"], pos["qty"], version)
        if not execute:
            return plan
        now = _now_ms()
        order[field] = _fmt(req.price)
        order["updated_at"] = now
        if role == "coverage":
            pos["trigger_price"] = order[field]
            pos["manual_stop"] = True
            # El ajuste manual deja el objetivo visible en su precio actual.
            for tp in _orders_for(state, symbol, "tp", open_only=True):
                tp["manual"] = True
        elif role == "hedge_sl":
            hedge["sl_price"] = float(req.price)
            hedge["updated_at"] = _iso(now)
        else:
            order["manual"] = True
        _save_state(state, conn)
        journal.record("Simulación", "SIMULATION", "info", "Salida ajustada",
                       f"{symbol} {req.role}: {req.previous} → {req.price}", symbol=symbol,
                       payload={"event": "SIM_EXIT_MOVED", "order_id": req.order_id}, connection=conn)
        return req.order_id


async def cancel_pending_order(order_id: int, account="Simulación"):
    async with _transaction() as conn:
        state = _load_or_create()
        order = next((o for o in state["orders"] if o.get("id") == order_id), None)
        if not order or order.get("role") != "entry" or order.get("status") not in ("NEW", "PARTIALLY_FILLED"):
            raise ValueError("Orden pendiente simulada no encontrada.")
        now = _now_ms()
        order["status"] = "CANCELED"
        order["updated_at"] = now
        if not _positions_for(state, order["symbol"]):
            state["last_prices"].pop(order["symbol"], None)
        _save_state(state, conn)
        detail = f"Orden simulada #{order_id} ({order['symbol']}) cancelada."
        journal.record(
            account, "SIMULATION", "warning", "Orden pendiente simulada cancelada", detail,
            symbol=order["symbol"], payload={"event": "SIM_ORDER_CANCELED", "order_id": order_id}, connection=conn,
        )
    return {"ok": True, "order_id": order_id, "message": detail}


async def sync_residual_coverage(symbol: str, account="Simulación"):
    """Reconcilia manualmente la cobertura residual virtual tras una reducción parcial."""
    async with _transaction() as conn:
        state = _load_or_create()
        legs = _positions_for(state, symbol)
        if len(legs) != 1 or not legs[0].get("residual_review"):
            raise ValueError("No hay una cobertura residual simulada pendiente de ajuste.")
        pos = legs[0]
        now = _now_ms()
        pos["residual_review"] = False
        _cancel_remaining(state, symbol, now, roles={"rebuy"})
        _resize_orders(state, pos, now, keep_coverage=False)
        _save_state(state, conn)
        detail = f"Cobertura residual simulada en {symbol} ajustada a {pos['qty']} sin rearme de recompras."
        journal.record(
            account, "SIMULATION", "info", "Cobertura residual simulada verificada", detail,
            symbol=symbol, payload={"event": "SIM_RESIDUAL_SYNCED", "qty": pos["qty"]}, connection=conn,
        )
    return {"ok": True, "symbol": symbol, "message": detail}


async def preview_virtual_hedge(symbol: str, lado: str, pct: int, precio_inicio: float, perdida_max_usd: float, filters: dict):
    """Adaptador de estrategia para desmonte virtual en Hedge Mode simulado."""
    async with gate:
        state = _load_or_create()
        p_long = _position(state, symbol, "LONG")
        p_short = _position(state, symbol, "SHORT")
        if not p_long or not p_short:
            raise ValueError(f"{symbol} requiere ambas patas (LONG y SHORT) abiertas en simulación para desmontar.")
        dist = distancia_pct(float(_d(p_long["avg_price"])), float(_d(p_short["avg_price"])))
        mult = 1.50 if pct == 5 else 1.20
        new_dist = max(0.25, dist * mult)
        direction = "down" if lado == "short" else "up"
        target = p_short if lado == "short" else p_long
        total_qty = float(_d(target["qty"]))
        initial_qty = float(round_quantity(total_qty * pct / 100.0, filters["stepSize"]))
        if initial_qty <= 0:
            raise ValueError("Cantidad inicial de desmonte inferior al paso permitido.")
        raw_orders = calcular_ordenes(precio_inicio, initial_qty, new_dist, direction, total_qty=total_qty)
        orders = []
        for idx, o in enumerate(raw_orders, 1):
            rp = float(round_price(o["precio"], filters["tickSize"]))
            rq = float(round_quantity(o["cantidad"], filters["stepSize"]))
            orders.append({
                "level": idx,
                "precio": rp,
                "cantidad": rq,
                "valid": rp > 0 and rq > 0,
            })
        sl_price = calcular_sl_conservador(
            float(_d(p_long["qty"])), float(_d(p_short["qty"])),
            [{"precio": o["precio"], "cantidad": o["cantidad"]} for o in orders],
            perdida_max_usd, direction,
        )
        if sl_price is not None:
            sl_price = float(round_price(sl_price, filters["tickSize"]))
        errors = []
        if sl_price is None or sl_price <= 0:
            errors.append("No se pudo calcular un SL conservador positivo para el desmonte virtual.")
        if any(not o["valid"] for o in orders):
            errors.append("Hay niveles de grilla inválidos.")
        return {
            "symbol": symbol,
            "lado": lado,
            "direction": direction,
            "pct": pct,
            "new_dist": new_dist,
            "total_cerrar_pct": min(100, pct * 8),
            "orders": orders,
            "sl_price": sl_price,
            "perdida_max_usd": perdida_max_usd,
            "valid": len(errors) == 0,
            "errors": errors,
            "dry_run": True,
        }


async def start_virtual_hedge(plan: dict, account="Simulación"):
    async with _transaction() as conn:
        state = _load_or_create()
        symbol = plan["symbol"]
        if not (_position(state, symbol, "LONG") and _position(state, symbol, "SHORT")):
            raise ValueError(f"{symbol} ya no tiene ambas patas abiertas en simulación.")
        now = _now_ms()
        direction = plan["direction"]
        side = "BUY" if direction == "down" else "SELL"
        pos_side = "SHORT" if direction == "down" else "LONG"
        grid_ids = []
        for o in plan["orders"]:
            created = _new_order(
                state, now, symbol=symbol, kind="order", role="grid", side=side, position_side=pos_side,
                type="LIMIT", status="NEW", price=_fmt(o["precio"]), trigger_price=None,
                quantity=_fmt(o["cantidad"]), reduce_only=True,
            )
            grid_ids.append(created["id"])
        sl_order = _new_order(
            state, now, symbol=symbol, kind="algo", role="hedge_sl",
            side=("SELL" if direction == "down" else "BUY"),
            position_side=("LONG" if direction == "down" else "SHORT"),
            type="STOP_MARKET", status="NEW", price=None,
            trigger_price=_fmt(plan["sl_price"]), quantity=_fmt(plan["orders"][0]["cantidad"]),
            close_position=True,
        )
        state.setdefault("hedges", {})[symbol] = {
            "symbol": symbol,
            "lado": plan["lado"],
            "direction": direction,
            "pct": plan["pct"],
            "new_dist": plan["new_dist"],
            "sl_price": plan["sl_price"],
            "perdida_max_usd": plan["perdida_max_usd"],
            "order_ids": grid_ids,
            "sl_order_id": sl_order["id"],
            "tp_order_id": None,
            "status": "ACTIVE",
            "created_at": _iso(now),
        }
        _save_state(state, conn)
        detail = f"Grilla de desmonte simulado iniciada en {symbol} ({len(grid_ids)} niveles, SL {plan['sl_price']})."
        journal.record(
            account, "SIMULATION", "info", "Desmonte simulado iniciado", detail,
            symbol=symbol, payload={"event": "SIM_HEDGE_STARTED", "sl_price": plan["sl_price"]}, connection=conn,
        )
    return {**plan, "dry_run": True, "message": detail}


async def abort_virtual_hedge(symbol: str, account="Simulación"):
    async with _transaction() as conn:
        state = _load_or_create()
        hedge = (state.get("hedges") or {}).get(symbol)
        if not hedge or hedge.get("status") != "ACTIVE":
            raise ValueError(f"No hay desmonte simulado activo en {symbol}.")
        now = _now_ms()
        hedge["status"] = "ABORTED"
        _cancel_remaining(state, symbol, now, roles={"grid", "hedge_sl", "hedge_tp"})
        _save_state(state, conn)
        detail = f"Desmonte simulado abortado en {symbol}; posiciones conservadas."
        journal.record(
            account, "SIMULATION", "warning", "Desmonte simulado abortado", detail,
            symbol=symbol, payload={"event": "SIM_HEDGE_ABORTED"}, connection=conn,
        )
    return {"symbol": symbol, "failures": [], "message": detail}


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
            raise ValueError("Usa la cancelación directa sobre las órdenes LIMIT pendientes del simulador.")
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
            close_side = "SELL" if pos["direction"] == "LONG" else "BUY"
            exec_mark = _apply_slippage(mark, close_side, state)
            avg = _d(pos["avg_price"])
            gross = (exec_mark - avg) * close if pos["direction"] == "LONG" else (avg - exec_mark) * close
            fee = exec_mark * close * fee_rate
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
                "exec_price": _fmt(exec_mark),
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
        keep_residual = bool(_cfg(state)["preserve_residual_coverage"])
        for row in rows:
            pos = _position(state, row["symbol"], row["leg"])
            if (not pos or pos["direction"] != row["leg"] or _d(pos["qty"]) != _d(row["before"])
                    or pos["entry_client_id"] != row["entry_client_id"] or pos["avg_price"] != row["average_price"]):
                raise ValueError("La posición simulada cambió. Vuelve a preparar el cierre.")
            close = _d(row["close"])
            before = _d(row["before"])
            if close <= 0 or close > before:
                raise ValueError("Cantidad de cierre simulada inválida.")
            mark_price = _d(row["mark_price"])
            if _fresh_mark(state, pos) != mark_price:
                raise ValueError("El precio simulado cambió. Vuelve a preparar el cierre.")
            exit_price = _d(row.get("exec_price", row["mark_price"]))
            if close == before:
                trade, _, _ = _record_trade(state, pos, close, exit_price, "MANUAL", now)
                state["positions"].remove(pos)
                if not _positions_for(state, pos["symbol"]):
                    state["last_prices"].pop(pos["symbol"], None)
                    _cancel_remaining(state, pos["symbol"], now)
                    if pos["symbol"] in (state.get("hedges") or {}):
                        state["hedges"][pos["symbol"]]["status"] = "STOPPED"
            else:
                trade, fee_share, _ = _record_trade(state, pos, close, exit_price, "MANUAL", now)
                pos["qty"] = _fmt(before - close)
                pos["fees_paid"] = _fmt(_d(pos.get("fees_paid", "0")) - fee_share)
                pos["updated_at"] = now
                if keep_residual and pos.get("auto_protect"):
                    pos["residual_review"] = True
                    _resize_orders(state, pos, now, keep_coverage=True)
                else:
                    _resize_orders(state, pos, now, keep_coverage=False)
            detail = (
                f"{row['leg']} {row['close']} {row['symbol']} @ {_fmt(exit_price)} · "
                f"neto {trade['net_pnl']} USDT (simulación)."
            )
            if close < before and keep_residual and pos.get("auto_protect"):
                detail += " Cobertura residual sobredimensionada: requiere ajuste/reconciliación."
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
    """Actualiza precios y ejecuta entradas LIMIT pendientes, recompras, trailing, BE, cobertura/Hedge y desmonte."""
    async with _transaction() as conn:
        state = _load_or_create()
        events = []
        changed = False
        now = _now_ms()
        for quote in quotes:
            if not isinstance(quote, dict):
                continue
            symbol = quote.get("symbol")
            if not symbol:
                continue
            pending_entries = [
                o for o in state["orders"]
                if o.get("symbol") == symbol and o.get("role") == "entry"
                and o.get("status") in ("NEW", "PARTIALLY_FILLED")
            ]
            legs = _positions_for(state, symbol)
            if not legs and not pending_entries:
                continue
            try:
                price = _d(quote.get("price"))
            except ValueError:
                continue
            timestamp = quote.get("time")
            previous = state["last_prices"].get(symbol)
            if (price <= 0 or type(timestamp) is not int or not -1500 <= now - timestamp < 10000
                    or (previous and (timestamp < previous["time"]
                        or (timestamp == previous["time"] and previous.get("source") == "market")))):
                continue
            changed = True
            state["last_prices"][symbol] = {"price": _fmt(price), "time": timestamp, "source": "market"}
            # 1. Procesar entradas LIMIT pendientes
            for order in list(pending_entries):
                events.extend(_process_pending_entry(state, order, price, timestamp, account, conn))
            # 2. Procesar desmonte virtual si hay 2 patas con grilla activa
            legs = _positions_for(state, symbol)
            if len(legs) == 2:
                for leg in legs:
                    leg["updated_at"] = timestamp
                events.extend(_process_virtual_hedge_dismantle(state, symbol, price, timestamp, account, conn))
            elif len(legs) == 1:
                events.extend(_process_tick(state, legs[0], price, timestamp, account, conn))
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
