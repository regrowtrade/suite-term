"""Bus central de eventos en tiempo real (WebSocket Hub + Persistencia + Journal Sync).

Sustituye por completo a Telegram como capa de salida del motor.
"""

import asyncio
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable
from uuid import uuid4

from config import logger
from database import save_notification

EventListener = Callable[[dict], Awaitable[None]]


class EventBus:
    def __init__(self):
        self._ws_clients: dict[Any, asyncio.Lock] = {}
        self._listeners: list[EventListener] = []
        self._loop: asyncio.AbstractEventLoop | None = None

    def bind_loop(self, loop: asyncio.AbstractEventLoop):
        self._loop = loop

    def add_ws(self, ws: Any):
        self._ws_clients[ws] = asyncio.Lock()

    def remove_ws(self, ws: Any):
        self._ws_clients.pop(ws, None)

    async def send_ws(self, ws: Any, frame: dict):
        lock = self._ws_clients.get(ws)
        if lock is None:
            return
        try:
            async with asyncio.timeout(2):
                async with lock:
                    if ws in self._ws_clients:
                        await ws.send_json(frame)
        except Exception:
            if self._ws_clients.pop(ws, None) is not None:
                try:
                    await asyncio.wait_for(ws.close(code=1011), timeout=1)
                except Exception:
                    pass

    def subscribe(self, listener: EventListener):
        if listener not in self._listeners:
            self._listeners.append(listener)

    async def broadcast_raw(self, msg_type: str, data: Any):
        """Envía un mensaje JSON a todos los clientes WebSocket conectados."""
        if not self._ws_clients:
            return
        frame = {"type": msg_type, "data": data, "ts": datetime.now(timezone.utc).isoformat()}
        await asyncio.gather(*(self.send_ws(ws, frame) for ws in list(self._ws_clients)))

    def emit_log_threadsafe(self, log_entry: dict):
        """Reenvía logs del logger síncrono hacia el WebSocket Hub sin bloquear."""
        if not self._ws_clients or self._loop is None or self._loop.is_closed():
            return
        try:
            asyncio.run_coroutine_threadsafe(self.broadcast_raw("engine_log", log_entry), self._loop)
        except Exception:
            pass

    async def emit(
        self,
        category: str,
        severity: str,
        title: str,
        message: str,
        *,
        symbol: str | None = None,
        payload: dict | None = None,
        persist: bool = True,
    ) -> dict:
        event = {
            "id": uuid4().hex,
            "category": category,
            "severity": severity,
            "symbol": symbol,
            "title": title,
            "message": message,
            "payload": payload or {},
            "is_read": False,
            "created_at": datetime.now(timezone.utc).isoformat(),
        }
        if persist:
            try:
                save_notification(
                    event["id"],
                    category,
                    severity,
                    symbol,
                    title,
                    message,
                    event["payload"],
                    event["created_at"],
                )
            except Exception as exc:
                logger.error("No se pudo persistir la notificación %s: %s", title, exc)

        for listener in list(self._listeners):
            try:
                await listener(event)
            except Exception as exc:
                logger.error("Error en listener de EventBus (%s): %s", category, exc)

        await self.broadcast_raw("notification", event)
        return event


event_bus = EventBus()
