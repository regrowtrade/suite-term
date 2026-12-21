import os
import sqlite3
import tempfile
import unittest
from decimal import Decimal
from pathlib import Path
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient

import alerts
import api_server
import database
import journal_sync
from strategy import calculate_entry_by_trigger, calculate_entry_by_size


FILTERS = {
    "tickSize": Decimal("0.01"),
    "stepSize": Decimal("0.001"),
    "minQty": Decimal("0.001"),
    "minNotional": Decimal("5.0"),
}


class EntrySizingAndSyncTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(dir=os.environ.get("TEMP"))
        db_path = str(Path(self.tmp.name) / "state.db")

        class ClosingConnection(sqlite3.Connection):
            def __exit__(self, *args):
                try:
                    return super().__exit__(*args)
                finally:
                    self.close()

        def connection():
            conn = sqlite3.connect(db_path, factory=ClosingConnection)
            conn.row_factory = sqlite3.Row
            return conn

        self.db_patch = patch.object(database, "get_connection", side_effect=connection)
        self.db_patch.start()
        database.init_db()

    def tearDown(self):
        self.db_patch.stop()
        self.tmp.cleanup()

    def test_entry_by_trigger_long_with_two_rebuys(self):
        plan = calculate_entry_by_trigger(
            direction="LONG",
            entry_price=100.0,
            trigger_price=90.0,
            risk_usd=50.0,
            dist_pct=3.0,
            num_recompras=2,
            filters=FILTERS,
            leverage=10,
        )
        self.assertTrue(plan["valid"])
        self.assertEqual(len(plan["levels"]), 3)
        self.assertAlmostEqual(plan["risk_usd_effective"], 50.0, delta=0.5)
        self.assertIsNotNone(plan["clean_tp"])
        self.assertGreater(plan["clean_tp"]["price"], 100.0)

    def test_entry_by_size_short_computes_valid_trigger(self):
        plan = calculate_entry_by_size(
            direction="SHORT",
            entry_price=200.0,
            margin_usdt=20.0,
            leverage=10,
            risk_usd=60.0,
            dist_pct=2.0,
            num_recompras=2,
            filters=FILTERS,
        )
        self.assertTrue(plan["valid"])
        self.assertGreater(plan["trigger_price"], plan["levels"][-1]["price"])
        self.assertAlmostEqual(plan["risk_usd_effective"], 60.0, delta=0.5)

    def test_api_auth_and_health(self):
        client = TestClient(api_server.app)
        health = client.get("/health")
        self.assertEqual(health.status_code, 200)
        unauth = client.get("/api/state")
        self.assertEqual(unauth.status_code, 401)

    async def test_journal_sync_lifecycle_enqueues_events(self):
        with patch.object(journal_sync, "DRY_RUN", False), \
             patch.object(
                 journal_sync,
                 "async_get_income_history",
                 AsyncMock(return_value={"realized_pnl": 25.0, "commission": -1.2, "funding_fee": -0.3, "net_pnl": 23.5}),
             ):
            await journal_sync.handle_engine_event({
                "category": "PROTECTION",
                "symbol": "SOLUSDT",
                "payload": {
                    "event": "PROTECTION_PLACED",
                    "direction": "LONG",
                    "entry_price": 150.0,
                    "entry_qty": 2.0,
                    "risk_pct": 5.0,
                    "risk_usd": 50.0,
                    "trigger_price": 140.0,
                },
            })
            await journal_sync.handle_engine_event({
                "category": "PROTECTION",
                "symbol": "SOLUSDT",
                "payload": {"event": "HEDGE_TRIGGERED", "frozen_loss": 48.0},
            })
            await journal_sync.handle_engine_event({
                "category": "HEDGE",
                "symbol": "SOLUSDT",
                "payload": {"event": "HEDGE_COMPLETED", "tp_price": 158.0},
            })

        pending = database.get_pending_sync_events(10)
        self.assertEqual([p["event_type"] for p in pending], [
            "PROTECTION_PLACED",
            "HEDGE_TRIGGERED",
            "CYCLE_CLOSED",
        ])
        self.assertAlmostEqual(pending[-1]["payload"]["net_pnl"], 23.5)
        self.assertTrue(pending[-1]["payload"]["was_hedged"])

    def test_radar_alert_evaluation_and_persistence(self):
        klines = [[0, 0, 0, 0, "100.0"]] * 27 + [[0, 0, 0, 0, "101.0"], [0, 0, 0, 0, "104.0"], [0, 0, 0, 0, "106.5"]]
        cfg = {
            "variacion_30m": 5.0,
            "variacion_30m_lowvol": 7.0,
            "variacion_fast_2m": 2.0,
            "min_quote_vol": 100_000_000.0,
        }
        alerts._last_alert_ts.clear()
        alert = alerts.evaluar_alerta("TESTUSDT", klines, {"quoteVolume": "250000000"}, cfg)
        self.assertIsNotNone(alert)
        database.save_market_alert(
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
        saved = database.get_recent_market_alerts(10)
        self.assertEqual(len(saved), 1)
        self.assertEqual(saved[0]["symbol"], "TESTUSDT")
        self.assertEqual(saved[0]["alert_type"], "PUMP_FAST")


if __name__ == "__main__":
    unittest.main()
