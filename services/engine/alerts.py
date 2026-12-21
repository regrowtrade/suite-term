"""Escáner de movimiento de mercado (Market Radar: pumps/dumps 30m y 2m + métricas VET).

Corre como tarea asíncrona dentro del motor, guarda alertas en SQLite y las difunde
en tiempo real a la vista /radar de la Terminal Web.
"""

import asyncio
import time
from collections import defaultdict
from datetime import datetime, timezone
from uuid import uuid4
from zoneinfo import ZoneInfo

from binance.exceptions import BinanceAPIException

from config import logger, binance_client
from database import get_setting, set_setting, save_market_alert, get_recent_market_alerts
from event_bus import event_bus

DEFAULT_RADAR_CONFIG = {
    "enabled": True,
    "variacion_30m": 5.0,
    "variacion_30m_lowvol": 7.0,
    "variacion_fast_2m": 2.0,
    "min_quote_vol": 100_000_000.0,
    "top_simbolos": 80,
    "sleep_ciclo": 30,
}

SLEEP_ENTRE_KLINES = 0.1
KLINE_TTL = 60

VET_TIMEZONE = ZoneInfo("America/Caracas")
VET_SLOTS = [
    "08:00 AM - 12:00 PM",
    "12:00 PM - 04:00 PM",
    "04:00 PM - 08:00 PM",
    "08:00 PM - 12:00 AM",
    "12:00 AM - 04:00 AM",
    "04:00 AM - 08:00 AM",
]

alert_stats: dict[str, int] = defaultdict(int)
_ultimo_reset_diario = ""
_next_klines_at: dict[str, float] = {}
_rate_limited_until = 0.0
_last_alert_ts: dict[tuple[str, str], float] = {}
ALERT_COOLDOWN_SEC = 180


def load_radar_config() -> dict:
    return {
        "enabled": get_setting("radar_enabled", "1") == "1",
        "variacion_30m": float(get_setting("radar_var_30m", DEFAULT_RADAR_CONFIG["variacion_30m"])),
        "variacion_30m_lowvol": float(get_setting("radar_var_30m_lowvol", DEFAULT_RADAR_CONFIG["variacion_30m_lowvol"])),
        "variacion_fast_2m": float(get_setting("radar_var_2m", DEFAULT_RADAR_CONFIG["variacion_fast_2m"])),
        "min_quote_vol": float(get_setting("radar_min_vol", DEFAULT_RADAR_CONFIG["min_quote_vol"])),
        "top_simbolos": int(get_setting("radar_top_symbols", DEFAULT_RADAR_CONFIG["top_simbolos"])),
        "sleep_ciclo": int(get_setting("radar_sleep_ciclo", DEFAULT_RADAR_CONFIG["sleep_ciclo"])),
    }


def save_radar_config(updates: dict) -> dict:
    mapping = {
        "enabled": ("radar_enabled", lambda v: "1" if bool(v) else "0"),
        "variacion_30m": ("radar_var_30m", lambda v: str(float(v))),
        "variacion_30m_lowvol": ("radar_var_30m_lowvol", lambda v: str(float(v))),
        "variacion_fast_2m": ("radar_var_2m", lambda v: str(float(v))),
        "min_quote_vol": ("radar_min_vol", lambda v: str(float(v))),
        "top_simbolos": ("radar_top_symbols", lambda v: str(max(10, min(150, int(v))))),
        "sleep_ciclo": ("radar_sleep_ciclo", lambda v: str(max(10, min(300, int(v))))),
    }
    for key, (db_key, conv) in mapping.items():
        if key in updates and updates[key] is not None:
            set_setting(db_key, conv(updates[key]))
    return load_radar_config()


def get_time_bucket(dt_vet: datetime) -> str:
    hour = dt_vet.hour
    if 0 <= hour < 4:
        return "12:00 AM - 04:00 AM"
    elif 4 <= hour < 8:
        return "04:00 AM - 08:00 AM"
    elif 8 <= hour < 12:
        return "08:00 AM - 12:00 PM"
    elif 12 <= hour < 16:
        return "12:00 PM - 04:00 PM"
    elif 16 <= hour < 20:
        return "04:00 PM - 08:00 PM"
    return "08:00 PM - 12:00 AM"


def get_vet_stats() -> dict:
    """Devuelve estadísticas estructuradas por franja VET para el gráfico del Radar."""
    buckets = [{"slot": slot, "count": alert_stats.get(slot, 0)} for slot in VET_SLOTS]
    now_vet = datetime.now(VET_TIMEZONE)
    return {
        "timezone": "VET (America/Caracas)",
        "current_bucket": get_time_bucket(now_vet),
        "total": sum(b["count"] for b in buckets),
        "buckets": buckets,
    }


def hydrate_today_stats():
    """Reconstruye los contadores del día VET actual desde SQLite tras un reinicio."""
    global _ultimo_reset_diario
    today_vet = datetime.now(VET_TIMEZONE).strftime("%Y-%m-%d")
    _ultimo_reset_diario = today_vet
    alert_stats.clear()
    for row in get_recent_market_alerts(500):
        try:
            dt = datetime.fromisoformat(row["created_at"]).astimezone(VET_TIMEZONE)
            if dt.strftime("%Y-%m-%d") == today_vet:
                alert_stats[row["vet_bucket"]] += 1
        except Exception:
            continue


def _pause_radar(error: BinanceAPIException):
    global _rate_limited_until
    retry_after = error.response.headers.get("Retry-After", "")
    delay = max(30, int(retry_after)) if retry_after.isdigit() else 60
    _rate_limited_until = time.monotonic() + delay
    logger.warning("[Radar] Binance limitó las consultas; pausa de %ss.", delay)


async def get_klines_safe(symbol: str, limit: int = 30):
    if _next_klines_at.get(symbol, 0) > time.monotonic():
        return None  # Este conjunto de velas ya fue evaluado.
    try:
        candles = await asyncio.to_thread(
            binance_client.futures_klines, symbol=symbol, interval="1m", limit=limit
        )
        if candles:
            _next_klines_at[symbol] = time.monotonic() + KLINE_TTL
        return candles
    except BinanceAPIException as e:
        if e.status_code in (418, 429) or e.code == -1003:
            _pause_radar(e)
        return None
    except Exception:
        return None
    finally:
        await asyncio.sleep(SLEEP_ENTRE_KLINES)


def evaluar_alerta(symbol: str, klines, info_24h: dict, cfg: dict) -> dict | None:
    if not klines or len(klines) < 30:
        return None

    closes = [float(k[4]) for k in klines]
    p_inicial_30m = closes[0]
    p_final = closes[-1]
    p_inicial_2m = closes[-3]
    if p_inicial_30m <= 0 or p_inicial_2m <= 0:
        return None

    qvol = float(info_24h.get("quoteVolume", 0))
    var_30m = ((p_final - p_inicial_30m) / p_inicial_30m) * 100
    var_2m = ((p_final - p_inicial_2m) / p_inicial_2m) * 100

    umbral_30m = cfg["variacion_30m"] if qvol > cfg["min_quote_vol"] else cfg["variacion_30m_lowvol"]
    hit_30m = abs(var_30m) >= umbral_30m
    hit_2m = abs(var_2m) >= cfg["variacion_fast_2m"]

    if not hit_30m and not hit_2m:
        return None

    if hit_30m and hit_2m:
        alert_type = "PUMP_FAST" if var_30m > 0 else "DUMP_FAST"
    elif hit_30m:
        alert_type = "PUMP_30M" if var_30m > 0 else "DUMP_30M"
    else:
        alert_type = "FAST_PUMP_2M" if var_2m > 0 else "FAST_DUMP_2M"

    now_mono = time.monotonic()
    cd_key = (symbol, alert_type)
    if now_mono - _last_alert_ts.get(cd_key, 0.0) < ALERT_COOLDOWN_SEC:
        return None
    _last_alert_ts[cd_key] = now_mono

    now_vet = datetime.now(VET_TIMEZONE)
    bucket = get_time_bucket(now_vet)
    alert_stats[bucket] += 1

    return {
        "id": uuid4().hex,
        "symbol": symbol,
        "alert_type": alert_type,
        "var_30m": round(var_30m, 2),
        "var_2m": round(var_2m, 2),
        "quote_volume": round(qvol, 2),
        "price": p_final,
        "vet_bucket": bucket,
        "created_at": datetime.now(timezone.utc).isoformat(),
    }


def _check_daily_reset():
    global _ultimo_reset_diario
    hoy = datetime.now(VET_TIMEZONE).strftime("%Y-%m-%d")
    if _ultimo_reset_diario and _ultimo_reset_diario != hoy:
        alert_stats.clear()
        logger.info("[Radar] Contadores de volatilidad VET reiniciados (nuevo día).")
    _ultimo_reset_diario = hoy


async def ciclo_radar():
    cfg = load_radar_config()
    now = time.monotonic()
    if not cfg["enabled"] or now < _rate_limited_until:
        return

    _check_daily_reset()
    for symbol, deadline in list(_next_klines_at.items()):
        if deadline <= now:
            del _next_klines_at[symbol]
    try:
        info24_list = await asyncio.to_thread(binance_client.futures_ticker)
    except BinanceAPIException as e:
        if e.status_code in (418, 429) or e.code == -1003:
            _pause_radar(e)
            return
        raise

    candidatos = sorted(
        (ticker for ticker in info24_list if ticker["symbol"].endswith("USDT")),
        key=lambda x: float(x["quoteVolume"]),
        reverse=True,
    )[: cfg["top_simbolos"]]

    for item in candidatos:
        if time.monotonic() < _rate_limited_until:
            break
        symbol = item["symbol"]
        klines = await get_klines_safe(symbol)
        if klines:
            alert = evaluar_alerta(symbol, klines, item, cfg)
            if alert:
                save_market_alert(
                    alert_id=alert["id"],
                    symbol=alert["symbol"],
                    alert_type=alert["alert_type"],
                    var_30m=alert["var_30m"],
                    var_2m=alert["var_2m"],
                    quote_volume=alert["quote_volume"],
                    price=alert["price"],
                    vet_bucket=alert["vet_bucket"],
                    created_at=alert["created_at"],
                )
                logger.info(
                    f"[Radar] {alert['alert_type']} en {symbol} | "
                    f"30m: {alert['var_30m']:+.2f}% | 2m: {alert['var_2m']:+.2f}% | @ {alert['price']}"
                )
                await event_bus.broadcast_raw("market_alert", {
                    "alert": alert,
                    "stats": get_vet_stats(),
                })
                direction_txt = "PUMP" if "PUMP" in alert["alert_type"] else "DUMP"
                await event_bus.emit(
                    "ALERT",
                    "info",
                    f"{direction_txt} en {symbol}",
                    f"30m: {alert['var_30m']:+.2f}% | 2m: {alert['var_2m']:+.2f}% | Precio: {alert['price']}",
                    symbol=symbol,
                    payload=alert,
                    persist=False,
                )


async def run_alerts():
    hydrate_today_stats()
    logger.info("[Radar] Escáner de volatilidad iniciado.")
    while True:
        try:
            await ciclo_radar()
        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.error(f"[Radar] Error en ciclo de escaneo: {e}")
        cfg = load_radar_config()
        await asyncio.sleep(cfg["sleep_ciclo"])
