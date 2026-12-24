import asyncio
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
import binance_service
import database
import journal_sync
from fastapi import HTTPException, WebSocketDisconnect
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
        with patch.object(journal_sync, "DRY_RUN", False):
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
        self.assertTrue(pending[-1]["payload"]["was_hedged"])
        self.assertIn("start_time_ms", pending[-1]["payload"])
        self.assertIsNone(database.get_trade_cycle("SOLUSDT"))

        income = AsyncMock(return_value={"net_pnl": 23.5})
        with patch.object(journal_sync, "async_get_income_history", income), \
             patch.object(journal_sync, "_sync_apply_to_neon", side_effect=[True, True, False, True]) as apply:
            await journal_sync.sync_pending_batch()
            self.assertAlmostEqual(database.get_pending_sync_events()[0]["payload"]["net_pnl"], 23.5)
            await journal_sync.sync_pending_batch()
            self.assertEqual(apply.call_args.args[0], pending[-1]["event_id"])
        income.assert_awaited_once()
        self.assertEqual(database.get_pending_sync_events(), [])

    async def test_sync_keeps_event_after_twenty_failures(self):
        database.enqueue_sync_event("MARKET_ALERT", {})
        original = database.get_pending_sync_events()[0]
        for _ in range(20):
            database.increment_sync_attempt(original["id"])
        with patch.object(journal_sync, "_sync_apply_to_neon", side_effect=OSError("Neon offline")):
            self.assertEqual(await journal_sync.sync_pending_batch(), 300)
        pending = database.get_pending_sync_events()
        self.assertEqual(pending[0]["event_id"], original["event_id"])
        self.assertEqual(pending[0]["attempts"], 21)

    def test_ws_ticket_requires_bearer_and_is_single_use(self):
        secret = "engine-test-secret-do-not-deploy-1234"
        client = TestClient(api_server.app)
        with patch.object(api_server, "ENGINE_API_SECRET", secret), \
             patch.object(api_server, "build_live_snapshot", AsyncMock(return_value={"dry_run": True})):
            self.assertEqual(client.post("/internal/ws-ticket").status_code, 401)
            ticket = client.post("/internal/ws-ticket", headers={"Authorization": f"Bearer {secret}"}).json()["ticket"]
            protocols = ["regrow-stream", ticket]
            with client.websocket_connect("/ws/stream", subprotocols=protocols) as ws:
                self.assertEqual(ws.receive_json()["type"], "state_snapshot")
                ws.send_text("ping")
                self.assertEqual(ws.receive_json()["type"], "pong")
            with self.assertRaises(WebSocketDisconnect):
                with client.websocket_connect("/ws/stream", subprotocols=protocols):
                    pass
            with self.assertRaises(WebSocketDisconnect):
                with client.websocket_connect("/ws/stream", subprotocols=["regrow-stream", secret]):
                    pass
            expired = client.post("/internal/ws-ticket", headers={"Authorization": f"Bearer {secret}"}).json()["ticket"]
            api_server.ws_tickets[expired] = 0
            with self.assertRaises(WebSocketDisconnect):
                with client.websocket_connect("/ws/stream", subprotocols=["regrow-stream", expired]):
                    pass

    async def test_simulation_blocks_exchange_writes_even_with_a_live_setting(self):
        database.set_dry_run_mode(False)
        with patch("config.ALLOW_LIVE_TRADING", False), \
             patch.object(binance_service.binance_client, "futures_create_order") as create:
            with self.assertRaisesRegex(RuntimeError, "simulación"):
                await binance_service.async_create_market_order("SOLUSDT", "BUY", 1, "LONG")
            create.assert_not_called()

    async def test_telemetry_shares_binance_reads_and_scopes_orders_to_active_symbol(self):
        database.set_dry_run_mode(False)
        positions = [{"symbol": "SOLUSDT", "markPrice": 100, "leverage": 10,
                      "side": "LONG", "unrealizedProfit": 1}]
        with patch.object(api_server, "BINANCE_CONFIGURED", True), \
             patch.object(api_server, "snapshot_account_data", None), \
             patch.object(api_server, "snapshot_valid_until", 0), \
             patch.object(api_server, "snapshot_lock", asyncio.Lock()), \
             patch.object(api_server, "async_get_account_summary", AsyncMock(return_value={})) as account, \
              patch.object(api_server, "async_get_all_active_positions", AsyncMock(return_value=positions)), \
              patch.object(binance_service, "async_open_algos", AsyncMock(return_value=[])), \
              patch.object(api_server, "async_get_all_open_orders", AsyncMock(
                  return_value=[{"symbol": "SOLUSDT", "orderId": 123}],
             )) as orders:
            snapshots = await asyncio.gather(api_server.build_live_snapshot(), api_server.build_live_snapshot())
        account.assert_awaited_once()
        orders.assert_awaited_once_with("SOLUSDT")
        self.assertEqual([snap["positions"][0]["openOrdersCount"] for snap in snapshots], [1, 1])

    async def test_radar_does_not_refetch_fresh_minute_candles(self):
        with patch.object(alerts, "_next_klines_at", {}), \
             patch.object(alerts.binance_client, "futures_klines", return_value=[[0, 0, 0, 0, "100"]]) as candles:
            self.assertIsNotNone(await alerts.get_klines_safe("SOLUSDT"))
            self.assertIsNone(await alerts.get_klines_safe("SOLUSDT"))
        candles.assert_called_once_with(symbol="SOLUSDT", interval="1m", limit=30)

    async def test_restart_reconciles_lost_entry_ack_without_resubmission(self):
        req = api_server.EntryExecuteRequest(
            request_id="60ea44ec-0a47-4cab-8b6c-53b1ae990675",
            symbol="SOLUSDT", direction="LONG", order_type="MARKET", risk_pct=5,
        )
        plan = {"symbol": "SOLUSDT", "entry_qty": 2, "entry_price": 150, "trigger_price": 140, "valid": True}
        order = {"orderId": 7, "status": "FILLED", "executedQty": "2"}
        database.set_dry_run_mode(False)
        req.plan_id = api_server.risk.ticket("entry", req.model_dump(exclude={"plan_id", "request_id"}), plan)["plan_id"]
        with patch.object(api_server, "_compute_entry_plan", AsyncMock(return_value=plan)), \
             patch.object(api_server.risk, "authorize", AsyncMock()), \
             patch.object(api_server, "async_get_ticker_price", AsyncMock(return_value=150)), \
             patch.object(binance_service, "mark_price", AsyncMock(return_value=150)), \
             patch.object(api_server, "async_get_positions", AsyncMock(return_value=(None, None))), \
             patch.object(api_server, "async_set_leverage", AsyncMock(return_value={"symbol": "SOLUSDT", "leverage": 10})), \
             patch.object(api_server, "async_create_market_order", AsyncMock(side_effect=TimeoutError)) as send, \
             patch.object(api_server, "place_protection", AsyncMock(return_value={"protection_order_id": 8})) as protect, \
             patch.object(api_server, "async_find_order", AsyncMock(return_value=order)):
            with self.assertRaises(HTTPException):
                await api_server.entry_execute(req)
            database.init_db()
            op = database.get_entry_operation(req.request_id.hex)
            self.assertEqual(op["status"], "SUBMITTING")
            await api_server.recover_entry(op)
            result = await api_server.entry_execute(req)
            self.assertEqual(result["protection"]["protection_order_id"], 8)
            self.assertEqual(database.get_pending_entries(), [])
            send.assert_awaited_once()
            protect.assert_awaited_once()

    async def test_unconfirmed_protection_blocks_further_entries(self):
        req = api_server.EntryPreviewRequest(symbol="SOLUSDT", direction="LONG", risk_pct=5)
        plan = {"symbol": "SOLUSDT", "entry_qty": 2, "entry_price": 150}
        database.reserve_entry("test-client", "SOLUSDT", req.model_dump_json(), plan)
        accepted = {"orderId": 7, "status": "NEW", "executedQty": "0"}
        canceled = {**accepted, "status": "CANCELED"}
        with patch.object(api_server, "place_protection", AsyncMock(side_effect=TimeoutError)), \
             patch.object(api_server, "async_cancel_tracked_order", AsyncMock(return_value=canceled)) as cancel:
            with self.assertRaises(HTTPException):
                await api_server.finish_entry("test-client", req, plan, accepted)
        cancel.assert_awaited_once_with("SOLUSDT", 7)
        self.assertEqual(database.get_entry_operation("test-client")["status"], "REVIEW")
        with self.assertRaises(sqlite3.IntegrityError):
            database.reserve_entry("another-client", "SOLUSDT", req.model_dump_json(), plan)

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
