import tempfile
import os
import sqlite3
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

import database
import protection
import auto_tp


class CleanTpTests(unittest.IsolatedAsyncioTestCase):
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
        database.save_protection(
            "BTCUSDT", "LONG", 5, 10, 3, 1, 100, 1, 2, 98.5, 98,
            [], [10], protection_order_id=20, clean_tp_enabled=True,
        )

    def tearDown(self):
        self.db_patch.stop()
        self.tmp.cleanup()

    async def test_long_and_short_target_from_coverage(self):
        for direction, trigger, expected in (("LONG", 98, 103), ("SHORT", 102, 97)):
            with self.subTest(direction=direction):
                p = {"symbol": "BTCUSDT", "direction": direction, "trigger_price": trigger}
                position = {"precio_entrada": 100, "cantidad": 1}
                with patch.object(protection, "_sync_tp", AsyncMock()) as sync:
                    await protection._sync_clean_tp(p, position)
                tp = database.get_tp_monitor("BTCUSDT")
                self.assertEqual(tp["mode"], "clean")
                self.assertAlmostEqual(tp["take_profit"], 3)
                actual = 100 * (1 + tp["take_profit"] / 100 * (1 if direction == "LONG" else -1))
                self.assertAlmostEqual(actual, expected)
                sync.assert_awaited_once()
                database.mark_tp_status("BTCUSDT", "CLOSED")

    async def test_rebuy_partial_disables_and_cancels_only_clean_tp(self):
        database.save_tp_monitor("BTCUSDT", 3, "LONG", mode="clean")
        database.update_tp_monitor("BTCUSDT", 50, 100)
        position = {"precio_entrada": 99, "cantidad": 1.1}
        p = database.get_protection("BTCUSDT")
        with patch.object(protection, "async_get_positions", AsyncMock(return_value=(position, None))), \
             patch.object(protection, "async_get_order", AsyncMock(return_value={
                 "executedQty": "0.1", "status": "PARTIALLY_FILLED",
             })), \
             patch.object(protection, "read_tp_fill", AsyncMock(return_value={
                 "orderId": 50, "status": "NEW",
             })), \
             patch.object(protection, "_cancel_tp_order", AsyncMock()) as cancel:
            events, stopped = await protection._sync_protection(p, {})
        self.assertFalse(stopped)
        self.assertTrue(any("TP automático" in e["title"] for e in events))
        cancel.assert_awaited_once_with("BTCUSDT", 50)
        self.assertEqual(database.get_tp_monitor("BTCUSDT")["status"], "REBUY")
        self.assertFalse(database.get_protection("BTCUSDT")["clean_tp_enabled"])

    async def test_manual_tp_is_never_canceled_after_rebuy(self):
        database.save_tp_monitor("BTCUSDT", 2, "LONG")
        position = {"precio_entrada": 99, "cantidad": 1.1}
        with patch.object(protection, "async_get_positions", AsyncMock(return_value=(position, None))), \
             patch.object(protection, "async_get_order", AsyncMock(return_value={
                 "executedQty": "0.1", "status": "PARTIALLY_FILLED",
             })), patch.object(protection, "_cancel_tp_order", AsyncMock()) as cancel:
            await protection._sync_protection(database.get_protection("BTCUSDT"), {})
        cancel.assert_not_awaited()
        self.assertEqual(database.get_tp_monitor("BTCUSDT")["status"], "ACTIVE")

    async def test_creates_only_one_limit_order_across_monitor_cycles(self):
        p = database.get_protection("BTCUSDT")
        position = {"precio_entrada": 100, "cantidad": 1}
        order = {"orderId": 50, "status": "NEW", "origQty": "1", "executedQty": "0", "price": "103"}
        with patch.object(auto_tp, "async_get_positions", AsyncMock(return_value=(position, None))), \
             patch.object(auto_tp, "async_create_limit_order", AsyncMock(return_value=order)) as create, \
             patch.object(auto_tp, "async_find_order", AsyncMock(return_value=order)):
            await protection._sync_clean_tp(p, position)
            await protection._sync_clean_tp(p, position)
        create.assert_awaited_once()


if __name__ == "__main__":
    unittest.main()
