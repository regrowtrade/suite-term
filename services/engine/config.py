import os
import logging
from collections import deque
from datetime import datetime, timezone
from pathlib import Path
from dotenv import load_dotenv
from binance.client import Client

# Cargar .env desde el directorio del motor
BASE_DIR = Path(__file__).resolve().parent
load_dotenv(BASE_DIR / ".env")

# Buffer circular de logs en memoria para el visor de logs de la Terminal Web
LOG_BUFFER: deque[dict] = deque(maxlen=400)
_LOG_LISTENERS: list = []


class MemoryLogHandler(logging.Handler):
    """Captura logs estructurados del motor y los difunde en vivo a la web."""

    def emit(self, record: logging.LogRecord):
        try:
            entry = {
                "timestamp": datetime.now(timezone.utc).isoformat(),
                "level": record.levelname,
                "logger": record.name,
                "message": self.format(record),
            }
            LOG_BUFFER.append(entry)
            for cb in list(_LOG_LISTENERS):
                try:
                    cb(entry)
                except Exception:
                    pass
        except Exception:
            pass


def register_log_listener(cb):
    _LOG_LISTENERS.append(cb)


def unregister_log_listener(cb):
    if cb in _LOG_LISTENERS:
        _LOG_LISTENERS.remove(cb)


logging.basicConfig(
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    level=logging.INFO,
)
logger = logging.getLogger("regrow_engine")

_mem_handler = MemoryLogHandler()
_mem_handler.setFormatter(logging.Formatter("%(message)s"))
logger.addHandler(_mem_handler)

logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("uvicorn.access").setLevel(logging.WARNING)

# Variables de Entorno
BINANCE_API_KEY = os.getenv("BINANCE_API_KEY", "")
BINANCE_SECRET_KEY = os.getenv("BINANCE_SECRET_KEY", "")
BINANCE_CONFIGURED = bool(BINANCE_API_KEY and BINANCE_SECRET_KEY)
ENGINE_HOST = os.getenv("ENGINE_HOST", "127.0.0.1")
ENGINE_PORT = int(os.getenv("ENGINE_PORT", "8000"))
ENGINE_API_SECRET = os.getenv("ENGINE_API_SECRET", "")
ALLOW_LIVE_TRADING = os.getenv("ALLOW_LIVE_TRADING", "").strip().lower() in ("1", "true", "yes", "on")
DRY_RUN = os.getenv("DRY_RUN", "true").strip().lower() not in ("0", "false", "no", "off")
DRY_RUN_BALANCE = float(os.getenv("DRY_RUN_BALANCE", "1000"))

# Neon PostgreSQL para auto-sincronización con el Journal
DATABASE_URL = os.getenv("DATABASE_URL", "")
JOURNAL_ACCOUNT_ID = os.getenv("JOURNAL_ACCOUNT_ID", "")
JOURNAL_USER_ID = os.getenv("JOURNAL_USER_ID", "")

if not BINANCE_CONFIGURED:
    logger.warning(
        "BINANCE_API_KEY / BINANCE_SECRET_KEY no configurados en services/engine/.env. "
        "Las llamadas firmadas a Binance fallarán hasta configurarlos."
    )

# Cliente Central de Binance Futures (ping=False para arranque resiliente sin red)
binance_client = Client(
    BINANCE_API_KEY,
    BINANCE_SECRET_KEY,
    tld="com",
    requests_params={"timeout": 10},
    ping=False,
)
