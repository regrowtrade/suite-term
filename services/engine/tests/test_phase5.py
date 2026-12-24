import asyncio
import time
from decimal import Decimal
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from fastapi import HTTPException

import api_server as api
import binance_service as exchange
import database as db
import display_reads
import journal
import risk_manager as risk
import sessions
import simulator as sim
from test_phase4 import SimulationFixture, SYMBOL


class Phase5Tests(SimulationFixture):
    async def test_twenty_readers_share_one_market_request_without_extending_age(self):
        pool = display_reads.DisplayReads(1.5, 1)
        now = 1_800_000_000
        tickers = [{"symbol": s, "price": "100", "time": now * 1000 - 9900} for s in (SYMBOL, "SOLUSDT")]
        with (patch.object(display_reads, "quotes", pool),
              patch.object(time, "time", return_value=now) as clock,
              patch.object(exchange.binance_client, "futures_symbol_ticker", return_value=tickers) as fetch):
            groups = [[SYMBOL], ["SOLUSDT", SYMBOL]] * 10
            results = await asyncio.gather(*(exchange.async_get_quotes(g) for g in groups))
            self.assertEqual([[q["symbol"] for q in row["quotes"]] for row in results], groups)
            self.assertEqual(pool.joined, 19)
            clock.return_value = now + .2
            stale = await exchange.async_get_quotes([SYMBOL])
            self.assertEqual(stale, {"as_of": now * 1000, "quotes": [], "missing": [SYMBOL]})
            fetch.assert_called_once_with()

    async def test_orders_share_only_display_context_and_invalidate_on_write(self):
        db.set_dry_run_mode(False)
        pool = display_reads.DisplayReads(2.5, 16)
        with (patch.object(display_reads, "orders", pool), patch.object(api.order_center, "BINANCE_CONFIGURED", True),
              patch.object(exchange, "async_get_all_open_orders", AsyncMock(return_value=[])) as opened,
              patch.object(exchange, "async_open_algos", AsyncMock(return_value=[])) as conditional,
              patch.object(exchange, "async_get_all_orders", AsyncMock(return_value=[])) as history,
              patch.object(exchange, "async_get_all_algo_orders", AsyncMock(return_value=[])) as algos):
            batch = await asyncio.gather(*(api.get_symbol_orders(SYMBOL) for _ in range(20)))
            self.assertEqual(pool.joined, 19)
            for call in (opened, conditional, history, algos):
                self.assertEqual(call.await_count, 1)
            self.assertEqual(await api.get_symbol_orders(SYMBOL), batch[0])
            self.assertEqual(pool.hits, 1)
            async for _ in api.guarded_write(risk.context()):
                pass
            await api.get_symbol_orders(SYMBOL)
            risk.invalidate()
            renewed = await api.get_symbol_orders(SYMBOL)
            self.assertNotEqual(renewed["context"], batch[0]["context"])
            self.assertEqual(opened.await_count, 3)
            db.set_dry_run_mode(True)
            self.assertTrue((await api.get_symbol_orders(SYMBOL))["dry_run"])
            self.assertEqual(opened.await_count, 3)

    async def test_read_in_flight_discarded_after_change_and_failure_not_cached(self):
        pool = display_reads.DisplayReads(2, 2)
        start, release = asyncio.Event(), asyncio.Event()

        async def slow():
            start.set()
            await release.wait()
            return "old"

        task = asyncio.create_task(pool.read("book", slow))
        await start.wait()
        pool.invalidate()
        release.set()
        with self.assertRaisesRegex(RuntimeError, "invalidada"):
            await task
        with self.assertRaises(TimeoutError):
            await pool.read("book", AsyncMock(side_effect=TimeoutError))
        self.assertEqual(await pool.read("book", AsyncMock(return_value="new")), "new")
        self.assertEqual(pool.failures, 1)

    async def test_disconnect_of_one_reader_does_not_cancel_others(self):
        pool = display_reads.DisplayReads(2, 1)
        release = asyncio.Event()
        first = asyncio.create_task(pool.read(1, release.wait))
        second = asyncio.create_task(pool.read(1, release.wait))
        await asyncio.sleep(0)
        first.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await first
        release.set()
        self.assertTrue(await second)
        self.assertEqual(pool.loads, 1)

    async def test_exact_loss_boundary_no_new_risk_but_reduction_permitted(self):
        await self.open()
        snap = await api.build_live_snapshot()
        await self.limits(daily_loss=snap["session"]["loss"])
        self.assertTrue((await api.build_live_snapshot())["session"]["blocked"])
        with self.assertRaises(HTTPException) as rejected:
            await self.open("OTHERUSDT")
        self.assertIn("Pérdida máxima", rejected.exception.detail)
        await sim.process_quotes([{"symbol": SYMBOL, "price": 101, "time": sim._now_ms()}])
        plan = await sim.preview_close({"scope": "LEG", "symbol": SYMBOL, "leg": "LONG", "percent": 50})
        result = await sim.execute_close(plan["rows"])
        self.assertEqual(result["rows"][0]["realized_pnl"], plan["total_estimated_pnl"])
        self.assertEqual(Decimal(plan["total_estimated_pnl"]), Decimal("0.44975"))

    async def test_reserved_risk_and_margin_include_pending_rebuys_and_coverage(self):
        _, plan = await self.open(num_recompras=2)
        snap = await api.build_live_snapshot()
        self.assertEqual(Decimal(snap["safety"]["exposure"]["open"]), Decimal(plan["summary"]["risk"]))
        self.assertEqual(Decimal(str(snap["account"]["initialMargin"])), Decimal(plan["summary"]["margin"]))
        await self.limits(aggregate="15")
        with self.assertRaises(HTTPException) as blocked:
            await self.open("OTHERUSDT")
        self.assertIn("riesgo agregado", blocked.exception.detail)

    async def test_grid_reserve_blocks_only_additional_exposure(self):
        db.set_dry_run_mode(False)
        await self.limits(balance_reserve="10")
        summary = {"availableExact": "37.70", "walletBalance": 100}
        with (patch.object(exchange, "async_get_account_summary", AsyncMock(return_value=summary)),
              patch.object(exchange.binance_client, "futures_symbol_config", return_value=[{"symbol": SYMBOL, "leverage": 10}])):
            await risk.check_grid(SYMBOL, [(100, 1), (97, 1)], 90)
            summary["availableExact"] = "37.69999999"
            with self.assertRaisesRegex(ValueError, "reserva mínima"):
                await risk.check_grid(SYMBOL, [(100, 1), (97, 1)], 90)

    async def test_stale_future_and_replayed_ticks_never_move_wallet(self):
        await self.open(num_recompras=1)
        now = sim._now_ms()
        await sim.process_quotes([{"symbol": SYMBOL, "price": 101, "time": now}])
        old = db.get_setting(sim.STATE_KEY)
        with patch.object(sim, "_now_ms", return_value=now + 500):
            ticks = [{"symbol": SYMBOL, "price": 80, "time": t}
                     for t in (None, now - 12000, now - 1, now, now + 3000)]
            self.assertFalse(await sim.process_quotes(ticks))
            self.assertEqual(db.get_setting(sim.STATE_KEY), old)
        with patch.object(sim, "_now_ms", return_value=now + 10000):
            snap = await api.build_live_snapshot()
            self.assertFalse(snap["fresh"])
            self.assertIsNone(snap["safety"]["exposure"])
            self.assertEqual(snap["simulation"]["stale_symbols"], [SYMBOL])
            with self.assertRaisesRegex(ValueError, "cotización pública"):
                await sim.preview_close({"scope": "ACCOUNT"})
            with self.assertRaises(HTTPException):
                await self.open("OTHERUSDT")

    async def test_multi_close_with_changed_price_rolls_back_first_leg_and_journal(self):
        await self.open()
        await self.open("OTHERUSDT")
        now = sim._now_ms()
        await sim.process_quotes([{"symbol": s, "price": 101, "time": now} for s in sim.active_symbols()])
        plan = await sim.preview_close({"scope": "ACCOUNT"})
        await sim.process_quotes([{"symbol": "OTHERUSDT", "price": 99, "time": now + 1}])
        before = db.get_setting(sim.STATE_KEY), journal.recent(risk.account())
        with self.assertRaisesRegex(ValueError, "precio simulado cambió"):
            await sim.execute_close(plan["rows"], scope="ACCOUNT")
        self.assertEqual(before, (db.get_setting(sim.STATE_KEY), journal.recent(risk.account())))

    async def test_failed_journal_reverts_entry_commission_and_counter(self):
        await api.build_live_snapshot()
        with patch.object(journal, "record", side_effect=RuntimeError("sin espacio")):
            with self.assertRaisesRegex(RuntimeError, "sin espacio"):
                await self.open()
        snap = await api.build_live_snapshot()
        self.assertEqual(snap["session"]["entries"], 0)
        self.assertFalse(snap["positions"])
        self.assertEqual(snap["simulation"]["balance"], "1000")

    async def test_uuid_replay_after_restart_reset_and_new_proposal(self):
        identifier = uuid4()
        with patch("test_phase4.uuid4", return_value=identifier):
            await self.open()
            await sim.reset(sim.RESET_PHRASE)
            db.init_db()
            risk.invalidate()
            with self.assertRaises(HTTPException) as blocked:
                await self.open()
            self.assertIn("repetida", blocked.exception.detail)
            self.assertEqual((await api.build_live_snapshot())["session"]["entries"], 0)

    async def test_midnight_invalidates_plan_and_unconfirmed_session_blocks(self):
        ticket = risk.ticket("entry", {}, {})
        with patch.object(sessions, "utc_day", return_value="2099-01-01"):
            with self.assertRaises(HTTPException):
                risk.consume(ticket["plan_id"], "entry", {})
        await self.limits(daily_trades=1)
        self.assertIsNone(risk.session_status(None)["entries"])
        self.assertTrue(risk.session_status(None)["blocked"])
        self.assertTrue(risk.session_block_reason(None))

    async def test_inconsistent_coverage_not_reported_as_protected(self):
        await self.open()
        state = sim._read_state()
        state["orders"] = [o for o in state["orders"] if o["role"] != "coverage"]
        sim._save_state(state)
        snap = await api.build_live_snapshot()
        self.assertFalse(snap["fresh"])
        self.assertIsNone(snap["active_counts"]["positions"])
        self.assertIsNone(snap["safety"]["exposure"])
        self.assertIsNotNone(snap["simulation"]["error"])

    async def test_real_entry_cannot_reuse_simulated_id_or_bypass_counter(self):
        identifier = uuid4()
        with patch("test_phase4.uuid4", return_value=identifier):
            await self.open()
        db.set_dry_run_mode(False)
        risk.invalidate()
        req = api.EntryExecuteRequest(symbol=SYMBOL, direction="LONG", risk_pct=1, request_id=identifier)
        with patch.object(api, "submit_live_entry", AsyncMock()) as submit:
            with self.assertRaises(HTTPException) as blocked:
                await api.entry_execute(req)
            self.assertIn("repetida", blocked.exception.detail)
            submit.assert_not_awaited()
