"""Módulo de Take Profit automático (sin dependencia de Telegram).

Monitorea posiciones simples abiertas, coloca y sincroniza la orden LIMIT de TP,
soporta TP limpio 1:1.5 (mode='clean') y TP manual por porcentaje (mode='manual').
"""

import asyncio
import math
import risk_manager as risk
from uuid import uuid4

from binance.exceptions import BinanceAPIException

from config import DRY_RUN, logger
from binance_service import (
    binance_cache,
    normalize_symbol,
    async_get_positions,
    async_create_limit_order,
    async_find_order,
    async_cancel_tracked_order,
    OPEN_ORDER_STATUSES,
    FINAL_ORDER_STATUSES,
    position_order_locks,
)
from database import (
    save_tp_monitor,
    update_tp_monitor,
    mark_tp_status,
    get_tp_monitor,
    get_protection,
    record_tp_fill,
    update_protection_orders,
    is_dry_run_mode,
)
from event_bus import event_bus

TP_TASKS: dict[str, asyncio.Task] = {}
_ENTRY_EPS = 1e-9


class CleanTpRejected(Exception):
    """Binance rechazó definitivamente la colocación del TP automático."""


async def read_tp_fill(symbol: str, tp: dict | None):
    if not tp:
        return None
    order_id = tp["order_id"]
    if tp["pending_client_id"]:
        order = await async_find_order(symbol, client_id=tp["pending_client_id"])
        if not order:
            raise RuntimeError(f"TP de {symbol} pendiente de confirmación en Binance.")
        order_id = order["orderId"]
        update_tp_monitor(symbol, order_id, tp["entry_price"])
    else:
        order = await async_find_order(symbol, order_id) if order_id is not None else None
        if order_id is not None and not order:
            raise RuntimeError(f"Estado del TP #{order_id} sin confirmar.")
    if order:
        record_tp_fill(symbol, order_id, float(order["executedQty"]))
    return order


async def _cancel_tp_order(symbol: str, order_id: int):
    order = await async_cancel_tracked_order(symbol, order_id)
    if order:
        record_tp_fill(symbol, order_id, float(order["executedQty"]))
    update_tp_monitor(symbol, order_id=None)


async def _sync_tp(symbol: str, tp: dict):
    entry_price = tp["entry_price"]
    side, take_profit = tp["side"], tp["take_profit"]
    order = await read_tp_fill(symbol, tp)
    order_id = order["orderId"] if order else tp["order_id"]
    long, short = await async_get_positions(symbol)
    active, opposite = (long, short) if side == "LONG" else (short, long)

    if active and not opposite and order and order.get("status") in OPEN_ORDER_STATUSES:
        remaining = float(order["origQty"]) - float(order["executedQty"])
        if (
            entry_price is not None
            and abs(active["precio_entrada"] - entry_price) <= _ENTRY_EPS
            and math.isclose(remaining, active["cantidad"], rel_tol=0, abs_tol=1e-9)
        ):
            return None

    if order_id is not None:
        if order and order.get("status") in OPEN_ORDER_STATUSES:
            await _cancel_tp_order(symbol, order_id)
            long, short = await async_get_positions(symbol)
            active, opposite = (long, short) if side == "LONG" else (short, long)
        elif not order or order.get("status") in FINAL_ORDER_STATUSES:
            update_tp_monitor(symbol, order_id=None)
        else:
            raise RuntimeError(f"Estado del TP #{order_id} sin confirmar: {order.get('status')}")

    if not active or opposite:
        mark_tp_status(symbol, "HEDGE_ACTIVATED" if opposite else "CLOSED")
        TP_TASKS.pop(symbol, None)
        if active and opposite:
            return f"Cobertura activada en {symbol}: monitoreo TP detenido."
        return f"La posición {side} de {symbol} se cerró. Monitoreo TP detenido."

    cur_entry, qty = active["precio_entrada"], active["cantidad"]
    if cur_entry <= 0:
        return None
    offset = take_profit / 100 if side == "LONG" else -take_profit / 100
    tp_price = cur_entry * (1 + offset)
    tp_side = "SELL" if side == "LONG" else "BUY"
    client_id = uuid4().hex
    update_tp_monitor(symbol, None, cur_entry, pending_client_id=client_id)
    try:
        order = await async_create_limit_order(symbol, tp_side, qty, tp_price, side, client_id=client_id)
    except BinanceAPIException as exc:
        if tp.get("mode") == "clean" and exc.code == -2022:
            raise CleanTpRejected(str(exc)) from exc
        raise
    update_tp_monitor(symbol, order_id=order["orderId"], entry_price=cur_entry)
    actual_price = float(order.get("price") or tp_price)
    return f"TP de {symbol}: {qty:.12g} @ {actual_price:.12g} ({take_profit:.2f}%)."


async def monitor_tp(symbol: str):
    warned = False
    while True:
        await asyncio.sleep(2)
        try:
            async with position_order_locks[symbol]:
                if risk.held(symbol):
                    continue
                tp = get_tp_monitor(symbol)
                if not tp or tp["status"] != "ACTIVE":
                    TP_TASKS.pop(symbol, None)
                    return
                message = await _sync_tp(symbol, tp)
                stopped = symbol not in TP_TASKS
            warned = False
            if message:
                await event_bus.emit(
                    "TP",
                    "info" if stopped else "success",
                    f"Auto-TP {symbol}",
                    message,
                    symbol=symbol,
                    payload={"stopped": stopped},
                )
            if stopped:
                return
        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.error(f"[TP] Error en monitoreo de {symbol}: {e}")
            if not warned:
                await event_bus.emit(
                    "TP",
                    "warning",
                    f"Error en Auto-TP {symbol}",
                    f"No se pudo verificar o actualizar el TP: {e}",
                    symbol=symbol,
                )
                warned = True


def restore_tp_monitor(tp: dict):
    symbol = tp["symbol"]
    if symbol in TP_TASKS and not TP_TASKS[symbol].done():
        return
    TP_TASKS[symbol] = asyncio.create_task(monitor_tp(symbol))


async def start_manual_tp(symbol: str, take_profit_pct: float) -> dict:
    """Inicia un monitor de Take Profit manual sobre una posición abierta sin cobertura."""
    symbol = normalize_symbol(symbol)
    if not math.isfinite(take_profit_pct) or take_profit_pct <= 0:
        raise ValueError("El porcentaje de Take Profit debe ser mayor a 0.")
    if not binance_cache.get_filters(symbol):
        raise ValueError(f"Símbolo {symbol} no disponible en Binance Futures.")

    pos_long, pos_short = await async_get_positions(symbol)
    if pos_long and pos_short:
        raise ValueError(f"{symbol} ya tiene cobertura activa (LONG y SHORT). No aplica TP simple.")
    if not pos_long and not pos_short:
        raise ValueError(f"No hay posiciones abiertas en {symbol}.")

    side = "LONG" if pos_long else "SHORT"
    if (pos_long or pos_short).get("position_side", side) != side:
        raise ValueError("Auto-TP requiere Hedge Mode. Puedes reducir la posición desde Emergencia.")
    entry = pos_long["precio_entrada"] if pos_long else pos_short["precio_entrada"]
    tp_price = entry * (1 + take_profit_pct / 100) if side == "LONG" else entry * (1 - take_profit_pct / 100)

    if is_dry_run_mode(DRY_RUN):
        return {
            "dry_run": True,
            "symbol": symbol,
            "side": side,
            "take_profit": take_profit_pct,
            "tp_price": tp_price,
            "message": f"[DRY RUN] Se activaría Auto-TP {take_profit_pct}% @ {tp_price:.6f} en {symbol}.",
        }

    async with position_order_locks[symbol]:
        from manual_exits import registry
        if registry(symbol):
            raise ValueError("Hay salidas manuales. Revísalas en TP / SL antes de activar Auto-TP.")
        if risk.held(symbol):
            raise ValueError("Cierre pendiente de revisión.")
        protection = get_protection(symbol)
        if protection and protection["status"] == "ACTIVE":
            state = protection.get("exit_strategy") or {}
            if state.get("trailing_active") or state.get("pending") or state.get("phase") in (
                "DRAIN", "GRID", "RESTORE", "TRAIL_CONFIRM",
            ):
                raise ValueError("Gestión de salida en curso. No se puede iniciar otro TP.")
        existing = get_tp_monitor(symbol)
        if symbol in TP_TASKS or (existing and existing["status"] == "ACTIVE"):
            raise ValueError(f"Ya existe un monitoreo TP activo para {symbol}.")
        save_tp_monitor(symbol=symbol, take_profit=take_profit_pct, side=side, mode="manual")
        restore_tp_monitor({"symbol": symbol})

    await event_bus.emit(
        "TP",
        "info",
        f"Monitoreo Auto-TP iniciado en {symbol}",
        f"Objetivo {side} {take_profit_pct}% (≈ {tp_price:.6f}). La orden aún debe confirmarse en Binance.",
        symbol=symbol,
        payload={"side": side, "take_profit": take_profit_pct, "tp_price": tp_price},
    )
    return {
        "dry_run": False,
        "symbol": symbol,
        "side": side,
        "take_profit": take_profit_pct,
        "tp_price": tp_price,
    }


async def cancel_tp_monitor(symbol: str) -> dict:
    """Detiene un monitor TP activo (si es clean, mantiene protección y recompras)."""
    symbol = normalize_symbol(symbol)
    if is_dry_run_mode(DRY_RUN):
        return {"dry_run": True, "symbol": symbol, "message": f"[DRY RUN] Se cancelaría Auto-TP de {symbol}."}

    async with position_order_locks[symbol]:
        tp = get_tp_monitor(symbol)
        if tp and tp.get("mode") == "clean":
            update_protection_orders(symbol, clean_tp_enabled=0)
        if tp and tp["pending_client_id"]:
            await read_tp_fill(symbol, tp)
            tp = get_tp_monitor(symbol)
        if tp and tp["order_id"] is not None:
            await _cancel_tp_order(symbol, tp["order_id"])
        task = TP_TASKS.pop(symbol, None)
        if task:
            task.cancel()
        mark_tp_status(symbol, "STOPPED")
        is_clean = bool(tp and tp.get("mode") == "clean")
    msg = f"Monitoreo TP detenido en {symbol}. Se conservan las demás órdenes."
    await event_bus.emit("TP", "info", f"Auto-TP cancelado en {symbol}", msg, symbol=symbol)
    return {"symbol": symbol, "was_clean": is_clean, "message": msg}
