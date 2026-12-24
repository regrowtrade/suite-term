"""Gestión de salidas bajo el bloqueo de órdenes del símbolo.

En Binance Futures no hay reemplazo atómico para la cobertura condicional.
Nunca se cancela ni se duplica aquí: se puede conservar una compatible o
verificar el cambio realizado por el operador tras una pausa.
"""

import time
from decimal import ROUND_CEILING, ROUND_FLOOR, Decimal
from uuid import uuid4

import binance_service as exchange
import risk_manager as risk
from database import get_tp_monitor, update_exit_strategy_state
from exit_strategy import break_even_price, plan_rebuy_unload, trailing_stop
from strategy import build_protection_plan


def initial_state(trailing, unload, entry, trigger):
    if not (trailing or unload):
        return None
    return {
        "trailing": trailing, "unload": unload, "initial_entry": entry,
        "initial_trigger": trigger, "phase": "WAIT", "best": entry,
    }


def _d(value):
    return Decimal(str(value))


def _save(p, changes, **fields):
    state = {**p["exit_strategy"], **changes}
    if state == p["exit_strategy"] and not fields:
        return
    if not update_exit_strategy_state(p["symbol"], p["exit_cycle"], p["exit_revision"], state, **fields):
        raise RuntimeError("Otra tarea modificó la estrategia. Se volverá a verificar.")
    p.update(fields, exit_strategy=state, exit_revision=p["exit_revision"] + 1)


def _event(p, code, message, severity="warning"):
    return {"severity": severity, "title": f"Gestión de salida · {p['symbol']}",
            "message": message, "payload": {"event": code}}


def _pause(p, events, reason, phase="REVIEW", **values):
    state = p["exit_strategy"]
    notify = state["phase"] != phase or state.get("reason") != reason
    _save(p, {"phase": phase, "reason": reason, **values})
    if notify:
        events.append(_event(p, phase, reason))


def _matches(p, algo, trigger, qty):
    long = p["direction"] == "LONG"
    return (
        algo.get("symbol") == p["symbol"] and algo.get("algoStatus") == "NEW"
        and algo.get("orderType", algo.get("type")) == "STOP_MARKET"
        and algo.get("side") == ("SELL" if long else "BUY")
        and algo.get("positionSide") == ("SHORT" if long else "LONG")
        and algo.get("workingType") == p["working_type"]
        and str(algo.get("closePosition", False)).lower() == "false"
        and str(algo.get("reduceOnly", False)).lower() == "false"
        and str(algo.get("actualOrderId") or "0") == "0"
        and _d(algo["quantity"]) == _d(qty) and _d(algo["triggerPrice"]) == _d(trigger)
    )


async def _confirmed_hedge(p, trigger, qty, *, allow_manual=False):
    orders = await exchange.async_open_algos(p["symbol"])
    if len(orders) != 1 or not _matches(p, orders[0], trigger, qty):
        return None
    oid = int(orders[0]["algoId"])
    if oid != p["protection_order_id"]:
        if not allow_manual:
            return None
        old = await exchange.async_get_sl_order(p["symbol"], p["protection_order_id"])
        if old.get("algoStatus") != "CANCELED" or str(old.get("actualOrderId") or "0") != "0":
            return None
    return oid


async def _single(p):
    long, short = await exchange.async_get_positions(p["symbol"])
    pos, other = (long, short) if p["direction"] == "LONG" else (short, long)
    if other or not pos or pos.get("position_side") != p["direction"]:
        raise RuntimeError("Posición sin confirmar en modo cobertura. Revisa Binance.")
    return pos


async def _freeze_rebuys(p):
    total = Decimal(0)
    residual = []
    keep = []
    for oid in p["recompra_order_ids"]:
        order = await exchange.async_get_order(p["symbol"], oid)
        if order.get("status") not in exchange.FINAL_ORDER_STATUSES:
            order = await exchange.async_cancel_tracked_order(p["symbol"], oid)
        if not order or order.get("status") not in exchange.FINAL_ORDER_STATUSES:
            raise RuntimeError(f"Cancelación de recompra #{oid} sin confirmar.")
        executed = _d(order["executedQty"])
        total += executed
        if executed:
            keep.append(oid)
        if oid in p["exit_strategy"].get("open_before", []) and order["status"] == "CANCELED":
            remaining = _d(order["origQty"]) - executed
            if remaining > 0:
                residual.append([float(order["price"]), float(remaining)])
    return total, residual, keep


async def _trail(p, pos, events, stop_tp):
    s = p["exit_strategy"]
    symbol, direction = p["symbol"], p["direction"]
    current = (await exchange.async_get_ticker_price(symbol) if p["working_type"] == "CONTRACT_PRICE"
               else float(pos["mark_price"]))
    best = (max if direction == "LONG" else min)(s["best"], current)
    tick = exchange.binance_cache.get_filters(symbol)["tickSize"]
    target = trailing_stop(direction, s["initial_entry"], s["initial_trigger"], best, current,
                           tick, s.get("target"))
    if best != s["best"]:
        _save(p, {"best": best})
    if not target or (s.get("trailing_active") and target == p["trigger_price"]):
        return

    # Aceptar el último objetivo mostrado si el precio avanzó durante el ajuste manual.
    requested = s.get("target") or target
    oid = await _confirmed_hedge(p, requested, pos["cantidad"], allow_manual=s["phase"] == "TRAIL_PAUSED")
    if not oid or (s.get("trailing_active") and requested == p["trigger_price"]):
        _pause(p, events, "Cambio de cobertura no atómico. Verifica y ajusta la orden contraria en Binance. "
               "El motor comprobará el gatillo y la cantidad antes de retirar TP y recompras.",
               "TRAIL_PAUSED", target=target, target_qty=pos["cantidad"])
        return
    _save(p, {"phase": "TRAIL_CONFIRM", "target": requested, "reason": None},
          protection_order_id=oid, trigger_price=requested, total_qty=pos["cantidad"],
          avg_price=pos["precio_entrada"], clean_tp_enabled=0)
    await _finish_trail(p, events, stop_tp)


async def _finish_trail(p, events, stop_tp):
    if not await _confirmed_hedge(p, p["trigger_price"], p["entry_qty"]):
        _pause(p, events, "La nueva cobertura dejó de estar confirmada. Revisa las órdenes.")
        return
    filled, _, _ = await _freeze_rebuys(p)
    await stop_tp(p["symbol"], "TRAILING")
    pos = await _single(p)
    if filled or pos["cantidad"] != p["entry_qty"]:
        _pause(p, events, "La posición cambió durante el ajuste. Comprueba la cantidad cubierta.")
        return
    _save(p, {"phase": "TRAILING", "trailing_active": True, "reason": None}, recompra_order_ids=[])
    event = _event(p, "REARMED", f"Cobertura confirmada en {p['trigger_price']}. "
                   "TP y recompras retirados.", "success")
    event["payload"].update(trigger_price=p["trigger_price"], trailing=True)
    events.append(event)


def _grid(p, pos, filters):
    levels, _, avg = build_protection_plan(p["direction"], pos["precio_entrada"], p["entry_qty"],
                                          p["dist_pct"], p["num_recompras"], filters)
    total = sum(_d(q) for _, q in levels)
    sign = 1 if p["direction"] == "LONG" else -1
    tick = filters["tickSize"]
    raw = _d(avg) - sign * _d(p["risk_usd"]) / total
    rounding = ROUND_CEILING if sign == 1 else ROUND_FLOOR
    limit = (raw / tick).to_integral_value(rounding=rounding) * tick
    # Una cobertura más cercana limita la pérdida y sirve si queda detrás del último nivel.
    current = _d(p["trigger_price"])
    last = _d(levels[-1][0])
    if sign * (current - limit) >= 0 and sign * (last - current) > 0:
        limit = current
    if limit <= 0 or sign * (last - limit) <= 0 or any(
        _d(q) < filters["minQty"] or _d(q) * _d(price) < filters["minNotional"] for price, q in levels
    ):
        return None
    return {"levels": [list(level) for level in levels[1:]], "total": float(total),
            "avg": avg, "trigger": float(limit), "entry": pos["precio_entrada"]}


async def _quote(p, pos, filled, filters):
    # positionRisk V3 ya atribuye comisiones, PnL y funding a la pata. Sumar
    # incomeHistory del símbolo duplicaría costes e incluiría operaciones ajenas.
    if not pos.get("break_even") or _d(pos["break_even"]) <= 0:
        raise RuntimeError("Binance no confirmó el break even de esta posición.")
    s = p["exit_strategy"]
    if time.time() >= s.get("fee_until", 0):
        rate = float(await exchange.async_get_taker_rate(p["symbol"]))
        if not 0 <= rate < 1:
            raise ValueError("Comisión de salida inválida.")
        _save(p, {"rate": rate, "fee_until": time.time() + 300})
    rate = p["exit_strategy"]["rate"]
    direction = p["direction"]
    price = await exchange.async_get_exit_quote(p["symbol"], direction)
    args = (direction, pos["break_even"], pos["cantidad"])
    threshold = break_even_price(*args, 0, rate)
    tick = filters["tickSize"]
    rounding = ROUND_CEILING if direction == "LONG" else ROUND_FLOOR
    limit = (_d(threshold) / tick).to_integral_value(rounding=rounding) * tick
    plan = plan_rebuy_unload(*args, p["entry_qty"], [filled], price, 0, rate, filters["stepSize"],
                             filters["minQty"], filters["minNotional"])
    reached = _d(price) >= limit if direction == "LONG" else _d(price) <= limit
    return float(limit), plan if reached else None


async def reconcile(p, events):
    """Una búsqueda negativa tras un timeout no autoriza un nuevo envío."""
    s = p["exit_strategy"]
    pending = s.get("pending")
    if not pending:
        return True
    order = await exchange.async_find_order(p["symbol"], client_id=pending["client_id"])
    if not order:
        raise RuntimeError("Orden pendiente de confirmación. No se reenviará. Revisa Binance.")
    if (order.get("clientOrderId") != pending["client_id"] or order.get("symbol") != p["symbol"]
            or order.get("positionSide") != p["direction"] or order.get("side") != pending["side"]
            or _d(order["origQty"]) != _d(pending["qty"]) or _d(order["price"]) != _d(pending["price"])):
        raise RuntimeError("La orden recuperada no corresponde a la intención guardada.")
    status = order["status"]
    if pending["kind"] == "grid":
        if status not in exchange.OPEN_ORDER_STATUSES | exchange.FINAL_ORDER_STATUSES:
            raise RuntimeError("Recompra sin confirmar.")
        _save(p, {"pending": None}, recompra_order_ids=[*p["recompra_order_ids"], order["orderId"]])
        if status not in exchange.OPEN_ORDER_STATUSES | {"FILLED"}:
            _pause(p, events, "Rearme incompleto. Verifica las recompras y la cantidad cubierta.")
            return False
    else:
        if status not in exchange.FINAL_ORDER_STATUSES:
            raise RuntimeError("Descarga aún sin ejecución final confirmada.")
        filled = _d(order["executedQty"])
        if not 0 <= filled <= _d(pending["qty"]):
            raise RuntimeError("Cantidad de descarga inválida.")
        left = _d(pending["qty"]) - filled
        changes = {"pending": None, "remaining": float(left), "last_order": order["orderId"]}
        if not filled and status == "EXPIRED" and not s.get("partial_exit"):
            _save(p, {**changes, "phase": "RESTORE"})
            return True
        if filled and left:
            changes["partial_exit"] = True
        _save(p, changes)
        if status == "REJECTED" or (left and status not in {"EXPIRED", "CANCELED"}):
            _pause(p, events, "Descarga rechazada o incompleta. Verifica la posición y la cobertura.")
            return False
        if left:
            _pause(p, events, "Descarga incompleta. Grid suspendido hasta confirmar el resto en BE. "
                   "Revisa el tamaño de la cobertura.", "DRAIN")
            return False
        events.append(_event(p, "REBUY_UNLOADED", f"Descarga confirmada: {filled}.", "success"))
    return True


async def _submit(p, kind, price, qty, events):
    buy = (p["direction"] == "LONG") == (kind == "grid")
    pending = {"kind": kind, "side": "BUY" if buy else "SELL", "client_id": uuid4().hex,
               "price": price, "qty": qty}
    _save(p, {"pending": pending})
    await exchange.async_create_limit_order(
        p["symbol"], pending["side"], qty, price, p["direction"], client_id=pending["client_id"],
        time_in_force="GTC" if kind == "grid" else "FOK",
    )
    return await reconcile(p, events)


async def _rebuild(p, events):
    grid = p["exit_strategy"]["grid"]
    await risk.check_grid(p["symbol"], [(grid["entry"], p["entry_qty"]), *grid["levels"]], grid["trigger"])
    while len(p["recompra_order_ids"]) < len(grid["levels"]):
        pos = await _single(p)
        if (pos["cantidad"] != p["entry_qty"] or pos["precio_entrada"] != grid["entry"]
                or not await _confirmed_hedge(p, grid["trigger"], grid["total"])):
            _pause(p, events, "Cambió la posición o la cobertura durante el rearme. Revisa el grid.")
            return
        price, qty = grid["levels"][len(p["recompra_order_ids"])]
        if not await _submit(p, "grid", price, qty, events):
            return
    _save(p, {"phase": "REARMED", "reason": None, "grid": None, "remaining": None, "break_even": None,
              "target": None, "target_qty": None, "rebought": True, "residual": [], "open_before": []},
          entry_price=grid["entry"], avg_price=grid["avg"], total_qty=grid["total"], entry_order_ids=[])
    event = _event(p, "REARMED", f"Grid rearmado desde {grid['entry']}. "
                   f"Cobertura confirmada en {grid['trigger']}.", "success")
    event["payload"].update(new_entry_price=grid["entry"], new_size=p["entry_qty"], trigger_price=grid["trigger"])
    events.append(event)


async def _restore_unfilled(p, events):
    """Si el precio vuelve atrás sin descarga, reponer solo los saldos cancelados por el motor."""
    s = p["exit_strategy"]
    filters = exchange.binance_cache.get_filters(p["symbol"])
    expected = _d(p["entry_qty"]) + _d(s["remaining"])
    residual = s["residual"]
    if expected + sum(_d(q) for _, q in residual) != _d(p["total_qty"]):
        _pause(p, events, "El grid cancelado no coincide con la cobertura. Comprueba las cantidades.")
        return
    for price, qty in residual[len(p["recompra_order_ids"]) - s["kept"]:]:
        pos = await _single(p)
        await risk.check_grid(p["symbol"], [(pos["precio_entrada"], expected), *residual], p["trigger_price"])
        if (_d(pos["cantidad"]) != expected or _d(qty) < filters["minQty"]
                or _d(price) * _d(qty) < filters["minNotional"]
                or not await _confirmed_hedge(p, p["trigger_price"], p["total_qty"])):
            _pause(p, events, "No se pudo restaurar el saldo pendiente del grid. Verifica la cobertura.")
            return
        if not await _submit(p, "grid", price, qty, events):
            return
    _save(p, {"phase": "BE", "reason": None, "residual": [], "open_before": [], "retry_at": time.time() + 30})
    events.append(_event(p, "BE_RESTORED", "No se ejecutó la descarga. Se conserva la base y el grid."))


async def _unload(p, pos, filled, events):
    symbol = p["symbol"]
    filters = exchange.binance_cache.get_filters(symbol)
    s = p["exit_strategy"]
    draining = s["phase"] == "DRAIN"
    if draining and s.get("remaining") is None:
        # Incluso tras reiniciar a mitad de una cancelación, releer TODOS los fills.
        final, residual, keep = await _freeze_rebuys(p)
        _save(p, {"remaining": float(final), "residual": residual, "kept": len(keep)},
              recompra_order_ids=keep)
        pos = await _single(p)
        s = p["exit_strategy"]
    if draining:
        filled = _d(s["remaining"])
    if _d(pos["cantidad"]) != _d(p["entry_qty"]) + filled:
        _pause(p, events, "Cantidad distinta de la base más recompras. Verifica las ejecuciones.",
               "DRAIN" if draining else "SIZE_CHECK")
        return
    grid = _grid(p, pos, filters)
    if not grid:
        _pause(p, events, "El grid restante incumple los mínimos o el riesgo configurado.")
        return
    if filled:
        limit, plan = await _quote(p, pos, filled, filters)
        _save(p, {"break_even": limit, "remaining": float(filled), "rebought": True})
        if not plan or _d(plan["quantity"]) != filled:
            if draining and not s.get("partial_exit"):
                _save(p, {"phase": "RESTORE"})
                await _restore_unfilled(p, events)
            elif draining:
                _pause(p, events, "Sin precio o cantidad para completar la descarga. Grid suspendido; "
                       "revisa el tamaño de la cobertura.", "DRAIN")
            elif s["phase"] != "BE_PAUSED":
                _save(p, {"phase": "BE", "reason": None, "target": None, "target_qty": None})
            return
    tp = get_tp_monitor(symbol)
    if tp and tp["status"] == "ACTIVE":
        _pause(p, events, "Hay un TP activo. Revisa las órdenes antes de descargar.",
               "DRAIN" if draining else "TP_WAIT")
        return
    oid = await _confirmed_hedge(p, grid["trigger"], grid["total"], allow_manual=s["phase"] == "BE_PAUSED")
    if not oid:
        if draining:
            _pause(p, events, "Cobertura incompatible durante la descarga. Verifica el grid y la posición.")
        else:
            _pause(p, events, "Descarga en pausa: verifica la cobertura propuesta en Binance antes del rearme.",
                   "BE_PAUSED", target=grid["trigger"], target_qty=grid["total"])
        return
    if not draining:
        if time.time() < s.get("retry_at", 0):
            return
        open_orders = await exchange.async_checked_open_orders(symbol)
        if any(order["orderId"] not in p["recompra_order_ids"] for order in open_orders):
            _pause(p, events, "Hay otras órdenes abiertas. Verifícalas antes de descargar.", "TP_WAIT")
            return
        _save(p, {"phase": "DRAIN", "reason": None, "remaining": None, "target": None, "target_qty": None,
                  "open_before": [o["orderId"] for o in open_orders], "partial_exit": False},
              protection_order_id=oid, trigger_price=grid["trigger"], total_qty=grid["total"])
        return await _unload(p, pos, filled, events)
    if filled:
        if await exchange.async_checked_open_orders(symbol):
            _pause(p, events, "Hay órdenes abiertas durante la descarga. Comprueba la cobertura y el grid.")
            return
        latest = await _single(p)
        if any(latest[key] != pos[key] for key in ("cantidad", "precio_entrada", "break_even")):
            _pause(p, events, "La posición cambió antes de enviar la descarga. Verificando de nuevo.", "DRAIN")
            return
        if not await _submit(p, "unload", limit, float(filled), events):
            return
        if p["exit_strategy"]["phase"] == "RESTORE":
            await _restore_unfilled(p, events)
            return
        pos = await _single(p)
        grid = _grid(p, pos, filters)
    if pos["cantidad"] != p["entry_qty"]:
        raise RuntimeError("Esperando confirmación del tamaño base tras la descarga.")
    if not grid or not await _confirmed_hedge(p, grid["trigger"], grid["total"]):
        _pause(p, events, "Rearme en pausa. El promedio restante exige revisar la cobertura.")
        return
    _save(p, {"phase": "GRID", "grid": grid, "reason": None}, recompra_order_ids=[])
    await _rebuild(p, events)


async def sync_exit(p, pos, fills, events, stop_tp):
    """Devuelve True cuando la estrategia asume la coordinación del TP y el grid."""
    s = p["exit_strategy"]
    if s["phase"] == "REVIEW":
        return True
    if s["phase"] == "TRAIL_CONFIRM":
        await _finish_trail(p, events, stop_tp)
        return True
    if s["phase"] == "GRID":
        await _rebuild(p, events)
        return True
    if s["phase"] == "RESTORE":
        await _restore_unfilled(p, events)
        return True
    if pos.get("position_side") != p["direction"]:
        raise RuntimeError("Se requiere una posición confirmada en modo cobertura.")
    if p["entry_order_ids"] and not s.get("entry_confirmed"):
        entries = [await exchange.async_get_order(p["symbol"], oid) for oid in p["entry_order_ids"]]
        if any(o["status"] not in exchange.FINAL_ORDER_STATUSES for o in entries):
            return False
        base = sum(_d(o["executedQty"]) for o in entries)
        if base != _d(p["entry_qty"]):
            _pause(p, events, "Entrada parcial. Verifica la base y el tamaño de la cobertura.")
            return True
        # Un LIMIT puede ejecutarse a mejor precio que el previsto. Fijar R una sola vez.
        avg = sum(_d(o["executedQty"]) * _d(o["avgPrice"]) for o in entries) / base
        if avg <= 0:
            raise RuntimeError("Precio de ejecución de la entrada sin confirmar.")
        _save(p, {"entry_confirmed": True, "initial_entry": float(avg), "best": float(avg)})
    filled = sum((_d(q) for q in fills), Decimal(0))
    if filled or s["phase"] == "DRAIN":
        if s["phase"] in ("TRAIL_PAUSED", "TRAILING"):
            _save(p, {"target": None, "target_qty": None, "phase": "WAIT", "reason": None})
        if s["unload"]:
            await _unload(p, pos, filled, events)
        elif _d(pos["cantidad"]) != _d(p["entry_qty"]) + filled:
            _pause(p, events, "Cambio de tamaño. Rearme en pausa para evitar sustituir la cobertura.")
        else:
            _save(p, {"phase": "REBUY", "rebought": True})
        return True
    if pos["cantidad"] != p["entry_qty"]:
        _pause(p, events, "Verifica el tamaño de la posición antes de ajustar la cobertura.", "SIZE_CHECK")
        return True
    if s["phase"] == "SIZE_CHECK":
        _save(p, {"phase": "WAIT", "reason": None})
    if s["trailing"] and not s.get("rebought"):
        await _trail(p, pos, events, stop_tp)
    # Durante la pausa se conserva cualquier TP existente, sin crear uno nuevo.
    return bool(p["exit_strategy"].get("trailing_active")
                or p["exit_strategy"]["phase"] in {"TRAIL_PAUSED", "REVIEW"})
