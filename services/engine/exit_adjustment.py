"""Revisión y modificación de salidas propias. No admite entradas ni órdenes externas."""
import asyncio
import json
from decimal import Decimal
from typing import Literal
from uuid import uuid4

from binance.exceptions import BinanceAPIException
from pydantic import BaseModel, ConfigDict, Field

import binance_service as exchange
import database as db
import risk_manager as risk
import simulator
from auto_tp import restore_tp_monitor
from config import DRY_RUN, execution_env_info
from event_bus import event_bus


class ExitMove(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    symbol: str = Field(pattern=r"^[\p{L}\p{N}_-]{1,32}USDT$")
    order_id: int = Field(gt=0)
    role: Literal["tp", "sl", "hedge_tp", "hedge_sl"]
    direction: Literal["LONG", "SHORT"]
    previous: Decimal = Field(gt=0, max_digits=32, decimal_places=16)
    price: Decimal = Field(gt=0, max_digits=32, decimal_places=16)
    dry_run: bool


class ConfirmMove(ExitMove):
    plan_id: str = Field(pattern=r"^[a-f0-9]{32}$")


def _review(req, market, entry, quantity, version):
    """La propuesta es de un solo uso y queda ligada a posición, orden, cuenta y modo."""
    market, entry, quantity = map(risk.d, (market, entry, quantity))
    sign = 1 if req.direction == "LONG" else -1
    stop = req.role in ("sl", "hedge_sl")
    if min(market, entry, quantity) <= 0 or req.price == req.previous:
        raise ValueError("Comprueba la posición y el nuevo precio.")
    if stop:
        if sign * (req.price - req.previous) <= 0:
            raise ValueError("Solo se puede acercar el stop al mercado para reducir riesgo.")
        if sign * (market - req.price) <= 0:
            raise ValueError("El SL se activaría inmediatamente. Revisa el precio.")
    elif sign * (req.price - market) <= 0 or (req.role == "tp" and sign * (req.price - entry) <= 0):
        raise ValueError("El TP debe quedar del lado de ganancia y más allá del mercado.")
    data = req.model_dump(mode="json", exclude={"plan_id"})
    plan = {**data, "quantity": str(quantity), "entry": str(entry), "version": str(version),
            "pnl": str(sign * (req.price - entry) * quantity)}
    if not isinstance(req, ConfirmMove):
        return risk.ticket("move_exit", data, plan)
    if risk.consume(req.plan_id, "move_exit", data) != plan:
        raise ValueError("Cambió la salida o la posición. Vuelve a revisarla.")
    return plan


def _is_stop(row, symbol, direction, price):
    return (row and row.get("symbol") == symbol and row.get("positionSide") == direction
            and row.get("side") == ("SELL" if direction == "LONG" else "BUY")
            and (row.get("orderType") or row.get("type")) == "STOP_MARKET"
            and str(row.get("closePosition")).lower() == "true"
            and row.get("workingType") == "CONTRACT_PRICE"
            and str(row.get("priceProtect", False)).lower() == "false"
            and risk.d(row["triggerPrice"]) == price)


async def reconcile_stop(hedge):
    """Recuperar un acuse perdido sin repetir la creación ni retirar el único stop."""
    symbol = hedge["symbol"]
    key = risk.hedge_key(symbol, "move_sl")
    pending = json.loads(db.get_setting(key, "null"))
    if not pending:
        return hedge
    if (pending["generation"] != hedge["created_at"] or pending["old"] != hedge["sl_order_id"]):
        raise RuntimeError("Hay un cambio de SL anterior pendiente de revisión.")
    current = await exchange.async_find_algo_order(symbol, client_id=pending["client"])
    price = risk.d(pending["price"])
    if (not _is_stop(current, symbol, pending["direction"], price)
            or current.get("clientAlgoId") != pending["client"] or not current.get("algoId")
            or int(current["algoId"]) == pending["old"]):
        raise RuntimeError("SL nuevo sin verificar. Comprueba ambas órdenes en Binance.")
    old = await exchange.async_get_sl_order(symbol, pending["old"])
    if (not _is_stop(old, symbol, pending["direction"], risk.d(pending["previous"]))
            or int(old["algoId"]) != pending["old"]):
        raise RuntimeError("SL original sin verificar.")
    final = ("EXPIRED", "REJECTED", "CANCELED")
    if int(old.get("actualOrderId") or 0) or current.get("algoStatus") in final:
        if current.get("algoStatus") == "NEW":
            await exchange.cancel_checked_algo(symbol, current["algoId"])
        db.set_setting(key, "null")
        return hedge
    if current.get("algoStatus") != "NEW":
        actual = int(current.get("actualOrderId") or 0)
        execution = await exchange.async_get_order(symbol, actual) if actual else None
        if (not execution or execution.get("status") != "FILLED" or execution.get("symbol") != symbol
                or execution.get("side") != current["side"] or execution.get("positionSide") != pending["direction"]
                or risk.d(execution["executedQty"]) <= 0):
            raise RuntimeError("Ejecución del SL nuevo sin confirmar.")
    if old.get("algoStatus") == "NEW":
        await exchange.cancel_checked_algo(symbol, pending["old"])
    elif old.get("algoStatus") not in final:
        raise RuntimeError("Estado del SL original sin confirmar.")
    db.confirm_stop_move(symbol, pending["old"], int(current["algoId"]), price, key)
    return db.get_hedge(symbol)


async def _move_stop(req, hedge, side):
    key = risk.hedge_key(req.symbol, "move_sl")
    client = uuid4().hex
    db.set_setting(key, json.dumps({"client": client, "old": req.order_id, "direction": req.direction,
                                   "generation": hedge["created_at"], "price": str(req.price),
                                   "previous": str(req.previous)}))
    try:
        await exchange.async_create_sl_market_order(req.symbol, side, req.direction, req.price, client_id=client)
    except BinanceAPIException as exc:
        # Un rechazo inequívoco deja el SL anterior intacto. Nunca cancelar primero.
        if exc.code in (-4130, -2021, -2022, -1111, -4002, -4014):
            db.set_setting(key, "null")
            raise ValueError(f"Binance rechazó el nuevo SL ({exc.code}). No se canceló el anterior.") from exc
        raise
    updated = await reconcile_stop(hedge)
    if updated["sl_order_id"] == req.order_id:
        raise RuntimeError("El SL cambió de estado durante el ajuste.")
    return updated["sl_order_id"]


async def _live(req):
    symbol = req.symbol
    if not execution_env_info(False)["trading_enabled"]:
        raise ValueError("Las escrituras en Binance están deshabilitadas.")
    if req.role == "sl":
        raise ValueError("Un gatillo de cobertura real abre otra posición. No es un SL.")
    hedge = db.get_hedge(symbol)
    is_hedge = req.role != "tp"
    track = hedge if is_hedge else db.get_tp_monitor(symbol)
    key = {"tp": "order_id", "hedge_sl": "sl_order_id", "hedge_tp": "tp_order_id"}[req.role]
    if (not track or track["status"] != "ACTIVE" or track.get(key) != req.order_id
            or track.get("pending_client_id") or json.loads(db.get_setting(risk.hedge_key(symbol, "move_sl"), "null"))
            or (not is_hedge and (track["side"] != req.direction or (hedge and hedge["status"] == "ACTIVE")))):
        raise ValueError("La orden ya no está gestionada por este monitor o requiere revisión.")
    if not is_hedge:
        protection = db.get_protection(symbol)
        state = (protection or {}).get("exit_strategy") or {}
        if protection and protection["status"] == "ACTIVE" and (
            protection.get("rearm_pending") or state.get("pending") or state.get("trailing_active")
            or state.get("phase") in ("DRAIN", "GRID", "RESTORE", "TRAIL_CONFIRM")
        ):
            raise ValueError("Hay una gestión de salida en curso.")
    stop = req.role == "hedge_sl"
    side = "SELL" if req.direction == "LONG" else "BUY"
    read = exchange.async_get_sl_order if stop else exchange.async_get_order
    legs, row, quote = await asyncio.gather(exchange.async_get_positions(symbol), read(symbol, req.order_id),
                                           exchange.ticker(symbol))
    leg, other = legs if req.direction == "LONG" else legs[::-1]
    if not leg or leg["position_side"] != req.direction or (not is_hedge and other):
        raise ValueError("La posición ha cambiado. Actualiza la terminal.")
    entry, quantity = risk.d(leg["precio_entrada"]), risk.d(leg["exact_qty"])
    if stop:
        if (not _is_stop(row, symbol, req.direction, req.previous) or row["algoStatus"] != "NEW"
                or int(row["algoId"]) != req.order_id or int(row.get("actualOrderId") or 0)
                or req.direction != ("LONG" if hedge["direction"] == "down" else "SHORT")):
            raise ValueError("No se verificó el SL de cierre del desmonte.")
    else:
        if (row["symbol"] != symbol or int(row["orderId"]) != req.order_id or row["status"] != "NEW"
                or row["side"] != side or row["positionSide"] != req.direction or row["type"] != "LIMIT"
                or row["timeInForce"] != "GTC" or risk.d(row["price"]) != req.previous
                or risk.d(row["executedQty"]) != 0 or risk.d(row["origQty"]) > quantity
                or (not is_hedge and (risk.d(row["origQty"]) != quantity or risk.d(track["entry_price"]) != entry))):
            raise ValueError("El TP cambió, tiene ejecuciones o no coincide con la posición.")
        quantity = risk.d(row["origQty"])
        # El último precio puede estar desfasado respecto a la mejor oferta.
        best = risk.d(await exchange.async_get_exit_quote(symbol, req.direction))
        if (req.price - best) * (1 if side == "SELL" else -1) <= 0:
            raise ValueError("El nuevo TP cruzaría el libro de órdenes.")
    market = exchange.checked_price(symbol, quote)
    version = (track["created_at"], track.get("mode"), row.get("updateTime"), leg["update_time"],
               (other["exact_qty"], other["update_time"]) if other else None)
    plan = _review(req, market, entry, quantity, version)
    if not isinstance(req, ConfirmMove):
        return plan
    if stop:
        return await _move_stop(req, hedge, side)
    try:
        result = await exchange.async_amend_limit(symbol, req.order_id, side, row["origQty"], format(req.price, "f"))
    except Exception:
        # Un timeout puede producirse después de aceptar el cambio. Solo leer por ID.
        result = await exchange.async_get_order(symbol, req.order_id)
    if (result.get("symbol") != symbol or int(result["orderId"]) != req.order_id or result["status"] != "NEW"
            or result["side"] != side or result["positionSide"] != req.direction
            or risk.d(result["price"]) != req.price or risk.d(result["origQty"]) != quantity
            or risk.d(result["executedQty"]) != 0):
        raise RuntimeError("Modificación del TP sin confirmar.")
    if not is_hedge:
        db.confirm_manual_tp(symbol, req.order_id, abs(req.price - entry) * 100 / entry)
        restore_tp_monitor({"symbol": symbol})
    return req.order_id


async def adjust(req):
    if req.dry_run != db.is_dry_run_mode(DRY_RUN) or risk.held(req.symbol) or risk.paused("automation"):
        raise ValueError("Revisa el modo, las pausas y las operaciones pendientes.")
    filters = await asyncio.to_thread(exchange.binance_cache.get_filters, req.symbol)
    if (not filters or not filters["minPrice"] <= req.price <= filters["maxPrice"]
            or req.price % filters["tickSize"]):
        raise ValueError("Precio fuera de rango o incompatible con el paso del contrato.")
    async with exchange.position_order_locks[req.symbol]:
        if req.dry_run:
            result = await simulator.adjust_exit(req, _review, isinstance(req, ConfirmMove))
        else:
            result = await _live(req)
    if not isinstance(req, ConfirmMove):
        return result
    await event_bus.emit("SIMULATION" if req.dry_run else "ORDER", "success", "Salida ajustada",
                         f"{req.symbol} {req.role}: {req.previous} → {req.price}", symbol=req.symbol)
    return {"ok": True, "symbol": req.symbol, "order_id": result, "price": str(req.price), "dry_run": req.dry_run}
