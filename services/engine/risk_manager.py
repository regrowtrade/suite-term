"""Políticas del motor de un solo proceso. Las reducciones no pasan por el límite de entrada."""
import asyncio
import hashlib
import json
import time
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation, localcontext
from uuid import uuid4

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field

import binance_service as exchange
import config as cfg
import database as db
import sessions
from config import ACTIVE_API_KEY, DRY_RUN, DRY_RUN_BALANCE, EXECUTION_ENV
from event_bus import event_bus

gate = asyncio.Lock()
_epoch = uuid4().hex
_plans = {}
_live_equity_cache = None
_ACCOUNT_PREFIX = "Testnet-" if EXECUTION_ENV == "TESTNET" else "Futures-"
LIVE_ACCOUNT = _ACCOUNT_PREFIX + hashlib.sha256(ACTIVE_API_KEY.encode()).hexdigest()[:12]
LIVE_TRADING_INCOME_TYPES = frozenset({"REALIZED_PNL", "COMMISSION", "FUNDING_FEE"})
LIVE_EXTERNAL_FLOW_TYPES = frozenset({"TRANSFER"})
MAX_LIVE_EQUITY_AGE_MS = 12000


def account():
    return "Simulación" if db.is_dry_run_mode(DRY_RUN) else LIVE_ACCOUNT


def hedge_key(symbol, kind):
    return f"pending:{account()}:{symbol}:{kind}"


def context():
    return f"{'dry' if db.is_dry_run_mode(DRY_RUN) else LIVE_ACCOUNT}:{_epoch}:{sessions.utc_day()}"


def invalidate():
    global _epoch, _live_equity_cache
    _epoch = uuid4().hex
    _plans.clear()
    _live_equity_cache = None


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
    equity_loss: Decimal | None = Field(None, gt=0, max_digits=24, decimal_places=8)
    daily_trades: int | None = Field(None, ge=1, le=10000)
    balance_reserve: Decimal | None = Field(None, gt=0, max_digits=24, decimal_places=8)


def limits():
    return Limits.model_validate_json(db.get_setting("limits:" + account(), "{}"))


def _money_text(value):
    text = format(value, "f")
    return text.rstrip("0").rstrip(".") if "." in text else text


def session_block_reason(wallet, *, include_trades=True):
    """Devuelve el primer límite de sesión incumplido, sin inventar saldos."""
    reason = equity_block_reason()
    if reason:
        return reason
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
    reason = equity_block_reason()
    if reason:
        blocked.append(reason)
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
    if by_symbol and algos:
        from manual_exits import registry, snapshot
        registered = registry()
        for sym, legs in list(by_symbol.items()):
            if len(legs) != 1 or held(sym):
                continue
            leg = legs[0]
            rows = [a for a in algos if a["symbol"] == sym]
            levels = snapshot(rows, registered)
            stops = [o for o in levels if o["role"] == "sl"]
            qty = d(leg.get("exact_qty", leg["amount"]))
            if (len(stops) != 1 or len(levels) != len(rows) or d(stops[0]["quantity"]) != qty
                    or any(o["direction"] != leg["side"] or d(o["quantity"]) > qty for o in levels)):
                continue
            sign = 1 if leg["side"] == "LONG" else -1
            risk += max(Decimal(0), sign * (d(leg["entryPrice"]) - d(stops[0]["price"])) * qty)
            conditional.update((sym, a["algoId"]) for a in rows)
            del by_symbol[sym]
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
    if dry:
        reason = equity_block_reason()
        if reason:
            raise ValueError(reason)
    elif caps.equity_loss is not None:
        if not _has_live_equity_baseline() or not cfg.BINANCE_CONFIGURED:
            raise ValueError(equity_status()["reason"])
    summary = None
    if caps.daily_loss is not None or caps.balance_reserve is not None or (not dry and caps.equity_loss is not None):
        if dry:
            from simulator import account_summary as simulated_account
            summary = simulated_account()
        else:
            summary = await exchange.async_get_account_summary()
        if not dry and caps.equity_loss is not None:
            live_eq = await verify_live_equity(summary, force=True)
            if live_eq["reason"]:
                raise ValueError(live_eq["reason"])
        wallet = summary.get("walletExact", summary.get("walletBalance"))
        if caps.daily_loss is not None or caps.balance_reserve is not None:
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
    is_usdt = plan.get("risk_usdt") is not None
    target = d(plan["risk_usdt"]) if is_usdt else d(plan["balance"]) * d(plan["risk_pct"]) / 100
    return {
        "gross": str(cost), "margin": str(cost / plan["leverage"]),
        "initial_margin": str(d(plan["entry_price"]) * d(plan["entry_qty"]) / plan["leverage"]),
        "target": str(target), "over_target": plan["auto_protect"] and budget > target,
        "risk": str(budget) if plan["auto_protect"] else None,
        "rounding_diff": str(budget - target) if plan["auto_protect"] else None,
        "risk_unit": "USDT" if is_usdt else "PERCENT",
    }


async def authorize(plan):
    symbol = plan["symbol"]
    if paused("entries") or db.safety_actions(account(), pending=True):
        await reject("Entradas pausadas o acciones pendientes de revisión.", symbol)
    caps = limits()
    dry = db.is_dry_run_mode(DRY_RUN)
    if dry:
        reason = equity_block_reason()
        if reason:
            await reject(reason, symbol)
    elif caps.equity_loss is not None:
        if not _has_live_equity_baseline() or not cfg.BINANCE_CONFIGURED:
            await reject(equity_status()["reason"], symbol)
    cost, budget = entry_costs(plan)
    if plan["auto_protect"]:
        if plan.get("risk_usdt") is None and (plan.get("balance") is None or plan.get("risk_pct") is None):
            await reject("No se puede verificar el riesgo objetivo.", symbol)
        target = d(plan["risk_usdt"]) if plan.get("risk_usdt") is not None else d(plan["balance"]) * d(plan["risk_pct"]) / 100
        if budget > target:
            await reject("El riesgo calculado supera el riesgo objetivo.", symbol)
    if caps.leverage and plan["leverage"] > caps.leverage:
        await reject("Se supera el apalancamiento autorizado.", symbol)
    if caps.exposure and cost > caps.exposure:
        await reject("Exposición por símbolo excedida.", symbol)
    if (caps.trade or caps.aggregate) and not plan["auto_protect"]:
        await reject("Sin protección no se puede validar el límite de riesgo.", symbol)
    if caps.trade and budget > caps.trade:
        await reject("Riesgo por operación excedido.", symbol)
    total = Decimal(0)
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
        if caps.equity_loss is not None:
            live_eq = await verify_live_equity(summary, force=True)
            if live_eq["reason"]:
                await reject(live_eq["reason"], symbol)
        if mode != "HEDGE":
            await reject("La estrategia de entrada requiere Hedge Mode. Se conservan los cierres.", symbol)
        from manual_exits import registry
        if registry(symbol):
            await reject("El símbolo tiene salidas manuales pendientes de reconciliación.", symbol)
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


EQUITY_BASELINE_PHRASE = "INICIAR EQUITY"


def equity_key():
    return "equity-baseline:" + account()


def _equity_number(value, *, baseline=False):
    # No aceptar floats ni valores que puedan desbordar la precisión del cálculo.
    if not isinstance(value, str) or len(value) > (180 if baseline else 100):
        raise ValueError("Número de equity no verificable.")
    number = d(value)
    if (len(number.as_tuple().digits) > (150 if baseline else 50)
            or number.as_tuple().exponent < (-100 if baseline else -50) or number.adjusted() > (90 if baseline else 40)):
        raise ValueError("Número de equity fuera de precisión.")
    return number


def _sim_equity(state):
    import simulator
    if len(state["positions"]) > 10000:
        raise ValueError("Demasiadas posiciones para verificar equity.")
    with localcontext() as ctx:
        ctx.prec = 200
        value = _equity_number(state["balance"])
        for pos in state["positions"]:
            simulator._fresh_mark(state, pos)
            price = _equity_number(state["last_prices"][pos["symbol"]]["price"])
            avg = _equity_number(pos["avg_price"])
            qty = _equity_number(pos["qty"])
            value += (price - avg) * qty * (1 if pos["direction"] == "LONG" else -1)
        return value


def _parse_live_baseline():
    try:
        baseline = json.loads(db.get_setting(equity_key(), "null"))
    except (ValueError, TypeError):
        return None
    if (not isinstance(baseline, dict) or baseline.get("version") != 2
            or baseline.get("mode") != "live" or baseline.get("account") != LIVE_ACCOUNT):
        return None
    started_ms = baseline.get("started_ms")
    started_at = baseline.get("started_at")
    tran_ids = baseline.get("baseline_tran_ids", [])
    if (type(started_ms) is not int or started_ms <= 0
            or not isinstance(started_at, str) or not isinstance(tran_ids, list)
            or any(not isinstance(item, str) for item in tran_ids)):
        return None
    try:
        started = datetime.fromisoformat(started_at)
        if started.tzinfo is None or started > datetime.now(timezone.utc):
            return None
        initial = _equity_number(baseline["equity"], baseline=True)
        if initial <= 0:
            return None
    except (ValueError, TypeError, KeyError, ArithmeticError, InvalidOperation):
        return None
    return {**baseline, "_initial": initial, "_tran_ids": set(tran_ids)}


def _has_live_equity_baseline():
    return _parse_live_baseline() is not None


def equity_status(*, state=None):
    cap = limits().equity_loss
    result = {"status": "disabled" if cap is None else "incomplete",
              "baseline_equity": None, "current_equity": None, "loss": None,
              "net_external_flow": None, "adjusted_baseline": None,
              "started_at": None, "as_of": None, "reason": None}
    if cap is None:
        return result
    result["reason"] = ("Pérdida de equity incompleta: línea base, cotizaciones o movimientos de capital "
                        "no verificables; entradas y recompras bloqueadas.")
    if not db.is_dry_run_mode(DRY_RUN):
        baseline = _parse_live_baseline()
        if not baseline or not _live_equity_cache:
            return result
        now_ms = int(time.time() * 1000)
        cached = _live_equity_cache
        if (cached.get("account") == LIVE_ACCOUNT
                and cached.get("started_ms") == baseline["started_ms"]
                and cached.get("baseline_equity") == baseline["equity"]
                and cached.get("cap") == str(cap)
                and isinstance(cached.get("as_of"), int)
                and -1500 <= now_ms - cached["as_of"] < MAX_LIVE_EQUITY_AGE_MS):
            return {k: cached["result"][k] for k in result}
        return result
    try:
        import simulator
        baseline = json.loads(db.get_setting(equity_key(), "null"))
        if not isinstance(baseline, dict) or baseline.get("version") != 1:
            return result
        started = datetime.fromisoformat(baseline["started_at"])
        if started.tzinfo is None or started > datetime.now(timezone.utc):
            return result
        state = state if state is not None else simulator._read_state()
        if not state or not isinstance(state.get("generation"), str) or state["generation"] != baseline["generation"]:
            return result
        initial = _equity_number(baseline["equity"], baseline=True)
        if initial <= 0:
            return result
        current = _sim_equity(state)
        with localcontext() as ctx:
            ctx.prec = 200
            loss = max(Decimal(0), initial - current)
        result.update(status="verified", baseline_equity=_money_text(initial),
                      adjusted_baseline=_money_text(initial),
                      current_equity=_money_text(current), loss=_money_text(loss),
                      started_at=baseline["started_at"], reason=None)
        if loss >= cap:
            result["reason"] = (f"Pérdida máxima de equity alcanzada: {_money_text(loss)} USDT "
                                f"frente al límite {_money_text(cap)} USDT.")
    except (ValueError, TypeError, KeyError, ArithmeticError, InvalidOperation):
        pass
    return result


async def verify_live_equity(account_summary=None, *, force=False):
    """Verifica equity real (marginBalance) descontando únicamente flujos externos verificables (TRANSFER USDT)."""
    global _live_equity_cache
    cap = limits().equity_loss
    if db.is_dry_run_mode(DRY_RUN) or cap is None:
        return equity_status()
    result = {"status": "incomplete",
              "baseline_equity": None, "current_equity": None, "loss": None,
              "net_external_flow": None, "adjusted_baseline": None,
              "started_at": None, "as_of": None,
              "reason": ("Pérdida de equity incompleta: línea base, cotizaciones o movimientos de capital "
                         "no verificables; entradas y recompras bloqueadas.")}
    if not cfg.BINANCE_CONFIGURED:
        _live_equity_cache = None
        return result
    baseline = _parse_live_baseline()
    if not baseline:
        _live_equity_cache = None
        return result
    now_ms = int(time.time() * 1000)
    if (not force and _live_equity_cache
            and _live_equity_cache.get("account") == LIVE_ACCOUNT
            and _live_equity_cache.get("started_ms") == baseline["started_ms"]
            and _live_equity_cache.get("baseline_equity") == baseline["equity"]
            and _live_equity_cache.get("cap") == str(cap)
            and -1500 <= now_ms - _live_equity_cache["as_of"] < 2500):
        return {k: _live_equity_cache["result"][k] for k in result}
    try:
        summary = account_summary if account_summary is not None else await exchange.async_get_account_summary()
        if not isinstance(summary, dict):
            raise ValueError("Resumen de cuenta de Binance sin confirmar.")
        if summary.get("multiAssetsMargin") is True:
            result["reason"] = "El control de equity real requiere modo de margen en activo único (USDT)."
            _live_equity_cache = None
            return result
        raw_margin = summary.get("marginBalanceExact")
        if raw_margin is None and summary.get("walletExact") is not None and summary.get("unrealizedExact") is not None:
            with localcontext() as ctx:
                ctx.prec = 200
                current = _equity_number(str(summary["walletExact"])) + _equity_number(str(summary["unrealizedExact"]))
        else:
            current = _equity_number(str(raw_margin))
        events = await exchange.async_get_income_events(baseline["started_ms"], now_ms)
        net_external = Decimal(0)
        with localcontext() as ctx:
            ctx.prec = 200
            for ev in events:
                if ev["tranId"] in baseline["_tran_ids"]:
                    continue
                inc_type = ev["incomeType"]
                if inc_type in LIVE_TRADING_INCOME_TYPES:
                    # Ya reflejado en marginBalance: no duplicar PnL realizado, comisiones ni funding.
                    continue
                if inc_type in LIVE_EXTERNAL_FLOW_TYPES:
                    if ev.get("asset") != "USDT":
                        result["reason"] = (
                            f"Transferencia en activo distinto de USDT ({ev.get('asset')}); "
                            "equity real sin verificar."
                        )
                        _live_equity_cache = None
                        return result
                    net_external += _equity_number(str(ev["income"]))
                    continue
                result["reason"] = (
                    f"Movimiento externo no clasificable ({inc_type} en {ev.get('asset')}); "
                    "revisa la cuenta o fija una nueva línea base."
                )
                _live_equity_cache = None
                return result
            adjusted = baseline["_initial"] + net_external
            if adjusted <= 0:
                result["reason"] = (
                    "Los retiros superaron o igualaron la línea base de equity; "
                    "fija una nueva línea base para continuar."
                )
                _live_equity_cache = None
                return result
            loss = max(Decimal(0), adjusted - current)
        result.update(
            status="verified",
            baseline_equity=_money_text(baseline["_initial"]),
            net_external_flow=_money_text(net_external),
            adjusted_baseline=_money_text(adjusted),
            current_equity=_money_text(current),
            loss=_money_text(loss),
            started_at=baseline["started_at"],
            as_of=now_ms,
            reason=None,
        )
        if loss >= cap:
            result["reason"] = (f"Pérdida máxima de equity alcanzada: {_money_text(loss)} USDT "
                                f"frente al límite {_money_text(cap)} USDT.")
        _live_equity_cache = {
            "account": LIVE_ACCOUNT,
            "started_ms": baseline["started_ms"],
            "baseline_equity": baseline["equity"],
            "cap": str(cap),
            "as_of": now_ms,
            "result": result,
        }
        return result
    except Exception:
        _live_equity_cache = None
        return result


def equity_block_reason(*, state=None):
    return equity_status(state=state)["reason"]


async def start_equity_baseline(confirmation):
    if confirmation != EQUITY_BASELINE_PHRASE:
        raise PermissionError("Confirmación de línea base de equity incorrecta.")
    if limits().equity_loss is None:
        raise ValueError("Configura primero el límite de pérdida máxima de patrimonio.")
    if db.is_dry_run_mode(DRY_RUN):
        import simulator
        async with simulator._transaction() as conn:
            state = simulator._load_or_create()
            current = _sim_equity(state)
            if current <= 0:
                raise ValueError("El equity inicial debe ser positivo.")
            # Los estados antiguos reciben identidad ahora; nunca se infiere una fecha anterior.
            if not isinstance(state.get("generation"), str) or not state["generation"]:
                state["generation"] = uuid4().hex
                simulator._save_state(state, conn)
            baseline = {"version": 1, "generation": state["generation"], "equity": _money_text(current),
                        "started_at": datetime.now(timezone.utc).isoformat()}
            db.set_setting(equity_key(), json.dumps(baseline, allow_nan=False), connection=conn)
        invalidate()
        return equity_status()
    if not cfg.BINANCE_CONFIGURED:
        raise ValueError("Binance no está configurado para verificar la línea base de equity real.")
    summary = await exchange.async_get_account_summary()
    if not isinstance(summary, dict):
        raise ValueError("No se pudo confirmar el patrimonio de Binance.")
    if summary.get("multiAssetsMargin") is True:
        raise ValueError("El control de equity real requiere modo de margen en activo único (USDT).")
    raw_margin = summary.get("marginBalanceExact")
    if raw_margin is None and summary.get("walletExact") is not None and summary.get("unrealizedExact") is not None:
        with localcontext() as ctx:
            ctx.prec = 200
            current = _equity_number(str(summary["walletExact"])) + _equity_number(str(summary["unrealizedExact"]))
    else:
        current = _equity_number(str(raw_margin))
    if current <= 0:
        raise ValueError("El equity inicial real debe ser positivo.")
    now_ms = int(time.time() * 1000)
    recent = await exchange.async_get_income_events(max(0, now_ms - 5000), now_ms + 1000)
    baseline_tran_ids = sorted({str(item["tranId"]) for item in recent if item.get("tranId") is not None})
    baseline = {
        "version": 2,
        "mode": "live",
        "account": LIVE_ACCOUNT,
        "equity": _money_text(current),
        "started_at": datetime.fromtimestamp(now_ms / 1000, timezone.utc).isoformat(),
        "started_ms": now_ms,
        "baseline_tran_ids": baseline_tran_ids,
    }
    db.set_setting(equity_key(), json.dumps(baseline, allow_nan=False))
    invalidate()
    return await verify_live_equity(summary, force=True)


def settings():
    return {"account": account(), "context": context(), "limits": limits().model_dump(mode="json"),
            "equity_loss": equity_status(), "entries": paused("entries"), "automation": paused("automation")}
