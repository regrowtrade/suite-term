"""Protección automática de cuenta mediante cobertura (hedge) de riesgo controlado.

Sin dependencia de Telegram: emite eventos estructurados al EventBus (WebSocket + Journal Sync).
"""

import asyncio
from contextlib import nullcontext
import time
from decimal import Decimal
from uuid import uuid4
import risk_manager as risk

from config import DRY_RUN, logger
from strategy import round_price, build_protection_plan, calculate_clean_tp
from binance_service import (
    binance_cache,
    normalize_symbol,
    async_get_wallet_balance,
    async_get_positions,
    async_get_all_active_positions,
    async_get_all_open_orders,
    async_get_order,
    async_get_sl_order,
    async_find_order,
    async_find_algo_order,
    async_create_limit_order,
    async_create_stop_market_qty_order,
    async_cancel_tracked_order,
    async_cancel_algo_order,
    async_open_algos,
    order_quantity,
    FINAL_ORDER_STATUSES,
    position_order_locks,
)
from database import (
    save_protection,
    update_protection_orders,
    mark_protection_status,
    get_protection,
    get_pending_entries,
    get_active_protections,
    get_active_hedges,
    get_active_tp_monitors,
    get_tp_monitor,
    get_setting,
    set_setting,
    save_tp_monitor,
    update_tp_percentage,
    mark_tp_status,
    is_dry_run_mode,
)
from auto_tp import read_tp_fill, _sync_tp, _cancel_tp_order, CleanTpRejected, TP_TASKS
from exit_monitor import initial_state, reconcile, sync_exit
from event_bus import event_bus

PROTECTION_TASKS: dict[str, asyncio.Task] = {}
_FAILED_UNTIL: dict[str, float] = {}

DEFAULT_RISK_PCT = 5.0
DEFAULT_DIST_PCT = 3.0
DEFAULT_NUM_RECOMPRAS = 2
DEFAULT_WORKING_TYPE = "MARK_PRICE"


def load_defaults() -> dict:
    return {
        "risk_pct": float(get_setting("risk_pct", DEFAULT_RISK_PCT)),
        "dist_pct": float(get_setting("dist_pct", DEFAULT_DIST_PCT)),
        "num_recompras": int(get_setting("num_recompras", DEFAULT_NUM_RECOMPRAS)),
        "working_type": get_setting("working_type", DEFAULT_WORKING_TYPE),
    }


def _map_working_type(raw: str) -> str:
    v = raw.strip().upper()
    if v in ("MARK", "MARK_PRICE"):
        return "MARK_PRICE"
    if v in ("LAST", "CONTRACT", "CONTRACT_PRICE", "LAST_PRICE"):
        return "CONTRACT_PRICE"
    return DEFAULT_WORKING_TYPE


def save_defaults(risk_pct: float | None = None, dist_pct: float | None = None,
                  num_recompras: int | None = None, working_type: str | None = None) -> dict:
    if risk_pct is not None:
        if risk_pct <= 0 or risk_pct > 50:
            raise ValueError("risk_pct debe estar entre 0.1 y 50.")
        set_setting("risk_pct", float(risk_pct))
    if dist_pct is not None:
        if dist_pct <= 0 or dist_pct > 50:
            raise ValueError("dist_pct debe estar entre 0.1 y 50.")
        set_setting("dist_pct", float(dist_pct))
    if num_recompras is not None:
        set_setting("num_recompras", max(0, min(2, int(num_recompras))))
    if working_type is not None:
        set_setting("working_type", _map_working_type(working_type))
    return load_defaults()


def is_vigilante_enabled() -> bool:
    return get_setting("vigilante_enabled", "1") == "1"


def set_vigilante_enabled(enabled: bool) -> bool:
    set_setting("vigilante_enabled", "1" if enabled else "0")
    return is_vigilante_enabled()


def build_plan(direction: str, entry_price: float, entry_qty: float,
               dist_pct: float, num_recompras: int, filters: dict):
    return build_protection_plan(direction, entry_price, entry_qty, dist_pct, num_recompras, filters)


# ─── Detección de posiciones sin proteger ────────────────────────────────────

async def get_unprotected_positions():
    positions = await async_get_all_active_positions()
    by_sym: dict[str, dict] = {}
    for p in positions:
        d = by_sym.setdefault(p["symbol"], {"LONG": None, "SHORT": None})
        d[p["side"].upper()] = p

    out = []
    for sym, d in by_sym.items():
        has_long = d["LONG"] is not None
        has_short = d["SHORT"] is not None
        if has_long and has_short:
            continue
        if has_long:
            out.append((sym, "LONG", d["LONG"]))
        elif has_short:
            out.append((sym, "SHORT", d["SHORT"]))
    return out


def _get_known_order_ids() -> set:
    ids = set()
    for p in get_active_protections():
        ids.update(p["entry_order_ids"])
        ids.update(p["recompra_order_ids"])
        if p.get("protection_order_id"):
            ids.add(p["protection_order_id"])
    for h in get_active_hedges():
        ids.update(h["order_ids"])
        if h.get("tp_order_id"):
            ids.add(h["tp_order_id"])
        if h.get("sl_order_id"):
            ids.add(h["sl_order_id"])
    for t in get_active_tp_monitors():
        if t.get("order_id"):
            ids.add(t["order_id"])
    return ids


def _managed_symbols() -> set:
    managed = set()
    for p in get_active_protections():
        managed.add(p["symbol"])
    for h in get_active_hedges():
        managed.add(h["symbol"])
    for t in get_active_tp_monitors():
        managed.add(t["symbol"])
    managed.update(PROTECTION_TASKS.keys())
    return managed


# ─── Preview del plan de protección (para la Terminal Web) ───────────────────

async def preview_protection(symbol: str, risk_pct: float | None = None,
                             dist_pct: float | None = None, num_recompras: int | None = None,
                             working_type: str | None = None, *, trailing=False, unload=False) -> dict:
    symbol = normalize_symbol(symbol)
    defaults = load_defaults()
    risk_pct = defaults["risk_pct"] if risk_pct is None else float(risk_pct)
    dist_pct = defaults["dist_pct"] if dist_pct is None else float(dist_pct)
    num_recompras = defaults["num_recompras"] if num_recompras is None else max(0, min(2, int(num_recompras)))
    working_type = _map_working_type(working_type) if working_type else defaults["working_type"]

    filters = await asyncio.to_thread(binance_cache.get_filters, symbol)
    if not filters:
        raise ValueError(f"Símbolo {symbol} no disponible en Binance Futures.")

    pos_long, pos_short = await async_get_positions(symbol)
    if pos_long and pos_short:
        raise ValueError(f"{symbol} ya tiene LONG y SHORT abiertos (cobertura activa).")
    if not pos_long and not pos_short:
        raise ValueError(f"No hay una posición abierta en {symbol}.")

    direction = "LONG" if pos_long else "SHORT"
    if (pos_long or pos_short).get("position_side", direction) != direction:
        raise ValueError("La cobertura contraria requiere Hedge Mode. Puedes reducir la posición en Emergencia.")
    entry_price = pos_long["precio_entrada"] if pos_long else pos_short["precio_entrada"]
    entry_qty = pos_long["cantidad"] if pos_long else pos_short["cantidad"]

    balance = await async_get_wallet_balance()
    if balance <= 0:
        raise ValueError("No se pudo confirmar saldo USDT disponible en Binance.")

    risk_usd = balance * risk_pct / 100
    levels, total_qty, avg = build_plan(direction, entry_price, entry_qty, dist_pct, num_recompras, filters)
    trigger = avg - risk_usd / total_qty if direction == "LONG" else avg + risk_usd / total_qty
    trigger = float(round_price(trigger, filters["tickSize"])) if trigger > 0 else 0.0

    prices = [p for p, _ in levels]
    errors = []
    if unload and not num_recompras:
        errors.append("La descarga en break even requiere al menos una recompra.")
    if trigger <= 0:
        errors.append(f"El riesgo de {risk_pct}% da un gatillo no positivo ({trigger:g}).")
    elif (direction == "LONG" and trigger >= min(prices)) or (direction == "SHORT" and trigger <= max(prices)):
        errors.append(f"El gatillo ({trigger:g}) se activaría antes de completar las recompras.")

    min_notional = filters.get("minNotional", Decimal("5.0"))
    for i, (p, q) in enumerate(levels):
        if Decimal(str(q)) * Decimal(str(p)) < min_notional:
            tag = "Entrada" if i == 0 else f"Recompra {i}"
            errors.append(f"{tag} ({q} @ {p}) por debajo del mínimo nocional ({min_notional} USDT).")

    clean_tp = calculate_clean_tp(direction, entry_price, trigger, rr=1.5) if not errors else None
    return {
        "symbol": symbol,
        "direction": direction,
        "entry_price": entry_price,
        "entry_qty": entry_qty,
        "balance": round(balance, 2),
        "risk_pct": risk_pct,
        "risk_usd": round(risk_usd, 2),
        "dist_pct": dist_pct,
        "num_recompras": num_recompras,
        "working_type": working_type,
        "trailing": trailing,
        "unload": unload,
        "levels": [
            {"tag": "Entrada" if i == 0 else f"Recompra {i}", "price": p, "qty": q, "notional": round(p * q, 4)}
            for i, (p, q) in enumerate(levels)
        ],
        "total_qty": total_qty,
        "avg_price": avg,
        "trigger_price": trigger,
        "clean_tp": clean_tp,
        "valid": len(errors) == 0,
        "errors": errors,
    }


# ─── Colocación de la protección ─────────────────────────────────────────────

async def place_protection(symbol: str, direction: str, entry_price: float,
                           entry_qty: float, risk_pct: float, dist_pct: float,
                           num_recompras: int, working_type: str = "MARK_PRICE",
                           entry_order_ids: list | None = None, *, use_live_position: bool = False,
                           entry_request_id: str | None = None, trailing=False, unload=False, authorized=None, locked=False):
    symbol = normalize_symbol(symbol)
    entry_order_ids = entry_order_ids or []
    working_type = _map_working_type(working_type)

    if is_dry_run_mode(DRY_RUN):
        preview = await preview_protection(symbol, risk_pct, dist_pct, num_recompras, working_type,
                                           trailing=trailing, unload=unload)
        return {**preview, "dry_run": True}

    async with nullcontext() if locked else position_order_locks[symbol]:
        if risk.held(symbol):
            raise ValueError("Verifica el cierre pendiente antes de iniciar otra protección.")
        if any(op["symbol"] == symbol and op["client_id"] != entry_request_id for op in get_pending_entries()):
            raise ValueError(f"Hay una entrada pendiente de reconciliación para {symbol}.")
        existing = get_protection(symbol)
        if existing and existing["status"] == "ACTIVE":
            raise ValueError(f"Ya existe una protección activa para {symbol}.")
        tp_filled = await _tp_filled_quantity(symbol)
        if use_live_position or not entry_order_ids:
            pos = _single_position(await async_get_positions(symbol), direction)
            if not pos:
                raise ValueError(f"Ya no hay una posición {direction} sin cobertura en {symbol}.")
            entry_price, entry_qty = pos["precio_entrada"], pos["cantidad"]
            if pos.get("position_side", direction) != direction:
                raise ValueError("Posición incompatible con la cobertura contraria.")
            if authorized and not entry_request_id and (
                    entry_price != authorized["entry_price"] or entry_qty != authorized["entry_qty"]):
                raise ValueError("Cambió la posición. Revisa de nuevo la protección.")
        if not entry_request_id:
            from manual_exits import registry
            if registry(symbol) or await async_open_algos(symbol):
                raise ValueError("Hay órdenes condicionales abiertas. Revisa su compatibilidad en Binance.")
            if num_recompras and risk.paused("entries"):
                raise ValueError("Entradas pausadas. Solicita una protección sin recompras.")
            previous = get_setting(f"protection_batch:{risk.account()}:{symbol}")
            if previous and any(o.get("clientOrderId", "").startswith(previous + "-")
                                for o in await async_get_all_open_orders(symbol)):
                raise ValueError("Hay recompras de un intento anterior. Verifícalas antes de continuar.")
            # Impedir nuevos intentos automáticos si el proceso se interrumpe durante el envío.
            risk.pause("manual:" + symbol, True)
        result = await _place_protection_orders(
            symbol, direction, entry_price, entry_qty, risk_pct, dist_pct,
            num_recompras, working_type, entry_order_ids, tp_filled, entry_request_id=entry_request_id,
            trailing=trailing, unload=unload, authorized=authorized,
        )
        _start_protection_monitor(symbol)
        if authorized:
            saved = get_protection(symbol)
            if not saved or not risk.coverage(saved, await async_open_algos(symbol)):
                raise RuntimeError("Cobertura sin verificar.")
            if saved["total_qty"] != authorized["total_qty"] or saved["entry_price"] != authorized["entry_price"]:
                raise RuntimeError("Ejecución distinta: verifica la cobertura residual y las recompras.")
        risk.pause("manual:" + symbol, False)

    await event_bus.emit(
        "PROTECTION",
        "success",
        f"Protección registrada en {symbol}",
        f"{direction} | Riesgo {result['risk_usd']:.2f} USDT ({risk_pct}%) | Gatillo {result['trigger']:.6g}",
        symbol=symbol,
        payload={
            "event": "PROTECTION_PLACED",
            "direction": direction,
            "entry_price": entry_price,
            "entry_qty": entry_qty,
            "total_qty": result["total_qty"],
            "avg_price": result["avg"],
            "trigger_price": result["trigger"],
            "risk_pct": risk_pct,
            "risk_usd": result["risk_usd"],
            "dist_pct": dist_pct,
            "num_recompras": num_recompras,
            "levels": result["levels"],
        },
    )
    return result


async def _place_protection_orders(symbol, direction, entry_price, entry_qty, risk_pct,
                                   dist_pct, num_recompras, working_type,
                                   entry_order_ids, tp_filled_at_start, *, entry_request_id=None,
                                    trailing=False, unload=False, authorized=None):
    filters = await asyncio.to_thread(binance_cache.get_filters, symbol)
    if not filters:
        raise ValueError(f"Filtros no encontrados para {symbol}")

    balance = authorized["balance"] if authorized else await async_get_wallet_balance()
    if balance <= 0:
        raise ValueError("No se pudo confirmar un saldo disponible para calcular el riesgo.")
    risk_usd = balance * risk_pct / 100

    levels, total_qty, avg = build_plan(direction, entry_price, entry_qty, dist_pct, num_recompras, filters)
    if total_qty <= 0:
        raise ValueError("La posición restante es demasiado pequeña para protegerla.")
    trigger = avg - risk_usd / total_qty if direction == "LONG" else avg + risk_usd / total_qty
    trigger = float(round_price(trigger, filters["tickSize"]))
    if authorized:
        trigger = authorized["trigger_price"]
        risk_usd = authorized["risk_usd_effective"]
        if (entry_qty != authorized["entry_qty"] or entry_price != authorized["entry_price"]
                or (entry_request_id and num_recompras and risk.paused("entries"))):
            # Al recuperar tras una pausa tampoco se autoriza enviar nuevas recompras.
            if entry_qty > authorized["entry_qty"]:
                raise ValueError("La posición supera la cantidad autorizada. Revisa Binance.")
            levels = [(entry_price, entry_qty)]
            total_qty, avg, num_recompras = entry_qty, entry_price, 0
            risk_usd = abs(entry_price - trigger) * entry_qty
            trailing = unload = False
        else:
            levels = [(x["price"], x["qty"]) for x in authorized["levels"]]
            total_qty, avg = authorized["total_qty"], authorized["avg_price"]

    prices = [p for p, _ in levels]
    if trigger <= 0:
        raise ValueError(f"El riesgo de {risk_pct}% da un gatillo no positivo ({trigger:g}).")
    if (direction == "LONG" and trigger >= min(prices)) or (direction == "SHORT" and trigger <= max(prices)):
        raise ValueError(f"El gatillo calculado ({trigger:g}) se activaría antes de completar las recompras.")

    min_notional = filters.get("minNotional", Decimal("5.0"))
    if "market" in filters:
        order_quantity(filters, total_qty, market=True)
        for price, qty in levels[1:]:
            order_quantity(filters, qty)
        if any(not filters["minPrice"] <= Decimal(str(price)) <= filters["maxPrice"] for price in prices + [trigger]):
            raise ValueError("Precio fuera de los límites del contrato.")
        if Decimal(str(total_qty)) * Decimal(str(trigger)) < min_notional:
            raise ValueError("La cobertura queda por debajo del mínimo nocional.")
    if not entry_request_id and num_recompras:
        await risk.check_grid(symbol, levels, trigger)
    for p, q in levels:
        if Decimal(str(q)) * Decimal(str(p)) < min_notional:
            raise ValueError(f"Nivel {q} @ {p} por debajo del mínimo nocional de Binance ({min_notional} USDT).")

    batch = entry_request_id or uuid4().hex
    if not entry_request_id:
        set_setting(f"protection_batch:{risk.account()}:{symbol}", batch)
    recompra_ids = []
    recompra_side = "BUY" if direction == "LONG" else "SELL"
    placed_levels = [levels[0]]
    errors = []
    for index, (p, q) in enumerate(levels[1:], 1):
        client_id = f"{batch}-r{index}"
        try:
            res = await async_create_limit_order(symbol, recompra_side, q, p, direction, client_id=client_id)
        except Exception:
            res = await async_find_order(symbol, client_id=client_id)
            if not res or res.get("status") not in ("NEW", "PARTIALLY_FILLED", "FILLED"):
                errors.append(f"Recompra {index} sin confirmar.")
                break
        recompra_ids.append(res["orderId"])
        placed_levels.append((p, q))

    if errors:
        for oid in recompra_ids:
            await async_cancel_tracked_order(symbol, oid)
        raise RuntimeError("Recompras incompletas. Verifica la exposición y las órdenes.")
    prot_side = "SELL" if direction == "LONG" else "BUY"
    prot_pos_side = "SHORT" if direction == "LONG" else "LONG"
    client_id = f"{batch}-s"
    try:
        res = await async_create_stop_market_qty_order(
            symbol, prot_side, prot_pos_side, trigger, total_qty, working_type, client_id=client_id,
        )
    except Exception:
        res = await async_find_algo_order(symbol, client_id=client_id)
        if not res or res.get("algoStatus") not in ("NEW", "TRIGGERING", "TRIGGERED", "FINISHED"):
            for oid in recompra_ids:
                await async_cancel_tracked_order(symbol, oid)
            raise

    protection_order_id = res["algoId"]
    save_protection(
        symbol=symbol, direction=direction, risk_pct=risk_pct,
        risk_usd=risk_usd, dist_pct=dist_pct, num_recompras=num_recompras,
        entry_price=entry_price, entry_qty=entry_qty, total_qty=total_qty,
        avg_price=avg, trigger_price=trigger,
        entry_order_ids=entry_order_ids, recompra_order_ids=recompra_ids,
        protection_order_id=protection_order_id, working_type=working_type,
        tp_filled_at_start=tp_filled_at_start,
        clean_tp_enabled=True,
        exit_state=initial_state(trailing, unload, entry_price, trigger),
    )

    return {
        "levels": placed_levels, "total_qty": total_qty, "avg": avg,
        "trigger": trigger, "risk_usd": risk_usd, "balance": balance,
        "errors": errors, "protection_order_id": protection_order_id,
        "trailing": trailing, "unload": unload,
    }


async def cancel_protection(symbol: str) -> dict:
    symbol = normalize_symbol(symbol)
    if is_dry_run_mode(DRY_RUN):
        return {"dry_run": True, "symbol": symbol, "message": f"[DRY RUN] Se detendría protección en {symbol}."}

    async with position_order_locks[symbol]:
        p = get_protection(symbol)
        if not p or p["status"] != "ACTIVE" or risk.held(symbol):
            raise ValueError("No hay protección disponible para retirar o existe una revisión pendiente.")
        if any(await async_get_positions(symbol)):
            raise ValueError("Hay exposición abierta. Cierra la posición o ajusta su cobertura en Binance.")
        if p["entry_order_ids"] and await _entry_state(symbol, p["entry_order_ids"]) == "active":
            raise ValueError("Cancela primero la entrada pendiente desde Emergencia.")
        risk.pause("manual:" + symbol, True)
        await _stop_clean_tp(symbol, "STOPPED")
        await _remove_protection_orders(p)
        task = PROTECTION_TASKS.pop(symbol, None)
        if task:
            task.cancel()
        mark_protection_status(symbol, "CANCELED")

    msg = f"Protección detenida en {symbol}. Recompras y cobertura pendientes canceladas."
    await event_bus.emit("PROTECTION", "warning", f"Protección cancelada en {symbol}", msg, symbol=symbol)
    return {"symbol": symbol, "message": msg}


# ─── Monitor de protección ───────────────────────────────────────────────────

def _single_position(positions, direction):
    long, short = positions
    active, opposite = (long, short) if direction == "LONG" else (short, long)
    return active if not opposite else None


async def _tp_filled_quantity(symbol):
    tp = get_tp_monitor(symbol)
    if not tp:
        return 0
    if tp["status"] == "ACTIVE":
        await read_tp_fill(symbol, tp)
        tp = get_tp_monitor(symbol)
    return tp["filled_qty"]


async def _stop_clean_tp(symbol, status):
    """Una cobertura confirmada retira también el TP porcentual de la terminal."""
    tp = get_tp_monitor(symbol)
    if not tp or tp["status"] != "ACTIVE":
        return False
    if tp.get("mode") != "clean" and status not in {"HEDGE_ACTIVATED", "TRAILING"}:
        return False
    order = await read_tp_fill(symbol, tp)
    if order and order.get("status") not in FINAL_ORDER_STATUSES:
        await _cancel_tp_order(symbol, order["orderId"])
    elif tp["order_id"] is not None and not order:
        raise RuntimeError(f"No se pudo confirmar el estado del TP automático de {symbol}.")
    mark_tp_status(symbol, status)
    task = TP_TASKS.pop(symbol, None)
    if task and task is not asyncio.current_task():
        task.cancel()
    return True


async def _sync_clean_tp(p, pos):
    symbol, direction = p["symbol"], p["direction"]
    tp = get_tp_monitor(symbol)
    if tp and tp["status"] == "ACTIVE" and tp.get("mode") != "clean":
        return None
    entry = pos["precio_entrada"]
    trigger = p["trigger_price"]
    plan = calculate_clean_tp(direction, entry, trigger, rr=1.5)
    if plan is None:
        # An existing clean TP may no longer match the current position. Only
        # disable it after its cancellation has been confirmed; never touch a
        # manual TP. On an uncertain cancellation the caller retries safely.
        await _stop_clean_tp(symbol, "NOT_VIABLE")
        update_protection_orders(symbol, clean_tp_enabled=0)
        return {
            "severity": "warning",
            "message": (
                f"TP automático 1:1.5 no viable para {symbol}: el objetivo calculado "
                "no es positivo o la cobertura no es válida. No se colocó un nuevo TP. "
                "Comprueba las órdenes y gestiona el TP manualmente."
            ),
        }
    pct = plan["pct"]
    if not tp or tp["status"] != "ACTIVE":
        save_tp_monitor(symbol, pct, direction, mode="clean")
    else:
        update_tp_percentage(symbol, pct)
    try:
        message = await _sync_tp(symbol, get_tp_monitor(symbol))
    except CleanTpRejected as exc:
        update_protection_orders(symbol, clean_tp_enabled=0)
        mark_tp_status(symbol, "REJECTED")
        logger.warning("[TP] Binance rechazó el TP automático de %s: %s", symbol, exc)
        return {
            "severity": "warning",
            "message": (
                f"Binance rechazó el TP automático de {symbol} (error -2022). "
                "Se detuvieron los reintentos sin modificar cobertura ni recompras."
            ),
        }
    return {
        "severity": "success",
        "message": f"{message} (Automático 1:1.5 respecto a cobertura {trigger:.12g})",
    } if message else None


async def _cancel_protection_stop(symbol, algo_id, working_type=None):
    order = await async_get_sl_order(symbol, algo_id)
    working_type = working_type or order.get("workingType")
    if order.get("algoStatus") == "NEW":
        await async_cancel_algo_order(symbol, algo_id)
        order = await async_get_sl_order(symbol, algo_id)
    if (
        order.get("algoStatus") in {"CANCELED", "EXPIRED", "REJECTED"}
        and str(order.get("actualOrderId") or "0") == "0"
    ):
        return working_type
    raise RuntimeError(f"No se confirmó que la cobertura #{algo_id} se canceló sin ejecutarse.")


async def _remove_protection_orders(p):
    symbol = p["symbol"]
    await _recover_protection_order(p)
    for oid in p["recompra_order_ids"]:
        await async_cancel_tracked_order(symbol, oid)
    if any(await async_get_positions(symbol)):
        raise RuntimeError("Hay exposición. Se mantiene la cobertura; revisa el símbolo.")
    if p["protection_order_id"] is not None:
        working_type = await _cancel_protection_stop(symbol, p["protection_order_id"], p["working_type"])
        update_protection_orders(symbol, protection_order_id=None, working_type=working_type)
        p["working_type"] = working_type
    update_protection_orders(symbol, recompra_order_ids=[])


async def _recover_protection_order(p):
    if not p["pending_order"]:
        return
    symbol = p["symbol"]
    kind, client_id = p["pending_order"].split(":", 1)
    if kind == "stop":
        stop = await async_find_algo_order(symbol, client_id=client_id)
        if not stop:
            raise RuntimeError("Stop pendiente de verificación. No se reenviará.")
        p["protection_order_id"] = stop["algoId"]
    else:
        order = await async_find_order(symbol, client_id=client_id)
        if not order:
            raise RuntimeError("Recompra pendiente de verificación. No se reenviará.")
        p["recompra_order_ids"].append(order["orderId"])
    update_protection_orders(
        symbol,
        protection_order_id=p["protection_order_id"],
        recompra_order_ids=p["recompra_order_ids"],
        pending_order=None,
    )


async def _entry_state(symbol: str, entry_order_ids: list) -> str:
    if not entry_order_ids:
        return "filled"
    statuses = []
    for oid in entry_order_ids:
        try:
            o = await async_get_order(symbol, oid)
            statuses.append(o.get("status"))
        except Exception:
            statuses.append("UNKNOWN")
    if any(s in ("NEW", "PARTIALLY_FILLED") for s in statuses):
        return "active"
    if any(s in ("CANCELED", "EXPIRED", "REJECTED") for s in statuses):
        return "dead"
    if statuses and all(s == "FILLED" for s in statuses):
        return "filled"
    return "active"


async def _sync_protection(p, reported):
    symbol, direction = p["symbol"], p["direction"]
    long, short = await async_get_positions(symbol)
    pos, opposite = (long, short) if direction == "LONG" else (short, long)
    if opposite:
        await _stop_clean_tp(symbol, "HEDGE_ACTIVATED")
        await _recover_protection_order(p)
        tracked = set(p["recompra_order_ids"])
        for oid in tracked:
            await async_cancel_tracked_order(symbol, oid)
        if (p.get("exit_strategy") or {}).get("pending"):
            # Una consulta ambigua no debe impedir retirar las recompras conocidas.
            await reconcile(p, [])
            for oid in set(p["recompra_order_ids"]) - tracked:
                await async_cancel_tracked_order(symbol, oid)
        stop = await async_get_sl_order(symbol, p["protection_order_id"]) if p["protection_order_id"] else {}
        oid = stop.get("actualOrderId")
        fill = await async_get_order(symbol, oid) if str(oid or "0") != "0" else {}
        if (not pos or fill.get("status") != "FILLED" or fill.get("symbol") != symbol
                or fill.get("positionSide") != ("SHORT" if direction == "LONG" else "LONG")
                or fill.get("side") != ("SELL" if direction == "LONG" else "BUY")
                or risk.d(fill["executedQty"]) != risk.d(opposite["cantidad"])):
            raise RuntimeError("Pata contraria detectada sin confirmar el fill de cobertura. Revisa Binance.")
        mark_protection_status(symbol, "TRIGGERED")
        qty = min(pos["cantidad"], opposite["cantidad"])
        locked = ((opposite["precio_entrada"] - pos["precio_entrada"]) *
                  (1 if direction == "LONG" else -1) * qty)
        return [{
            "severity": "warning",
            "title": f"Cobertura ejecutada en {symbol}",
            "message": f"Resultado cubierto estimado: {locked:+.2f} USDT. Revisa el panel de Desmonte.",
            "payload": {
                "event": "HEDGE_TRIGGERED",
                "frozen_loss": max(0, -locked),
                "long": long,
                "short": short,
            },
        }], True

    events = []
    if (p.get("exit_strategy") or {}).get("pending") and not await reconcile(p, events) and pos:
        return events, False
    if not pos:
        tp = get_tp_monitor(symbol)
        if tp and tp.get("mode") == "clean" and tp["status"] == "ACTIVE":
            order = await read_tp_fill(symbol, tp)
            if order and float(order["executedQty"]) > 0:
                from database import tracked_entries
                owned = {op["client_id"] for op in tracked_entries() if op["symbol"] == symbol}
                for oid in p["entry_order_ids"]:
                    entry = await async_get_order(symbol, oid)
                    if entry.get("clientOrderId") in owned and entry["status"] not in FINAL_ORDER_STATUSES:
                        await async_cancel_tracked_order(symbol, oid)
                long, short = await async_get_positions(symbol)
                if long or short:
                    return [], False
                await _stop_clean_tp(symbol, "CLOSED")
        if await _entry_state(symbol, p["entry_order_ids"]) == "active":
            return [], False
        await _stop_clean_tp(symbol, "CLOSED")
        await _remove_protection_orders(p)
        mark_protection_status(symbol, "CLOSED")
        return [{
            "severity": "success",
            "title": f"Posición cerrada en {symbol}",
            "message": "Protección y recompras retiradas automáticamente.",
            "payload": {"event": "PROTECTION_CLOSED"},
        }], True

    if p["rearm_pending"]:
        # No existe sustitución atómica para la cobertura contraria.
        return events, False

    filled = 0.0
    fills = []
    rebuy_filled_count = 0
    for oid in p["recompra_order_ids"]:
        order = reported.get(oid) or await async_get_order(symbol, oid)
        ex_qty = float(order["executedQty"])
        fills.append(order["executedQty"])
        filled += ex_qty
        if ex_qty > 0:
            rebuy_filled_count += 1
        status = order.get("status")
        if oid not in reported and status in FINAL_ORDER_STATUSES:
            reported[oid] = order
            if status == "FILLED":
                fill_price = float(order.get("avgPrice") or order["price"])
                events.append({
                    "severity": "info",
                    "title": f"Recompra ejecutada en {symbol}",
                    "message": f"Ejecutada {order['executedQty']} @ {fill_price}.",
                    "payload": {
                        "event": "REBUY_FILLED",
                        "qty": ex_qty,
                        "price": fill_price,
                        "new_entry_price": pos["precio_entrada"],
                        "new_size": pos["cantidad"],
                        "rebuy_count": rebuy_filled_count,
                    },
                })
            elif not (p.get("exit_strategy") and p["exit_strategy"]["phase"] in ("DRAIN", "TRAIL_CONFIRM")):
                events.append({
                    "severity": "warning",
                    "title": f"Recompra cancelada en {symbol}",
                    "message": "Recompra cancelada externamente. Revisa el tamaño de la cobertura.",
                    "payload": {"event": "REBUY_CANCELED"},
                })

    if filled > 0:
        if p.get("clean_tp_enabled"):
            update_protection_orders(symbol, clean_tp_enabled=0)
            p["clean_tp_enabled"] = 0
        if await _stop_clean_tp(symbol, "REBUY"):
            events.append({
                "severity": "info",
                "title": f"TP automático retirado en {symbol}",
                "message": "Se ejecutó una recompra. Se retiró el TP 1:1.5.",
                "payload": {"event": "CLEAN_TP_REMOVED"},
            })
    if risk.paused("automation") and (p.get("exit_strategy") or filled):
        return events, False
    if p.get("exit_strategy") and await sync_exit(p, pos, fills, events, _stop_clean_tp):
        return events, False
    if not p.get("clean_tp_enabled"):
        await _stop_clean_tp(symbol, "REBUY")
    elif p.get("protection_order_id") is not None:
        try:
            tp_result = await _sync_clean_tp(p, pos)
            reported.pop("clean_tp_error", None)
        except Exception as exc:
            tp_result = None
            if not reported.get("clean_tp_error"):
                logger.error("[TP] No se pudo sincronizar el TP automático de %s: %s", symbol, exc)
                reported["clean_tp_error"] = True
                events.append({
                    "severity": "warning",
                    "title": f"TP automático pendiente en {symbol}",
                    "message": "No se pudo confirmar el estado del TP. Revisa las órdenes en Binance; se volverá a intentar.",
                    "payload": {"event": "CLEAN_TP_ERROR"},
                })
        if tp_result:
            events.append({
                "severity": tp_result["severity"],
                "title": f"Auto-TP 1:1.5 en {symbol}",
                "message": tp_result["message"],
                "payload": {"event": "CLEAN_TP_SYNCED" if tp_result["severity"] == "success" else "CLEAN_TP_UNAVAILABLE"},
            })

    if p.get("exit_strategy"):
        return events, False
    expected = p["entry_qty"] + filled
    if filled <= 0 or expected - pos["cantidad"] <= 1e-9:
        return events, False
    if p["entry_order_ids"]:
        entries = [await async_get_order(symbol, oid) for oid in p["entry_order_ids"]]
        if any(order.get("status") not in FINAL_ORDER_STATUSES for order in entries):
            return events, False
        expected = sum(float(order["executedQty"]) for order in entries) + filled

    tp_filled = await _tp_filled_quantity(symbol)
    expected -= max(0, tp_filled - p["tp_filled_at_start"])
    current = _single_position(await async_get_positions(symbol), direction)
    if (
        current
        and expected - current["cantidad"] > 1e-9
        and await _tp_filled_quantity(symbol) == tp_filled
    ):
        update_protection_orders(symbol, rearm_pending=True)
        events.append({
            "severity": "warning", "title": f"Reducción externa en {symbol}",
            "message": f"Posición restante {current['cantidad']}. Revisa recompras y cobertura en Binance.",
            "payload": {"event": "RESIZE_REVIEW"},
        })
    return events, False


async def monitor_protection(symbol: str):
    reported = {}
    warned = False
    while True:
        await asyncio.sleep(3)
        try:
            async with position_order_locks[symbol]:
                if risk.held(symbol):
                    continue
                p = get_protection(symbol)
                if not p or p["status"] != "ACTIVE":
                    PROTECTION_TASKS.pop(symbol, None)
                    return
                events, stopped = await _sync_protection(p, reported)
                if stopped:
                    PROTECTION_TASKS.pop(symbol, None)
            warned = False
            for ev in events:
                await event_bus.emit(
                    "PROTECTION",
                    ev["severity"],
                    ev["title"],
                    ev["message"],
                    symbol=symbol,
                    payload=ev.get("payload", {}),
                )
            if stopped:
                return
        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.error(f"[Proteccion] Error en monitor de {symbol}: {e}")
            if not warned:
                await event_bus.emit(
                    "PROTECTION",
                    "warning",
                    f"Error monitoreando protección en {symbol}",
                    str(e),
                    symbol=symbol,
                )
                warned = True


def restore_protection_monitor(p: dict):
    _start_protection_monitor(p["symbol"])


def _start_protection_monitor(symbol: str):
    if symbol in PROTECTION_TASKS and not PROTECTION_TASKS[symbol].done():
        return
    PROTECTION_TASKS[symbol] = asyncio.create_task(monitor_protection(symbol))


# ─── Vigilante automático ────────────────────────────────────────────────────

async def _auto_protect(sym: str, direction: str, entry_price: float, entry_qty: float, entry_order_ids: list):
    async with risk.gate:
        if (is_dry_run_mode(DRY_RUN) or risk.paused("automation") or risk.paused("manual:" + sym)
                or not is_vigilante_enabled() or risk.held(sym)):
            return
        if entry_order_ids:
            orders = await async_get_all_open_orders(sym)
            pending = [o for o in orders if o["orderId"] in entry_order_ids]
            if (len(pending) != len(entry_order_ids) or any(o["status"] != "NEW" for o in pending)
                    or any(await async_get_positions(sym))):
                raise ValueError("Hay cambios o ejecuciones parciales. Verifica la base antes de proteger.")
        defaults = load_defaults()
        await place_protection(
            sym, direction, entry_price, entry_qty,
            defaults["risk_pct"], defaults["dist_pct"], 0 if risk.paused("entries") else defaults["num_recompras"],
            defaults["working_type"], entry_order_ids=entry_order_ids,
        )


async def vigilante_once():
    if is_dry_run_mode(DRY_RUN) or risk.paused("automation"):
        return
    managed = _managed_symbols()
    managed.update(op["symbol"] for op in get_pending_entries())
    known_ids = _get_known_order_ids()
    open_orders = await async_get_all_open_orders()
    candidates = {}

    for o in open_orders:
        sym = o["symbol"]
        if sym in managed or o.get("orderId") in known_ids or risk.held(sym) or risk.paused("manual:" + sym):
            continue
        if o.get("type") not in ("LIMIT", "MARKET"):
            continue
        if o.get("reduceOnly") is True or str(o.get("reduceOnly")).lower() == "true":
            continue
        if o.get("closePosition") is True or str(o.get("closePosition")).lower() == "true":
            continue

        pos_side = o.get("positionSide", "BOTH")
        side = o.get("side")
        if pos_side == "LONG" and side == "BUY":
            direction = "LONG"
        elif pos_side == "SHORT" and side == "SELL":
            direction = "SHORT"
        else:
            continue

        price = float(o.get("price") or 0)
        qty = float(o.get("origQty") or 0)
        if price <= 0 or qty <= 0:
            continue

        c = candidates.setdefault((sym, direction), {"price_sum": 0.0, "qty": 0.0, "order_ids": []})
        c["price_sum"] += price * qty
        c["qty"] += qty
        c["order_ids"].append(o["orderId"])

    for (sym, direction), c in candidates.items():
        if sym in managed or sym in PROTECTION_TASKS:
            continue
        if sym in _FAILED_UNTIL and time.time() < _FAILED_UNTIL[sym]:
            continue
        try:
            await _auto_protect(sym, direction, c["price_sum"] / c["qty"], c["qty"], c["order_ids"])
        except Exception as e:
            logger.error(f"[Proteccion] No se pudo proteger {sym} (orden): {e}")
            _FAILED_UNTIL[sym] = time.time() + 60
            await event_bus.emit("PROTECTION", "error", f"Fallo al auto-proteger {sym}", str(e), symbol=sym)

    for sym, direction, pos in await get_unprotected_positions():
        if risk.held(sym) or risk.paused("manual:" + sym) or pos.get("positionSide") != direction:
            continue
        if sym in managed or sym in PROTECTION_TASKS:
            continue
        if sym in _FAILED_UNTIL and time.time() < _FAILED_UNTIL[sym]:
            continue
        try:
            await _auto_protect(sym, direction, pos["entryPrice"], pos["amount"], [])
        except Exception as e:
            logger.error(f"[Proteccion] No se pudo proteger {sym} (posición): {e}")
            _FAILED_UNTIL[sym] = time.time() + 60
            await event_bus.emit("PROTECTION", "error", f"Fallo al auto-proteger {sym}", str(e), symbol=sym)


async def vigilante_task():
    while True:
        try:
            if is_vigilante_enabled():
                await vigilante_once()
        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.error(f"[Proteccion] Error en vigilante: {e}")
        await asyncio.sleep(3)
