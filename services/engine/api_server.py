"""Servidor FastAPI + WebSocket del Motor Regrow Trade Terminal.

Unifica en un solo proceso asyncio:
  - REST API autenticada + WebSocket /ws/stream en tiempo real
  - Vigilante de protecciones + Monitores de cobertura y Auto-TP
  - Escáner de volatilidad (Market Radar)
  - Watchdog de conexión con Binance
  - Worker de auto-sincronización hacia Neon PostgreSQL
"""

import asyncio
import time
from contextlib import asynccontextmanager
from typing import Literal

from fastapi import FastAPI, Depends, HTTPException, Header, WebSocket, WebSocketDisconnect, Query
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from config import (
    ENGINE_API_SECRET,
    ENGINE_HOST,
    ENGINE_PORT,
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
    account, positions, open_orders = await asyncio.gather(
        async_get_account_summary(),
        async_get_all_active_positions(),
        async_get_all_open_orders(),
    )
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
    init_db()
    current_dry = is_dry_run_mode(DRY_RUN)
    logger.info("Iniciando Regrow Trade Terminal Engine v2.0 (DRY_RUN=%s)...", current_dry)
    loop = asyncio.get_running_loop()
    event_bus.bind_loop(loop)
    register_log_listener(event_bus.emit_log_threadsafe)
    event_bus.subscribe(handle_engine_event)

    await asyncio.to_thread(preload_binance_filters)

    for h in get_active_hedges():
        restore_monitor(h)
    for tp in get_active_tp_monitors():
        if tp.get("mode") != "clean":
            restore_tp_monitor(tp)
    for p in get_active_protections():
        restore_protection_monitor(p)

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
    yield

    unregister_log_listener(event_bus.emit_log_threadsafe)
    for task in list(BACKGROUND_TASKS):
        task.cancel()
    for task in list(PROTECTION_TASKS.values()):
        task.cancel()
    for task in list(TP_TASKS.values()):
        task.cancel()
    for info in list(MONITORING_TASKS.values()):
        info["task"].cancel()
    if BACKGROUND_TASKS:
        await asyncio.gather(*BACKGROUND_TASKS, return_exceptions=True)
        BACKGROUND_TASKS.clear()


app = FastAPI(title="Regrow Trade Terminal Engine", version="2.0.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:3000", "http://127.0.0.1:3000"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def verify_auth(authorization: str | None = Header(default=None)):
    if not authorization or authorization != f"Bearer {ENGINE_API_SECRET}":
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
    working_type: Literal["MARK_PRICE", "CONTRACT_PRICE"] = "MARK_PRICE"


class ProtectionRequest(BaseModel):
    symbol: str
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
    }


@app.get("/api/state", dependencies=[Depends(verify_auth)])
async def get_state():
    return await build_live_snapshot()


@app.get("/api/symbols", dependencies=[Depends(verify_auth)])
async def get_symbols():
    return {"symbols": binance_cache.list_symbols()}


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
    sym = normalize_symbol(req.symbol)
    filters = binance_cache.get_filters(sym)
    if not filters:
        raise HTTPException(status_code=400, detail=f"Símbolo {sym} no disponible en Binance Futures.")

    entry_price = req.entry_price
    if req.order_type == "MARKET" or not entry_price or entry_price <= 0:
        entry_price = await async_get_ticker_price(sym)

    balance = await async_get_wallet_balance()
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
        "working_type": req.working_type,
        **plan,
    }


@app.post("/api/entry/preview", dependencies=[Depends(verify_auth)])
async def entry_preview(req: EntryPreviewRequest):
    return await _compute_entry_plan(req)


@app.post("/api/entry/execute", dependencies=[Depends(verify_auth)])
async def entry_execute(req: EntryPreviewRequest):
    plan = await _compute_entry_plan(req)
    if not plan["valid"]:
        raise HTTPException(status_code=400, detail=" | ".join(plan["errors"]))

    sym = plan["symbol"]
    if is_dry_run_mode(DRY_RUN):
        await event_bus.emit(
            "ENTRY",
            "info",
            f"[DRY RUN] Entrada simulada en {sym}",
            f"{req.direction} {req.order_type} {plan['entry_qty']} @ {plan['entry_price']} | Gatillo {plan['trigger_price']}",
            symbol=sym,
            payload=plan,
        )
        return {**plan, "dry_run": True}

    side = "BUY" if req.direction == "LONG" else "SELL"
    try:
        await async_set_leverage(sym, req.leverage)
    except Exception as e:
        logger.warning(f"[Entry] No se pudo ajustar apalancamiento {req.leverage}x en {sym}: {e}")

    entry_order_ids: list[int] = []
    if req.order_type == "MARKET":
        order = await async_create_market_order(sym, side, plan["entry_qty"], req.direction)
    else:
        order = await async_create_limit_order(sym, side, plan["entry_qty"], plan["entry_price"], req.direction)
        entry_order_ids.append(order["orderId"])

    protection_res = None
    if req.auto_protect:
        protection_res = await place_protection(
            sym,
            req.direction,
            plan["entry_price"],
            plan["entry_qty"],
            req.risk_pct,
            req.dist_pct,
            req.num_recompras,
            req.working_type,
            entry_order_ids=entry_order_ids,
        )

    await event_bus.emit(
        "ENTRY",
        "success",
        f"Entrada ejecutada en {sym}",
        f"{req.direction} {req.order_type} {plan['entry_qty']} @ {plan['entry_price']}"
        + (" con protección activa." if protection_res else "."),
        symbol=sym,
        payload={"order_id": order.get("orderId"), "auto_protect": req.auto_protect},
    )
    return {"dry_run": False, "order": order, "plan": plan, "protection": protection_res}


# ─── Protección ───────────────────────────────────────────────────────────────

@app.post("/api/protection/preview", dependencies=[Depends(verify_auth)])
async def api_protection_preview(req: ProtectionRequest):
    try:
        return await preview_protection(req.symbol, req.risk_pct, req.dist_pct, req.num_recompras, req.working_type)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/api/protection/place", dependencies=[Depends(verify_auth)])
async def api_protection_place(req: ProtectionRequest):
    try:
        preview = await preview_protection(req.symbol, req.risk_pct, req.dist_pct, req.num_recompras, req.working_type)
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
    dry = set_dry_run_mode(req.dry_run)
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
    set_linked_journal_target(req.user_id, req.account_id)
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
    return await safe_shutdown(force=req.force)


# ─── WebSocket en Tiempo Real ────────────────────────────────────────────────

@app.websocket("/ws/stream")
async def ws_stream(websocket: WebSocket, token: str = Query(default="")):
    if token != ENGINE_API_SECRET:
        await websocket.close(code=4401)
        return
    await websocket.accept()
    event_bus.add_ws(websocket)
    try:
        snap = await build_live_snapshot()
        await websocket.send_json({"type": "state_snapshot", "data": snap})
        while True:
            # Mantener vivo el socket recibiendo pings del cliente
            msg = await websocket.receive_text()
            if msg == "ping":
                await websocket.send_json({"type": "pong"})
    except WebSocketDisconnect:
        pass
    finally:
        event_bus.remove_ws(websocket)


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("api_server:app", host=ENGINE_HOST, port=ENGINE_PORT, reload=False)
