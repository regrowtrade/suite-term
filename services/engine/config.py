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

# Variables de Entorno (Separación estricta: SIMULATION / TESTNET / PRODUCTION)
EXECUTION_ENV_RAW = os.getenv("EXECUTION_ENV", "").strip().upper()
BINANCE_API_KEY = os.getenv("BINANCE_API_KEY", "")
BINANCE_SECRET_KEY = os.getenv("BINANCE_SECRET_KEY", "")
BINANCE_TESTNET_API_KEY = os.getenv("BINANCE_TESTNET_API_KEY", "")
BINANCE_TESTNET_SECRET_KEY = os.getenv("BINANCE_TESTNET_SECRET_KEY", "")
BINANCE_TESTNET_FAPI_URL = os.getenv("BINANCE_TESTNET_FAPI_URL", "https://demo-fapi.binance.com").strip()
ALLOW_TESTNET_TRADING = os.getenv("ALLOW_TESTNET_TRADING", "").strip().lower() in ("1", "true", "yes", "on")

ENGINE_HOST = os.getenv("ENGINE_HOST", "127.0.0.1")
ENGINE_PORT = int(os.getenv("ENGINE_PORT", "8000"))
ENGINE_API_SECRET = os.getenv("ENGINE_API_SECRET", "")
ALLOW_LIVE_TRADING = os.getenv("ALLOW_LIVE_TRADING", "").strip().lower() in ("1", "true", "yes", "on")
DRY_RUN = os.getenv("DRY_RUN", "true").strip().lower() not in ("0", "false", "no", "off")
DRY_RUN_BALANCE = float(os.getenv("DRY_RUN_BALANCE", "1000"))

if EXECUTION_ENV_RAW in ("SIMULATION", "TESTNET", "PRODUCTION"):
    EXECUTION_ENV = EXECUTION_ENV_RAW
else:
    EXECUTION_ENV = "SIMULATION" if DRY_RUN else "PRODUCTION"

if EXECUTION_ENV == "SIMULATION":
    DRY_RUN = True

BINANCE_TESTNET_CONFIGURED = bool(BINANCE_TESTNET_API_KEY and BINANCE_TESTNET_SECRET_KEY)
BINANCE_CONFIGURED = BINANCE_TESTNET_CONFIGURED if EXECUTION_ENV == "TESTNET" else bool(BINANCE_API_KEY and BINANCE_SECRET_KEY)
ACTIVE_API_KEY = BINANCE_TESTNET_API_KEY if EXECUTION_ENV == "TESTNET" else BINANCE_API_KEY
ACTIVE_SECRET_KEY = BINANCE_TESTNET_SECRET_KEY if EXECUTION_ENV == "TESTNET" else BINANCE_SECRET_KEY

# Persistencia SQLite aislada por entorno (Testnet nunca comparte BD con Producción)
ENGINE_DB_FILE = os.getenv("ENGINE_DB_PATH") or str(
    BASE_DIR / ("hedge_state_testnet.db" if EXECUTION_ENV == "TESTNET" else "hedge_state.db")
)

# Neon PostgreSQL para auto-sincronización con el Journal (deshabilitado en Testnet salvo enlace explícito)
DATABASE_URL = os.getenv("DATABASE_URL", "")
JOURNAL_ACCOUNT_ID = os.getenv("JOURNAL_ACCOUNT_ID", "")
JOURNAL_USER_ID = os.getenv("JOURNAL_USER_ID", "")

if not BINANCE_CONFIGURED:
    logger.warning(
        "Credenciales Binance (%s) no configuradas. Las llamadas firmadas fallarán hasta configurarlas.",
        EXECUTION_ENV,
    )


def _validate_testnet_fapi_url(url: str) -> str:
    clean = url.strip().rstrip("/")
    allowed_hosts = ("https://demo-fapi.binance.com", "https://testnet.binancefuture.com")
    if not any(clean.startswith(h) for h in allowed_hosts):
        raise RuntimeError(
            f"URL de Binance Testnet/Demo no autorizada ({clean}). "
            "Solo se permiten https://demo-fapi.binance.com o https://testnet.binancefuture.com."
        )
    return f"{clean}/fapi"


def execution_env_info(dry_run_active: bool | None = None) -> dict:
    is_dry = DRY_RUN if dry_run_active is None else dry_run_active
    env = "SIMULATION" if is_dry else ("TESTNET" if EXECUTION_ENV == "TESTNET" else "PRODUCTION")
    fapi_url = _validate_testnet_fapi_url(BINANCE_TESTNET_FAPI_URL) if EXECUTION_ENV == "TESTNET" else "https://fapi.binance.com/fapi"
    return {
        "env": env,
        "configured_env": EXECUTION_ENV,
        "testnet": EXECUTION_ENV == "TESTNET",
        "fapi_url": fapi_url,
        "trading_enabled": bool(ALLOW_TESTNET_TRADING and BINANCE_TESTNET_CONFIGURED) if EXECUTION_ENV == "TESTNET" else bool(ALLOW_LIVE_TRADING and BINANCE_CONFIGURED),
        "db_isolated": EXECUTION_ENV == "TESTNET" or is_dry,
    }


# Cliente Central de Binance Futures (ping=False para arranque resiliente sin red)
binance_client = Client(
    ACTIVE_API_KEY,
    ACTIVE_SECRET_KEY,
    tld="com",
    testnet=(EXECUTION_ENV == "TESTNET"),
    requests_params={"timeout": 10},
    ping=False,
)
if EXECUTION_ENV == "TESTNET":
    binance_client.FUTURES_URL = _validate_testnet_fapi_url(BINANCE_TESTNET_FAPI_URL)
