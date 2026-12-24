"""Políticas del motor de un solo proceso. Las reducciones no pasan por el límite de entrada."""
import asyncio
import hashlib
import time
from decimal import Decimal
from uuid import uuid4

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field

import binance_service as exchange
import database as db
import sessions
from config import BINANCE_API_KEY, DRY_RUN, DRY_RUN_BALANCE
from event_bus import event_bus

gate = asyncio.Lock()
_epoch = uuid4().hex
_plans = {}
LIVE_ACCOUNT = "Futures-" + hashlib.sha256(BINANCE_API_KEY.encode()).hexdigest()[:12]


def account():
    return "Simulación" if db.is_dry_run_mode(DRY_RUN) else LIVE_ACCOUNT


def hedge_key(symbol, kind):
    return f"pending:{account()}:{symbol}:{kind}"


def context():
    return f"{'dry' if db.is_dry_run_mode(DRY_RUN) else LIVE_ACCOUNT}:{_epoch}:{sessions.utc_day()}"


def invalidate():
    global _epoch
    _epoch = uuid4().hex
    _plans.clear()


def ticket(kind, request, plan):
    now = time.monotonic()
    for key, value in list(_plans.items()):
        if value[0] < now:
            del _plans[key]
    if len(_plans) >= 256:
        raise HTTPException(429, "Demasiadas propuestas. Espera a que caduquen.")
    key = uuid4().hex
    _plans[key] = (now + 30, context(), kind, request, plan)
    return {**plan, "plan_id": key, "expires_at": int(time.time() * 1000) + 30000}


def consume(key, kind, request):
    item = _plans.pop(key, None)
    if not item or item[0] <= time.monotonic() or item[1:4] != (context(), kind, request):
        raise HTTPException(409, "Propuesta caducada o modificada. Vuelve a revisar.")
    return item[4]


class Limits(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    trade: Decimal | None = Field(None, gt=0, max_digits=24, decimal_places=8)
    aggregate: Decimal | None = Field(None, gt=0, max_digits=24, decimal_places=8)
    exposure: Decimal | None = Field(None, gt=0, max_digits=24, decimal_places=8)
    leverage: int | None = Field(None, ge=1, le=125)
    positions: int | None = Field(None, ge=1)
    daily_loss: Decimal | None = Field(None, gt=0, max_digits=24, decimal_places=8)
    daily_trades: int | None = Field(None, ge=1, le=10000)
    balance_reserve: Decimal | None = Field(None, gt=0, max_digits=24, decimal_places=8)


def limits():
    return Limits.model_validate_json(db.get_setting("limits:" + account(), "{}"))


def _money_text(value):
    text = format(value, "f")
    return text.rstrip("0").rstrip(".") if "." in text else text


def session_block_reason(wallet, *, include_trades=True):
    """Devuelve el primer límite de sesión incumplido, sin inventar saldos."""
    try:
        view = sessions.view(account(), wallet)
    except ValueError:
        return "El estado de sesión no se puede leer."
    if view.get("status") == "corrupt":
        return "El estado de sesión no se puede leer."
    caps = limits()
    if view["status"] != "active" and (caps.daily_loss is not None or (include_trades and caps.daily_trades is not None)):
        return "El saldo de la sesión no está confirmado."
    if caps.daily_loss is not None:
        loss = view.get("loss")
        if loss is None:
            return "La pérdida de la sesión no está confirmada."
        if d(loss) >= caps.daily_loss:
            return (f"Pérdida máxima de sesión alcanzada: {_money_text(d(loss))} USDT "
                    f"frente al límite {_money_text(caps.daily_loss)} USDT.")
    if include_trades and caps.daily_trades is not None:
        entries = view.get("entries")
        if entries is None:
            return "Las entradas de la sesión no están confirmadas."
        if entries >= caps.daily_trades:
            return f"Límite de {caps.daily_trades} entrada(s) de sesión alcanzado."
    return None


def session_status(wallet=None, available=None):
    """Estado de sesión para la instantánea, con motivos de bloqueo visibles."""
    try:
        view = sessions.view(account(), wallet)
    except ValueError:
        view = {
            "status": "corrupt", "error": "El estado de sesión no se puede leer.",
            "baseline_wallet": None, "current_wallet": None, "pnl": None, "loss": None,
            "entries": None, "id": None, "date": None, "started_at": None,
        }
    blocked = []
    caps = limits()
    if view.get("status") == "corrupt":
        blocked.append("El estado de sesión no se puede leer.")
    elif view["status"] != "active" and (caps.daily_loss or caps.daily_trades):
        blocked.append("El saldo de la sesión no está confirmado.")
    else:
        if caps.daily_loss is not None:
            if view.get("loss") is None:
                if wallet is None:
                    blocked.append("Pérdida de sesión sin verificar.")
            elif d(view["loss"]) >= caps.daily_loss:
                blocked.append(f"Pérdida máxima de sesión alcanzada ({_money_text(d(view['loss']))} USDT).")
        if caps.daily_trades is not None and view.get("entries") is not None:
            if view["entries"] >= caps.daily_trades:
                blocked.append(f"Límite de {caps.daily_trades} entrada(s) de sesión alcanzado.")
    return {**view, "blocked": blocked}


def paused(key):
    return db.get_setting(f"{account()}:{key}") == "1"


def pause(key, enabled):
    db.set_setting(f"{account()}:{key}", "1" if enabled else "0")


def held(symbol):
    return any(r["symbol"] == symbol and r.get("status") not in ("SKIPPED", "VERIFIED", "RECONCILED")
               for a in db.safety_actions(account(), pending=True) for r in a["rows"])


def coverage(protection, algos):
    from exit_monitor import _matches
    return any(a.get("algoId") == protection["protection_order_id"] and
               _matches(protection, a, protection["trigger_price"], protection["total_qty"]) for a in algos)


def d(value):
    n = Decimal(str(value))
    if not n.is_finite():
        raise ValueError("Dato financiero no válido.")
    return n


def exposure(positions, protections, algos, orders):
    gross = net = risk = Decimal(0)
    unknown = False
    by_symbol = {}
    for leg in positions:
        if leg.get("notionalExact", leg.get("notional")) is None:
            return {"gross": None, "net": None, "open": None}
        amount = abs(d(leg.get("notionalExact", leg.get("notional"))))
        gross += amount
        net += amount if leg["side"] == "LONG" else -amount
        by_symbol.setdefault(leg["symbol"], []).append(leg)
    known, conditional = set(), set()
    for p in protections:
        sym = p["symbol"]
        known.update((sym, oid) for oid in p["entry_order_ids"] + p["recompra_order_ids"])
        conditional.add((sym, p["protection_order_id"]))
        legs = by_symbol.pop(sym, [])
        outstanding = [o for o in orders if o["symbol"] == sym and (sym, o["orderId"]) in known]
        confirmed_size = sum(d(l.get("exact_qty", l["amount"])) for l in legs)
        if any(o.get("origQty") is None or o.get("executedQty") is None for o in outstanding):
            unknown = True
        else:
            confirmed_size += sum(d(o["origQty"]) - d(o["executedQty"]) for o in outstanding)
        if (len(legs) > 1 or not coverage(p, algos) or held(sym) or p["rearm_pending"]
                or confirmed_size != d(p["total_qty"])
                or any(l["side"] != p["direction"] or d(l["amount"]) > d(p["total_qty"]) for l in legs)):
            unknown = True
        risk += max(d(p["risk_usd"]), abs(d(p["avg_price"]) - d(p["trigger_price"])) * d(p["total_qty"]))
    unknown |= bool(by_symbol) or any((a["symbol"], a["algoId"]) not in conditional for a in algos)
    unknown |= any((o["symbol"], o["orderId"]) not in known and
                   str(o.get("reduceOnly")).lower() != "true" for o in orders)
    return {"gross": str(gross), "net": str(net), "open": None if unknown else str(risk)}


async def reject(message, symbol):
    await event_bus.emit("RISK", "warning", "Entrada bloqueada", message, symbol=symbol)
    raise HTTPException(409, message)


async def check_grid(symbol, levels, trigger):
    """Las recompras posteriores también reservan riesgo, sin duplicar el plan del símbolo."""
    if paused("entries") or held(symbol):
        raise ValueError("Recompras en pausa. Comprueba la exposición del símbolo.")
    caps = limits()
    dry = db.is_dry_run_mode(DRY_RUN)
    if caps.daily_loss is not None or caps.balance_reserve is not None:
        if dry:
            from simulator import account_summary as simulated_account
            summary = simulated_account()
        else:
            summary = await exchange.async_get_account_summary()
        wallet = summary.get("walletExact", summary.get("walletBalance"))
        reason = session_block_reason(wallet, include_trades=False)
        if reason:
            raise ValueError(reason)
    cost = sum(d(q) * d(price) for price, q in levels)
    opposite = sum(d(q) for _, q in levels) * d(trigger)
    budget = abs(cost - opposite)
    if caps.trade and budget > caps.trade:
        raise ValueError("El riesgo de las recompras supera el límite de la operación.")
    if caps.exposure and cost + opposite > caps.exposure:
        raise ValueError("El nocional bruto con recompras y cobertura supera el límite por símbolo.")
    if dry and (caps.leverage or caps.balance_reserve or caps.aggregate or caps.positions):
        raise ValueError("El rearme de grillas no está disponible en simulación.")
    if caps.leverage or caps.balance_reserve:
        rows = await asyncio.to_thread(exchange.binance_client.futures_symbol_config, symbol=symbol)
        if len(rows) != 1 or rows[0]["symbol"] != symbol or not 0 < int(rows[0]["leverage"]) <= (caps.leverage or 125):
            raise ValueError("Apalancamiento sin confirmar o superior al límite.")
        if caps.balance_reserve:
            # La primera fila ya está en posición. Conservar margen para el resto y la cobertura.
            additional = (sum(d(q) * d(price) for price, q in levels[1:]) + opposite) / d(rows[0]["leverage"])
            if summary.get("availableExact") is None or d(summary["availableExact"]) - additional < caps.balance_reserve:
                raise ValueError("La reserva mínima de saldo se incumple con las recompras.")
    if caps.aggregate or caps.positions:
        positions, orders, algos = await asyncio.gather(exchange.async_get_all_active_positions(),
                                                        exchange.async_get_all_open_orders(), exchange.async_open_algos())
        if caps.positions and len({x["symbol"] for x in positions + orders + algos} | {symbol}) > caps.positions:
            raise ValueError("Se supera el límite de símbolos.")
        if caps.aggregate:
            others = ([x for x in data if x["symbol"] != symbol]
                      for data in (positions, db.get_active_protections(), algos, orders))
            current = exposure(*others)["open"]
            if current is None or d(current) + budget > caps.aggregate:
                raise ValueError("No se puede garantizar el límite agregado con estas recompras.")


def entry_costs(plan):
    """Misma base decimal para la revisión del operador y el control de margen."""
    cost = sum(d(x["qty"]) * d(x["price"]) for x in plan["levels"])
    budget = abs(cost - d(plan["trigger_price"]) * d(plan["total_qty"]))
    if plan["auto_protect"]:
        # Reservar la exposición bruta de las dos patas al gatillo.
        cost += d(plan["trigger_price"]) * d(plan["total_qty"])
    else:
        cost = d(plan["entry_price"]) * d(plan["entry_qty"])
    return cost, budget


def entry_summary(plan):
    cost, budget = entry_costs(plan)
    target = d(plan["balance"]) * d(plan["risk_pct"]) / 100
    return {
        "gross": str(cost), "margin": str(cost / plan["leverage"]),
        "initial_margin": str(d(plan["entry_price"]) * d(plan["entry_qty"]) / plan["leverage"]),
        "target": str(target), "over_target": plan["auto_protect"] and budget > target,
        "risk": str(budget) if plan["auto_protect"] else None,
    }


async def authorize(plan):
    symbol = plan["symbol"]
    if paused("entries") or db.safety_actions(account(), pending=True):
        await reject("Entradas pausadas o acciones pendientes de revisión.", symbol)
    caps = limits()
    cost, budget = entry_costs(plan)
    if caps.leverage and plan["leverage"] > caps.leverage:
        await reject("Se supera el apalancamiento autorizado.", symbol)
    if caps.exposure and cost > caps.exposure:
        await reject("Exposición por símbolo excedida.", symbol)
    if (caps.trade or caps.aggregate) and not plan["auto_protect"]:
        await reject("Sin protección no se puede validar el límite de riesgo.", symbol)
    if caps.trade and budget > caps.trade:
        await reject("Riesgo por operación excedido.", symbol)
    total = Decimal(0)
    dry = db.is_dry_run_mode(DRY_RUN)
    if dry:
        try:
            from simulator import snapshot_view as simulated_snapshot
            view = simulated_snapshot()
        except Exception as exc:
            await reject("Cartera simulada sin confirmar. Revisa el estado antes de continuar.", symbol)
            raise exc  # pragma: no cover
        occupied = {item["symbol"] for item in view["positions"]}
        if symbol in occupied:
            await reject("El símbolo ya tiene una posición simulada.", symbol)
        if caps.positions and len(occupied) >= caps.positions:
            await reject("Límite de símbolos con exposición o reservas alcanzado.", symbol)
        summary = view["account"]
        if view["simulation"]["stale_symbols"]:
            await reject("Cartera simulada con precios sin verificar.", symbol)
        available = d(summary.get("availableExact", summary["availableBalance"]))
        wallet = summary.get("walletBalance")
        if caps.aggregate:
            current = view["exposure"]["open"]
            if current is None:
                await reject("Riesgo abierto simulado sin confirmar. Revisa la cartera virtual.", symbol)
            total = d(current)
    else:
        if db.get_pending_entries():
            await reject("Hay entradas pendientes de reconciliación.", symbol)
        try:
            summary, positions, orders, algos, mode = await asyncio.gather(
                exchange.async_get_account_summary(), exchange.async_get_all_active_positions(),
                exchange.async_get_all_open_orders(), exchange.async_open_algos(), exchange.position_mode())
        except Exception as exc:
            await reject("No se pudo confirmar la cuenta en Binance. Entrada bloqueada.", symbol)
            raise exc  # pragma: no cover
        if mode != "HEDGE":
            await reject("La estrategia de entrada requiere Hedge Mode. Se conservan los cierres.", symbol)
        occupied = {row["symbol"] for row in positions + orders + algos}
        if symbol in occupied:
            await reject("El símbolo ya tiene posición u órdenes abiertas.", symbol)
        if caps.positions and len(occupied) >= caps.positions:
            await reject("Límite de símbolos con exposición o reservas alcanzado.", symbol)
        try:
            available = d(summary["availableExact"])
            wallet = d(summary.get("walletExact", summary.get("walletBalance")))
        except (KeyError, ArithmeticError, ValueError, TypeError):
            await reject("El saldo de Binance no está confirmado.", symbol)
        protections = db.get_active_protections()
        if caps.aggregate:
            current = exposure(positions, protections, algos, orders)["open"]
            if current is None:
                await reject("Riesgo abierto sin confirmar. Revisa las posiciones y órdenes externas.", symbol)
            total = d(current)
    reason = session_block_reason(wallet)
    if reason:
        await reject(reason, symbol)
    if d(wallet) <= 0 or ("balance" in plan and d(wallet) != d(plan["balance"])):
        await reject("El saldo cambió o no está disponible. Revisa el plan.", symbol)
    if caps.aggregate and total + budget > caps.aggregate:
        await reject("Se supera el riesgo agregado.", symbol)
    margin_needed = cost / d(plan["leverage"])
    if dry:
        margin_needed += d(plan["entry_price"]) * d(plan["entry_qty"]) * d(view["simulation"]["fee_rate"])
    if margin_needed > available:
        await reject("Margen disponible insuficiente para el plan completo.", symbol)
    if caps.balance_reserve is not None and available - margin_needed < caps.balance_reserve:
        await reject("La reserva mínima de saldo se incumple tras el plan.", symbol)


def settings():
    return {"account": account(), "context": context(), "limits": limits().model_dump(mode="json"),
            "entries": paused("entries"), "automation": paused("automation")}
