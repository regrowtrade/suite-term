"""Offline recovery tests: no dotenv, exchange connection or operational database."""
import json
import os
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
with patch("dotenv.load_dotenv", return_value=False), patch.dict(
    os.environ, {"BINANCE_API_KEY": "", "BINANCE_SECRET_KEY": "", "DATABASE_URL": ""}
):
    import api_server as api
    import database as db


class ProtectingRecoveryTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        base = Path(os.environ["LOCALAPPDATA"]) / "Temp" / "opencode"
        self.tmp = tempfile.TemporaryDirectory(dir=base)
        path = str(Path(self.tmp.name) / "test.db")

        class Connection(sqlite3.Connection):
            def __exit__(self, *args):
                try:
                    return super().__exit__(*args)
                finally:
                    self.close()

        def connect():
            conn = sqlite3.connect(path, factory=Connection)
            conn.row_factory = sqlite3.Row
            return conn

        self.db_patch = patch.object(db, "get_connection", side_effect=connect)
        self.db_patch.start()
        db.init_db()
        self.req = api.EntryPreviewRequest(symbol="BTCUSDT", direction="LONG",
                                           order_type="MARKET", risk_pct=5,
                                           num_recompras=1)
        self.plan = {
            "valid": True, "symbol": "BTCUSDT", "direction": "LONG",
            "order_type": "MARKET", "auto_protect": True, "num_recompras": 1,
            "trailing": False, "unload": False, "working_type": "MARK_PRICE",
            "entry_price": 100, "entry_qty": 1, "total_qty": 2, "avg_price": 99.5,
            "trigger_price": 90, "risk_pct": 5, "dist_pct": 3,
            "risk_usd_effective": 19,
            "levels": [{"price": 100, "qty": 1}, {"price": 99, "qty": 1}],
        }
        self.entry = {"symbol": "BTCUSDT", "clientOrderId": "client", "orderId": 7,
                      "positionSide": "LONG", "side": "BUY", "type": "MARKET",
                      "status": "FILLED", "origQty": "1", "executedQty": "1",
                      "avgPrice": "100"}
        self.rebuy = {"symbol": "BTCUSDT", "clientOrderId": "client-r1", "orderId": 8,
                      "positionSide": "LONG", "side": "BUY", "type": "LIMIT",
                      "status": "NEW", "origQty": "1", "executedQty": "0", "price": "99"}
        self.algo = {"algoId": 9, "symbol": "BTCUSDT", "algoStatus": "NEW",
                     "orderType": "STOP_MARKET", "side": "SELL", "positionSide": "SHORT",
                     "workingType": "MARK_PRICE", "quantity": "2", "triggerPrice": "90"}
        self.position = ({"position_side": "LONG", "exact_qty": "1", "precio_entrada": 100}, None)

    def tearDown(self):
        self.db_patch.stop()
        self.tmp.cleanup()

    def persist(self):
        db.reserve_entry("client", "BTCUSDT", self.req.model_dump_json(), self.plan)
        db.update_entry("client", "PROTECTING", {"order": self.entry})
        db.save_protection("BTCUSDT", "LONG", 5, 19, 3, 1, 100, 1, 2, 99.5,
                           90, [7], [8], 9, "MARK_PRICE")
        db.init_db()  # Reopen persisted state as after a restart.

    async def recover(self, *, entry=None, rebuy=None, algos=None, position=None):
        entry = self.entry if entry is None else entry
        rebuy = self.rebuy if rebuy is None else rebuy
        async def find(_symbol, order_id=None, *, client_id=None):
            return entry if client_id else rebuy

        with patch.object(api, "async_find_order", AsyncMock(side_effect=find)), \
             patch.object(api, "async_get_positions", AsyncMock(return_value=self.position if position is None else position)), \
             patch.object(api.exchange, "async_open_algos", AsyncMock(return_value=[self.algo] if algos is None else algos)), \
             patch.object(api.event_bus, "emit", AsyncMock()), \
             patch.object(api, "async_cancel_tracked_order", AsyncMock()) as cancel, \
             patch.object(api, "async_create_market_order", AsyncMock()) as market, \
             patch.object(api, "async_create_limit_order", AsyncMock()) as limit, \
             patch.object(api, "place_protection", AsyncMock()) as place:
            await api.recover_entry(db.get_entry_operation("client"))
            for action in (cancel, market, limit, place):
                action.assert_not_awaited()
        return db.get_entry_operation("client")

    async def test_restart_verified_market_and_unchanged_protection(self):
        self.persist()
        before = db.get_protection("BTCUSDT")
        self.assertEqual((await self.recover())["status"], "DONE")
        self.assertEqual(db.get_protection("BTCUSDT"), before)

    async def test_mismatch_or_unverified_is_review_without_cancel(self):
        cases = [
            {"entry": {**self.entry, "avgPrice": "101"}},
            {"entry": {**self.entry, "executedQty": "0.5"}},
            {"entry": {**self.entry, "clientOrderId": "other"}},
            {"entry": {key: value for key, value in self.entry.items() if key != "avgPrice"}},
            {"rebuy": {**self.rebuy, "price": "98"}},
            {"rebuy": {**self.rebuy, "origQty": "2"}},
            {"rebuy": {**self.rebuy, "status": "FILLED"}},
            {"algos": []},
            {"algos": [{**self.algo, "triggerPrice": "91"}]},
            {"position": (None, None)},
            {"position": ({**self.position[0], "precio_entrada": 101}, None)},
        ]
        for case in cases:
            with self.subTest(case=case):
                with db.get_connection() as conn:
                    conn.execute("DELETE FROM entry_operations")
                self.persist()
                before = db.get_protection("BTCUSDT")
                self.assertEqual((await self.recover(**case))["status"], "REVIEW")
                self.assertEqual(db.get_protection("BTCUSDT"), before)

    async def test_pending_limit_is_preserved_and_tracked(self):
        self.req.order_type = self.plan["order_type"] = "LIMIT"
        self.entry.update(type="LIMIT", status="NEW", executedQty="0", avgPrice="0", price="100")
        self.position = (None, None)
        self.persist()
        self.assertEqual((await self.recover())["status"], "DONE")
        self.assertEqual(len(db.tracked_entries()), 1)

    async def test_saved_protection_mismatch_is_review(self):
        for column, value in (("trigger_price", 91), ("entry_price", 99),
                              ("total_qty", 1), ("num_recompras", 0),
                              ("working_type", "CONTRACT_PRICE"), ("rearm_pending", 1)):
            with self.subTest(column=column):
                with db.get_connection() as conn:
                    conn.execute("DELETE FROM entry_operations")
                self.persist()
                with db.get_connection() as conn:
                    conn.execute(f"UPDATE protections SET {column}=? WHERE symbol=?", (value, "BTCUSDT"))
                before = db.get_protection("BTCUSDT")
                self.assertEqual((await self.recover())["status"], "REVIEW")
                self.assertEqual(db.get_protection("BTCUSDT"), before)

    async def test_partial_limit_can_remain_tracked_when_verified(self):
        self.req.order_type = self.plan["order_type"] = "LIMIT"
        self.entry.update(type="LIMIT", status="PARTIALLY_FILLED",
                          executedQty="0.5", avgPrice="100", price="100")
        self.position = ({"position_side": "LONG", "exact_qty": "0.5", "precio_entrada": 100}, None)
        self.persist()
        self.assertEqual((await self.recover())["status"], "DONE")
        self.assertEqual(len(db.tracked_entries()), 1)

    async def test_corrupt_persisted_plan_and_offline_reads_fail_closed(self):
        self.persist()
        with db.get_connection() as conn:
            conn.execute("UPDATE entry_operations SET plan=? WHERE client_id=?", ("{", "client"))
        self.assertEqual((await self.recover())["status"], "REVIEW")
        with db.get_connection() as conn:
            conn.execute("UPDATE entry_operations SET status='PROTECTING', plan=? WHERE client_id=?",
                         (json.dumps(self.plan), "client"))
        with patch.object(api, "async_find_order", AsyncMock(side_effect=OSError("offline"))), \
             patch.object(api.event_bus, "emit", AsyncMock()):
            await api.recover_entry(db.get_entry_operation("client"))
        self.assertEqual(db.get_entry_operation("client")["status"], "REVIEW")

    async def test_duplicate_algo_in_recovery_requires_review(self):
        self.persist()
        extra = {**self.algo, "algoId": 10}
        before = db.get_protection("BTCUSDT")
        self.assertEqual((await self.recover(algos=[self.algo, extra]))["status"], "REVIEW")
        self.assertEqual(db.get_protection("BTCUSDT"), before)


class MarketToleranceIntegrationTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        base = Path(os.environ["LOCALAPPDATA"]) / "Temp" / "opencode"
        self.tmp = tempfile.TemporaryDirectory(dir=base)
        path = str(Path(self.tmp.name) / "market_int.db")

        class Connection(sqlite3.Connection):
            def __exit__(self, *args):
                try:
                    return super().__exit__(*args)
                finally:
                    self.close()

        def connect():
            conn = sqlite3.connect(path, factory=Connection)
            conn.row_factory = sqlite3.Row
            return conn

        self.enterContext(patch.object(db, "get_connection", side_effect=connect))
        db.init_db()
        db.set_dry_run_mode(False)
        self.enterContext(patch.object(api.risk, "gate", api.asyncio.Lock()))
        self.enterContext(patch.object(api, "entry_lock", api.asyncio.Lock()))
        api.risk.invalidate()
        from decimal import Decimal
        self.filters = {
            "tickSize": Decimal("0.1"), "minPrice": Decimal("1"), "maxPrice": Decimal("10000"),
            "stepSize": Decimal("0.1"), "minQty": Decimal("0.1"), "maxQty": Decimal("1000"),
            "market": {"stepSize": Decimal("0.1"), "minQty": Decimal("0.1"), "maxQty": Decimal("1000")},
            "minNotional": Decimal("5"),
        }

    def tearDown(self):
        self.tmp.cleanup()

    async def test_tolerance_rejected_for_limit_or_unprotected(self):
        with patch.object(api.binance_cache, "get_filters", return_value=self.filters):
            with self.assertRaises(api.HTTPException) as exc:
                await api._compute_entry_plan(api.EntryPreviewRequest(
                    symbol="BTCUSDT", direction="LONG", order_type="LIMIT", entry_price=100,
                    sizing_mode="by_trigger", risk_pct=1, trigger_price=90, leverage=10,
                    num_recompras=0, auto_protect=True, market_tolerance_bps=25,
                ), balance=1000)
            self.assertEqual(exc.exception.status_code, 400)
            with self.assertRaises(api.HTTPException) as exc2:
                await api._compute_entry_plan(api.EntryPreviewRequest(
                    symbol="BTCUSDT", direction="LONG", order_type="MARKET",
                    sizing_mode="by_trigger", risk_pct=1, trigger_price=90, leverage=10,
                    num_recompras=0, auto_protect=False, market_tolerance_bps=25,
                ), balance=1000)
            self.assertEqual(exc2.exception.status_code, 400)

    def test_short_favorable_quote_uses_higher_price_for_margin_and_exposure_check(self):
        import time as _time
        req = api.EntryPreviewRequest(
            symbol="BTCUSDT", direction="SHORT", order_type="MARKET",
            sizing_mode="by_trigger", risk_pct=1, trigger_price=110, leverage=10,
            num_recompras=1, auto_protect=True, market_tolerance_bps=50,
        )
        approved = {
            "valid": True, "symbol": "BTCUSDT", "direction": "SHORT", "order_type": "MARKET",
            "auto_protect": True, "num_recompras": 1, "leverage": 10, "balance": 1000,
            "entry_price": 100.0, "entry_qty": 1.0, "total_qty": 2.0, "avg_price": 101.5,
            "trigger_price": 110.0, "risk_usd_effective": 17.0,
            "levels": [{"price": 100.0, "qty": 1.0}, {"price": 103.0, "qty": 1.0}],
        }
        now_ms = int(_time.time() * 1000)
        # Cotización favorable para SHORT (más alta, 100.4 -> 40 bps <= 50 bps):
        # sube el nocional y margen, debe reflejarse en el plan de autorización.
        auth_plan = api._assess_live_market_quote(
            req, approved, {"symbol": "BTCUSDT", "price": 100.4, "priceExact": "100.4", "time": now_ms}, self.filters,
        )
        self.assertGreater(auth_plan["entry_price"], approved["entry_price"])
        self.assertEqual(auth_plan["levels"][0]["price"], 100.4)
        # Cotización desfavorable para SHORT (más baja, 99.9) debe rechazarse.
        with self.assertRaisesRegex(ValueError, "desfavorable"):
            api._assess_live_market_quote(
                req, approved, {"symbol": "BTCUSDT", "price": 99.9, "priceExact": "99.9", "time": now_ms}, self.filters,
            )

    def test_long_favorable_quote_accepted_and_adverse_rejected(self):
        import time as _time
        req = api.EntryPreviewRequest(
            symbol="BTCUSDT", direction="LONG", order_type="MARKET",
            sizing_mode="by_trigger", risk_pct=1, trigger_price=90, leverage=10,
            num_recompras=0, auto_protect=True, market_tolerance_bps=50,
        )
        approved = {
            "valid": True, "symbol": "BTCUSDT", "direction": "LONG", "order_type": "MARKET",
            "auto_protect": True, "num_recompras": 0, "leverage": 10, "balance": 1000,
            "entry_price": 100.0, "entry_qty": 1.0, "total_qty": 1.0, "avg_price": 100.0,
            "trigger_price": 90.0, "risk_usd_effective": 10.0,
            "levels": [{"price": 100.0, "qty": 1.0}],
        }
        now_ms = int(_time.time() * 1000)
        auth_plan = api._assess_live_market_quote(
            req, approved, {"symbol": "BTCUSDT", "price": 99.6, "priceExact": "99.6", "time": now_ms}, self.filters,
        )
        # Para LONG conserva el precio aprobado como tope conservador de margen/exposición.
        self.assertEqual(auth_plan["entry_price"], 100.0)
        with self.assertRaisesRegex(ValueError, "desfavorable"):
            api._assess_live_market_quote(
                req, approved, {"symbol": "BTCUSDT", "price": 100.1, "priceExact": "100.1", "time": now_ms}, self.filters,
            )
