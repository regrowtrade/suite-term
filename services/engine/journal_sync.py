"""Puente de Auto-Sincronización Motor -> Journal (Neon PostgreSQL).

Escucha los eventos del ciclo de vida del EventBus y mantiene actualizada la bitácora
del usuario en Neon PostgreSQL con PnL real, comisiones y funding fees de Binance.
Usa una cola persistente en SQLite para reintentar ante micro-cortes de red.
"""

import asyncio
import json
from datetime import datetime, timezone
from uuid import uuid4

from config import DATABASE_URL, JOURNAL_ACCOUNT_ID, JOURNAL_USER_ID, DRY_RUN, logger
from binance_service import async_get_income_history
from database import (
    upsert_trade_cycle,
    get_trade_cycle,
    delete_trade_cycle,
    enqueue_sync_event,
    get_pending_sync_events,
    delete_sync_event,
    increment_sync_attempt,
    get_setting,
    set_setting,
    is_dry_run_mode,
)

try:
    import psycopg
except ImportError:
    psycopg = None


def get_linked_journal_target() -> dict:
    """Devuelve user_id y account_id configurados (DB setting > env var)."""
    acc = get_setting("journal_account_id", JOURNAL_ACCOUNT_ID)
    usr = get_setting("journal_user_id", JOURNAL_USER_ID)
    return {
        "account_id": int(acc) if acc and str(acc).isdigit() else None,
        "user_id": usr or None,
    }


def set_linked_journal_target(user_id: str | None, account_id: int | None):
    if user_id is not None:
        set_setting("journal_user_id", user_id)
    if account_id is not None:
        set_setting("journal_account_id", str(account_id))


def _resolve_target_account(cur) -> tuple[str, int] | None:
    target = get_linked_journal_target()
    if target["user_id"] and target["account_id"]:
        return target["user_id"], target["account_id"]

    # 1. Buscar cuenta marcada como is_binance_synced = true
    cur.execute(
        "SELECT id, user_id FROM accounts WHERE is_binance_synced = true ORDER BY id ASC LIMIT 1"
    )
    row = cur.fetchone()
    if row:
        return row[1], row[0]

    # 2. Fallback: primera cuenta existente
    cur.execute("SELECT id, user_id FROM accounts ORDER BY id ASC LIMIT 1")
    row = cur.fetchone()
    if row:
        return row[1], row[0]
    return None


def _sync_apply_to_neon(event_type: str, payload: dict) -> bool:
    """Aplica un evento de sincronización contra Neon PostgreSQL de forma síncrona."""
    if not DATABASE_URL or psycopg is None:
        return False

    with psycopg.connect(DATABASE_URL, connect_timeout=8) as conn:
        with conn.cursor() as cur:
            target = _resolve_target_account(cur)
            if not target:
                logger.warning("[JournalSync] No hay cuentas creadas en Neon todavía; se pospone sync.")
                return False
            user_id, account_id = target

            if event_type == "MARKET_ALERT":
                cur.execute(
                    """
                    INSERT INTO market_alerts (
                        symbol, alert_type, var_30m, var_2m, quote_volume, price, vet_bucket, created_at
                    ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
                    """,
                    (
                        payload["symbol"],
                        payload["alert_type"],
                        str(payload.get("var_30m")) if payload.get("var_30m") is not None else None,
                        str(payload.get("var_2m")) if payload.get("var_2m") is not None else None,
                        str(payload["quote_volume"]),
                        str(payload["price"]),
                        payload["vet_bucket"],
                        payload.get("created_at") or datetime.now(timezone.utc).isoformat(),
                    ),
                )
                conn.commit()
                return True

            cycle_id = payload.get("cycle_id")
            symbol = payload.get("symbol")
            if not cycle_id or not symbol:
                return True

            # Buscar si el trade ya existe por external_cycle_id
            cur.execute("SELECT id FROM trades WHERE external_cycle_id = %s", (cycle_id,))
            existing = cur.fetchone()
            trade_id = existing[0] if existing else None

            if event_type == "PROTECTION_PLACED":
                if trade_id is None:
                    cur.execute(
                        """
                        INSERT INTO trades (
                            user_id, account_id, symbol, type, status, strategy,
                            entry_price, size, stop_loss, take_profit,
                            is_hedge, risk_percentage, risk_amount, hedge_triggered, hedge_status,
                            source, external_cycle_id, rebuy_count
                        ) VALUES (
                            %s, %s, %s, %s, 'OPEN', 'Hedge / Cobertura',
                            %s, %s, %s, %s,
                            true, %s, %s, false, 'NOT_TRIGGERED',
                            'BINANCE_BOT', %s, 0
                        ) RETURNING id
                        """,
                        (
                            user_id,
                            account_id,
                            symbol,
                            payload.get("direction", "LONG"),
                            str(payload.get("entry_price", 0)),
                            str(payload.get("entry_qty", 0)),
                            str(payload.get("trigger_price")) if payload.get("trigger_price") else None,
                            str(payload.get("take_profit")) if payload.get("take_profit") else None,
                            str(payload.get("risk_pct")) if payload.get("risk_pct") is not None else None,
                            str(round(float(payload.get("risk_usd", 0)), 2)),
                            cycle_id,
                        ),
                    )
                    trade_id = cur.fetchone()[0]
                _insert_trade_event(cur, trade_id, "PROTECTION_PLACED", payload.get("entry_price"), payload.get("entry_qty"), payload)

            elif event_type in ("REBUY_FILLED", "REARMED") and trade_id is not None:
                cur.execute(
                    """
                    UPDATE trades
                    SET entry_price = COALESCE(%s, entry_price),
                        size = COALESCE(%s, size),
                        stop_loss = COALESCE(%s, stop_loss),
                        rebuy_count = GREATEST(COALESCE(rebuy_count, 0), %s)
                    WHERE id = %s
                    """,
                    (
                        str(payload["new_entry_price"]) if payload.get("new_entry_price") else None,
                        str(payload["new_size"]) if payload.get("new_size") else None,
                        str(payload["trigger_price"]) if payload.get("trigger_price") else None,
                        int(payload.get("rebuy_count", 0)),
                        trade_id,
                    ),
                )
                _insert_trade_event(cur, trade_id, event_type, payload.get("price"), payload.get("qty"), payload)

            elif event_type == "HEDGE_TRIGGERED" and trade_id is not None:
                cur.execute(
                    """
                    UPDATE trades
                    SET status = 'OPEN',
                        hedge_triggered = true,
                        hedge_status = 'MANAGING',
                        frozen_loss = %s
                    WHERE id = %s
                    """,
                    (str(round(float(payload.get("frozen_loss", 0)), 2)), trade_id),
                )
                _insert_trade_event(cur, trade_id, "HEDGE_TRIGGERED", None, None, payload)

            elif event_type in ("DISMANTLE_GRID_PLACED", "GRID_ORDER_FILLED", "SL_ARMED") and trade_id is not None:
                _insert_trade_event(cur, trade_id, event_type, payload.get("price") or payload.get("sl_price"), payload.get("qty"), payload)

            elif event_type == "CYCLE_CLOSED" and trade_id is not None:
                net_pnl = float(payload.get("net_pnl", 0.0))
                commission = float(payload.get("commission", 0.0))
                funding_fee = float(payload.get("funding_fee", 0.0))
                was_hedged = bool(payload.get("was_hedged", False))

                if net_pnl > 0.01:
                    final_status = "WIN"
                elif net_pnl < -0.01:
                    final_status = "LOSS"
                else:
                    final_status = "BREAKEVEN"

                hedge_status = final_status if was_hedged else "NOT_TRIGGERED"
                risk_usd = float(payload.get("risk_usd") or 0)
                risk_pct = float(payload.get("risk_pct") or 0)
                hedge_pnl_pct = None
                if was_hedged and risk_usd > 0 and risk_pct > 0:
                    hedge_pnl_pct = round((net_pnl / risk_usd) * risk_pct, 2)

                cur.execute(
                    """
                    UPDATE trades
                    SET status = %s,
                        pnl = %s,
                        exit_date = %s,
                        frozen_loss = NULL,
                        hedge_triggered = %s,
                        hedge_status = %s,
                        hedge_pnl = %s,
                        hedge_pnl_percent = %s,
                        commission = %s,
                        funding_fee = %s
                    WHERE id = %s
                    """,
                    (
                        final_status,
                        str(round(net_pnl, 4)),
                        datetime.now(timezone.utc),
                        was_hedged,
                        hedge_status,
                        str(round(net_pnl, 4)) if was_hedged else None,
                        str(hedge_pnl_pct) if hedge_pnl_pct is not None else None,
                        str(round(commission, 4)),
                        str(round(funding_fee, 4)),
                        trade_id,
                    ),
                )
                _insert_trade_event(cur, trade_id, "CLOSED", payload.get("exit_price"), None, payload)

            conn.commit()
            return True


def _insert_trade_event(cur, trade_id: int, event_type: str, price, qty, details: dict):
    cur.execute(
        """
        INSERT INTO trade_events (trade_id, event_type, price, qty, details)
        VALUES (%s, %s, %s, %s, %s)
        """,
        (
            trade_id,
            event_type,
            str(price) if price is not None else None,
            str(qty) if qty is not None else None,
            json.dumps(details, default=str),
        ),
    )


async def handle_engine_event(event: dict):
    """Listener suscrito al EventBus: rastrea ciclos por símbolo y encola sync hacia Neon."""
    if is_dry_run_mode(DRY_RUN):
        return

    payload = event.get("payload") or {}
    symbol = event.get("symbol")
    ev_name = payload.get("event")

    if event.get("category") == "ALERT" and payload.get("alert_type"):
        enqueue_sync_event("MARKET_ALERT", payload)
        return

    if not symbol or not ev_name:
        return

    cycle = get_trade_cycle(symbol)

    if ev_name == "PROTECTION_PLACED":
        cycle_id = cycle["cycle_id"] if cycle and cycle["status"] == "OPEN" else f"cyc_{symbol}_{uuid4().hex[:10]}"
        upsert_trade_cycle(
            symbol=symbol,
            cycle_id=cycle_id,
            direction=payload.get("direction", "LONG"),
            entry_price=float(payload.get("entry_price", 0)),
            entry_qty=float(payload.get("entry_qty", 0)),
            risk_pct=payload.get("risk_pct"),
            risk_usd=payload.get("risk_usd"),
            trigger_price=payload.get("trigger_price"),
            status="OPEN",
            rebuy_count=0,
        )
        enqueue_sync_event("PROTECTION_PLACED", {**payload, "symbol": symbol, "cycle_id": cycle_id})

    elif ev_name in ("REBUY_FILLED", "REARMED") and cycle:
        rebuy_count = int(payload.get("rebuy_count", cycle.get("rebuy_count", 0)))
        upsert_trade_cycle(
            symbol=symbol,
            cycle_id=cycle["cycle_id"],
            direction=cycle["direction"],
            entry_price=float(payload.get("new_entry_price") or payload.get("entry_price") or cycle["entry_price"]),
            entry_qty=float(payload.get("new_size") or payload.get("entry_qty") or cycle["entry_qty"]),
            risk_pct=cycle.get("risk_pct"),
            risk_usd=cycle.get("risk_usd"),
            trigger_price=payload.get("trigger_price") or cycle.get("trigger_price"),
            status=cycle["status"],
            rebuy_count=rebuy_count,
        )
        enqueue_sync_event(ev_name, {**payload, "symbol": symbol, "cycle_id": cycle["cycle_id"], "rebuy_count": rebuy_count})

    elif ev_name == "HEDGE_TRIGGERED" and cycle:
        upsert_trade_cycle(
            symbol=symbol,
            cycle_id=cycle["cycle_id"],
            direction=cycle["direction"],
            entry_price=cycle["entry_price"],
            entry_qty=cycle["entry_qty"],
            risk_pct=cycle.get("risk_pct"),
            risk_usd=cycle.get("risk_usd"),
            trigger_price=cycle.get("trigger_price"),
            status="MANAGING",
            rebuy_count=cycle.get("rebuy_count", 0),
        )
        enqueue_sync_event("HEDGE_TRIGGERED", {**payload, "symbol": symbol, "cycle_id": cycle["cycle_id"]})

    elif ev_name in ("DISMANTLE_GRID_PLACED", "GRID_ORDER_FILLED", "SL_ARMED") and cycle:
        enqueue_sync_event(ev_name, {**payload, "symbol": symbol, "cycle_id": cycle["cycle_id"]})

    elif ev_name in ("PROTECTION_CLOSED", "HEDGE_COMPLETED", "HEDGE_STOPPED") and cycle:
        start_dt = datetime.fromisoformat(cycle["started_at"])
        start_ms = int(start_dt.timestamp() * 1000) - 5000
        income = await async_get_income_history(symbol, start_ms)
        was_hedged = cycle["status"] == "MANAGING" or ev_name in ("HEDGE_COMPLETED", "HEDGE_STOPPED")
        enqueue_sync_event(
            "CYCLE_CLOSED",
            {
                "symbol": symbol,
                "cycle_id": cycle["cycle_id"],
                "was_hedged": was_hedged,
                "risk_pct": cycle.get("risk_pct"),
                "risk_usd": cycle.get("risk_usd"),
                "exit_price": payload.get("tp_price") or payload.get("sl_price"),
                **income,
            },
        )
        delete_trade_cycle(symbol)


async def sync_worker_task():
    """Procesa la cola de sincronización SQLite -> Neon cada 10 segundos."""
    if not DATABASE_URL:
        logger.warning("[JournalSync] DATABASE_URL no configurado; sincronización automática desactivada.")
        return

    logger.info("[JournalSync] Worker de auto-sincronización hacia Neon PostgreSQL iniciado.")
    while True:
        try:
            pending = get_pending_sync_events(20)
            for row in pending:
                if row["attempts"] >= 20:
                    delete_sync_event(row["id"])
                    continue
                try:
                    ok = await asyncio.to_thread(_sync_apply_to_neon, row["event_type"], row["payload"])
                    if ok:
                        delete_sync_event(row["id"])
                    else:
                        increment_sync_attempt(row["id"])
                except Exception as exc:
                    logger.warning(f"[JournalSync] Reintento pendiente #{row['id']} ({row['event_type']}): {exc}")
                    increment_sync_attempt(row["id"])
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.error(f"[JournalSync] Error en worker: {exc}")
        await asyncio.sleep(10)
