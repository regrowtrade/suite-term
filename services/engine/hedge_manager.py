"""Módulo de Desmonte de Cobertura Asistido (Hedge Dismantle Manager).

Extraído y desacoplado de Telegram: mantiene exactamente las mismas garantías
de grilla DCA (1x/1x/2x/4x), armado inmediato de SL nativo ante fills instantáneos,
TP promedio dinámico, recuperación ante reinicios y apagado seguro.
"""

import asyncio
import math
import risk_manager as risk
from position_closer import native_stop
from decimal import Decimal, ROUND_CEILING, ROUND_FLOOR

from config import DRY_RUN, logger
from strategy import (
    distancia_pct,
    calcular_ordenes,
    calcular_sl_conservador,
    validate_notional,
    round_quantity,
    round_price,
)
from binance_service import (
    binance_cache,
    normalize_symbol,
    async_get_wallet_balance,
    async_get_positions,
    async_get_order,
    async_get_sl_order,
    async_create_limit_order,
    async_create_sl_market_order,
    async_cancel_order,
    async_cancel_tracked_order,
    cancel_checked_algo,
    position_order_locks,
)
from database import (
    save_hedge,
    update_hedge_orders,
    mark_hedge_status,
    get_active_hedges,
    get_hedge,
    update_grid_orders,
    is_dry_run_mode,
)
from event_bus import event_bus

MONITORING_TASKS: dict[str, dict] = {}
SHUTTING_DOWN = False


async def monitor_ticks(symbol):
    from exit_adjustment import reconcile_stop
    warned = False
    while not SHUTTING_DOWN:
        async with position_order_locks[symbol]:
            hedge = get_hedge(symbol)
            if not hedge or hedge["status"] != "ACTIVE":
                MONITORING_TASKS.pop(symbol, None)
                return
            if not risk.held(symbol):
                try:
                    hedge = await reconcile_stop(hedge)
                    warned = False
                except Exception as exc:
                    logger.error("SL pendiente de verificar en %s: %s", symbol, exc)
                    if not warned:
                        warned = True
                        await event_bus.emit("HEDGE", "error", f"Revisar SL en {symbol}",
                                             "Cambio de SL sin confirmar. Comprueba ambas órdenes en Binance.",
                                             symbol=symbol)
                yield hedge
        await asyncio.sleep(1)


async def monitorear_async(
    symbol: str,
    order_ids: list,
    new_dist: float,
    sl_price: float | None,
    direction: str,
    tp_side: str,
    tp_pos_side: str,
    initial_tp_id: int | None = None,
    initial_sl_id: int | None = None,
):
    filled: dict[int, dict] = {}
    tp_order_id = initial_tp_id
    sl_order_id = initial_sl_id
    sl_error_count = 0

    sl_side = "SELL" if direction == "down" else "BUY"
    sl_pos_side = "LONG" if direction == "down" else "SHORT"
    sl_str = f"{sl_price:.6f}" if sl_price else "N/A"

    logger.info(f"[Hedge] Iniciando monitoreo de desmonte para {symbol} (SL: {sl_str})")

    async for tracked in monitor_ticks(symbol):
        if SHUTTING_DOWN:
            break
        sl_order_id = tracked["sl_order_id"]
        sl_price = tracked["sl_price"]
        sl_str = f"{sl_price:.6f}" if sl_price else "N/A"
        if symbol in MONITORING_TASKS:
            MONITORING_TASKS[symbol]["sl_order_id"] = sl_order_id

        nuevas = False
        pendientes = 0
        errores_consulta = 0

        for i, oid in enumerate(order_ids):
            if i in filled and filled[i].get("complete"):
                continue
            try:
                st = await async_get_order(symbol, oid)
                status = st.get("status")
                fq = float(st.get("executedQty", 0))
                if fq > 0 and (i not in filled or fq != filled[i]["cantidad"]):
                    fp = float(st.get("avgPrice") or st.get("price", 0))
                    filled[i] = {"precio": fp, "cantidad": fq, "complete": status == "FILLED"}
                    nuevas = True
                    await event_bus.emit(
                        "HEDGE",
                        "success",
                        f"Nivel {i + 1} ejecutado en {symbol}",
                        f"Orden {i + 1} llenada: {fq:.4f} @ {fp:.6f}",
                        symbol=symbol,
                        payload={"event": "GRID_ORDER_FILLED", "level": i + 1, "qty": fq, "price": fp},
                    )
                if status in ["NEW", "PARTIALLY_FILLED"]:
                    pendientes += 1
                elif status == "FILLED" and i in filled:
                    filled[i]["complete"] = True
            except Exception as e:
                logger.warning(f"[Hedge] Error consultando orden {oid} en {symbol}: {e}")
                errores_consulta += 1

        if symbol in MONITORING_TASKS:
            MONITORING_TASKS[symbol]["filled_count"] = len(filled)

        if order_ids and len(filled) == 0 and pendientes == 0 and errores_consulta == 0:
            await event_bus.emit(
                "HEDGE",
                "warning",
                f"Grilla cancelada externamente en {symbol}",
                "Las órdenes fueron canceladas en Binance. Monitoreo detenido; posiciones intactas.",
                symbol=symbol,
                payload={"event": "HEDGE_ABORTED"},
            )
            mark_hedge_status(symbol, "ABORTED")
            MONITORING_TASKS.pop(symbol, None)
            return

        # Verificar Stop Loss Nativo
        if sl_order_id:
            try:
                sl_st = await async_get_sl_order(symbol, sl_order_id)
                sl_status = sl_st.get("algoStatus")
                actual_order_id = sl_st.get("actualOrderId")
                actual_order = await async_get_order(symbol, actual_order_id) if str(actual_order_id or "0") != "0" else {}
                if (actual_order.get("status") == "FILLED" and actual_order.get("symbol") == symbol
                        and actual_order.get("side") == sl_side and actual_order.get("positionSide") == sl_pos_side
                        and Decimal(actual_order["executedQty"]) > 0):
                    logger.warning(f"[Hedge] Stop Loss nativo ejecutado en Binance para {symbol}")
                    for oid in order_ids + ([tp_order_id] if tp_order_id else []):
                        await async_cancel_tracked_order(symbol, oid)
                    await native_stop(symbol)
                    mark_hedge_status(symbol, "STOPPED")
                    await event_bus.emit(
                        "HEDGE",
                        "error",
                        f"Stop Loss ejecutado en {symbol}",
                        f"Gatillo {sl_str} activado en Binance. Sin posición tras la verificación.",
                        symbol=symbol,
                        payload={"event": "HEDGE_STOPPED", "sl_price": sl_price},
                    )
                    MONITORING_TASKS.pop(symbol, None)
                    return
                elif actual_order or sl_status not in ("NEW", "CANCELED", "REJECTED", "EXPIRED"):
                    raise RuntimeError("Ejecución del stop sin confirmar.")
                elif sl_status in ["CANCELED", "REJECTED", "EXPIRED"]:
                    logger.warning(f"[Hedge] SL nativo {sl_order_id} cancelado externamente en {symbol}. Se rearmará.")
                    sl_order_id = None
                    update_hedge_orders(symbol, sl_order_id=None)
                    if symbol in MONITORING_TASKS:
                        MONITORING_TASKS[symbol]["sl_order_id"] = None
            except Exception as e:
                logger.error(f"[Hedge] Error verificando SL {sl_order_id}: {e}")
                continue

        # Verificar Take Profit
        if tp_order_id:
            try:
                tp_st = await async_get_order(symbol, tp_order_id)
                if tp_st.get("status") == "FILLED":
                    fp = float(tp_st.get("avgPrice") or tp_st.get("price", 0))
                    fq = float(tp_st.get("executedQty", 0))
                    for oid in order_ids:
                        await async_cancel_tracked_order(symbol, oid)
                    long, short = await async_get_positions(symbol)
                    if (long or short) and (not long or not short or Decimal(long["exact_qty"]) != Decimal(short["exact_qty"])):
                        if not risk.paused("tp_review:" + symbol):
                            risk.pause("tp_review:" + symbol, True)
                            await event_bus.emit("HEDGE", "warning", f"Exposición residual en {symbol}",
                                                 "TP ejecutado. Verifica la cantidad restante y el stop.", symbol=symbol)
                        continue
                    if sl_order_id:
                        await cancel_checked_algo(symbol, sl_order_id)
                    risk.pause("tp_review:" + symbol, False)
                    mark_hedge_status(symbol, "COMPLETED")
                    await event_bus.emit(
                        "HEDGE",
                        "success",
                        f"Desmonte completado en {symbol}",
                        f"TP ejecutado: {fq:.4f} @ {fp:.6f}. Stop Loss y grilla restante cancelados.",
                        symbol=symbol,
                        payload={"event": "HEDGE_COMPLETED", "tp_price": fp, "tp_qty": fq},
                    )
                    MONITORING_TASKS.pop(symbol, None)
                    return
            except Exception as e:
                logger.error(f"[Hedge] Error consultando TP {tp_order_id}: {e}")
                continue

        # Armar SL Nativo en Binance apenas haya 1 ejecución
        if len(filled) > 0 and sl_price and sl_order_id is None:
            try:
                sl_res = await async_create_sl_market_order(symbol, sl_side, sl_pos_side, sl_price)
                sl_order_id = sl_res["algoId"]
                sl_error_count = 0
                update_hedge_orders(symbol, sl_order_id=sl_order_id, intent_key=risk.hedge_key(symbol, "sl"))
                if symbol in MONITORING_TASKS:
                    MONITORING_TASKS[symbol]["sl_order_id"] = sl_order_id
                await event_bus.emit(
                    "HEDGE",
                    "info",
                    f"Stop Loss nativo armado en {symbol}",
                    f"STOP_MARKET ({sl_side} {sl_pos_side}) armado en {sl_price:.6f}.",
                    symbol=symbol,
                    payload={"event": "SL_ARMED", "sl_order_id": sl_order_id, "sl_price": sl_price},
                )
            except Exception as e:
                sl_error_count += 1
                logger.critical(f"[Hedge] Error armando SL nativo ({symbol}, intento #{sl_error_count}): {e}")
                if sl_error_count == 1 or sl_error_count % 60 == 0:
                    await event_bus.emit(
                        "HEDGE",
                        "error",
                        f"Error armando SL nativo en {symbol}",
                        "Verifica el stop en Binance. El motor consultará la intención pendiente sin reenviarla.",
                        symbol=symbol,
                    )

        # Recalcular y colocar TP promedio
        if nuevas or (len(filled) > 0 and tp_order_id is None):
            total_q = sum(o["cantidad"] for o in filled.values())
            avg_p = sum(o["precio"] * o["cantidad"] for o in filled.values()) / total_q
            tp_price = avg_p * (1 + new_dist / 100) if direction == "down" else avg_p * (1 - new_dist / 100)

            if tp_order_id:
                if not await async_cancel_order(symbol, tp_order_id):
                    logger.error("No se pudo cancelar TP anterior %s; no se creará otro.", tp_order_id)
                    continue
                tp_order_id = None
                update_hedge_orders(symbol, tp_order_id=None)
                if symbol in MONITORING_TASKS:
                    MONITORING_TASKS[symbol]["tp_order_id"] = None

            try:
                res = await async_create_limit_order(symbol, tp_side, total_q, tp_price, tp_pos_side)
                tp_order_id = res["orderId"]
                update_hedge_orders(symbol, tp_order_id=tp_order_id, intent_key=risk.hedge_key(symbol, "limit"))
                if symbol in MONITORING_TASKS:
                    MONITORING_TASKS[symbol]["tp_order_id"] = tp_order_id
                    MONITORING_TASKS[symbol]["tp_price"] = tp_price
                await event_bus.emit(
                    "HEDGE",
                    "info",
                    f"TP de desmonte actualizado en {symbol}",
                    f"{total_q:.4f} @ {tp_price:.6f}",
                    symbol=symbol,
                    payload={"event": "HEDGE_TP_UPDATED", "tp_order_id": tp_order_id, "tp_price": tp_price, "qty": total_q},
                )
            except Exception as e:
                logger.error(f"[Hedge] Error actualizando TP para {symbol}: {e}")
                await event_bus.emit("HEDGE", "warning", f"Error actualizando TP en {symbol}", str(e), symbol=symbol)


def restore_monitor(hedge: dict):
    symbol = hedge["symbol"]
    task = asyncio.create_task(monitorear_async(
        symbol, hedge["order_ids"], hedge["new_dist"],
        hedge["sl_price"], hedge["direction"], hedge["tp_side"],
        hedge["tp_pos_side"], hedge["tp_order_id"], hedge["sl_order_id"],
    ))
    MONITORING_TASKS[symbol] = {
        "task": task,
        "orders": hedge["order_ids"],
        "tp_order_id": hedge["tp_order_id"],
        "sl_order_id": hedge["sl_order_id"],
        "lado": hedge["lado"],
        "filled_count": 0,
    }


# ─── Preview & Ejecución API ──────────────────────────────────────────────────

async def preview_hedge_dismantle(
    symbol: str,
    lado: str,
    pct: float,
    precio_inicio: float,
    perdida_max_usd: float,
) -> dict:
    symbol = normalize_symbol(symbol)
    lado = lado.strip().lower()
    if lado not in ("short", "long"):
        raise ValueError("lado debe ser 'short' o 'long'.")
    if pct not in (5, 10, 25, 50, 100):
        raise ValueError("pct debe ser 5, 10, 25, 50 o 100.")
    if not math.isfinite(precio_inicio) or precio_inicio <= 0:
        raise ValueError("precio_inicio debe ser positivo.")
    if not math.isfinite(perdida_max_usd) or perdida_max_usd <= 0:
        raise ValueError("perdida_max_usd debe ser mayor a 0.")

    filters_sym = binance_cache.get_filters(symbol)
    if not filters_sym:
        raise ValueError(f"Símbolo {symbol} no disponible en Binance Futures.")

    pos_long, pos_short = await async_get_positions(symbol)
    if not pos_long or not pos_short:
        raise ValueError(f"No se detecta cobertura en {symbol}. Se requieren LONG y SHORT abiertos.")

    hedge_dist = distancia_pct(pos_long["precio_entrada"], pos_short["precio_entrada"])
    mult_distancia = 1.50 if pct == 5 else 1.20
    new_dist = hedge_dist * mult_distancia
    direction = "down" if lado == "short" else "up"
    total_qty = pos_short["cantidad"] if lado == "short" else pos_long["cantidad"]
    init_qty = float(Decimal(str(total_qty)) * Decimal(str(pct)) / Decimal("100"))

    orders = calcular_ordenes(precio_inicio, init_qty, new_dist, direction, total_qty)
    min_notional = filters_sym.get("minNotional", Decimal("5.0"))

    errors = []
    formatted_orders = []
    for idx, o in enumerate(orders):
        qty = Decimal(round_quantity(o["cantidad"], filters_sym["stepSize"]))
        price = Decimal(round_price(o["precio"], filters_sym["tickSize"]))
        valid_order = qty >= filters_sym["minQty"] and price > 0 and validate_notional(qty, price, min_notional)
        if not valid_order:
            errors.append(f"Orden #{idx + 1} ({qty} @ {price}) no cumple mínimo nocional ({min_notional} USDT).")
        formatted_orders.append({
            "level": idx + 1,
            "cantidad": float(qty),
            "precio": float(price),
            "notional": round(float(qty * price), 4),
            "valid": valid_order,
        })

    total_cerrar = sum(o["cantidad"] for o in formatted_orders)
    sl_price = calcular_sl_conservador(
        pos_long["cantidad"], pos_short["cantidad"], formatted_orders, perdida_max_usd, direction
    )
    if sl_price is None or not math.isfinite(sl_price):
        errors.append("No se pudo calcular un Stop Loss conservador válido.")
        sl_rounded = None
    else:
        tick = filters_sym["tickSize"]
        rounding = ROUND_CEILING if direction == "down" else ROUND_FLOOR
        sl_rounded = float((Decimal(str(sl_price)) / tick).to_integral_value(rounding=rounding) * tick)
        if (
            sl_rounded <= 0
            or (direction == "down" and sl_rounded >= formatted_orders[0]["precio"])
            or (direction == "up" and sl_rounded <= formatted_orders[0]["precio"])
        ):
            errors.append("El Stop Loss calculado no es válido respecto al precio inicial y el tick.")

    wallet = await async_get_wallet_balance()
    return {
        "symbol": symbol,
        "lado": lado,
        "direction": direction,
        "pct": pct,
        "hedge_dist": round(hedge_dist, 4),
        "mult_distancia": mult_distancia,
        "new_dist": round(new_dist, 4),
        "precio_inicio": precio_inicio,
        "perdida_max_usd": perdida_max_usd,
        "wallet_balance": round(wallet, 2),
        "pos_long": pos_long,
        "pos_short": pos_short,
        "orders": formatted_orders,
        "total_cerrar": round(total_cerrar, 8),
        "total_cerrar_pct": round((total_cerrar / total_qty * 100) if total_qty > 0 else 0, 2),
        "sl_price": sl_rounded,
        "valid": len(errors) == 0,
        "errors": errors,
    }


async def start_hedge_dismantle(
    symbol: str,
    lado: str,
    pct: float,
    precio_inicio: float,
    perdida_max_usd: float,
    *, approved=None,
) -> dict:
    if SHUTTING_DOWN:
        raise RuntimeError("El motor se está apagando; no se aceptan nuevas coberturas.")

    plan = await preview_hedge_dismantle(symbol, lado, pct, precio_inicio, perdida_max_usd)
    if approved:
        for k in ("orders", "sl_price", "direction", "lado", "new_dist"):
            if plan[k] != approved[k]:
                raise ValueError("Cambió el plan de desmonte. Vuelve a revisar.")
        for key in ("pos_long", "pos_short"):
            if plan[key]["exact_qty"] != approved[key]["exact_qty"]:
                raise ValueError("Cambió la cantidad de la posición.")
    if not plan["valid"]:
        raise ValueError(" | ".join(plan["errors"]))

    if is_dry_run_mode(DRY_RUN):
        return {**plan, "dry_run": True}

    symbol = plan["symbol"]
    orders = plan["orders"]
    new_dist = plan["new_dist"]
    sl_price = plan["sl_price"]
    direction = plan["direction"]

    close_side = "BUY" if lado == "short" else "SELL"
    close_pos_side = "SHORT" if lado == "short" else "LONG"
    tp_side = "SELL" if lado == "short" else "BUY"
    tp_pos_side = "LONG" if lado == "short" else "SHORT"

    prev_hedge = get_hedge(symbol)
    if symbol in MONITORING_TASKS or (prev_hedge and prev_hedge["status"] in ("ACTIVE", "PAUSED")):
        raise ValueError(f"Ya existe una cobertura activa o pausada para {symbol}.")

    order_ids: list[int] = []
    sl_order_id: int | None = None
    try:
        current_long, current_short = await async_get_positions(symbol)
        orig_long = plan["pos_long"]["cantidad"]
        orig_short = plan["pos_short"]["cantidad"]
        if (
            not current_long
            or not current_short
            or Decimal(str(current_long["cantidad"])) != Decimal(str(orig_long))
            or Decimal(str(current_short["cantidad"])) != Decimal(str(orig_short))
        ):
            raise RuntimeError("Las posiciones cambiaron desde el cálculo. Vuelve a calcular el plan.")

        save_hedge(
            symbol=symbol, lado=lado, direction=direction, new_dist=new_dist,
            sl_price=sl_price, tp_side=tp_side, tp_pos_side=tp_pos_side, order_ids=[],
        )

        for o in orders:
            res = await async_create_limit_order(symbol, close_side, o["cantidad"], o["precio"], close_pos_side)
            order_ids.append(res["orderId"])
            update_grid_orders(symbol, order_ids, intent_key=risk.hedge_key(symbol, "limit"))

            if sl_order_id is None:
                for oid in order_ids:
                    state = await async_get_order(symbol, oid)
                    if float(state.get("executedQty", 0)) > 0:
                        sl_side = "SELL" if direction == "down" else "BUY"
                        sl_pos_side = "LONG" if direction == "down" else "SHORT"
                        sl_res = await async_create_sl_market_order(symbol, sl_side, sl_pos_side, sl_price)
                        sl_order_id = sl_res["algoId"]
                        update_hedge_orders(symbol, sl_order_id=sl_order_id, intent_key=risk.hedge_key(symbol, "sl"))
                        break

        task = asyncio.create_task(monitorear_async(
            symbol, order_ids, new_dist, sl_price, direction, tp_side, tp_pos_side,
            initial_sl_id=sl_order_id,
        ))
        MONITORING_TASKS[symbol] = {
            "task": task,
            "orders": order_ids,
            "tp_order_id": None,
            "sl_order_id": sl_order_id,
            "lado": lado,
            "filled_count": 0,
        }

        await event_bus.emit(
            "HEDGE",
            "success",
            f"Grilla de desmonte iniciada en {symbol}",
            f"Cierre {lado.upper()} ({len(order_ids)} niveles) | SL: {sl_price:.6f} "
            f"({'armado' if sl_order_id else 'pendiente de 1ra ejecución'}).",
            symbol=symbol,
            payload={
                "event": "DISMANTLE_GRID_PLACED",
                "lado": lado,
                "order_ids": order_ids,
                "sl_price": sl_price,
                "sl_armed": sl_order_id is not None,
            },
        )
        return {
            **plan,
            "dry_run": False,
            "order_ids": order_ids,
            "sl_order_id": sl_order_id,
        }

    except Exception as e:
        logger.error(f"[Hedge] Error ejecutando órdenes para {symbol}: {e}")
        if order_ids and symbol not in MONITORING_TASKS:
            task = asyncio.create_task(monitorear_async(
                symbol, order_ids, new_dist, sl_price, direction, tp_side, tp_pos_side,
                initial_sl_id=sl_order_id,
            ))
            MONITORING_TASKS[symbol] = {
                "task": task, "orders": order_ids, "tp_order_id": None,
                "sl_order_id": sl_order_id, "lado": lado, "filled_count": 0,
            }
        raise


async def abort_hedge(symbol: str) -> dict:
    symbol = normalize_symbol(symbol)
    if is_dry_run_mode(DRY_RUN):
        return {"dry_run": True, "symbol": symbol, "message": f"[DRY RUN] Se abortaría cobertura en {symbol}."}

    hedge = get_hedge(symbol)
    if risk.held(symbol):
        raise ValueError("Verifica el cierre antes de abortar el desmonte.")
    if hedge and hedge.get("sl_order_id") and any(await async_get_positions(symbol)):
        raise ValueError("El desmonte tiene un stop activo. Revisa la exposición antes de retirarlo.")
    task_info = MONITORING_TASKS.pop(symbol, None)
    if task_info:
        task_info["task"].cancel()

    hedge_data = get_hedge(symbol)
    order_ids_to_cancel = set()
    sl_ids = set()

    for src in (task_info, hedge_data):
        if not src:
            continue
        for oid in src.get("orders", src.get("order_ids", [])) or []:
            order_ids_to_cancel.add(oid)
        if src.get("tp_order_id"):
            order_ids_to_cancel.add(src["tp_order_id"])
        if src.get("sl_order_id"):
            sl_ids.add(src["sl_order_id"])

    canceladas = 0
    failures = []
    for oid in order_ids_to_cancel:
        res = await async_cancel_order(symbol, oid)
        if res:
            canceladas += 1
        else:
            try:
                status = (await async_get_order(symbol, oid)).get("status")
                if status not in ("FILLED", "CANCELED", "EXPIRED", "REJECTED"):
                    failures.append(str(oid))
            except Exception:
                failures.append(str(oid))

    for oid in sl_ids:
        try:
            await cancel_checked_algo(symbol, oid)
            canceladas += 1
        except Exception as e:
            logger.warning("No se pudo cancelar SL %s: %s", oid, e)
            failures.append(f"SL {oid}")

    if hedge_data and not failures:
        mark_hedge_status(symbol, "ABORTED")

    msg = f"Monitoreo detenido; {canceladas} cancelaciones confirmadas en {symbol}."
    await event_bus.emit("HEDGE", "warning", f"Desmonte abortado en {symbol}", msg, symbol=symbol)
    return {"symbol": symbol, "canceled": canceladas, "failures": failures, "message": msg}


async def safe_shutdown(force: bool = False) -> dict:
    """Equivalente web de /apagar: cancela grillas pendientes verificando SL/TP."""
    global SHUTTING_DOWN
    if SHUTTING_DOWN:
        return {"status": "already_shutting_down", "errors": [], "warnings": []}

    SHUTTING_DOWN = True
    tasks = [info["task"] for info in MONITORING_TASKS.values()]
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)
    MONITORING_TASKS.clear()

    errors, warnings = [], []
    for hedge in get_active_hedges():
        symbol = hedge["symbol"]
        if not hedge["order_ids"]:
            errors.append(f"{symbol}: sin IDs de grilla confirmados; revisa Binance.")
            continue
        executed = False
        for oid in hedge["order_ids"]:
            try:
                order = await async_get_order(symbol, oid)
                if order.get("status") in ("NEW", "PARTIALLY_FILLED"):
                    await async_cancel_order(symbol, oid)
                    order = await async_get_order(symbol, oid)
                if order.get("status") not in ("FILLED", "CANCELED", "EXPIRED", "REJECTED"):
                    errors.append(f"{symbol} orden {oid}: estado {order.get('status')} sin confirmar")
                executed |= float(order.get("executedQty", 0)) > 0
            except Exception as e:
                errors.append(f"{symbol} orden {oid}: {e}")

        try:
            pos_long, pos_short = await async_get_positions(symbol)
            long_qty = pos_long["cantidad"] if pos_long else 0
            short_qty = pos_short["cantidad"] if pos_short else 0
            exposed = abs(long_qty - short_qty) > 1e-12
        except Exception as e:
            errors.append(f"{symbol}: no se pudieron verificar posiciones ({e})")
            exposed = True

        if executed or exposed:
            try:
                sl = await async_get_sl_order(symbol, hedge["sl_order_id"]) if hedge["sl_order_id"] else {}
                if sl.get("algoStatus") != "NEW":
                    warnings.append(f"{symbol}: Stop Loss activo no confirmado")
                tp = await async_get_order(symbol, hedge["tp_order_id"]) if hedge["tp_order_id"] else {}
                if tp.get("status") not in ("NEW", "PARTIALLY_FILLED"):
                    warnings.append(f"{symbol}: Take Profit activo no confirmado")
            except Exception as e:
                warnings.append(f"{symbol}: no se pudo verificar TP/SL ({e})")

    if errors or (warnings and not force):
        SHUTTING_DOWN = False
        for hedge in get_active_hedges():
            if hedge["order_ids"]:
                restore_monitor(hedge)
        return {
            "status": "blocked",
            "can_force": bool(warnings and not errors),
            "errors": errors,
            "warnings": warnings,
        }

    for hedge in get_active_hedges():
        mark_hedge_status(hedge["symbol"], "PAUSED")

    await event_bus.emit(
        "SYSTEM",
        "warning",
        "Motor pausado de forma segura",
        "Grillas canceladas; posiciones y TP/SL existentes permanecen en Binance.",
    )
    return {"status": "paused", "errors": [], "warnings": warnings}
