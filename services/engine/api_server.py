"""Servidor FastAPI + WebSocket del Motor Regrow Trade Terminal.

Unifica en un solo proceso asyncio:
  - REST API autenticada + WebSocket /ws/stream en tiempo real
  - Vigilante de protecciones + Monitores de cobertura y Auto-TP
  - Escáner de volatilidad (Market Radar)
  - Watchdog de conexión con Binance
  - Worker de auto-sincronización hacia Neon PostgreSQL
"""

import asyncio
import json
import re
import secrets
import sqlite3
import time
from contextlib import asynccontextmanager
from typing import Literal
from uuid import UUID

from binance.exceptions import BinanceAPIException
from fastapi import FastAPI, Depends, HTTPException, Header, WebSocket, WebSocketDisconnect
from pydantic import BaseModel, Field, model_validator
import binance_service as exchange
import config as cfg
import database as db
import risk_manager as risk
import position_closer as closer
import entry_profiles
import order_center
import sessions
import journal as journal_log
import simulator
import display_reads
import market_tolerance
import exit_adjustment
import manual_exits

from config import (
    ENGINE_API_SECRET,
    ENGINE_HOST,
    ENGINE_PORT,
    ALLOW_LIVE_TRADING,
    BINANCE_CONFIGURED,
    DRY_RUN,
    LOG_BUFFER,
    logger,
    register_log_listener,
    unregister_log_listener,
)
from database import (
    init_db,
    get_active_hedges,
    get_active_tp_monitors,
    get_active_protections,
    get_notifications,
    mark_notifications_read,
    get_recent_market_alerts,
    is_dry_run_mode,
    set_dry_run_mode,
    get_entry_operation,
    get_pending_entries,
    reserve_entry,
    update_entry,
    get_protection,
    get_sync_queue_status,
)
from binance_service import (
    binance_cache,
    normalize_symbol,
    async_get_account_summary,
    async_get_all_active_positions,
    async_get_all_open_orders,
    async_get_ticker_price,
    async_get_klines,
    async_set_leverage,
    async_create_limit_order,
    async_create_market_order,
    async_get_wallet_balance,
    async_cancel_tracked_order,
    async_find_order,
    async_get_positions,
    FINAL_ORDER_STATUSES,
    position_order_locks,
)
from strategy import calculate_entry_by_trigger, calculate_entry_by_size, max_initial_notional_by_risk
from event_bus import event_bus
from binance_watchdog import watchdog_task, get_watchdog_state
from alerts import run_alerts, get_vet_stats, load_radar_config, save_radar_config
from auto_tp import restore_tp_monitor, start_manual_tp, cancel_tp_monitor, TP_TASKS
from protection import (
    restore_protection_monitor,
    vigilante_task,
    load_defaults,
    save_defaults,
    is_vigilante_enabled,
    set_vigilante_enabled,
    preview_protection,
    place_protection,
    cancel_protection,
    PROTECTION_TASKS,
)
from hedge_manager import (
    restore_monitor,
    preview_hedge_dismantle,
    start_hedge_dismantle,
    abort_hedge,
    safe_shutdown,
    MONITORING_TASKS,
)
from journal_sync import (
    handle_engine_event,
    sync_worker_task,
    get_linked_journal_target,
    set_linked_journal_target,
)

BACKGROUND_TASKS: list[asyncio.Task] = []
snapshot_lock = asyncio.Lock()
snapshot_account_data = None
snapshot_valid_until = 0.0
snapshot_time = None
snapshot_context = None
ws_tickets: dict[str, float] = {}
entry_lock = asyncio.Lock()


def _spawn(coro):
    BACKGROUND_TASKS.append(asyncio.create_task(coro))


def preload_binance_filters(max_wait: float = 20.0, delay: float = 3.0):
    deadline = time.monotonic() + max_wait
    while True:
        try:
            binance_cache.refresh()
            return
        except Exception as e:
            logger.warning(f"Binance aún no responde ({str(e)[:100]}). Reintentando en {delay:.0f}s...")
            if time.monotonic() >= deadline:
                logger.error("No se pudieron precargar filtros de Binance; se arranca sin caché.")
                return
            time.sleep(delay)


async def build_simulated_snapshot() -> dict:
    """Instantánea del modo DRY RUN: cartera virtual local, sin datos de Binance."""
    view = None
    sim_error = None
    try:
        view = simulator.snapshot_view()
    except Exception:
        sim_error = "El estado de la cartera simulada no se puede leer."
    account = view["account"] if view else None
    positions = view["positions"] if view else []
    fresh = view is not None and not view["simulation"]["stale_symbols"]
    now_ms = int(time.time() * 1000) if view else None
    if view and view["simulation"]["oldest_price_at"] is not None:
        now_ms = min(now_ms, view["simulation"]["oldest_price_at"])
    pending = db.safety_actions(risk.account(), pending=True)
    history = db.safety_actions(risk.account())
    profiles = entry_profiles.read()
    sim_public = (
        {**view["simulation"], "error": None} if view
        else {"error": sim_error, "open_orders": [], "history": [], "trades": []}
    )
    return {
        "dry_run": True,
        "display_reads": display_reads.stats(),
        "fresh": fresh, "as_of": now_ms, "sent_at": int(time.time() * 1000),
        "safety": {
            **risk.settings(),
            "actions": pending + [a for a in history if a not in pending][:3],
            "exposure": view["exposure"] if fresh else None,
        },
        "watchdog": get_watchdog_state(),
        "account": account,
        "vigilante_enabled": is_vigilante_enabled(),
        "config": load_defaults(),
        "profiles": profiles.model_dump(mode="json") if profiles is not None else None,
        "radar_config": load_radar_config(),
        "journal_link": get_linked_journal_target(),
        "positions": positions,
        "active_counts": view["active_counts"] if view else dict.fromkeys(
            ("positions", "protections", "hedges", "tp_monitors")),
        "notifications": get_notifications(40),
        "working_entries": [],
        "pending_entries": [],
        "simulation": sim_public,
        "session": risk.session_status(
            account["walletBalance"] if account else None,
            account["availableBalance"] if account else None,
        ),
        "journal": journal_log.recent(risk.account(), 30),
    }


async def build_live_snapshot() -> dict:
    """Construye el estado completo de la terminal agrupado por símbolo y fase operativa."""
    global snapshot_account_data, snapshot_valid_until, snapshot_context, snapshot_time
    dry = is_dry_run_mode(DRY_RUN)
    if dry:
        return await build_simulated_snapshot()
    session = risk.context()
    async with snapshot_lock:
        if session != risk.context():
            raise HTTPException(409, "Actualizando modo.")
        tracked = db.tracked_entries()
        tracked_ids = {(op["symbol"], op["client_id"]) for op in tracked}
        if session != snapshot_context:
            snapshot_account_data = snapshot_time = None
            snapshot_context = session
        if snapshot_account_data is None or time.monotonic() >= snapshot_valid_until:
            try:
                started = int(time.time() * 1000)
                generation = display_reads.orders.generation
                if BINANCE_CONFIGURED:
                    account, positions = await asyncio.gather(
                        async_get_account_summary(), async_get_all_active_positions())
                    symbols = {position["symbol"] for position in positions}
                    symbols.update(p["symbol"] for p in get_active_protections())
                    symbols.update(op["symbol"] for op in tracked)
                    if len(symbols) > 8:
                        open_orders, algos = await asyncio.gather(async_get_all_open_orders(), exchange.async_open_algos())
                    else:
                        orders_by_symbol, algos_by_symbol = await asyncio.gather(
                            asyncio.gather(*(async_get_all_open_orders(s) for s in symbols)),
                            asyncio.gather(*(exchange.async_open_algos(s) for s in symbols)))
                        open_orders = [o for orders in orders_by_symbol for o in orders]
                        algos = [a for group in algos_by_symbol for a in group]
                else:
                    raise RuntimeError("Sin acceso a Binance.")
                if session != risk.context() or generation != display_reads.orders.generation:
                    raise HTTPException(409, "La cuenta cambió durante la lectura.")
                if risk.limits().equity_loss is not None:
                    await risk.verify_live_equity(account)
                snapshot_account_data = account, positions, open_orders, algos, True
                snapshot_time = started
            except HTTPException:
                raise
            except Exception:
                data = snapshot_account_data or (None, [], [], [], False)
                snapshot_account_data = (*data[:4], False)
            snapshot_valid_until = time.monotonic() + 2.5
        account, positions, open_orders, algos, fresh = snapshot_account_data
    if session != risk.context():
        raise HTTPException(409, "Actualizando modo.")
    fresh = bool(fresh and 0 <= time.time() * 1000 - snapshot_time < 12000)
    protections = {} if dry else {p["symbol"]: p for p in get_active_protections()}
    hedges = {} if dry else {h["symbol"]: h for h in get_active_hedges()}
    tps = {} if dry else {t["symbol"]: t for t in get_active_tp_monitors()}
    for p in protections.values():
        p["confirmed"] = (fresh and not p["rearm_pending"] and not risk.held(p["symbol"])
                          and risk.coverage(p, algos))
    for tp in tps.values():
        tp["confirmed"] = fresh and any(o["symbol"] == tp["symbol"] and o["orderId"] == tp["order_id"] for o in open_orders)
    for h in hedges.values():
        h["sl_confirmed"] = fresh and any(a["symbol"] == h["symbol"] and a["algoId"] == h["sl_order_id"]
                                          and a["algoStatus"] == "NEW" for a in algos)

    by_symbol: dict[str, dict] = {}
    for pos in positions:
        sym = pos["symbol"]
        entry = by_symbol.setdefault(sym, {
            "symbol": sym,
            "long": None,
            "short": None,
            "unrealizedProfit": 0.0,
            "markPrice": pos["markPrice"],
            "leverage": pos["leverage"],
            "phase": "UNPROTECTED",
            "protection": protections.get(sym),
            "hedge": hedges.get(sym),
            "tp": tps.get(sym),
            "openOrdersCount": 0,
        })
        entry[pos["side"].lower()] = pos
        entry["unrealizedProfit"] = round(entry["unrealizedProfit"] + pos["unrealizedProfit"], 8)
        entry["markPrice"] = pos["markPrice"]

    # Contar órdenes abiertas por símbolo
    for o in open_orders:
        sym = o["symbol"]
        if sym in by_symbol:
            by_symbol[sym]["openOrdersCount"] += 1

    # Incluir protecciones con entrada LIMIT aún pendiente (sin posición abierta)
    for sym, prot in protections.items():
        if sym not in by_symbol:
            by_symbol[sym] = {
                "symbol": sym,
                "long": None,
                "short": None,
                "unrealizedProfit": 0.0,
                "markPrice": None,
                "leverage": None,
                "phase": "PENDING_ENTRY" if fresh and any(
                    o["symbol"] == sym and o["orderId"] in prot["entry_order_ids"] for o in open_orders) else "REVIEW",
                "protection": prot,
                "hedge": hedges.get(sym),
                "tp": tps.get(sym),
                "openOrdersCount": sum(o["symbol"] == sym for o in open_orders),
            }

    registered = manual_exits.registry()
    for sym, item in by_symbol.items():
        item["manual_exits"] = manual_exits.snapshot([a for a in algos if a.get("symbol") == sym], registered)
        if item["phase"] in ("PENDING_ENTRY", "REVIEW"):
            continue
        has_long = item["long"] is not None
        has_short = item["short"] is not None
        if has_long and has_short and item["protection"]:
            item["phase"] = "REVIEW"
        elif has_long and has_short:
            if item["hedge"]:
                item["phase"] = "DISMANTLING"
                mem = MONITORING_TASKS.get(sym, {})
                item["hedge"] = {**item["hedge"], "filled_count": mem.get("filled_count", 0)}
            else:
                item["phase"] = "HEDGED"
        elif item["protection"]:
            p = item["protection"]
            leg = item["long"] or item["short"]
            item["phase"] = ("PROTECTED" if p["confirmed"] and leg["side"] == p["direction"]
                             and leg["amount"] == p["total_qty"] else "REVIEW")
        else:
            item["phase"] = "UNPROTECTED"

    pending = db.safety_actions(risk.account(), pending=True)
    history = db.safety_actions(risk.account())
    profiles = entry_profiles.read()
    for item in by_symbol.values():
        if risk.held(item["symbol"]):
            item["phase"] = "REVIEW"
    return {
        "dry_run": dry,
        "execution_env": "SIMULATION" if dry else ("TESTNET" if cfg.EXECUTION_ENV == "TESTNET" else "PRODUCTION"),
        "execution_env_info": cfg.execution_env_info(dry),
        "display_reads": display_reads.stats(),
        "fresh": fresh, "as_of": snapshot_time, "sent_at": int(time.time() * 1000),
        "safety": {**risk.settings(), "actions": pending + [a for a in history if a not in pending][:3],
                   "exposure": risk.exposure(positions, protections.values(), algos, open_orders) if fresh else None},
        "watchdog": get_watchdog_state(),
        "account": account,
        "vigilante_enabled": is_vigilante_enabled(),
        "config": load_defaults(),
        "profiles": profiles.model_dump(mode="json") if profiles is not None else None,
        "radar_config": load_radar_config(),
        "journal_link": get_linked_journal_target(),
        "positions": list(by_symbol.values()),
        "active_counts": {
            "positions": len(positions) if snapshot_time is not None else None,
            "protections": len(protections),
            "hedges": len(hedges),
            "tp_monitors": len(tps),
        },
        "notifications": get_notifications(40),
        "simulation": None,
        "session": risk.session_status(
            account.get("walletExact", account.get("walletBalance")) if fresh and account else None,
            account.get("availableBalance") if fresh and account else None,
        ),
        "journal": journal_log.recent(risk.account(), 30),
        "working_entries": [
            {"symbol": o["symbol"], "status": o["status"], "executed": o["executedQty"],
             "quantity": o["origQty"], "client_id": o["clientOrderId"]}
            for o in open_orders if fresh and (o["symbol"], o.get("clientOrderId")) in tracked_ids
        ],
        "pending_entries": [
            {key: op[key] for key in ("client_id", "symbol", "status")}
            for op in get_pending_entries() if not dry
        ],
    }


async def telemetry_broadcaster_task():
    """Difunde el estado vivo de posiciones y balance cada 2.5s si hay clientes WebSocket conectados."""
    while True:
        try:
            if event_bus._ws_clients:
                snap = await build_live_snapshot()
                await event_bus.broadcast_raw("state_snapshot", snap)
        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.debug(f"[Telemetry] Error enviando snapshot: {e}")
        await asyncio.sleep(2.5)


async def journal_event_listener(event: dict):
    journal_log.record_engine_event(risk.account(), event)


async def simulation_task():
    """Actualiza la cartera simulada con cotizaciones públicas cuando hay posiciones."""
    while True:
        try:
            if is_dry_run_mode(DRY_RUN):
                context = risk.context()
                symbols = simulator.active_symbols()
                if symbols:
                    try:
                        quotes = await exchange.async_get_quotes(symbols)
                    except Exception as exc:
                        logger.debug("[Simulador] Cotizaciones sin confirmar: %s", type(exc).__name__)
                        quotes = None
                    if quotes and quotes.get("quotes") and context == risk.context():
                        events = await simulator.process_quotes(quotes["quotes"], risk.account())
                        for item in events:
                            await event_bus.emit(
                                "SIMULATION", item["severity"], item["title"], item["message"],
                                symbol=item.get("symbol"), payload=item.get("payload"),
                            )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.debug("[Simulador] Error actualizando cartera: %s", exc)
        await asyncio.sleep(3)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global entry_lock, snapshot_lock, snapshot_account_data
    if len(ENGINE_API_SECRET) < 32:
        raise RuntimeError("Configura ENGINE_API_SECRET con al menos 32 caracteres.")
    entry_lock = asyncio.Lock()
    snapshot_lock = asyncio.Lock()
    simulator.gate = asyncio.Lock()
    display_reads.orders.invalidate()
    display_reads.quotes.invalidate()
    snapshot_account_data = None
    ws_tickets.clear()
    init_db()
    risk.gate = asyncio.Lock()
    risk.invalidate()
    if not ALLOW_LIVE_TRADING or not BINANCE_CONFIGURED:
        set_dry_run_mode(True)
    current_dry = is_dry_run_mode(DRY_RUN)
    logger.info("Iniciando Regrow Trade Terminal Engine v2.0 (DRY_RUN=%s)...", current_dry)
    loop = asyncio.get_running_loop()
    event_bus.bind_loop(loop)
    register_log_listener(event_bus.emit_log_threadsafe)
    event_bus.subscribe(handle_engine_event)
    event_bus.subscribe(journal_event_listener)

    await asyncio.to_thread(preload_binance_filters)

    if not current_dry:
        verify_account_binding()
        for action in db.safety_actions(risk.account(), pending=True):
            if action["status"] == "EXECUTING":
                await closer.run(action, recovery=True)
        restore_monitors()

    _spawn(recover_entries_task())
    _spawn(vigilante_task())
    _spawn(watchdog_task())
    _spawn(run_alerts())
    _spawn(sync_worker_task())
    _spawn(telemetry_broadcaster_task())
    _spawn(simulation_task())
    _spawn(manual_exits.reconcile_task())

    await event_bus.emit(
        "SYSTEM",
        "info",
        "Motor Regrow iniciado",
        f"Modo {'SIMULACIÓN (DRY_RUN)' if current_dry else 'OPERACIÓN EN VIVO'} activo en {ENGINE_HOST}:{ENGINE_PORT}.",
    )
    try:
        yield
    finally:
        unregister_log_listener(event_bus.emit_log_threadsafe)
        tasks = [*BACKGROUND_TASKS, *PROTECTION_TASKS.values(), *TP_TASKS.values(),
                 *(info["task"] for info in MONITORING_TASKS.values())]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        BACKGROUND_TASKS.clear()
        PROTECTION_TASKS.clear()
        TP_TASKS.clear()
        MONITORING_TASKS.clear()
        ws_tickets.clear()


app = FastAPI(title="Regrow Trade Terminal Engine", version="2.0.0", lifespan=lifespan)

def restore_monitors():
    for hedge in get_active_hedges():
        restore_monitor(hedge)
    for monitor in get_active_tp_monitors():
        if monitor.get("mode") != "clean":
            restore_tp_monitor(monitor)
    for protection in get_active_protections():
        restore_protection_monitor(protection)


def verify_auth(authorization: str | None = Header(default=None)):
    if (len(ENGINE_API_SECRET) < 32 or not authorization
            or not secrets.compare_digest(authorization.encode(), f"Bearer {ENGINE_API_SECRET}".encode())):
        raise HTTPException(status_code=401, detail="No autorizado: token de motor inválido.")


def verify_account_binding():
    bound = db.get_setting("execution_account")
    if bound and bound != risk.LIVE_ACCOUNT:
        raise HTTPException(409, "Cuenta distinta de la vinculada a esta base. Revisa el estado antes de operar.")
    db.set_setting("execution_account", risk.LIVE_ACCOUNT)


async def guarded_write(x_execution_context: str = Header()):
    global snapshot_valid_until
    async with risk.gate:
        if x_execution_context != risk.context():
            raise HTTPException(409, "Cambió la cuenta, el modo o la sesión. Actualiza antes de confirmar.")
        try:
            yield
        finally:
            snapshot_valid_until = 0
            display_reads.orders.invalidate()


write = [Depends(verify_auth), Depends(guarded_write)]


# ─── Schemas Pydantic ─────────────────────────────────────────────────────────

class EntryPreviewRequest(BaseModel):
    model_config = {"allow_inf_nan": False}
    symbol: str
    direction: Literal["LONG", "SHORT"]
    order_type: Literal["MARKET", "LIMIT"] = "LIMIT"
    entry_price: float | None = None
    sizing_mode: Literal["by_trigger", "by_size", "by_notional"] = "by_trigger"
    risk_unit: Literal["PERCENT", "USDT"] | None = None
    risk_pct: float | None = Field(default=None, gt=0, le=50)
    trigger_price: float | None = None
    margin_usdt: float | None = None
    notional_usdt: float | None = None
    leverage: int = Field(default=10, ge=1, le=125)
    dist_pct: float = Field(default=3.0, gt=0, le=50)
    num_recompras: int = Field(default=2, ge=0, le=2)
    auto_protect: bool = True
    trailing: bool = False
    unload: bool = False
    working_type: Literal["MARK_PRICE", "CONTRACT_PRICE"] = "MARK_PRICE"
    risk_usdt: float | None = Field(default=None, gt=0)
    market_tolerance_bps: float | None = Field(default=None, ge=0, le=100)

    @model_validator(mode="after")
    def validate_risk_fields(self):
        if self.risk_unit == "USDT":
            if self.risk_usdt is None:
                raise ValueError("Indica risk_usdt cuando risk_unit es USDT.")
        elif self.risk_unit == "PERCENT":
            if self.risk_pct is None:
                raise ValueError("Indica risk_pct cuando risk_unit es PERCENT.")
        elif self.risk_usdt is None and self.risk_pct is None:
            raise ValueError("Debes indicar risk_pct o risk_usdt.")
        return self


class EntryExecuteRequest(EntryPreviewRequest):
    request_id: UUID | None = None
    plan_id: str | None = None


class ProtectionRequest(BaseModel):
    model_config = {"allow_inf_nan": False}
    plan_id: str | None = None
    symbol: str
    trailing: bool = False
    unload: bool = False
    risk_pct: float | None = Field(None, gt=0, le=50)
    dist_pct: float | None = Field(None, gt=0, le=50)
    num_recompras: int | None = Field(None, ge=0, le=2)
    working_type: Literal["MARK_PRICE", "CONTRACT_PRICE"] | None = None


class HedgeRequest(BaseModel):
    model_config = {"allow_inf_nan": False}
    plan_id: str | None = None
    symbol: str
    lado: Literal["short", "long"]
    pct: Literal[5, 10, 25, 50, 100]
    precio_inicio: float = Field(gt=0)
    perdida_max_usd: float = Field(gt=0)


class TpRequest(BaseModel):
    symbol: str
    take_profit_pct: float = Field(gt=0, le=500)


class ConfigUpdateRequest(BaseModel):
    model_config = {"allow_inf_nan": False}
    risk_pct: float | None = Field(None, gt=0, le=50)
    dist_pct: float | None = Field(None, gt=0, le=50)
    num_recompras: int | None = Field(None, ge=0, le=2)
    working_type: Literal["MARK_PRICE", "CONTRACT_PRICE"] | None = None


class VigilanteRequest(BaseModel):
    enabled: bool


class DryRunRequest(BaseModel):
    dry_run: bool


class RadarConfigRequest(BaseModel):
    enabled: bool | None = None
    variacion_30m: float | None = None
    variacion_30m_lowvol: float | None = None
    variacion_fast_2m: float | None = None
    min_quote_vol: float | None = None
    top_simbolos: int | None = None
    sleep_ciclo: int | None = None


class JournalLinkRequest(BaseModel):
    user_id: str | None = None
    account_id: int | None = None


class NotificationsReadRequest(BaseModel):
    ids: list[str] | None = None


class ShutdownRequest(BaseModel):
    force: bool = False


class SessionResetRequest(BaseModel):
    model_config = {"extra": "forbid"}
    confirmation: str = Field(max_length=64)


class SimulationResetRequest(SessionResetRequest):
    pass


class SimCloseExecuteRequest(BaseModel):
    model_config = {"extra": "forbid"}
    plan_id: str = Field(pattern=r"^[0-9a-f]{32}$")


# ─── Endpoints ────────────────────────────────────────────────────────────────

@app.get("/health")
async def health():
    return {
        "status": "ok",
        "dry_run": is_dry_run_mode(DRY_RUN),
        "watchdog": get_watchdog_state(),
        "journal_sync": get_sync_queue_status(),
        "entries_pending": len(get_pending_entries()),
    }


@app.get("/api/state", dependencies=[Depends(verify_auth)])
async def get_state():
    return await build_live_snapshot()


@app.get("/api/symbols", dependencies=[Depends(verify_auth)])
async def get_symbols():
    return {"symbols": await asyncio.to_thread(binance_cache.list_symbols)}


@app.get("/api/ticker/{symbol}", dependencies=[Depends(verify_auth)])
async def get_ticker(symbol: str):
    sym = normalize_symbol(symbol)
    try:
        return await exchange.ticker(sym)
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.get("/api/klines/{symbol}", dependencies=[Depends(verify_auth)])
async def get_klines(symbol: str, interval: str = "15m", limit: int = 200, session_utc: bool = False,
                     start_time: int | None = None, end_time: int | None = None):
    sym = normalize_symbol(symbol)
    if interval not in exchange.INTERVAL_SECONDS:
        raise HTTPException(status_code=400, detail="Temporalidad no soportada.")
    safe_limit = min(500, max(10, limit))
    cached_filters = binance_cache._symbols_info.get(sym) if hasattr(binance_cache, "_symbols_info") else None
    tick_size = str(cached_filters["tickSize"]) if cached_filters and cached_filters.get("tickSize") else None
    try:
        if session_utc:
            data = await exchange.async_get_session_klines(
                sym, interval=interval, limit=safe_limit,
                session_start_ms=start_time, end_time_ms=end_time,
            )
            return {"symbol": sym, "interval": interval, **({"tick_size": tick_size} if tick_size else {}), **data}
        candles = await async_get_klines(sym, interval=interval, limit=safe_limit,
                                         start_time=start_time, end_time=end_time)
        return {"symbol": sym, "interval": interval, **({"tick_size": tick_size} if tick_size else {}), "candles": candles}
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


QUOTE_SYMBOL = re.compile(r"^[A-Z0-9]{2,20}USDT$")
QUOTE_LIMIT = 16


@app.get("/api/market/quotes", dependencies=[Depends(verify_auth)])
async def get_market_quotes(symbols: str = ""):
    requested = [part.strip().upper() for part in symbols.split(",") if part.strip()]
    unique = list(dict.fromkeys(requested))
    if not unique:
        raise HTTPException(400, "Indica al menos un símbolo.")
    if len(unique) > QUOTE_LIMIT or any(not QUOTE_SYMBOL.fullmatch(sym) for sym in unique):
        raise HTTPException(400, "Símbolos de mercado inválidos.")
    try:
        return await exchange.async_get_quotes(unique)
    except Exception as exc:
        raise HTTPException(503, "Cotizaciones sin verificar. Revisa el mercado.") from exc


@app.get("/api/orders/{symbol}", dependencies=[Depends(verify_auth)])
async def get_symbol_orders(symbol: str):
    try:
        ctx = risk.context()
        if is_dry_run_mode(DRY_RUN):
            return await order_center.fetch_symbol_orders(symbol)
        sym = normalize_symbol(symbol)
        data = await display_reads.orders.read((ctx, sym), lambda: order_center.fetch_symbol_orders(sym))
        if ctx != risk.context() or data["dry_run"]:
            raise HTTPException(409, "Cambió la cuenta durante la lectura.")
        return {**data, "context": ctx}
    except HTTPException:
        raise
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except Exception as exc:
        logger.warning("No se pudieron consultar órdenes de %s: %s", symbol[:24], type(exc).__name__)
        raise HTTPException(503, "No se pudieron verificar las órdenes en Binance.") from exc


# ─── Boleta de Entrada Limit / Market con Calculadora de Riesgo ──────────────

async def _compute_entry_plan(req: EntryPreviewRequest, *, balance=None) -> dict:
    if (req.trailing or req.unload) and not req.auto_protect:
        raise HTTPException(400, "Activa Auto-proteger para gestionar las salidas.")
    if req.unload and not req.num_recompras:
        raise HTTPException(400, "La descarga requiere al menos una recompra.")
    if req.market_tolerance_bps is not None and req.market_tolerance_bps > 0:
        if req.order_type != "MARKET" or not req.auto_protect:
            raise HTTPException(400, "La tolerancia previa solo aplica a entradas MARKET con Auto-proteger activo.")
    sym = normalize_symbol(req.symbol)
    filters = await asyncio.to_thread(binance_cache.get_filters, sym)
    if not filters:
        raise HTTPException(status_code=400, detail=f"Símbolo {sym} no disponible en Binance Futures.")

    entry_price = req.entry_price
    if req.order_type == "MARKET":
        entry_price = await async_get_ticker_price(sym)
    elif not entry_price or entry_price <= 0:
        raise HTTPException(400, "Indica un precio límite positivo.")

    if balance is None:
        if is_dry_run_mode(DRY_RUN):
            try:
                balance = simulator.account_summary()["walletBalance"]
            except Exception as exc:
                raise HTTPException(409, "La cartera simulada no está confirmada.") from exc
        else:
            balance = await async_get_wallet_balance()
    if balance <= 0:
        raise HTTPException(status_code=400, detail="No se pudo confirmar balance USDT disponible en Binance.")
    if req.risk_usdt is not None and req.risk_unit != "PERCENT":
        risk_usdt_dec = risk.d(req.risk_usdt)
        max_allowed = risk.d(balance) * risk.d("0.5")
        if risk_usdt_dec <= 0 or risk_usdt_dec > max_allowed:
            raise HTTPException(
                status_code=400,
                detail=f"El riesgo en USDT debe ser positivo y no superar el 50 % del saldo ({risk._money_text(max_allowed)} USDT).",
            )
        risk_usd = float(risk_usdt_dec)
        effective_risk_pct = float((risk_usdt_dec * risk.d("100") / risk.d(balance)).quantize(risk.d("0.000001")))
    else:
        if req.risk_pct is None:
            raise HTTPException(status_code=400, detail="Indica un riesgo porcentual válido.")
        risk_usd = balance * req.risk_pct / 100.0
        effective_risk_pct = req.risk_pct

    try:
        if req.sizing_mode == "by_trigger":
            if not req.trigger_price or req.trigger_price <= 0:
                raise ValueError("Debes indicar el precio gatillo de cobertura para el Modo A.")
            plan = calculate_entry_by_trigger(
                req.direction, entry_price, req.trigger_price, risk_usd,
                req.dist_pct, req.num_recompras, filters, req.leverage,
            )
        else:
            margin = req.notional_usdt / req.leverage if req.sizing_mode == "by_notional" and req.notional_usdt else req.margin_usdt
            if req.sizing_mode == "by_notional" and (not req.notional_usdt or req.notional_usdt <= 0):
                raise ValueError("Debes indicar el tamaño inicial en USDT.")
            if not margin or margin <= 0:
                raise ValueError("Debes indicar el margen inicial en USDT para el Modo B.")
            plan = calculate_entry_by_size(
                req.direction, entry_price, margin, req.leverage, risk_usd,
                req.dist_pct, req.num_recompras, filters,
            )
            plan["mode"] = req.sizing_mode
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    plan["max_initial_notional_by_risk"] = max_initial_notional_by_risk(
        req.direction, entry_price, risk_usd, req.dist_pct, req.num_recompras, filters
    ) if req.auto_protect else None
    if req.auto_protect and plan["valid"] and risk.entry_summary({**plan, "auto_protect": True, "balance": balance, "risk_pct": effective_risk_pct, "risk_usdt": req.risk_usdt if req.risk_unit != "PERCENT" else None})["over_target"]:
        plan["valid"] = False
        plan["errors"].append("El riesgo calculado supera el riesgo objetivo tras el redondeo.")

    if plan["valid"] and "market" in filters:
        try:
            for index, row in enumerate(plan["levels"]):
                exchange.order_quantity(filters, row["qty"], market=index == 0 and req.order_type == "MARKET")
                if not filters["minPrice"] <= risk.d(row["price"]) <= filters["maxPrice"]:
                    raise ValueError("Precio fuera de los límites del contrato.")
            if req.auto_protect:
                exchange.order_quantity(filters, plan["total_qty"], market=True)
                trigger = risk.d(plan["trigger_price"])
                if (not filters["minPrice"] <= trigger <= filters["maxPrice"]
                        or trigger * risk.d(plan["total_qty"]) < filters["minNotional"]):
                    raise ValueError("Precio o nocional de la cobertura fuera de los filtros.")
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
    return {
        "symbol": sym,
        "order_type": req.order_type,
        "balance": balance,
        "risk_unit": "USDT" if req.risk_usdt is not None else "PERCENT",
        "risk_pct": effective_risk_pct,
        "dist_pct": req.dist_pct,
        "num_recompras": req.num_recompras,
        "auto_protect": req.auto_protect,
        "trailing": req.trailing,
        "unload": req.unload,
        "working_type": req.working_type,
        **({"risk_usdt": float(req.risk_usdt)} if req.risk_usdt is not None else {}),
        **({"market_tolerance_bps": float(req.market_tolerance_bps)}
           if req.market_tolerance_bps is not None and req.market_tolerance_bps > 0 else {}),
        **plan,
    }


@app.put("/api/entry/profiles", dependencies=write)
async def save_profiles(req: entry_profiles.Profiles):
    return entry_profiles.save(req)


@app.post("/api/entry/estimate", dependencies=[Depends(verify_auth)])
async def entry_estimate(req: EntryPreviewRequest, x_execution_context: str = Header()):
    """Borrador sin ticket, sin reservar el bloqueo de ejecución al escribir en la boleta."""
    if x_execution_context != risk.context():
        raise HTTPException(409, "Cambió la sesión de la boleta.")
    snap = await build_live_snapshot()
    if not snap["fresh"] or not snap["account"]:
        raise HTTPException(409, "El saldo no está confirmado.")
    plan = await _compute_entry_plan(req, balance=snap["account"]["walletBalance"])
    if x_execution_context != risk.context() or time.time() * 1000 - snap["as_of"] >= 12000:
        raise HTTPException(409, "Actualiza la boleta y vuelve a calcular.")
    return {**plan, "summary": risk.entry_summary(plan) if plan["valid"] else None}


@app.post("/api/entry/preview", dependencies=write)
async def entry_preview(req: EntryPreviewRequest):
    plan = await _compute_entry_plan(req)
    return {**risk.ticket("entry", req.model_dump(), plan),
            "summary": risk.entry_summary(plan) if plan["valid"] else None}


def _assess_live_market_quote(req: EntryPreviewRequest, approved: dict, ticker_data: dict, filters: dict) -> dict:
    """Evalúa tolerancia previa de cotización MARKET sin garantizar precio final ni deslizamiento.

    Conserva límites de filtros, exposición y margen (incluyendo el aumento de nocional en SHORT).
    Devuelve un plan conservador para autorizar contra risk_manager.
    """
    tol_bps = risk.d(req.market_tolerance_bps)
    quote_price = risk.d(ticker_data.get("priceExact", ticker_data["price"]))
    quote_time = risk.d(ticker_data["time"]) / risk.d("1000")
    now = risk.d(f"{time.time():.6f}")
    levels = [
        market_tolerance.Level(price=risk.d(row["price"]), quantity=risk.d(row["qty"]))
        for row in approved["levels"]
    ]
    caps = risk.limits()
    max_risk = risk.d(approved["risk_usd_effective"])
    if caps.trade is not None:
        max_risk = min(max_risk, caps.trade)
    assessment = market_tolerance.assess_market_tolerance(
        direction=approved["direction"],
        levels=levels,
        expected_rebuys=int(approved["num_recompras"]),
        expected_total_qty=risk.d(approved["total_qty"]),
        trigger_price=risk.d(approved["trigger_price"]),
        quote_price=quote_price,
        quote_time=quote_time,
        now=now,
        tick_size=filters["tickSize"],
        step_size=filters["stepSize"],
        max_risk=max_risk,
        tolerance_bps=tol_bps,
        enabled=True,
    )
    if "minPrice" in filters and "maxPrice" in filters:
        if not filters["minPrice"] <= quote_price <= filters["maxPrice"]:
            raise ValueError("Cotización fuera de los límites de precio del contrato.")
    min_notional = filters.get("minNotional")
    if min_notional is not None and quote_price * risk.d(approved["entry_qty"]) < min_notional:
        raise ValueError("La cotización actual deja la entrada por debajo del mínimo nocional.")
    # Para SHORT una cotización favorable superior aumenta el nocional y el margen requerido:
    # usar el mayor precio entre el aprobado y el de cotización/riesgo al autorizar margen y exposición.
    conservative_entry_price = max(risk.d(approved["entry_price"]), quote_price, assessment.risk_price)
    adjusted_levels = [
        {**approved["levels"][0], "price": float(conservative_entry_price)},
        *approved["levels"][1:],
    ]
    return {
        **approved,
        "entry_price": float(conservative_entry_price),
        "levels": adjusted_levels,
    }


@app.post("/api/entry/execute", dependencies=write)
async def entry_execute(req: EntryExecuteRequest):
    request = req.model_dump_json(exclude={"request_id", "plan_id"})
    client_id = req.request_id.hex if req.request_id else None
    async with entry_lock:
        existing = get_entry_operation(client_id) if client_id else None
        if existing:
            if is_dry_run_mode(DRY_RUN):
                raise HTTPException(409, "La operación pertenece a otra sesión de ejecución.")
            if request != existing["request"]:
                raise HTTPException(409, "La solicitud ya existe con otros parámetros.")
            if existing["status"] == "DONE":
                return json.loads(existing["result"])
            raise HTTPException(409, f"Entrada {existing['status']}. Consulta el estado y no repitas la orden.")

        if not client_id:
            raise HTTPException(422, "Falta identificador de solicitud.")
        if sessions.already_recorded(client_id):
            raise HTTPException(409, "Solicitud repetida. Comprueba el diario antes de continuar.")
        approved = risk.consume(req.plan_id, "entry", req.model_dump(exclude={"plan_id", "request_id"}))
        use_market_tol = bool(
            req.order_type == "MARKET" and req.auto_protect
            and req.market_tolerance_bps is not None and req.market_tolerance_bps > 0
        )
        auth_plan = None
        if use_market_tol:
            sym = normalize_symbol(req.symbol)
            filters = await asyncio.to_thread(binance_cache.get_filters, sym)
            if not filters:
                raise HTTPException(status_code=400, detail=f"Símbolo {sym} no disponible en Binance Futures.")
            try:
                ticker_data = await exchange.ticker(sym)
                auth_plan = _assess_live_market_quote(req, approved, ticker_data, filters)
            except ValueError as exc:
                raise HTTPException(409, f"Tolerancia MARKET rechazada: {exc}") from exc
            except Exception as exc:
                raise HTTPException(503, "Precio reciente sin confirmar. Entrada bloqueada.") from exc
            plan = approved
        else:
            plan = await _compute_entry_plan(req)
            if approved != plan:
                raise HTTPException(409, "El plan cambió. Vuelve a revisar cantidades y precios.")
        if not plan["valid"]:
            raise HTTPException(status_code=400, detail=" | ".join(plan["errors"]))
        await risk.authorize(auth_plan or plan)
        if not is_dry_run_mode(DRY_RUN):
            return await submit_live_entry(req, request, client_id, plan)

        if req.trailing or req.unload:
            pass
        try:
            simulated = await simulator.open_entry(plan, req, client_id, risk.account())
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from exc
        await event_bus.emit(
            "SIMULATION",
            "success",
            f"Entrada simulada abierta en {plan['symbol']}",
            f"{req.direction} {req.order_type} {plan['entry_qty']} @ {plan['entry_price']} | Cartera virtual",
            symbol=plan["symbol"],
            payload={"event": "SIM_ENTRY_OPENED", "client_id": client_id},
        )
        return {**plan, "dry_run": True, "simulation": simulated}


async def submit_live_entry(req, request, client_id, plan):
    sym = plan["symbol"]
    async with position_order_locks[sym]:
        if any(op["symbol"] == sym for op in get_pending_entries()):
            raise HTTPException(409, f"Hay una entrada de {sym} pendiente de reconciliación.")
        existing = get_protection(sym)
        if (existing and existing["status"] == "ACTIVE") or any(await async_get_positions(sym)) or risk.held(sym):
            raise HTTPException(409, "La entrada requiere un símbolo sin posición, protección ni cierre pendiente.")
        try:
            use_market_tol = bool(
                req.order_type == "MARKET" and req.auto_protect
                and req.market_tolerance_bps is not None and req.market_tolerance_bps > 0
            )
            if use_market_tol:
                ticker_data = await exchange.ticker(sym)
                current_price = ticker_data["price"]
            else:
                ticker_data = None
                current_price = await async_get_ticker_price(sym)
            if req.auto_protect:
                reference = await exchange.mark_price(sym) if req.working_type == "MARK_PRICE" else current_price
                if ((req.direction == "LONG" and reference <= plan["trigger_price"]) or
                        (req.direction == "SHORT" and reference >= plan["trigger_price"])):
                    raise HTTPException(409, "El mercado ya alcanzó el gatillo de cobertura.")
            if req.order_type == "MARKET":
                if use_market_tol:
                    filters = await asyncio.to_thread(binance_cache.get_filters, sym)
                    if not filters:
                        raise HTTPException(400, f"Símbolo {sym} no disponible en Binance Futures.")
                    try:
                        auth_plan = _assess_live_market_quote(req, plan, ticker_data, filters)
                    except ValueError as exc:
                        raise HTTPException(409, f"Tolerancia MARKET rechazada: {exc}") from exc
                    await risk.authorize(auth_plan)
                elif current_price != plan["entry_price"]:
                    raise HTTPException(409, "Cambió el precio de mercado. Revisa el plan nuevamente.")
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(503, "Precio reciente sin confirmar. Entrada bloqueada.") from exc
        try:
            leverage = await async_set_leverage(sym, req.leverage)
            if leverage["symbol"] != sym or int(leverage["leverage"]) != req.leverage:
                raise ValueError("Apalancamiento distinto.")
        except Exception as exc:
            raise HTTPException(503, "No se confirmó el apalancamiento; no se envió la entrada.") from exc
        try:
            reserve_entry(client_id, sym, request, plan)
        except sqlite3.IntegrityError as exc:
            raise HTTPException(409, "Ya existe una entrada pendiente para este símbolo.") from exc

        return await send_reserved_entry(req, client_id, plan)


async def send_reserved_entry(req, client_id, plan):
    sym = plan["symbol"]
    side = "BUY" if req.direction == "LONG" else "SELL"
    try:
        if req.order_type == "MARKET":
            order = await async_create_market_order(sym, side, plan["entry_qty"], req.direction, client_id=client_id)
        else:
            order = await async_create_limit_order(
                sym, side, plan["entry_qty"], plan["entry_price"], req.direction, client_id=client_id,
            )
    except BinanceAPIException as exc:
        if exc.code in (-1013, -1021, -1022, -1100, -1102, -1111, -1121, -2015, -2019, -2022, -4061, -4164):
            update_entry(client_id, "REJECTED", {})
            raise HTTPException(400, "Binance rechazó la orden.") from exc
        raise HTTPException(503, "Binance no confirmó la orden. El motor comprobará su estado.") from exc
    except Exception as e:
        raise HTTPException(503, "Binance no confirmó la orden. El motor comprobará su estado.") from e
    update_entry(client_id, "ACCEPTED", {"order": order})
    return await finish_entry(client_id, req, plan, order, locked=True)


async def finish_entry(client_id, req, plan, order, *, locked=False):
    sym = plan["symbol"]
    result = {"dry_run": False, "order": order, "plan": plan, "protection": None}
    if (order.get("status") not in FINAL_ORDER_STATUSES | exchange.OPEN_ORDER_STATUSES
            or not order.get("orderId") or order.get("executedQty") is None
            or order.get("symbol", sym) != sym or order.get("clientOrderId", client_id) != client_id
            or order.get("positionSide", req.direction) != req.direction
            or order.get("side", "BUY" if req.direction == "LONG" else "SELL") !=
            ("BUY" if req.direction == "LONG" else "SELL")):
        await flag_entry_review(client_id, sym, result)
        raise HTTPException(409, "Respuesta incoherente. Verifica la orden en Binance.")
    if order.get("status") in FINAL_ORDER_STATUSES and not risk.d(order["executedQty"]):
        update_entry(client_id, "REJECTED", result)
        raise HTTPException(409, "La orden terminó sin ejecución.")
    sessions.record_entry(risk.account(), client_id, sym)
    if req.auto_protect:
        update_entry(client_id, "PROTECTING", result)
        try:
            result["protection"] = await place_protection(
                sym, req.direction, plan["entry_price"], plan["entry_qty"],
                req.risk_pct, req.dist_pct, req.num_recompras, req.working_type,
                entry_order_ids=[order["orderId"]], entry_request_id=client_id,
                trailing=req.trailing, unload=req.unload,
                authorized=plan, locked=locked,
                use_live_position=req.order_type == "MARKET" or order.get("status") in FINAL_ORDER_STATUSES,
            )
        except Exception as exc:
            existing = get_protection(sym)
            result["protection"] = existing
            await review_unprotected_entry(client_id, sym, req.order_type, result)
            raise HTTPException(409, "Entrada aceptada. Verifica la cantidad real, la cobertura y las recompras en Binance.") from exc
    if not req.auto_protect:
        risk.pause("manual:" + sym, True)
    update_entry(client_id, "DONE", result)
    executed = order["status"] == "FILLED" and risk.d(order["executedQty"]) == risk.d(plan["entry_qty"])
    await event_bus.emit(
        "ENTRY",
        "success" if executed else "info",
        f"Entrada {'ejecutada' if executed else 'aceptada, verifica ejecuciones'} en {sym}",
        f"{req.direction} {req.order_type}: {order['executedQty']} ejecutado de {plan['entry_qty']}"
        + (" con protección registrada; verifica cobertura." if result["protection"] else "."),
        symbol=sym,
        payload={"order_id": order.get("orderId"), "auto_protect": req.auto_protect},
    )
    return result


async def flag_entry_review(client_id, symbol, result):
    update_entry(client_id, "REVIEW", result)
    await event_bus.emit(
        "ENTRY", "error", f"Entrada pendiente de revisión en {symbol}",
        f"Verifica la orden {client_id}, su posición y sus órdenes de protección en Binance antes de continuar.",
        symbol=symbol,
    )


async def review_unprotected_entry(client_id, symbol, order_type, result):
    order = result["order"]
    if order_type == "LIMIT" and order.get("status") not in FINAL_ORDER_STATUSES:
        try:
            final_order = await async_cancel_tracked_order(symbol, order["orderId"])
            if final_order:
                result["order"] = final_order
        except Exception:
            logger.exception("[Entry] No se confirmó la cancelación de la entrada de %s", symbol)
    await flag_entry_review(client_id, symbol, result)


async def recover_entries_task():
    while True:
        if not is_dry_run_mode(DRY_RUN):
            for op in get_pending_entries():
                if op["status"] == "REVIEW":
                    continue
                try:
                    async with risk.gate, entry_lock, position_order_locks[op["symbol"]]:
                        if is_dry_run_mode(DRY_RUN) or risk.held(op["symbol"]):
                            continue
                        current = get_entry_operation(op["client_id"])
                        if current["status"] not in ("SUBMITTING", "ACCEPTED", "PROTECTING"):
                            continue
                        await recover_entry(current, locked=True)
                except HTTPException as exc:
                    logger.warning("[Entry] %s: %s", op["symbol"], exc.detail)
                except Exception:
                    logger.exception("[Entry] Falló la reconciliación de %s", op["symbol"])
            for op in db.tracked_entries():
                if is_dry_run_mode(DRY_RUN):
                    break
                try:
                    async with position_order_locks[op["symbol"]]:
                        await reconcile_working_entry(op)
                except Exception:
                    logger.warning("Sin confirmación de la orden de entrada de %s", op["symbol"])
        await asyncio.sleep(5)


async def reconcile_working_entry(op):
    """Actualizar acuses LIMIT sin repetir la entrada o crear una segunda protección."""
    client_id, symbol = op["client_id"], op["symbol"]
    result = json.loads(op["result"])
    previous = result["order"]
    order = await async_find_order(symbol, client_id=client_id)
    if not order or (order.get("symbol"), order.get("clientOrderId"), order.get("orderId")) != (
            symbol, client_id, previous["orderId"]):
        raise RuntimeError("No se pudo identificar la orden.")
    if order["status"] not in FINAL_ORDER_STATUSES | exchange.OPEN_ORDER_STATUSES:
        raise RuntimeError("Estado de entrada desconocido.")
    if (order["status"], order["executedQty"]) == (previous["status"], previous["executedQty"]):
        return
    result["order"] = order
    update_entry(client_id, "DONE", result)
    await event_bus.emit("ENTRY", "info", f"{symbol}: {order['status']}",
                         f"Ejecutado {order['executedQty']} de {order['origQty']}.", symbol=symbol)


async def _verified_recovered_protection(client_id, symbol, request, plan, result):
    """Reconciliación conservadora; ninguna lectura autoriza reenviar órdenes."""
    protection = get_protection(symbol)
    if not isinstance(plan, dict) or not isinstance(result, dict) or not isinstance(protection, dict):
        return None
    levels = plan["levels"]
    if (plan["valid"] is not True or plan["auto_protect"] is not True
            or plan["symbol"] != symbol or plan["direction"] != request.direction
            or plan["order_type"] != request.order_type or not request.auto_protect
            or normalize_symbol(request.symbol) != symbol
            or plan["num_recompras"] != request.num_recompras
            or plan["trailing"] != request.trailing or plan["unload"] != request.unload
            or plan["working_type"] != request.working_type
            or not isinstance(levels, list) or len(levels) != request.num_recompras + 1
            or protection["status"] != "ACTIVE" or protection["symbol"] != symbol
            or protection["direction"] != request.direction or protection["rearm_pending"]
            or protection["pending_order"] is not None
            or protection["working_type"] != request.working_type
            or protection["num_recompras"] != request.num_recompras
            or not protection["protection_order_id"]):
        return None
    def same(a, b):
        return risk.d(a) == risk.d(b)
    if (not same(plan["risk_pct"], request.risk_pct)
            or not same(plan["dist_pct"], request.dist_pct)
            or any(risk.d(row[key]) <= 0 for row in levels for key in ("price", "qty"))
            or risk.d(plan["trigger_price"]) <= 0
            or any((risk.d(row["price"]) <= risk.d(plan["trigger_price"])
                    if request.direction == "LONG"
                    else risk.d(row["price"]) >= risk.d(plan["trigger_price"])) for row in levels)
            or not same(levels[0]["price"], plan["entry_price"])
            or not same(levels[0]["qty"], plan["entry_qty"])
            or sum((risk.d(row["qty"]) for row in levels), risk.d(0)) != risk.d(plan["total_qty"])
            or any(not same(protection[key], plan[key]) for key in (
                "entry_price", "entry_qty", "total_qty", "avg_price", "trigger_price",
                "risk_pct", "dist_pct"))
            or not same(protection["risk_usd"], plan["risk_usd_effective"])):
        return None
    previous = result["order"]
    order = await async_find_order(symbol, client_id=client_id)
    if (not isinstance(order, dict) or order["symbol"] != symbol
            or order["clientOrderId"] != client_id or order["orderId"] != previous["orderId"]
            or protection["entry_order_ids"] != [order["orderId"]]
            or order["positionSide"] != request.direction
            or order["side"] != ("BUY" if request.direction == "LONG" else "SELL")
            or order["type"] != request.order_type
            or not same(order["origQty"], plan["entry_qty"])):
        return None
    executed = risk.d(order["executedQty"])
    qty = risk.d(plan["entry_qty"])
    if qty <= 0 or executed < 0 or executed > qty:
        return None
    if request.order_type == "MARKET":
        if order["status"] != "FILLED" or executed != qty:
            return None
    elif (order["status"] not in ("NEW", "PARTIALLY_FILLED", "FILLED")
          or not same(order["price"], plan["entry_price"])
          or (order["status"] == "NEW" and executed != 0)
          or (order["status"] == "PARTIALLY_FILLED" and not 0 < executed < qty)
          or (order["status"] == "FILLED" and executed != qty)):
        return None
    if executed and not same(order["avgPrice"], plan["entry_price"]):
        return None
    positions = await async_get_positions(symbol)
    if not isinstance(positions, (list, tuple)) or len(positions) != 2:
        return None
    position = positions[0 if request.direction == "LONG" else 1]
    opposite = positions[1 if request.direction == "LONG" else 0]
    if opposite is not None:
        return None
    if executed:
        if (not isinstance(position, dict) or position["position_side"] != request.direction
                or not same(position["exact_qty"], executed)
                or not same(position["precio_entrada"], plan["entry_price"])):
            return None
    elif position is not None:
        return None
    exit_state = protection["exit_strategy"]
    if request.trailing or request.unload:
        if (not isinstance(exit_state, dict)
                or exit_state["trailing"] is not request.trailing
                or exit_state["unload"] is not request.unload
                or exit_state["phase"] != "WAIT"
                or not same(exit_state["initial_entry"], plan["entry_price"])
                or not same(exit_state["initial_trigger"], plan["trigger_price"])):
            return None
    elif exit_state is not None:
        return None
    ids = protection["recompra_order_ids"]
    if not isinstance(ids, list) or len(ids) != request.num_recompras or len(set(ids)) != len(ids):
        return None
    for index, (order_id, level) in enumerate(zip(ids, levels[1:]), 1):
        rebuy = await async_find_order(symbol, order_id=order_id)
        if (not isinstance(rebuy, dict) or rebuy["symbol"] != symbol
                or rebuy["orderId"] != order_id
                or rebuy["clientOrderId"] != f"{client_id}-r{index}"
                or rebuy["positionSide"] != request.direction
                or rebuy["side"] != order["side"] or rebuy["type"] != "LIMIT"
                or rebuy["status"] != "NEW" or risk.d(rebuy["executedQty"]) != 0
                or not same(rebuy["origQty"], level["qty"])
                or not same(rebuy["price"], level["price"])):
            return None
    algos = await exchange.async_open_algos(symbol)
    if not isinstance(algos, list) or len(algos) != 1 or not risk.coverage(protection, algos):
        return None
    return protection, order


async def recover_entry(op, *, locked=False):
    client_id, symbol = op["client_id"], op["symbol"]
    if op["status"] == "PROTECTING":
        result = {}
        try:
            result = json.loads(op["result"]) if op["result"] else {}
            if not isinstance(result, dict):
                result = {}
            request = EntryPreviewRequest.model_validate_json(op["request"])
            plan = json.loads(op["plan"])
            verified = await _verified_recovered_protection(client_id, symbol, request, plan, result)
        except Exception:
            verified = None
        if verified:
            result["protection"], result["order"] = verified
            update_entry(client_id, "DONE", result)
        else:
            await flag_entry_review(client_id, symbol, result)
        return

    request = EntryPreviewRequest.model_validate_json(op["request"])
    result = json.loads(op["result"]) if op["result"] else {}
    order = await async_find_order(symbol, client_id=client_id)
    if not order:
        await flag_entry_review(client_id, symbol, result)
        return
    update_entry(client_id, "ACCEPTED", {"order": order})
    await finish_entry(client_id, request, json.loads(op["plan"]), order, locked=locked)


@app.post("/api/entry/{request_id}/resolve", dependencies=write)
async def resolve_entry(request_id: UUID):
    if is_dry_run_mode(DRY_RUN):
        raise HTTPException(409, "No se pueden resolver operaciones reales en simulación.")
    async with entry_lock:
        op = get_entry_operation(request_id.hex)
        if not op or op["status"] != "REVIEW":
            raise HTTPException(404, "Entrada pendiente de revisión no encontrada.")
        update_entry(request_id.hex, "REVIEWED", json.loads(op["result"]))
        await event_bus.emit(
            "ENTRY", "warning", f"Revisión manual confirmada en {op['symbol']}",
            f"El operador confirmó la revisión de {request_id.hex} en Binance.", symbol=op["symbol"],
        )
        return {"status": "REVIEWED"}


# ─── Protección ───────────────────────────────────────────────────────────────

@app.post("/api/protection/preview", dependencies=write)
async def api_protection_preview(req: ProtectionRequest):
    try:
        plan = await preview_protection(req.symbol, req.risk_pct, req.dist_pct, req.num_recompras, req.working_type,
                                        trailing=req.trailing, unload=req.unload)
        return risk.ticket("protection", req.model_dump(exclude={"plan_id"}), plan)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/api/protection/place", dependencies=write)
async def confirm_protection(req: ProtectionRequest):
    plan = risk.consume(req.plan_id, "protection", req.model_dump(exclude={"plan_id"}))
    return await api_protection_place(req, approved=plan)


async def api_protection_place(req: ProtectionRequest, approved=None):
    try:
        preview = await preview_protection(req.symbol, req.risk_pct, req.dist_pct, req.num_recompras, req.working_type,
                                            trailing=req.trailing, unload=req.unload)
        if approved is not None and approved != preview:
            raise ValueError("Cambió la posición. Vuelve a previsualizar.")
        if not preview["valid"]:
            raise ValueError(" | ".join(preview["errors"]))
        entry_lvl = preview["levels"][0]
        if approved is not None:
            approved = {**approved, "risk_usd_effective": preview["risk_usd"]}
        res = await place_protection(
            preview["symbol"],
            preview["direction"],
            entry_lvl["price"],
            entry_lvl["qty"],
            preview["risk_pct"],
            preview["dist_pct"],
            preview["num_recompras"],
            preview["working_type"],
            trailing=req.trailing, unload=req.unload,
            authorized=approved,
        )
        return res
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.delete("/api/protection/{symbol}", dependencies=write)
async def api_protection_cancel(symbol: str):
    try:
        return await cancel_protection(symbol)
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


# ─── Desmonte de Cobertura ───────────────────────────────────────────────────

@app.post("/api/hedge/preview", dependencies=write)
async def api_hedge_preview(req: HedgeRequest):
    try:
        if is_dry_run_mode(DRY_RUN):
            sym = normalize_symbol(req.symbol)
            filters = await asyncio.to_thread(binance_cache.get_filters, sym)
            if not filters:
                raise ValueError(f"Símbolo {sym} sin filtros disponibles.")
            plan = await simulator.preview_virtual_hedge(sym, req.lado, req.pct, req.precio_inicio, req.perdida_max_usd, filters)
        else:
            plan = await preview_hedge_dismantle(req.symbol, req.lado, req.pct, req.precio_inicio, req.perdida_max_usd)
        return risk.ticket("hedge", req.model_dump(exclude={"plan_id"}), plan)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/api/hedge/start", dependencies=write)
async def api_hedge_start(req: HedgeRequest):
    plan = risk.consume(req.plan_id, "hedge", req.model_dump(exclude={"plan_id"}))
    try:
        if is_dry_run_mode(DRY_RUN):
            return await simulator.start_virtual_hedge(plan, risk.account())
        async with position_order_locks[plan["symbol"]]:
            if manual_exits.registry(plan["symbol"]):
                raise ValueError("Revisa las salidas manuales antes de iniciar el desmonte.")
            existing = get_protection(plan["symbol"])
            if risk.held(plan["symbol"]) or (existing and existing["status"] == "ACTIVE"):
                raise ValueError("Revisa el cierre pendiente.")
            return await start_hedge_dismantle(req.symbol, req.lado, req.pct, req.precio_inicio, req.perdida_max_usd,
                                               approved=plan)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.delete("/api/hedge/{symbol}", dependencies=write)
async def api_hedge_abort(symbol: str):
    try:
        sym = normalize_symbol(symbol)
        if is_dry_run_mode(DRY_RUN):
            return await simulator.abort_virtual_hedge(sym, risk.account())
        async with position_order_locks[sym]:
            return await abort_hedge(symbol)
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/api/safety/preview", dependencies=write)
async def safety_preview(req: closer.Target):
    try:
        return risk.ticket("safety", None, await closer.prepare(req))
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@app.post("/api/safety/execute", dependencies=write)
async def safety_execute(req: closer.Confirmation):
    prior = db.safety_actions(risk.account(), action_id=req.plan_id)
    if prior:
        return prior[0]
    plan = risk.consume(req.plan_id, "safety", None)
    if req.confirmation != plan["phrase"]:
        raise HTTPException(409, "Confirmación incorrecta.")
    return await closer.execute(req.plan_id, plan)


@app.post("/api/safety/recheck/{key}", dependencies=write)
async def safety_recheck(key: UUID):
    pending = db.safety_actions(risk.account(), pending=True, action_id=key.hex)
    if not pending:
        raise HTTPException(404, "Acción pendiente no encontrada.")
    if pending[0]["status"] == "EXECUTING":
        raise HTTPException(409, "Acción en curso. Espera su resultado antes de reconciliar.")
    return await closer.run(pending[0], recovery=True)


class PauseRequest(BaseModel):
    control: Literal["entries", "automation"]
    enabled: bool


@app.post("/api/safety/pause", dependencies=write)
async def safety_pause(req: PauseRequest):
    risk.pause(req.control, req.enabled)
    risk.invalidate()
    label = "Entradas" if req.control == "entries" else "Vigilante, trailing y descarga"
    await event_bus.emit("SAFETY", "warning", label, "Pausa activada" if req.enabled else "Pausa retirada")
    return risk.settings()


@app.put("/api/safety/limits", dependencies=write)
async def safety_limits(req: risk.Limits):
    # Los clientes anteriores no conocen equity_loss: omitirlo no debe desarmarlo.
    previous = risk.limits()
    if "equity_loss" not in req.model_fields_set:
        req = req.model_copy(update={"equity_loss": previous.equity_loss})
    with db.get_connection() as conn:
        if previous.equity_loss is None and req.equity_loss is not None:
            conn.execute("DELETE FROM settings WHERE key=?", (risk.equity_key(),))
        db.set_setting("limits:" + risk.account(), req.model_dump_json(), connection=conn)
    risk.invalidate()
    await event_bus.emit("RISK", "info", "Límites actualizados", risk.account(), payload=req.model_dump(mode="json"))
    return risk.settings()


class EquityBaselineRequest(BaseModel):
    confirmation: str


@app.post("/api/safety/equity-baseline", dependencies=write)
async def safety_equity_baseline(req: EquityBaselineRequest):
    try:
        return await risk.start_equity_baseline(req.confirmation)
    except (ValueError, PermissionError) as exc:
        raise HTTPException(409, str(exc)) from exc


async def _confirmed_session_wallet():
    if is_dry_run_mode(DRY_RUN):
        try:
            return simulator.account_summary()["walletBalance"]
        except Exception as exc:
            raise HTTPException(503, "La cartera simulada no está confirmada.") from exc
    if not BINANCE_CONFIGURED:
        raise HTTPException(503, "El saldo de Binance no está configurado.")
    try:
        summary = await async_get_account_summary()
        wallet = summary.get("walletExact", summary.get("walletBalance"))
        if wallet is None or not risk.d(wallet).is_finite():
            raise ValueError
        return wallet
    except Exception as exc:
        raise HTTPException(503, "No se pudo confirmar el saldo de la sesión.") from exc


@app.post("/api/session/reset", dependencies=write)
async def api_session_reset(req: SessionResetRequest):
    wallet = await _confirmed_session_wallet()
    try:
        with db.get_connection() as conn:
            view = sessions.reset(risk.account(), wallet, req.confirmation, connection=conn)
            journal_log.record(
                risk.account(), "SESSION", "warning", "Nueva sesión iniciada",
                f"Línea base {risk._money_text(risk.d(wallet))} USDT · jornada UTC {view['date']}.",
                payload={"event": "SESSION_RESET", "session_id": view["id"]}, connection=conn,
            )
    except PermissionError as exc:
        raise HTTPException(409, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    risk.invalidate()
    return {"ok": True, "session": risk.session_status(wallet)}


@app.post("/api/simulation/close/preview", dependencies=write)
async def api_simulation_close_preview(req: closer.Target):
    if not is_dry_run_mode(DRY_RUN):
        raise HTTPException(409, "El cierre simulado solo está disponible en modo simulación.")
    try:
        plan = await simulator.preview_close(req.model_dump(), risk.account())
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    return risk.ticket("sim_close", None, plan)


@app.post("/api/simulation/close/execute", dependencies=write)
async def api_simulation_close_execute(req: SimCloseExecuteRequest):
    if not is_dry_run_mode(DRY_RUN):
        raise HTTPException(409, "El cierre simulado solo está disponible en modo simulación.")
    plan = risk.consume(req.plan_id, "sim_close", None)
    try:
        return await simulator.execute_close(plan["rows"], risk.account(), scope=plan["scope"])
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc


class SimulationConfigRequest(BaseModel):
    model_config = {"extra": "forbid", "allow_inf_nan": False}
    preset: Literal["default", "strategy"] | None = None
    fee_rate: float | None = Field(default=None, ge=0, le=0.01)
    slippage_bps: float | None = Field(default=None, ge=0, le=200)
    partial_fill_pct: int | None = Field(default=None, ge=10, le=100)
    pending_limit: bool | None = None
    hedge_mode: bool | None = None
    preserve_residual_coverage: bool | None = None
    funding_rate_bps: float | None = Field(default=None, ge=-50, le=50)
    latency_ms: int | None = Field(default=None, ge=0, le=2000)


@app.put("/api/simulation/config", dependencies=write)
async def api_simulation_config(req: SimulationConfigRequest):
    if not is_dry_run_mode(DRY_RUN):
        raise HTTPException(409, "La configuración del simulador solo está disponible en modo simulación.")
    try:
        snap = await simulator.update_config(req.model_dump(exclude_none=True), risk.account())
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    risk.invalidate()
    return {"ok": True, "simulation": snap["simulation"]}


@app.post("/api/simulation/orders/{order_id}/cancel", dependencies=write)
async def api_simulation_cancel_order(order_id: int):
    if not is_dry_run_mode(DRY_RUN):
        raise HTTPException(409, "La cancelación de órdenes simuladas solo está disponible en modo simulación.")
    try:
        res = await simulator.cancel_pending_order(order_id, risk.account())
    except ValueError as exc:
        raise HTTPException(404, str(exc)) from exc
    risk.invalidate()
    return res


@app.post("/api/simulation/residual/{symbol}/sync", dependencies=write)
async def api_simulation_sync_residual(symbol: str):
    if not is_dry_run_mode(DRY_RUN):
        raise HTTPException(409, "Solo disponible en modo simulación.")
    try:
        res = await simulator.sync_residual_coverage(normalize_symbol(symbol), risk.account())
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    risk.invalidate()
    return res


@app.post("/api/simulation/reset", dependencies=write)
async def api_simulation_reset(req: SimulationResetRequest):
    if not is_dry_run_mode(DRY_RUN):
        raise HTTPException(409, "Reiniciar la cartera simulada solo está disponible en modo simulación.")
    try:
        snap = await simulator.reset(req.confirmation, risk.account())
    except PermissionError as exc:
        raise HTTPException(409, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    risk.invalidate()
    return {
        "ok": True, "simulation": snap["simulation"],
        "session": risk.session_status(snap["account"]["walletBalance"]),
    }


async def _adjust_exit(req, handler=exit_adjustment.adjust):
    try:
        return await handler(req)
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
    except HTTPException:
        raise
    except Exception as exc:
        logger.exception("No se confirmó el ajuste de salida %s", req.symbol)
        raise HTTPException(503, "Cambio sin confirmar o parcial. Verifica las órdenes en Binance antes de repetir.") from exc


@app.post("/api/exits/manual/preview", dependencies=write)
async def preview_manual(req: manual_exits.ManualExit):
    return await _adjust_exit(req, manual_exits.manage)


@app.post("/api/exits/manual/execute", dependencies=write)
async def execute_manual(req: manual_exits.ConfirmManual):
    return await _adjust_exit(req, manual_exits.manage)


@app.post("/api/exits/preview", dependencies=write)
async def preview_exit(req: exit_adjustment.ExitMove):
    return await _adjust_exit(req)


@app.post("/api/exits/execute", dependencies=write)
async def execute_exit(req: exit_adjustment.ConfirmMove):
    return await _adjust_exit(req)


# ─── Auto-TP ──────────────────────────────────────────────────────────────────

@app.post("/api/tp/start", dependencies=write)
async def api_tp_start(req: TpRequest):
    try:
        return await start_manual_tp(req.symbol, req.take_profit_pct)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.delete("/api/tp/{symbol}", dependencies=write)
async def api_tp_cancel(symbol: str):
    try:
        return await cancel_tp_monitor(symbol)
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


# ─── Radar, Config, Logs y Sistema ───────────────────────────────────────────

@app.get("/api/radar", dependencies=[Depends(verify_auth)])
async def api_radar():
    return {
        "config": load_radar_config(),
        "stats": get_vet_stats(),
        "alerts": get_recent_market_alerts(80),
    }


@app.put("/api/radar/config", dependencies=[Depends(verify_auth)])
async def api_radar_config(req: RadarConfigRequest):
    return {"config": save_radar_config(req.model_dump(exclude_none=True))}


@app.put("/api/config", dependencies=write)
async def api_config_update(req: ConfigUpdateRequest):
    try:
        cfg = save_defaults(req.risk_pct, req.dist_pct, req.num_recompras, req.working_type)
        risk.invalidate()
        await event_bus.emit("SYSTEM", "info", "Configuración actualizada", f"Riesgo {cfg['risk_pct']}% | Dist {cfg['dist_pct']}% | Recompras {cfg['num_recompras']} | {cfg['working_type']}")
        return {"config": cfg}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/api/vigilante", dependencies=write)
async def api_vigilante_toggle(req: VigilanteRequest):
    state = set_vigilante_enabled(req.enabled)
    await event_bus.emit(
        "SYSTEM",
        "success" if state else "warning",
        "Vigilante activado" if state else "Vigilante pausado",
        "Las nuevas entradas se protegerán automáticamente." if state else "No se colocarán nuevas protecciones automáticas; las activas siguen operando.",
    )
    return {"vigilante_enabled": state}


@app.post("/api/mode/dry-run", dependencies=write)
async def api_dry_run_toggle(req: DryRunRequest):
    async with entry_lock:
        previous = is_dry_run_mode(DRY_RUN)
        if not req.dry_run and not (ALLOW_LIVE_TRADING and BINANCE_CONFIGURED):
            raise HTTPException(403, "La operación real está deshabilitada o faltan las claves de Binance.")
        if req.dry_run and not previous and (
            get_pending_entries() or get_active_hedges() or get_active_protections() or get_active_tp_monitors()
            or db.safety_actions(risk.account(), pending=True) or await async_get_all_active_positions()
            or await async_get_all_open_orders() or await exchange.async_open_algos()
        ):
            raise HTTPException(409, "Antes de activar la simulación, resuelve las operaciones que el motor administra.")
        if not req.dry_run:
            verify_account_binding()
        dry = set_dry_run_mode(req.dry_run)
        risk.invalidate()
        if previous and not dry:
            restore_monitors()
    await event_bus.emit(
        "SYSTEM",
        "warning" if not dry else "info",
        "Modo REAL Binance activado" if not dry else "Modo Simulación (DRY RUN) activado",
        "Las órdenes confirmadas ahora se enviarán directamente a tu cuenta de Binance Futures."
        if not dry
        else "Las órdenes solo se simularán; no se enviarán órdenes reales a Binance.",
    )
    return {"dry_run": dry}


@app.put("/api/journal-link", dependencies=[Depends(verify_auth)])
async def api_journal_link(req: JournalLinkRequest):
    try:
        set_linked_journal_target(req.user_id, req.account_id)
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
    return {"journal_link": get_linked_journal_target()}


@app.post("/api/notifications/read", dependencies=[Depends(verify_auth)])
async def api_notifications_read(req: NotificationsReadRequest):
    mark_notifications_read(req.ids)
    return {"ok": True}


@app.get("/api/logs", dependencies=[Depends(verify_auth)])
async def api_logs():
    return {"logs": list(LOG_BUFFER)}


@app.post("/api/system/shutdown", dependencies=write)
async def api_safe_shutdown(req: ShutdownRequest):
    if is_dry_run_mode(DRY_RUN):
        raise HTTPException(409, "La pausa de órdenes reales no está disponible en simulación.")
    return await safe_shutdown(force=req.force)


# ─── WebSocket en Tiempo Real ────────────────────────────────────────────────

@app.post("/internal/ws-ticket", dependencies=[Depends(verify_auth)])
async def ws_ticket():
    now = time.monotonic()
    for token, deadline in list(ws_tickets.items()):
        if deadline <= now:
            del ws_tickets[token]
    if len(ws_tickets) >= 256:
        raise HTTPException(429, "Demasiadas solicitudes de conexión.")
    ticket = secrets.token_urlsafe(32)
    ws_tickets[ticket] = now + 20
    return {"ticket": ticket}


@app.websocket("/ws/stream")
async def ws_stream(websocket: WebSocket):
    protocols = websocket.scope.get("subprotocols", [])
    if len(protocols) != 2 or protocols[0] != "regrow-stream" or (
        ws_tickets.pop(protocols[1], 0) <= time.monotonic()
    ):
        await websocket.close(code=4401)
        return
    await websocket.accept(subprotocol="regrow-stream")
    try:
        async with asyncio.timeout(300):
            snap = await build_live_snapshot()
            await websocket.send_json({"type": "state_snapshot", "data": snap})
            event_bus.add_ws(websocket)
            while True:
                msg = await websocket.receive_text()
                if msg == "ping":
                    await event_bus.send_ws(websocket, {"type": "pong"})
    except TimeoutError:
        await websocket.close(code=1000)
    except WebSocketDisconnect:
        pass
    finally:
        event_bus.remove_ws(websocket)


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host=ENGINE_HOST, port=ENGINE_PORT, workers=1)
