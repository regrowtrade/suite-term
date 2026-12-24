"""Ejecutar con python -B test_offline.py. Nunca carga .env ni conecta a servicios externos."""
import logging
import os
from pathlib import Path
import sys
import tempfile
import unittest
from contextlib import contextmanager
from unittest.mock import patch

import dotenv
from requests import Session


def offline(event, args):
    if event == "socket.connect" and args[1][0] not in ("127.0.0.1", "::1"):
        raise AssertionError("Red externa deshabilitada en las pruebas")


@contextmanager
def offline_environment():
    """Preparar un proceso aislado antes de importar cualquier módulo del motor."""
    sys.addaudithook(offline)
    logging.disable(logging.CRITICAL)
    with (tempfile.TemporaryDirectory() as folder,
          patch.object(dotenv, "load_dotenv", return_value=False),
          patch.object(Session, "request", side_effect=AssertionError("HTTP externo deshabilitado"))):
        os.environ.update(BINANCE_API_KEY="", BINANCE_SECRET_KEY="", DATABASE_URL="", ENGINE_API_SECRET="",
                          ALLOW_LIVE_TRADING="false", DRY_RUN="true", DRY_RUN_BALANCE="1000",
                          JOURNAL_ACCOUNT_ID="", JOURNAL_USER_ID="", ENGINE_DB_PATH=str(Path(folder) / "engine.db"))
        yield


if __name__ == "__main__":
    with offline_environment():
        suite = unittest.defaultTestLoader.discover(str(Path(__file__).parent / "tests"))
        sys.exit(not unittest.TextTestRunner().run(suite).wasSuccessful())
