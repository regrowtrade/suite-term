"""Salidas condicionales de cierre. Cada orden tiene su propio tamaño y ciclo de vida."""
import asyncio
from decimal import Decimal, ROUND_CEILING, ROUND_FLOOR
from typing import Literal
from uuid import uuid4

from binance.exceptions import BinanceAPIException
from pydantic import BaseModel, ConfigDict, Field

import binance_service as ex
import database as db
import risk_manager as risk
import simulator
from config import DRY_RUN, execution_env_info, logger
from event_bus import event_bus


class Level(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    unit: Literal["price", "pct", "usdt", "be", "fees", "cancel"]
    value: Decimal | None = Field(None, gt=0, max_digits=32, decimal_places=16)
    order_id: str | None = Field(None, pattern=r"^[1-9][0-9]{0,23}$")


class ManualExit(BaseModel):
    model_config = ConfigDict(extra="forbid")
    symbol: str = Field(pattern=r"^[\p{L}\p{N}_-]{1,32}USDT$")
    direction: Literal["LONG", "SHORT"]
    dry_run: bool
    percent: Literal[25, 50, 75, 100] = 100
    working_type: Literal["MARK_PRICE", "CONTRACT_PRICE"] = "MARK_PRICE"
    tp: Level | None = None
    sl: Level | None = None


class ConfirmManual(ManualExit):
    plan_id: str = Field(pattern=r"^[a-f0-9]{32}$")


def registry(symbol=None, *, history=False):
    with db.get_connection() as conn:
        rows = conn.execute("SELECT * FROM manual_exits WHERE account=? AND (active=1 OR ?) AND (? IS NULL OR symbol=?)",
                            (risk.account(), history, symbol, symbol)).fetchall()
    return {row["client_id"]: dict(row) for row in rows}


def _record(client, *, algo_id=None):
    with db.get_connection() as conn:
        conn.execute("UPDATE manual_exits SET active=?, algo_id=COALESCE(?,algo_id) WHERE client_id=?",
                     (int(algo_id is not None), algo_id, client))


def owned(row, records):
    record = records.get(row.get("clientAlgoId"))
    if not record or record["symbol"] != row.get("symbol"):
        return None
    side = record["direction"]
    if (not row.get("algoId") or record["algo_id"] not in (None, str(row["algoId"]))
            or row.get("side") != ("SELL" if side == "LONG" else "BUY")
            or (row.get("positionSide") != side and not (
                row.get("positionSide") == "BOTH" and str(row.get("reduceOnly")).lower() == "true"))
            or (row.get("orderType") or row.get("type")) != _order_type(record["role"])):
        return None
    return record


def _order_type(role):
    return "STOP_MARKET" if role == "sl" else "TAKE_PROFIT_MARKET"


def snapshot(algos, records):
    levels = []
    for row in algos:
        rec = owned(row, records)
        if not rec or row.get("algoStatus") != "NEW" or str(row.get("actualOrderId") or "0") != "0":
            continue
        qty = row.get("quantity") or row.get("totalQty")
        if (row.get("workingType") not in ("MARK_PRICE", "CONTRACT_PRICE") or not qty
                or not row.get("triggerPrice") or min(risk.d(qty), risk.d(row["triggerPrice"])) <= 0):
            continue
        levels.append({"id": str(row["algoId"]), "role": rec["role"], "direction": rec["direction"],
                       "price": str(row["triggerPrice"]), "quantity": str(qty),
                       "working_type": row["workingType"]})
    return sorted(levels, key=lambda item: item["id"])


def _price(level, role, sign, entry, qty, fee, filters):
    value = level.value
    if level.unit in ("pct", "usdt", "price"):
        if value is None:
            raise ValueError("Falta el importe del TP o SL.")
        raw = value
        if level.unit != "price":
            delta = entry * value / 100 if level.unit == "pct" else value / qty
            raw = entry + sign * (delta if role == "tp" else -delta)
    elif role == "sl" and level.unit in ("be", "fees"):
        raw = entry
        if level.unit == "fees":
            if not 0 <= fee < 1:
                raise ValueError("Comisión sin verificar.")
            raw *= (1 + sign * fee) / (1 - sign * fee)
    else:
        raise ValueError("Opción de salida inválida.")
    tick = filters["tickSize"]
    rounding = ROUND_CEILING if sign == 1 else ROUND_FLOOR
    price = (raw / tick).to_integral_value(rounding=rounding) * tick
    if price <= 0 or not filters["minPrice"] <= price <= filters["maxPrice"]:
        raise ValueError("Precio fuera de los límites del contrato.")
    return price


def review(req, filters, entry, size, market, fee, version, current):
    entry, size, market = map(risk.d, (entry, size, market))
    if min(entry, size, market) <= 0:
        raise ValueError("Posición o precio sin verificar.")
    sign = 1 if req.direction == "LONG" else -1
    changes = []
    for role, level in (("sl", req.sl), ("tp", req.tp)):
        if not level:
            continue
        existing = [row for row in current if row["role"] == role and row["direction"] == req.direction]
        old = next((o for o in existing if o["id"] == level.order_id), None)
        if (level.order_id and not old) or (existing and not old) or (not old and level.unit == "cancel"):
            raise ValueError("La orden cambió. Actualiza y vuelve a revisar.")
        if level.unit == "cancel":
            changes.append({**old, "action": "cancel", "pnl": None})
            continue
        if len(existing) > 1:
            raise ValueError("Hay varias salidas del mismo tipo. Revisa las órdenes antes de editar.")
        # Si ya hubo un cierre parcial, nunca reemplazar por más del remanente.
        qty = min(size, risk.d(old["quantity"])) if old else size * req.percent / 100
        qty = risk.d(ex.order_quantity(filters, qty, market=True, exact=bool(old) or req.percent == 100))
        price = _price(level, role, sign, entry, qty, fee, filters)
        if role == "tp" and (sign * (price - entry) <= 0 or sign * (price - market) <= 0):
            raise ValueError("El TP debe superar la entrada y el mercado en dirección de ganancia.")
        if role == "sl" and sign * (market - price) <= 0:
            raise ValueError("El SL se activaría inmediatamente. Revisa el precio de activación.")
        if old and ((price == risk.d(old["price"]) and qty == risk.d(old["quantity"])) or
                    (role == "sl" and sign * (price - risk.d(old["price"])) < 0)):
            raise ValueError("Cambia el precio. Solo se puede acercar el SL al mercado.")
        changes.append({"role": role, "id": level.order_id, "action": "replace" if old else "create",
                        "quantity": format(qty, "f"), "price": format(price, "f"),
                        "working_type": req.working_type, "pnl": str(sign * (price - entry) * qty)})
    plan = {"symbol": req.symbol, "direction": req.direction, "entry": str(entry), "size": str(size),
            "dry_run": req.dry_run, "changes": changes, "version": str(version),
            "current": sorted(current, key=lambda row: row["id"])}
    data = req.model_dump(mode="json", exclude={"plan_id"})
    if not isinstance(req, ConfirmManual):
        return risk.ticket("manual_exits", data, plan)
    if risk.consume(req.plan_id, "manual_exits", data) != plan:
        raise ValueError("La posición o sus salidas cambiaron. Revisa de nuevo.")
    return plan


async def _place(req, mode, change):
    client = uuid4().hex
    with db.get_connection() as conn:
        conn.execute("INSERT INTO manual_exits(client_id,account,symbol,direction,role) VALUES(?,?,?,?,?)",
                     (client, risk.account(), req.symbol, req.direction, change["role"]))
    try:
        await ex.async_manual_exit(req.symbol, req.direction, mode, _order_type(change["role"]),
                                   change["quantity"], change["price"], req.working_type, client)
    except BinanceAPIException as exc:
        if exc.code in (-4130, -2021, -2022, -1111, -4002, -4014, -1013):
            _record(client)
            raise ValueError(f"Binance rechazó {change['role'].upper()} ({exc.code}). Verifica las demás salidas.") from exc
    except Exception:
        logger.warning("Acuse pendiente para %s en %s", client, req.symbol)
    # Incluso tras un timeout: leer por ID del cliente, nunca reenviar.
    row = await ex.async_find_algo_order(req.symbol, client_id=client)
    if (not row or row.get("clientAlgoId") != client or not owned(row, registry(req.symbol))
            or row.get("algoStatus") != "NEW" or int(row.get("actualOrderId") or 0)
            or row["positionSide"] != mode or risk.d(row.get("quantity") or row.get("totalQty")) != risk.d(change["quantity"])
            or risk.d(row["triggerPrice"]) != risk.d(change["price"]) or row["workingType"] != req.working_type):
        raise RuntimeError("No se pudo verificar la nueva salida.")
    _record(client, algo_id=str(row["algoId"]))
    return str(row["algoId"])


async def _live(req, filters):
    symbol = req.symbol
    if not execution_env_info(False)["trading_enabled"]:
        raise ValueError("Escrituras en Binance deshabilitadas.")
    cancel = any(level and level.unit == "cancel" for level in (req.tp, req.sl))
    legs, orders, algos = await asyncio.gather(ex.async_get_positions(symbol),
                                               ex.async_checked_open_orders(symbol), ex.async_open_algos(symbol))
    if not isinstance(orders, list) or not isinstance(algos, list):
        raise RuntimeError("Inventario de órdenes sin verificar.")
    leg, other = legs if req.direction == "LONG" else legs[::-1]
    if not leg or leg["position_side"] not in (req.direction, "BOTH"):
        raise ValueError("La posición ya no está disponible.")
    records = registry(symbol)
    current = snapshot(algos, records)
    if not cancel:
        if (other or orders or len(current) != len(algos) or any(a["positionSide"] != leg["position_side"] for a in algos) or
                any(o["direction"] != req.direction for o in current) or
                any((item or {}).get("status") in ("ACTIVE", "PAUSED") for item in (
                    db.get_protection(symbol), db.get_hedge(symbol), db.get_tp_monitor(symbol))) or
                any(op["symbol"] == symbol for op in db.get_pending_entries())):
            raise ValueError("Hay cobertura, automatización u otras órdenes en este par. Revisa la estrategia.")
        if records.keys() - {a.get("clientAlgoId") for a in algos}:
            raise ValueError("Hay una salida anterior sin reconciliar. Verifica Binance antes de repetir.")
        if leg.get("update_time") is None:
            raise ValueError("Versión de la posición sin verificar.")
    market = leg["precio_entrada"] if cancel else (
        await ex.mark_price(symbol) if req.working_type == "MARK_PRICE"
        else ex.checked_price(symbol, await ex.ticker(symbol)))
    fee = risk.d(await ex.async_get_taker_rate(symbol)) if req.sl and req.sl.unit == "fees" else None
    version = (leg["position_side"], leg["update_time"])
    plan = review(req, filters, leg["precio_entrada"], leg["exact_qty"], market, fee, version, current)
    if not isinstance(req, ConfirmManual):
        return plan
    for index, change in enumerate(plan["changes"]):
        if index:
            # La primera orden puede haberse activado mientras llegaba el acuse.
            latest = await ex.async_get_positions(symbol)
            fresh, other = latest if req.direction == "LONG" else latest[::-1]
            if other or not fresh or any(fresh[k] != leg[k] for k in ("position_side", "update_time", "exact_qty", "precio_entrada")):
                raise ValueError("El SL se envió y cambió la posición. Verifica Binance antes de añadir el TP.")
        if change["action"] != "cancel":
            new_id = await _place(req, leg["position_side"], change)
            if new_id == change["id"]:
                raise RuntimeError("ID de reemplazo inesperado.")
        if change["id"]:
            old = next(a for a in algos if str(a["algoId"]) == change["id"])
            await ex.cancel_checked_algo(symbol, int(change["id"]))
            _record(old["clientAlgoId"])
    return plan


async def manage(req):
    if not (req.tp or req.sl) or (req.tp and req.sl and (req.tp.order_id or req.sl.order_id)):
        raise ValueError("Crea TP y/o SL, o modifica una sola orden a la vez.")
    if req.dry_run != db.is_dry_run_mode(DRY_RUN) or risk.held(req.symbol) or risk.paused("automation"):
        raise ValueError("Revisa el modo, las pausas y las acciones pendientes.")
    filters = await asyncio.to_thread(ex.binance_cache.get_filters, req.symbol)
    if not filters:
        raise ValueError("Contrato sin verificar.")
    async with ex.position_order_locks[req.symbol]:
        if req.dry_run:
            plan = await simulator.manual_exits(req, filters, review, isinstance(req, ConfirmManual))
        else:
            plan = await _live(req, filters)
    if not isinstance(req, ConfirmManual):
        return plan
    await event_bus.emit("SIMULATION" if req.dry_run else "ORDER", "success", "Salidas manuales",
                         f"{req.symbol} {req.direction}: " + ", ".join(
                             f"{c['role'].upper()} {'cancelado' if c['action']=='cancel' else c['price']}"
                             for c in plan["changes"]), symbol=req.symbol)
    return {"ok": True, "symbol": req.symbol, "dry_run": req.dry_run}


async def reconcile(symbol):
    """Retirar órdenes hermanas únicamente al confirmar el cierre de la pata."""
    async with ex.position_order_locks[symbol]:
        if risk.held(symbol) or db.is_dry_run_mode(DRY_RUN) or risk.paused("automation"):
            return
        records = registry(symbol)
        legs = await ex.async_get_positions(symbol)
        for client, rec in records.items():
            leg = legs[0 if rec["direction"] == "LONG" else 1]
            row = await ex.async_find_algo_order(symbol, client_id=client)
            if not row or row.get("clientAlgoId") != client or not owned(row, records):
                continue
            if row["algoStatus"] in ("CANCELED", "EXPIRED", "REJECTED", "FINISHED"):
                _record(client)
            elif row["algoStatus"] == "NEW" and not leg and not int(row.get("actualOrderId") or 0):
                await ex.cancel_checked_algo(symbol, row["algoId"])
                _record(client)
            elif not rec["algo_id"]:
                _record(client, algo_id=str(row["algoId"]))


async def reconcile_task():
    while True:
        await asyncio.sleep(5)
        if db.is_dry_run_mode(DRY_RUN):
            continue
        try:
            symbols = {r["symbol"] for r in registry().values()}
        except Exception:
            logger.exception("No se pudieron consultar las salidas manuales.")
            continue
        for symbol in symbols:
            try:
                await reconcile(symbol)
            except Exception:
                logger.exception("Salidas manuales pendientes de verificar en %s", symbol)
