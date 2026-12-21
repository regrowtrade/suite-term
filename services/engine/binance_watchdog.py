"""Vigilancia del acceso a Binance Futures (red, clave API, VPN/IP, desfase horario).

Emite estado en vivo al EventBus para el indicador de la barra superior de la terminal.
"""

import asyncio
import re
import time
from datetime import datetime, timezone

from binance.exceptions import BinanceAPIException

from config import BINANCE_CONFIGURED, binance_client, logger
from event_bus import event_bus

CHECK_INTERVAL = 15
ALERT_DELAY = {"auth": 15, "limit": 15, "network": 45}
REMINDER_INTERVAL = 1800

_AUTH_CODES = (-2014, -2015, -2016, -1022, -1023)
_REQUEST_IP = re.compile(r"request ip:\s*([0-9A-Fa-f:.]+)")

WATCHDOG_STATE: dict = {
    "status": "unknown",       # ok | degraded | down | unknown
    "latency_ms": None,
    "error_type": None,
    "reason": None,
    "hint": None,
    "last_ok_at": None,
    "down_since": None,
    "checked_at": None,
}


def get_watchdog_state() -> dict:
    return dict(WATCHDOG_STATE)


def _sync_check_access() -> float:
    t0 = time.perf_counter()
    binance_client.futures_account_balance()
    return (time.perf_counter() - t0) * 1000.0


def describe_failure(e: Exception) -> tuple[str, str, str]:
    if isinstance(e, BinanceAPIException) and e.code:
        if e.code in _AUTH_CODES:
            ip = _REQUEST_IP.search(e.message or "")
            ip_txt = f" IP de salida: {ip.group(1)}." if ip else ""
            return (
                "auth",
                f"Binance rechazó la clave de API (error {e.code}).{ip_txt}",
                "Comprueba que la clave tiene permiso para Futures y que la IP de salida está autorizada.",
            )
        if e.code == -1021:
            return (
                "auth",
                "La hora del equipo no coincide con Binance (error -1021).",
                "Verifica que el reloj del servidor esté sincronizado.",
            )
        if e.code == -1003:
            return (
                "limit",
                "Binance limitó temporalmente las consultas (error -1003).",
                "Suele despejarse en unos minutos; evita reiniciar el motor.",
            )
        return (
            "network",
            f"Binance respondió con el error {e.code}: {e.message}",
            "Revisa la conexión a internet o la VPN.",
        )
    return (
        "network",
        f"Binance no respondió ({type(e).__name__}).",
        "Revisa la conexión a internet o la VPN.",
    )


def format_duration(seconds: float) -> str:
    seconds = int(seconds)
    if seconds < 60:
        return f"{seconds} s"
    minutes, seconds = divmod(seconds, 60)
    if minutes < 60:
        return f"{minutes} min {seconds} s"
    hours, minutes = divmod(minutes, 60)
    return f"{hours} h {minutes:02d} min"


async def watchdog_task():
    if not BINANCE_CONFIGURED:
        WATCHDOG_STATE.update(
            status="unknown", reason="No hay claves de Binance configuradas.", hint=None,
        )
        return
    down_since_mono = None
    noticed = False
    last_notice = 0.0
    verified = False

    while True:
        try:
            latency = await asyncio.to_thread(_sync_check_access)
            failure = None
        except Exception as e:
            latency = None
            failure = describe_failure(e)

        now_mono = time.monotonic()
        now_iso = datetime.now(timezone.utc).isoformat()
        WATCHDOG_STATE["checked_at"] = now_iso

        if failure is None:
            WATCHDOG_STATE.update({
                "status": "ok",
                "latency_ms": round(latency, 1) if latency is not None else None,
                "error_type": None,
                "reason": None,
                "hint": None,
                "last_ok_at": now_iso,
                "down_since": None,
            })
            if not verified:
                logger.info(f"[Conexion] Acceso a Binance verificado ({WATCHDOG_STATE['latency_ms']} ms).")
                verified = True
            if noticed and down_since_mono is not None:
                dur = format_duration(now_mono - down_since_mono)
                logger.info(f"[Conexion] Acceso a Binance recuperado tras {dur}.")
                await event_bus.emit(
                    "WATCHDOG",
                    "success",
                    "Acceso a Binance recuperado",
                    f"La conexión con Binance se restableció tras {dur}.",
                )
            down_since_mono, noticed = None, False
        else:
            tipo, motivo, sugerencia = failure
            if down_since_mono is None:
                down_since_mono = now_mono
                WATCHDOG_STATE["down_since"] = now_iso
                logger.error(f"[Conexion] Binance inaccesible: {motivo}")

            elapsed = now_mono - down_since_mono
            WATCHDOG_STATE.update({
                "status": "down" if elapsed >= ALERT_DELAY[tipo] else "degraded",
                "latency_ms": None,
                "error_type": tipo,
                "reason": motivo,
                "hint": sugerencia,
            })
            reminder = noticed and now_mono - last_notice >= REMINDER_INTERVAL
            if (not noticed and elapsed >= ALERT_DELAY[tipo]) or reminder:
                await event_bus.emit(
                    "WATCHDOG",
                    "error",
                    "Sin acceso a Binance" if not reminder else "Binance sigue inaccesible",
                    f"{motivo} {sugerencia} (hace {format_duration(elapsed)})",
                    payload={"error_type": tipo, "elapsed_sec": int(elapsed)},
                )
                noticed = True
                last_notice = now_mono

        await event_bus.broadcast_raw("watchdog_status", get_watchdog_state())
        await asyncio.sleep(CHECK_INTERVAL)
