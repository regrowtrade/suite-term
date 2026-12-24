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
import secrets
import sqlite3
import time
from contextlib import asynccontextmanager
from typing import Literal
from uuid import UUID

from binance.exceptions import BinanceAPIException
from fastapi import FastAPI, Depends, HTTPException, Header, WebSocket, WebSocketDisconnect
from pydantic import BaseModel, Field

from config import (
    ENGINE_API_SECRET,
    ENGINE_HOST,
    ENGINE_PORT,
    ALLOW_LIVE_TRADING,
    BINANCE_CONFIGURED,
    DRY_RUN,
    DRY_RUN_BALANCE,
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
    async_close_all_positions,
    async_cancel_tracked_order,
    async_find_order,
    async_get_positions,
    FINAL_ORDER_STATUSES,
    position_order_locks,
)
from strategy import calculate_entry_by_trigger, calculate_entry_by_size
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


async def build_live_snapshot() -> dict:
    """Construye el estado completo de la terminal agrupado por símbolo y fase operativa."""
    global snapshot_account_data, snapshot_valid_until
    async with snapshot_lock:
        if snapshot_account_data is None or time.monotonic() >= snapshot_valid_until:
            if BINANCE_CONFIGURED:
                account, positions = await asyncio.gather(
                    async_get_account_summary(), async_get_all_active_positions(),
                )
            else:
                account = {"walletBalance": 0, "availableBalance": 0, "marginBalance": 0,
                           "unrealizedProfit": 0, "marginRatio": 0}
                positions = []
            symbols = {position["symbol"] for position in positions}
            if len(symbols) > 8:
                open_orders = await async_get_all_open_orders()
            else:
                orders_by_symbol = await asyncio.gather(*(async_get_all_open_orders(symbol) for symbol in symbols))
                open_orders = [order for orders in orders_by_symbol for order in orders]
            snapshot_account_data = account, positions, open_orders
            snapshot_valid_until = time.monotonic() + 2.5
        account, positions, open_orders = snapshot_account_data
    protections = {p["symbol"]: p for p in get_active_protections()}
    hedges = {h["symbol"]: h for h in get_active_hedges()}
    tps = {t["symbol"]: t for t in get_active_tp_monitors()}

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
        entry["unrealizedProfit"] = round(entry["unrealizedProfit"] + pos["unrealizedProfit"], 4)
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
                "markPrice": prot["entry_price"],
                "leverage": 1,
                "phase": "PENDING_ENTRY",
                "protection": prot,
                "hedge": hedges.get(sym),
                "tp": tps.get(sym),
                "openOrdersCount": len(prot.get("entry_order_ids", [])) + len(prot.get("recompra_order_ids", [])),
            }

    for sym, item in by_symbol.items():
        if item["phase"] == "PENDING_ENTRY":
            continue
        has_long = item["long"] is not None
        has_short = item["short"] is not None
        if has_long and has_short:
            if item["hedge"]:
                item["phase"] = "DISMANTLING"
                mem = MONITORING_TASKS.get(sym, {})
                item["hedge"] = {**item["hedge"], "filled_count": mem.get("filled_count", 0)}
            else:
                item["phase"] = "HEDGED"
        elif item["protection"]:
            item["phase"] = "PROTECTED"
        else:
            item["phase"] = "UNPROTECTED"

    return {
        "dry_run": is_dry_run_mode(DRY_RUN),
        "watchdog": get_watchdog_state(),
        "account": account,
        "vigilante_enabled": is_vigilante_enabled(),
        "config": load_defaults(),
        "radar_config": load_radar_config(),
        "journal_link": get_linked_journal_target(),
        "positions": list(by_symbol.values()),
        "active_counts": {
            "positions": len(by_symbol),
            "protections": len(protections),
            "hedges": len(hedges),
            "tp_monitors": len(tps),
        },
        "notifications": get_notifications(40),
        "pending_entries": [
            {key: op[key] for key in ("client_id", "symbol", "status")}
            for op in get_pending_entries()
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


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global entry_lock, snapshot_lock, snapshot_account_data
    if len(ENGINE_API_SECRET) < 32:
        raise RuntimeError("Configura ENGINE_API_SECRET con al menos 32 caracteres.")
    entry_lock = asyncio.Lock()
    snapshot_lock = asyncio.Lock()
    snapshot_account_data = None
    ws_tickets.clear()
    init_db()
    if not ALLOW_LIVE_TRADING or not BINANCE_CONFIGURED:
        set_dry_run_mode(True)
    current_dry = is_dry_run_mode(DRY_RUN)
    logger.info("Iniciando Regrow Trade Terminal Engine v2.0 (DRY_RUN=%s)...", current_dry)
    loop = asyncio.get_running_loop()
    event_bus.bind_loop(loop)
    register_log_listener(event_bus.emit_log_threadsafe)
    event_bus.subscribe(handle_engine_event)

    await asyncio.to_thread(preload_binance_filters)

    if not current_dry:
        restore_monitors()

    _spawn(recover_entries_task())
    _spawn(vigilante_task())
    _spawn(watchdog_task())
    _spawn(run_alerts())
    _spawn(sync_worker_task())
    _spawn(telemetry_broadcaster_task())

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


# ─── Schemas Pydantic ─────────────────────────────────────────────────────────

class EntryPreviewRequest(BaseModel):
    symbol: str
    direction: Literal["LONG", "SHORT"]
    order_type: Literal["MARKET", "LIMIT"] = "LIMIT"
    entry_price: float | None = None
    sizing_mode: Literal["by_trigger", "by_size"] = "by_trigger"
    risk_pct: float = Field(gt=0, le=50)
    trigger_price: float | None = None
    margin_usdt: float | None = None
    leverage: int = Field(default=10, ge=1, le=125)
    dist_pct: float = Field(default=3.0, gt=0, le=50)
    num_recompras: int = Field(default=2, ge=0, le=2)
    auto_protect: bool = True
    trailing: bool = False
    unload: bool = False
    working_type: Literal["MARK_PRICE", "CONTRACT_PRICE"] = "MARK_PRICE"


class EntryExecuteRequest(EntryPreviewRequest):
    request_id: UUID | None = None


class ProtectionRequest(BaseModel):
    symbol: str
    trailing: bool = False
    unload: bool = False
    risk_pct: float | None = None
    dist_pct: float | None = None
    num_recompras: int | None = None
    working_type: str | None = None


class HedgeRequest(BaseModel):
    symbol: str
    lado: Literal["short", "long"]
    pct: Literal[5, 10, 25, 50, 100]
    precio_inicio: float = Field(gt=0)
    perdida_max_usd: float = Field(gt=0)


class TpRequest(BaseModel):
    symbol: str
    take_profit_pct: float = Field(gt=0, le=500)


class ConfigUpdateRequest(BaseModel):
    risk_pct: float | None = None
    dist_pct: float | None = None
    num_recompras: int | None = None
    working_type: str | None = None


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
        price = await async_get_ticker_price(sym)
        return {"symbol": sym, "price": price}
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.get("/api/klines/{symbol}", dependencies=[Depends(verify_auth)])
async def get_klines(symbol: str, interval: str = "15m", limit: int = 200):
    sym = normalize_symbol(symbol)
    try:
        candles = await async_get_klines(sym, interval=interval, limit=min(500, max(10, limit)))
        return {"symbol": sym, "interval": interval, "candles": candles}
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


# ─── Boleta de Entrada Limit / Market con Calculadora de Riesgo ──────────────

async def _compute_entry_plan(req: EntryPreviewRequest) -> dict:
    if (req.trailing or req.unload) and not req.auto_protect:
        raise HTTPException(400, "Activa Auto-proteger para gestionar las salidas.")
    if req.unload and not req.num_recompras:
        raise HTTPException(400, "La descarga requiere al menos una recompra.")
    sym = normalize_symbol(req.symbol)
    filters = await asyncio.to_thread(binance_cache.get_filters, sym)
    if not filters:
        raise HTTPException(status_code=400, detail=f"Símbolo {sym} no disponible en Binance Futures.")

    entry_price = req.entry_price
    if req.order_type == "MARKET" or not entry_price or entry_price <= 0:
        entry_price = await async_get_ticker_price(sym)

    balance = DRY_RUN_BALANCE if is_dry_run_mode(DRY_RUN) else await async_get_wallet_balance()
    if balance <= 0:
        raise HTTPException(status_code=400, detail="No se pudo confirmar balance USDT disponible en Binance.")
    risk_usd = balance * req.risk_pct / 100.0

    try:
        if req.sizing_mode == "by_trigger":
            if not req.trigger_price or req.trigger_price <= 0:
                raise ValueError("Debes indicar el precio gatillo de cobertura para el Modo A.")
            plan = calculate_entry_by_trigger(
                req.direction, entry_price, req.trigger_price, risk_usd,
                req.dist_pct, req.num_recompras, filters, req.leverage,
            )
        else:
            if not req.margin_usdt or req.margin_usdt <= 0:
                raise ValueError("Debes indicar el margen inicial en USDT para el Modo B.")
            plan = calculate_entry_by_size(
                req.direction, entry_price, req.margin_usdt, req.leverage, risk_usd,
                req.dist_pct, req.num_recompras, filters,
            )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    return {
        "symbol": sym,
        "order_type": req.order_type,
        "balance": round(balance, 2),
        "risk_pct": req.risk_pct,
        "dist_pct": req.dist_pct,
        "num_recompras": req.num_recompras,
        "auto_protect": req.auto_protect,
        "trailing": req.trailing,
        "unload": req.unload,
        "working_type": req.working_type,
        **plan,
    }


@app.post("/api/entry/preview", dependencies=[Depends(verify_auth)])
async def entry_preview(req: EntryPreviewRequest):
    return await _compute_entry_plan(req)


@app.post("/api/entry/execute", dependencies=[Depends(verify_auth)])
async def entry_execute(req: EntryExecuteRequest):
    request = req.model_dump_json(exclude={"request_id"})
    client_id = req.request_id.hex if req.request_id else None
    async with entry_lock:
        existing = get_entry_operation(client_id) if client_id else None
        if existing:
            if request != existing["request"]:
                raise HTTPException(409, "La solicitud ya existe con otros parámetros.")
            if existing["status"] == "DONE":
                return json.loads(existing["result"])
            raise HTTPException(409, f"Entrada {existing['status']}. Consulta el estado y no repitas la orden.")

        plan = await _compute_entry_plan(req)
        if not plan["valid"]:
            raise HTTPException(status_code=400, detail=" | ".join(plan["errors"]))
        if not is_dry_run_mode(DRY_RUN):
            if not client_id:
                raise HTTPException(422, "La entrada real requiere un identificador de solicitud.")
            return await submit_live_entry(req, request, client_id, plan)

        await event_bus.emit(
            "ENTRY",
            "info",
            f"[DRY RUN] Entrada simulada en {plan['symbol']}",
            f"{req.direction} {req.order_type} {plan['entry_qty']} @ {plan['entry_price']} | Gatillo {plan['trigger_price']}",
            symbol=plan["symbol"],
            payload=plan,
        )
        return {**plan, "dry_run": True}


async def submit_live_entry(req, request, client_id, plan):
    sym = plan["symbol"]
    async with position_order_locks[sym]:
        if any(op["symbol"] == sym for op in get_pending_entries()):
            raise HTTPException(409, f"Hay una entrada de {sym} pendiente de reconciliación.")
        existing = get_protection(sym)
        if req.auto_protect and ((existing and existing["status"] == "ACTIVE")
                                 or any(await async_get_positions(sym))):
            raise HTTPException(409, "La entrada protegida requiere un símbolo sin posición ni protección activa.")
        try:
            await async_set_leverage(sym, req.leverage)
        except Exception as exc:
            raise HTTPException(503, "No se confirmó el apalancamiento; no se envió la entrada.") from exc
        try:
            reserve_entry(client_id, sym, request, plan)
        except sqlite3.IntegrityError as exc:
            raise HTTPException(409, "Ya existe una entrada pendiente para este símbolo.") from exc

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
    return await finish_entry(client_id, req, plan, order)


async def finish_entry(client_id, req, plan, order):
    sym = plan["symbol"]
    result = {"dry_run": False, "order": order, "plan": plan, "protection": None}
    if order.get("status") in FINAL_ORDER_STATUSES and not float(order.get("executedQty") or 0):
        update_entry(client_id, "REJECTED", result)
        raise HTTPException(409, "La orden terminó sin ejecución.")
    if req.auto_protect:
        update_entry(client_id, "PROTECTING", result)
        try:
            result["protection"] = await place_protection(
                sym, req.direction, plan["entry_price"], plan["entry_qty"],
                req.risk_pct, req.dist_pct, req.num_recompras, req.working_type,
                entry_order_ids=[order["orderId"]], entry_request_id=client_id,
                trailing=req.trailing, unload=req.unload,
                use_live_position=req.order_type == "MARKET" or order.get("status") in FINAL_ORDER_STATUSES,
            )
        except Exception as exc:
            existing = get_protection(sym)
            if existing and existing["protection_order_id"] and order["orderId"] in existing["entry_order_ids"]:
                result["protection"] = existing
            else:
                await review_unprotected_entry(client_id, sym, req.order_type, result)
                raise HTTPException(409, "La entrada fue aceptada, pero no se confirmó su protección. Revisa Binance.") from exc
    update_entry(client_id, "DONE", result)
    await event_bus.emit(
        "ENTRY",
        "success",
        f"Entrada ejecutada en {sym}",
        f"{req.direction} {req.order_type} {plan['entry_qty']} @ {plan['entry_price']}"
        + (" con protección activa." if result["protection"] else "."),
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
                    async with entry_lock:
                        current = get_entry_operation(op["client_id"])
                        if current["status"] not in ("SUBMITTING", "ACCEPTED", "PROTECTING"):
                            continue
                        await recover_entry(current)
                except HTTPException as exc:
                    logger.warning("[Entry] %s: %s", op["symbol"], exc.detail)
                except Exception:
                    logger.exception("[Entry] Falló la reconciliación de %s", op["symbol"])
        await asyncio.sleep(5)


async def recover_entry(op):
    client_id, symbol = op["client_id"], op["symbol"]
    request = EntryPreviewRequest.model_validate_json(op["request"])
    result = json.loads(op["result"]) if op["result"] else {}
    if op["status"] == "PROTECTING":
        existing = get_protection(symbol)
        if existing and existing["protection_order_id"] and result["order"]["orderId"] in existing["entry_order_ids"]:
            result["protection"] = existing
            update_entry(client_id, "DONE", result)
        else:
            await review_unprotected_entry(client_id, symbol, request.order_type, result)
        return

    order = await async_find_order(symbol, client_id=client_id)
    if not order:
        await flag_entry_review(client_id, symbol, result)
        return
    update_entry(client_id, "ACCEPTED", {"order": order})
    await finish_entry(client_id, request, json.loads(op["plan"]), order)


@app.post("/api/entry/{request_id}/resolve", dependencies=[Depends(verify_auth)])
async def resolve_entry(request_id: UUID):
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

@app.post("/api/protection/preview", dependencies=[Depends(verify_auth)])
async def api_protection_preview(req: ProtectionRequest):
    try:
        return await preview_protection(req.symbol, req.risk_pct, req.dist_pct, req.num_recompras, req.working_type,
                                        trailing=req.trailing, unload=req.unload)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/api/protection/place", dependencies=[Depends(verify_auth)])
async def api_protection_place(req: ProtectionRequest):
    try:
        preview = await preview_protection(req.symbol, req.risk_pct, req.dist_pct, req.num_recompras, req.working_type,
                                           trailing=req.trailing, unload=req.unload)
        if not preview["valid"]:
            raise ValueError(" | ".join(preview["errors"]))
        entry_lvl = preview["levels"][0]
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
        )
        return res
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.delete("/api/protection/{symbol}", dependencies=[Depends(verify_auth)])
async def api_protection_cancel(symbol: str):
    try:
        return await cancel_protection(symbol)
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


# ─── Desmonte de Cobertura ───────────────────────────────────────────────────

@app.post("/api/hedge/preview", dependencies=[Depends(verify_auth)])
async def api_hedge_preview(req: HedgeRequest):
    try:
        return await preview_hedge_dismantle(req.symbol, req.lado, req.pct, req.precio_inicio, req.perdida_max_usd)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/api/hedge/start", dependencies=[Depends(verify_auth)])
async def api_hedge_start(req: HedgeRequest):
    try:
        return await start_hedge_dismantle(req.symbol, req.lado, req.pct, req.precio_inicio, req.perdida_max_usd)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.delete("/api/hedge/{symbol}", dependencies=[Depends(verify_auth)])
async def api_hedge_abort(symbol: str):
    try:
        return await abort_hedge(symbol)
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/api/positions/{symbol}/close-all", dependencies=[Depends(verify_auth)])
async def api_close_all(symbol: str):
    sym = normalize_symbol(symbol)
    if is_dry_run_mode(DRY_RUN):
        return {"dry_run": True, "symbol": sym, "message": f"[DRY RUN] Se cerrarían todas las posiciones de {sym}."}
    async with position_order_locks[sym]:
        await async_close_all_positions(sym)
    await event_bus.emit("SYSTEM", "warning", f"Cierre de emergencia en {sym}", "Todas las posiciones del par fueron cerradas a mercado.", symbol=sym)
    return {"dry_run": False, "symbol": sym}


# ─── Auto-TP ──────────────────────────────────────────────────────────────────

@app.post("/api/tp/start", dependencies=[Depends(verify_auth)])
async def api_tp_start(req: TpRequest):
    try:
        return await start_manual_tp(req.symbol, req.take_profit_pct)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.delete("/api/tp/{symbol}", dependencies=[Depends(verify_auth)])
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


@app.put("/api/config", dependencies=[Depends(verify_auth)])
async def api_config_update(req: ConfigUpdateRequest):
    try:
        cfg = save_defaults(req.risk_pct, req.dist_pct, req.num_recompras, req.working_type)
        await event_bus.emit("SYSTEM", "info", "Configuración actualizada", f"Riesgo {cfg['risk_pct']}% | Dist {cfg['dist_pct']}% | Recompras {cfg['num_recompras']} | {cfg['working_type']}")
        return {"config": cfg}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/api/vigilante", dependencies=[Depends(verify_auth)])
async def api_vigilante_toggle(req: VigilanteRequest):
    state = set_vigilante_enabled(req.enabled)
    await event_bus.emit(
        "SYSTEM",
        "success" if state else "warning",
        "Vigilante activado" if state else "Vigilante pausado",
        "Las nuevas entradas se protegerán automáticamente." if state else "No se colocarán nuevas protecciones automáticas; las activas siguen operando.",
    )
    return {"vigilante_enabled": state}


@app.post("/api/mode/dry-run", dependencies=[Depends(verify_auth)])
async def api_dry_run_toggle(req: DryRunRequest):
    async with entry_lock:
        previous = is_dry_run_mode(DRY_RUN)
        if not req.dry_run and not (ALLOW_LIVE_TRADING and BINANCE_CONFIGURED):
            raise HTTPException(403, "La operación real está deshabilitada o faltan las claves de Binance.")
        if req.dry_run and not previous and (
            get_pending_entries() or get_active_hedges() or get_active_protections() or get_active_tp_monitors()
        ):
            raise HTTPException(409, "Antes de activar la simulación, resuelve las operaciones que el motor administra.")
        dry = set_dry_run_mode(req.dry_run)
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


@app.post("/api/system/shutdown", dependencies=[Depends(verify_auth)])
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
