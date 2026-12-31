"""Cierres supervisados. Una intención enviada nunca se reenvía al recuperar."""
import asyncio
import json
import time
from datetime import datetime, timezone
from decimal import Decimal
from typing import Literal
from uuid import uuid4

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field

import binance_service as ex
import database as db
import risk_manager as risk
from event_bus import event_bus
from risk_manager import d


class Target(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    scope: Literal["LEG", "SYMBOL", "ACCOUNT", "CANCEL"]
    symbol: str | None = Field(None, pattern=r"^[\p{L}0-9_]{1,32}USDT$")
    leg: Literal["LONG", "SHORT"] | None = None
    percent: Literal[25, 50, 75, 100] | None = None
    quantity: Decimal | None = Field(None, gt=0, max_digits=28, decimal_places=16)


class Confirmation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    plan_id: str = Field(pattern="^[0-9a-f]{32}$")
    confirmation: str


def active(row):
    return row if row and row["status"] == "ACTIVE" else {}


def owners(symbol):
    p = active(db.get_protection(symbol))
    h = db.get_hedge(symbol) or {}
    if h.get("status") not in ("ACTIVE", "PAUSED"):
        h = {}
    tp = active(db.get_tp_monitor(symbol))
    entries = {json.loads(op["result"])["order"]["orderId"]: op["client_id"]
               for op in db.tracked_entries() if op["symbol"] == symbol}
    normal = set(p.get("recompra_order_ids", [])) | set(h.get("order_ids", []))
    normal.update(i for i in (tp.get("order_id"), h.get("tp_order_id")) if i)
    algos = {i for i in (p.get("protection_order_id"), h.get("sl_order_id")) if i}
    from manual_exits import registry
    algos.update(int(row["algo_id"]) for row in registry(symbol).values() if row["algo_id"])
    return p, h, tp, entries, normal, algos


async def inventory(symbol):
    legs, orders, algos = await asyncio.gather(ex.async_get_positions(symbol),
                                              ex.async_checked_open_orders(symbol), ex.async_open_algos(symbol))
    return ({side: {"qty": leg["exact_qty"], "mode": leg["position_side"],
                    "entry": leg["precio_entrada"], "time": leg.get("update_time")}
             for side, leg in zip(("LONG", "SHORT"), legs) if leg}, orders, algos)


def _residual_details(legs, orders, algos, p, h, tp, *, after=None, required_qty=None, checked_at=None):
    """Datos observados y registrados para el asistente de cobertura residual, sin inventar valores."""
    if not (p or h or tp):
        return None
    direction = p.get("direction") if p else None
    registered_algo_id = p.get("protection_order_id") if p else None
    observed = None
    if registered_algo_id is not None:
        observed = next((a for a in algos if a.get("algoId") == registered_algo_id), None)
    if observed is None and len(algos) == 1:
        observed = algos[0]
    observed_algo = None
    if isinstance(observed, dict):
        observed_algo = {
            "algo_id": observed.get("algoId"),
            "quantity": str(observed["quantity"]) if observed.get("quantity") is not None else None,
            "trigger_price": str(observed["triggerPrice"]) if observed.get("triggerPrice") is not None else None,
            "working_type": observed.get("workingType"),
            "side": observed.get("side"),
            "position_side": observed.get("positionSide"),
            "status": observed.get("algoStatus"),
        }
    remaining_qty = None
    if after is not None and direction and direction in after:
        remaining_qty = str(after[direction])
    elif direction and direction in legs:
        remaining_qty = str(legs[direction]["qty"])
    req_qty_str = str(required_qty) if required_qty is not None else remaining_qty
    registered_qty = str(p["total_qty"]) if p and p.get("total_qty") is not None else None
    registered_trigger = str(p["trigger_price"]) if p and p.get("trigger_price") is not None else None
    excess_qty = None
    excess_source = None
    try:
        rem_dec = d(remaining_qty) if remaining_qty is not None else None
        if rem_dec is not None:
            if observed_algo and observed_algo["quantity"] is not None:
                cov_dec = d(observed_algo["quantity"])
                if cov_dec > rem_dec:
                    excess_qty = str(cov_dec - rem_dec)
                    excess_source = "observed"
            elif registered_qty is not None:
                cov_dec = d(registered_qty)
                if cov_dec > rem_dec:
                    excess_qty = str(cov_dec - rem_dec)
                    excess_source = "registered"
    except Exception:
        excess_qty = None
        excess_source = None
    rebuy_ids = set(p.get("recompra_order_ids", [])) if p else set()
    open_rebuys = sorted(str(o["orderId"]) for o in orders if o.get("orderId") in rebuy_ids)
    open_tp = str(tp["order_id"]) if tp and tp.get("order_id") and any(
        o.get("orderId") == tp["order_id"] for o in orders
    ) else None
    blockers = []
    if checked_at is not None:
        if h:
            blockers.append("Existe un desmonte activo en el símbolo.")
        if len(legs) > 1:
            blockers.append("Hay dos patas abiertas simultáneamente; el motor no adopta cobertura automáticamente.")
        if len(algos) == 0:
            blockers.append("No se observó ninguna orden condicional activa en Binance.")
        elif len(algos) > 1:
            blockers.append(f"Se observaron {len(algos)} órdenes condicionales abiertas; se requiere una única cobertura compatible.")
        elif observed_algo and req_qty_str is not None:
            try:
                if observed_algo["quantity"] is None or d(observed_algo["quantity"]) != d(req_qty_str):
                    blockers.append(
                        f"La cantidad de cobertura observada ({observed_algo['quantity'] or 'sin datos'}) "
                        f"difiere del remanente ({req_qty_str})."
                    )
                if registered_trigger is not None and (
                    observed_algo["trigger_price"] is None
                    or d(observed_algo["trigger_price"]) != d(registered_trigger)
                ):
                    blockers.append(
                        f"El gatillo observado ({observed_algo['trigger_price'] or 'sin datos'}) "
                        f"difiere del registrado ({registered_trigger})."
                    )
            except Exception:
                blockers.append("No se pudieron comparar las cantidades de cobertura observadas.")
        if orders:
            blockers.append(f"Quedan {len(orders)} orden(es) abierta(s) en el símbolo (recompras, TP o externas).")
        if tp:
            blockers.append("Hay un monitor Auto-TP activo pendiente de cierre o ajuste.")
    return {
        "direction": direction,
        "registered_qty": registered_qty,
        "registered_trigger": registered_trigger,
        "registered_algo_id": registered_algo_id,
        "working_type": p.get("working_type") if p else None,
        "observed_algo": observed_algo,
        "observed_algos_count": len(algos),
        "open_rebuys": open_rebuys,
        "open_tp": open_tp,
        "has_hedge": bool(h),
        "remaining_qty": remaining_qty,
        "required_qty": req_qty_str,
        "excess_qty": excess_qty,
        "excess_source": excess_source,
        "blockers": blockers,
        "checked_at": checked_at,
    }


async def inspect(symbol, mode, target):
    legs, orders, algos = await inventory(symbol)
    p, h, tp, entries, normal, conditional = owners(symbol)
    if any(row["mode"] != (side if mode == "HEDGE" else "BOTH") for side, row in legs.items()):
        raise ValueError("Modo de posición inconsistente.")
    close = {}
    if target.scope != "CANCEL" and (legs or target.scope != "ACCOUNT"):
        filters = await asyncio.to_thread(ex.binance_cache.get_filters, symbol)
        if not filters or not symbol.endswith("USDT"):
            raise ValueError(f"{symbol}: filtros no disponibles. Revisa el contrato en Binance.")
        for side, row in legs.items():
            if target.scope == "LEG" and side != target.leg:
                continue
            size = d(row["qty"])
            requested = target.quantity or size * (target.percent or 100) / 100
            if requested > size:
                raise ValueError("La cantidad supera la posición actual.")
            close[side] = ex.order_quantity(filters, requested, market=True,
                                            exact=not target.percent or target.percent == 100)
        if not close:
            raise ValueError(f"{symbol}: posición ya no disponible.")
    # Entradas externas adoptadas por el Vigilante no pertenecen al motor.
    increasing = set(p.get("recompra_order_ids", []))
    tracked = {o["orderId"] for o in orders if o["orderId"] in entries
               and entries[o["orderId"]] == o.get("clientOrderId")}
    normal.update(tracked)
    increasing.update(tracked)
    cancel = sorted(increasing.intersection(o["orderId"] for o in orders))
    if target.scope == "CANCEL":
        cancel = [i for i in cancel if i in tracked]
    exposure = {side: str(d(leg["qty"]) - d(close.get(side, 0))) for side, leg in legs.items()}
    return {"symbol": symbol, "before": legs, "close": close, "after": exposure, "cancel": cancel,
            "orders": sorted(o["orderId"] for o in orders), "algos": sorted(a["algoId"] for a in algos),
            "external": sorted([str(o["orderId"]) for o in orders if o["orderId"] not in normal] +
                               [f"Algo {a['algoId']}" for a in algos if a["algoId"] not in conditional]),
            "cleanup": sorted(str(o["orderId"]) for o in orders if o["orderId"] in normal - set(cancel)) +
                       sorted(f"Algo {a['algoId']}" for a in algos if a["algoId"] in conditional),
            "generation": [x.get("created_at") for x in (p, h, tp)],
            "protection": p.get("protection_order_id"), "hedge": bool(h), "tp": tp.get("order_id"),
            "covered": p.get("total_qty"), "trigger": p.get("trigger_price"),
            "residual": _residual_details(legs, orders, algos, p, h, tp, after=exposure)}


async def account_scope():
    positions, open_orders, algos = await asyncio.gather(
        ex.async_get_all_active_positions(), ex.async_get_all_open_orders(), ex.async_open_algos())
    symbols = {p["symbol"] for p in positions}
    tracked = {(op["symbol"], op["client_id"], json.loads(op["result"])["order"]["orderId"])
               for op in db.tracked_entries()}
    grids = {(p["symbol"], oid) for p in db.get_active_protections() for oid in p["recompra_order_ids"]}
    symbols.update(o["symbol"] for o in open_orders
                   if (o["symbol"], o.get("clientOrderId"), o["orderId"]) in tracked
                   or (o["symbol"], o["orderId"]) in grids)
    return symbols, sorted({o["symbol"] for o in open_orders + algos} - symbols)


def pending_symbols():
    return sorted({op["symbol"] for op in db.get_pending_entries()})


async def estimate(row):
    """Proyección sobre profundidad visible; nunca impide una reducción."""
    symbol = row["symbol"]
    if not row["close"]:
        return None
    try:
        async with asyncio.timeout(2):
            book, rate = await asyncio.gather(
                asyncio.to_thread(ex.binance_client.futures_order_book, symbol=symbol, limit=20),
                ex.async_get_taker_rate(symbol))
        if not -1500 <= time.time() * 1000 - int(book["T"]) <= 10000 or not 0 <= d(rate) < 1:
            return None
        cost = slip = Decimal(0)
        for side, amount in row["close"].items():
            depth = book["bids" if side == "LONG" else "asks"]
            best = d(depth[0][0])
            left = d(amount)
            for price, size, *_ in depth:
                if d(price) <= 0 or d(size) < 0:
                    return None
                take = min(left, d(size))
                cost += take * d(price)
                slip += take * abs(d(price) - best)
                left -= take
                if left == 0:
                    break
            if left:
                return None
        return {"fee": str(cost * d(rate)), "slippage": str(slip), "time": book["T"]}
    except Exception:
        return None


async def prepare(target, *, automatic=False):
    if target.scope == "LEG":
        if not target.leg or not target.symbol or (target.quantity is None) == (target.percent is None):
            raise ValueError("Selecciona símbolo, pata y un porcentaje o cantidad.")
    elif target.leg or target.percent or target.quantity or (bool(target.symbol) != (target.scope == "SYMBOL")):
        raise ValueError("Alcance de cierre ambiguo.")
    if risk.account() == "Simulación":
        raise ValueError("Simulación de planes: aún no hay cartera ejecutada para cerrar.")
    mode = await ex.position_mode()
    untouched = []
    if target.scope == "ACCOUNT":
        symbols, untouched = await account_scope()
    elif target.scope == "CANCEL":
        tracked = {(op["symbol"], op["client_id"]) for op in db.tracked_entries()}
        symbols = {o["symbol"] for o in await ex.async_get_all_open_orders()
                   if (o["symbol"], o.get("clientOrderId")) in tracked}
    else:
        symbols = {target.symbol}
    rows = []
    for symbol in sorted(symbols):
        row = await inspect(symbol, mode, target)
        if row["close"] or row["cancel"]:
            rows.append(row)
    if not rows:
        if target.scope == "ACCOUNT" and pending_symbols():
            raise ValueError("Hay entradas sin confirmar. Verifica sus identificadores en Binance antes de continuar.")
        raise ValueError("No se encontraron posiciones o entradas propias para esta acción.")
    costs = {}
    if not automatic:
        for offset in range(0, len(rows), 4):
            group = rows[offset:offset + 4]
            values = await asyncio.gather(*(estimate(r) for r in group))
            costs.update((r["symbol"], value) for r, value in zip(group, values))
    return {"mode": mode, "rows": rows, "target": target.model_dump(mode="json"), "costs": costs,
            "untouched": untouched,
            "pending_symbols": pending_symbols() if target.scope == "ACCOUNT" else [],
            "phrase": f"CERRAR {risk.account()}" if target.scope == "ACCOUNT" else "CONFIRMAR"}


def result_status(action):
    states = [r.get("status") for r in action["rows"]]
    if all(s == "VERIFIED" for s in states):
        return "VERIFIED"
    if all(s in ("VERIFIED", "RECONCILED", "SKIPPED") for s in states):
        return "RECONCILED"
    if any(s == "VERIFIED" or s == "PARTIAL" for s in states):
        return "PARTIAL"
    return "REVIEW"


async def settle(action, row, *, recovery=False):
    """Sólo lecturas para ejecuciones ambiguas. Limpieza propia únicamente si se confirma plano."""
    symbol = row["symbol"]
    row["uncertain"] = True
    unresolved = False
    for side, intent in row["sent"].items():
        order = await ex.async_find_order(symbol, client_id=intent["id"])
        if not order or (order.get("clientOrderId"), order.get("symbol"), order.get("side"),
                         order.get("positionSide")) != (intent["id"], symbol, "SELL" if side == "LONG" else "BUY",
                                                       side if action["mode"] == "HEDGE" else "BOTH"):
            unresolved = True
            continue
        intent.update(status=order["status"], filled=order["executedQty"])
        if (order["status"] not in ex.FINAL_ORDER_STATUSES or d(order["origQty"]) != d(row["close"][side])
                or not 0 <= d(order["executedQty"]) <= d(order["origQty"])):
            unresolved = True
    legs, orders, algos = await inventory(symbol)
    row["remaining"] = {k: v["qty"] for k, v in legs.items()}
    if unresolved:
        row.update(status="REVIEW", message="Ejecución pendiente. Verifica los identificadores en Binance; no reenvíes.")
        return
    row["uncertain"] = False
    if any(o["orderId"] in row["cancel"] for o in orders):
        row.update(status="REVIEW", message="Cancelación de entradas sin confirmar.")
        return
    p, h, tp, _, normal, conditional = owners(symbol)
    if any(x and x.get("created_at") != original
           for x, original in zip((p, h, tp), row["generation"])):
        row.update(status="REVIEW", message="Cambió la gestión del símbolo. Verifica las órdenes en Binance.")
        return
    if tp.get("pending_client_id"):
        from auto_tp import read_tp_fill
        await read_tp_fill(symbol, tp)
        p, h, tp, _, normal, conditional = owners(symbol)
    if legs and tp and recovery and not any(o["orderId"] == tp.get("order_id") for o in orders):
        if tp.get("order_id"):
            prior_tp = await ex.async_get_order(symbol, tp["order_id"])
            if prior_tp["status"] not in ex.FINAL_ORDER_STATUSES:
                raise RuntimeError("TP aún en curso.")
        db.mark_tp_status(symbol, "STOPPED")
        tp = {}
    if (p.get("pending_order") or (p.get("exit_strategy") or {}).get("pending") or tp.get("pending_client_id")):
        row.update(status="REVIEW", message="Hay una orden de protección o salida sin reconciliar. Verifica Binance.")
        return
    if not legs and (row["close"] or row["cancel"]):
        # No retirar la cobertura de otra entrada pendiente o de una nueva generación.
        if ((p and p.get("protection_order_id") != row["protection"]) or
                any(o["orderId"] in p.get("entry_order_ids", []) for o in orders)):
            row.update(status="REVIEW", message="Hay otra entrada o protección. Verifica el símbolo.")
            return
        for order in orders:
            if order["orderId"] in normal and order["orderId"] in row["orders"]:
                await ex.async_cancel_tracked_order(symbol, order["orderId"])
        if any(await ex.async_get_positions(symbol)):
            raise RuntimeError("Cambió la posición durante el cierre.")
        for algo in algos:
            if algo["algoId"] in conditional and algo["algoId"] in row["algos"]:
                await ex.cancel_checked_algo(symbol, algo["algoId"])
        legs, orders, algos = await inventory(symbol)
        if legs or any(o["orderId"] in normal for o in orders) or any(a["algoId"] in conditional for a in algos):
            raise RuntimeError("Quedan órdenes o exposición del motor.")
        if p:
            db.mark_protection_status(symbol, "CLOSED")
        if tp:
            db.mark_tp_status(symbol, "CLOSED")
        if h:
            db.mark_hedge_status(symbol, "STOPPED")
        if p or h:
            await event_bus.emit("SYSTEM", "info", f"Sin exposición en {symbol}", "Posiciones verificadas.",
                                 symbol=symbol, payload={"event": "HEDGE_STOPPED" if h else "PROTECTION_CLOSED"})
    row["orders_left"] = [str(o["orderId"]) for o in orders] + [f"Algo {a['algoId']}" for a in algos]
    changed = {k: d(v["qty"]) for k, v in legs.items()} != {k: d(q) for k, q in row["after"].items() if d(q)}
    mismatch = (changed or set(row["sent"]) != set(row["close"]) or
                any(i["status"] != "FILLED" or d(i["filled"]) != d(row["close"][side])
                    for side, i in row["sent"].items()) or bool(row.get("cancel_changed")))
    if mismatch and not (recovery and (not legs or not (p or h or tp)) and not row["orders_left"]):
        row.update(status="PARTIAL" if any(d(i.get("filled", 0)) for i in row["sent"].values()) else "REVIEW",
                   message="La ejecución o posición difiere del plan. Verifica el remanente en Binance.")
        return
    required_qty = row.pop("required_qty", None)
    if legs and p and not h and len(legs) == 1 and p["direction"] in legs:
        from exit_monitor import _matches
        leg = legs[p["direction"]]
        # Tras un ajuste asistido sólo adoptar una sustitución inequívoca, sin recompras vivas.
        if (recovery and action["status"] != "EXECUTING" and required_qty == leg["qty"]
                and len(algos) == 1 and _matches(p, algos[0], p["trigger_price"], leg["qty"])
                and not orders and not tp and not (p.get("exit_strategy") or {}).get("pending")):
            if algos[0]["algoId"] != p["protection_order_id"]:
                original = await ex.async_get_sl_order(symbol, p["protection_order_id"])
                if original.get("algoStatus") != "CANCELED" or str(original.get("actualOrderId") or "0") != "0":
                    raise RuntimeError("Sustitución sin confirmar.")
            qty = d(leg["qty"])
            loss = abs(d(leg["entry"]) - d(p["trigger_price"])) * qty
            db.save_protection(symbol, p["direction"], p["risk_pct"], float(loss), p["dist_pct"], 0,
                               leg["entry"], float(qty), float(qty), leg["entry"], p["trigger_price"],
                               [], [], algos[0]["algoId"], p["working_type"])
            row.update(status="VERIFIED", message="Cobertura residual verificada. Sin rearme de recompras ni trailing.")
            return
    if legs and (p or h or tp):
        # No hay sustitución atómica de Algo en Binance. No retirar el stop original.
        req_qty = legs.get(p.get("direction"), {}).get("qty")
        row["required_qty"] = req_qty
        row["residual"] = _residual_details(
            legs, orders, algos, p, h, tp,
            required_qty=req_qty, checked_at=datetime.now(timezone.utc).isoformat(),
        )
        row.update(status="REVIEW", message="Exposición restante: ajusta cobertura, TP y grilla en Binance. "
                   "Automatizaciones del símbolo suspendidas hasta verificar.")
        return
    if not legs and row["orders_left"]:
        row.update(status="REVIEW", message="Sin posición. Quedan órdenes externas; revisa posible reapertura en Binance.")
        return
    if mismatch:
        row.update(status="RECONCILED", message="Saldo reconciliado. La ejecución difirió del plan; revisa el resultado.")
    else:
        row.update(status="VERIFIED", message="Cancelación verificada." if not row["close"] else "Reducción verificada.")


async def execute_row(action, row, *, recovery=False):
    symbol = row["symbol"]
    try:
        if not recovery:
            latest = await inspect(symbol, action["mode"], Target(**action["target"]))
            if latest != row:
                raise ValueError("La posición o sus órdenes cambiaron; vuelve a calcular.")
            row["sent"] = {}
            row["canceled"] = []
            db.save_action(action)
            for oid in row["cancel"]:
                final = await ex.async_cancel_tracked_order(symbol, oid)
                if not final or final.get("status") != "CANCELED" or final.get("orderId") != oid:
                    row["cancel_changed"] = True
                    raise ValueError("La orden terminó sin confirmar su cancelación. Verifica la posición.")
                row["canceled"].append(oid)
                db.save_action(action)
            for side, qty in row["close"].items():
                legs, orders, _ = await inventory(symbol)
                if legs.get(side) != row["before"][side] or any(o["orderId"] in row["cancel"] for o in orders):
                    raise ValueError("Se modificó la posición o queda una entrada abierta. Revisa Binance.")
                client = uuid4().hex
                row["sent"][side] = {"id": client}
                db.save_action(action)
                try:
                    await ex.reduce_market(symbol, side, qty, action["mode"], client)
                except Exception:
                    # Incluso con timeout, la orden puede existir en Binance.
                    break
        if "sent" not in row:
            row.update(status="SKIPPED", message="Sin envío. Prepara una nueva acción.")
            return
        if set(row.get("canceled", [])) != set(row["cancel"]):
            row["cancel_changed"] = True
        await settle(action, row, recovery=recovery)
    except Exception as exc:
        row.update(status="REVIEW" if "sent" in row else "SKIPPED", uncertain=bool(row.get("sent")),
                   message=str(exc) if type(exc) is ValueError else "Estado sin confirmar. Revisa posiciones y órdenes en Binance.")
    finally:
        db.save_action(action)


async def run(action, *, recovery=False, locked=False):
    for row in action["rows"]:
        if row.get("status") in ("VERIFIED", "SKIPPED", "RECONCILED"):
            continue
        if locked:
            await execute_row(action, row, recovery=recovery)
        else:
            async with ex.position_order_locks[row["symbol"]]:
                await execute_row(action, row, recovery=recovery)
    action["status"] = result_status(action)
    if all(row["status"] == "SKIPPED" for row in action["rows"]):
        action["status"] = "SKIPPED"
    if action["kind"] == "ACCOUNT":
        try:
            remaining, untouched = await account_scope()
            action["outstanding"] = sorted(remaining | set(untouched))
            action["pending_symbols"] = pending_symbols()
            if remaining:
                action["status"] = "PARTIAL"
            elif untouched or action["pending_symbols"]:
                action["status"] = "REVIEW"
        except Exception:
            action["status"] = "REVIEW"
    db.save_action(action)
    await event_bus.emit("SAFETY", "info" if action["status"] == "VERIFIED" else "warning",
                         "Control de exposición", f"{action['status']}: {action['id']}",
                         payload={"action_id": action["id"]})
    return action


async def execute(key, plan, *, locked=False):
    symbols = [r["symbol"] for r in plan["rows"]]
    if await ex.position_mode() != plan["mode"]:
        raise HTTPException(409, "Cambió el modo de posición.")
    if plan["target"]["scope"] == "ACCOUNT":
        remaining, untouched = await account_scope()
        if (remaining != set(symbols) or untouched != plan["untouched"]
                or pending_symbols() != plan["pending_symbols"]):
            raise HTTPException(409, "Cambió la lista de posiciones. Vuelve a preparar el cierre.")
    # Sin await entre comprobar y reservar: el stop nativo también usa este coordinador.
    if any(r["symbol"] in symbols and (r.get("uncertain", True) or a["status"] == "EXECUTING")
           for a in db.safety_actions(risk.account(), pending=True) for r in a["rows"]
           if r.get("status") not in ("SKIPPED", "VERIFIED", "RECONCILED")):
        raise HTTPException(409, "Hay una acción sin reconciliar. Verifica primero su resultado.")
    if plan["target"]["scope"] == "ACCOUNT":
        risk.pause("entries", True)
    action = {**plan, "id": key, "account": risk.account(), "kind": plan["target"]["scope"],
              "symbols": symbols, "status": "EXECUTING"}
    db.save_action(action)
    return await run(action, locked=locked)


async def native_stop(symbol):
    """Invocado por el desmonte con el bloqueo del símbolo adquirido."""
    if not any(await ex.async_get_positions(symbol)):
        if await ex.async_checked_open_orders(symbol) or await ex.async_open_algos(symbol):
            raise RuntimeError("Quedan órdenes abiertas tras el stop nativo.")
        return
    plan = await prepare(Target(scope="SYMBOL", symbol=symbol), automatic=True)
    result = await execute(uuid4().hex, plan, locked=True)
    if result["status"] != "VERIFIED":
        raise RuntimeError("Stop ejecutado; cierre restante sin verificar.")
