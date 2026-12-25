import asyncio
import tempfile
import time
import unittest
from decimal import Decimal as D
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch
from uuid import uuid4

from fastapi import HTTPException
from fastapi.testclient import TestClient

import api_server as api
import binance_service as ex
import database as db
import position_closer as closer
import protection
import risk_manager as risk
import strategy


SYMBOL = "TESTUSDT"
LOT = dict(minQty=D("0.1"), stepSize=D("0.1"), maxQty=D("30"))
RULES = dict(**LOT, tickSize=D("0.01"), minNotional=D("5"), minPrice=D("0.01"), maxPrice=D("99999"),
             market={**LOT, "maxQty": D("10")})


class SafetyTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(db, "DB_FILE", str(Path(folder) / "isolated.db")))
        db.init_db()
        db.set_dry_run_mode(False)
        self.enterContext(patch.object(ex, "binance_client", spec_set=[]))
        self.enterContext(patch.object(ex.binance_cache, "get_filters", return_value=RULES))
        self.enterContext(patch.object(api, "entry_lock", asyncio.Lock()))
        self.enterContext(patch.object(risk, "gate", asyncio.Lock()))
        risk.invalidate()
        self.legs = {"LONG": "2.0", "SHORT": "1.0"}
        self.results, self.orders, self.algos = {}, [], []
        self.sent = AsyncMock(side_effect=self.fill)
        for name, func in {
            "async_get_positions": AsyncMock(side_effect=self.positions),
            "async_get_all_active_positions": AsyncMock(side_effect=self.all_positions),
            "async_checked_open_orders": AsyncMock(side_effect=lambda s: self.orders.copy()),
            "async_get_all_open_orders": AsyncMock(side_effect=lambda: self.orders.copy()),
            "async_open_algos": AsyncMock(side_effect=lambda *args: self.algos.copy()),
            "async_cancel_tracked_order": AsyncMock(side_effect=self.cancel),
            "cancel_checked_algo": AsyncMock(side_effect=self.cancel_algo),
            "async_find_order": AsyncMock(side_effect=lambda s, client_id: self.results.get(client_id)),
            "position_mode": AsyncMock(return_value="HEDGE"),
            "reduce_market": self.sent,
        }.items():
            self.enterContext(patch.object(ex, name, func))

    def positions(self, symbol):
        return tuple({"exact_qty": self.legs[k], "position_side": k, "precio_entrada": 100}
                     if k in self.legs else None for k in ("LONG", "SHORT"))

    def all_positions(self):
        return [{"side": k, "symbol": SYMBOL, "amount": float(v), "notional": float(v) * 100}
                for k, v in self.legs.items()]

    def fill(self, symbol, side, qty, mode, client):
        remaining = D(self.legs[side]) - D(qty)
        if remaining:
            self.legs[side] = str(remaining)
        else:
            del self.legs[side]
        self.results[client] = {"symbol": symbol, "clientOrderId": client, "positionSide": side,
                                "side": "SELL" if side == "LONG" else "BUY", "status": "FILLED",
                                "origQty": qty, "executedQty": qty}
        return self.results[client]

    def cancel(self, symbol, oid):
        self.orders.remove(next(o for o in self.orders if o["orderId"] == oid))
        return {"orderId": oid, "status": "CANCELED"}

    def cancel_algo(self, symbol, oid):
        self.assertFalse(self.legs)
        self.algos.remove(next(a for a in self.algos if a["algoId"] == oid))

    def protect(self):
        db.save_protection(SYMBOL, "LONG", 1, 40, 3, 1, 100, 2, 4, 98.5, 90,
                           [], [5], 7, "MARK_PRICE")
        self.orders.append({"symbol": SYMBOL, "orderId": 5})
        self.algos.append(dict(symbol=SYMBOL, algoId=7, triggerPrice="90", quantity="4",
                               orderType="STOP_MARKET", side="SELL", positionSide="SHORT",
                               workingType="MARK_PRICE", algoStatus="NEW"))

    async def close(self, **kwargs):
        plan = await closer.prepare(closer.Target(**kwargs))
        return await closer.execute(uuid4().hex, plan)

    async def test_close_long_only(self):
        result = await self.close(scope="LEG", symbol=SYMBOL, leg="LONG", percent=25)
        self.assertEqual(self.legs, {"LONG": "1.5", "SHORT": "1.0"})
        self.assertEqual(result["status"], "VERIFIED")

    async def test_custom_close_short_only(self):
        await self.close(scope="LEG", symbol=SYMBOL, leg="SHORT", quantity="0.2")
        self.assertEqual(self.legs, {"LONG": "2.0", "SHORT": "0.8"})
        with self.assertRaises(ValueError):
            await self.close(scope="LEG", symbol=SYMBOL, leg="SHORT", quantity="0.81")
        self.sent.assert_awaited_once()

    async def test_partial_protected_keeps_algo_until_verified_manual_resize(self):
        del self.legs["SHORT"]
        self.protect()
        action = await self.close(scope="LEG", symbol=SYMBOL, leg="LONG", percent=50)
        self.assertEqual(action["status"], "REVIEW")
        self.assertEqual(action["rows"][0]["required_qty"], "1.0")
        self.assertEqual(len(self.algos), 1)
        self.assertFalse(self.orders)
        residual = action["rows"][0]["residual"]
        self.assertEqual(residual["required_qty"], "1.0")
        self.assertEqual(residual["observed_algo"]["algo_id"], 7)
        self.assertEqual(residual["observed_algo"]["quantity"], "4")
        self.assertEqual(residual["excess_qty"], "3.0")
        self.assertEqual(residual["excess_source"], "observed")
        self.assertTrue(residual["blockers"])
        self.assertIsNotNone(residual["checked_at"])
        await closer.run(action, recovery=True)
        self.assertEqual(action["status"], "REVIEW")
        self.assertEqual(action["rows"][0]["required_qty"], "1.0")
        self.assertEqual(len(self.algos), 1)
        self.sent.assert_awaited_once()
        self.algos[0].update(algoId=8, quantity="1.0")
        with patch.object(ex, "async_get_sl_order", AsyncMock(return_value={"algoStatus": "CANCELED"})):
            await closer.run(action, recovery=True)
        self.assertEqual(action["status"], "VERIFIED")
        self.assertEqual(db.get_protection(SYMBOL)["total_qty"], 1)
        self.assertNotIn("required_qty", action["rows"][0])
        self.sent.assert_awaited_once()

    async def test_partial_with_tp_requires_terminal_order_before_resuming(self):
        del self.legs["SHORT"]
        db.save_tp_monitor(SYMBOL, 2, "LONG")
        db.update_tp_monitor(SYMBOL, 10)
        self.orders.append({"symbol": SYMBOL, "orderId": 10})
        action = await self.close(scope="LEG", symbol=SYMBOL, leg="LONG", percent=50)
        self.assertTrue(risk.held(SYMBOL))
        ex.async_cancel_tracked_order.assert_not_awaited()
        self.orders.clear()
        with patch.object(ex, "async_get_order", AsyncMock(side_effect=[
                {"status": "NEW"}, {"status": "CANCELED"}])):
            await closer.run(action, recovery=True)
            self.assertEqual(action["status"], "REVIEW")
            await closer.run(action, recovery=True)
        self.assertEqual(action["status"], "VERIFIED")
        self.assertEqual(db.get_tp_monitor(SYMBOL)["status"], "STOPPED")
        self.sent.assert_awaited_once()

    async def test_partial_with_dismantling_preserves_native_stop(self):
        db.save_hedge(SYMBOL, "LONG", "down", 1, 90, "SELL", "LONG", [10])
        db.update_hedge_orders(SYMBOL, sl_order_id=12)
        self.orders.append({"symbol": SYMBOL, "orderId": 10})
        self.algos.append({"symbol": SYMBOL, "algoId": 12})
        action = await self.close(scope="LEG", symbol=SYMBOL, leg="SHORT", percent=50)
        self.assertEqual(action["status"], "REVIEW")
        self.assertTrue(risk.held(SYMBOL))
        ex.cancel_checked_algo.assert_not_awaited()
        ex.async_cancel_tracked_order.assert_not_awaited()
        final = await self.close(scope="SYMBOL", symbol=SYMBOL)
        self.assertEqual(final["status"], "VERIFIED")
        self.assertFalse(self.algos or self.orders or self.legs)
        await closer.run(action, recovery=True)
        self.assertFalse(risk.held(SYMBOL))
        self.assertEqual(db.get_hedge(SYMBOL)["status"], "STOPPED")
        self.assertEqual(self.sent.await_count, 3)

    async def test_stop_ack_recovered_after_restart_without_resubmission(self):
        db.save_hedge(SYMBOL, "short", "down", 1, 90, "SELL", "LONG", [10])
        key = risk.hedge_key(SYMBOL, "sl")
        async def send(*args, client_id):
            return {"algoId": 12, "clientAlgoId": client_id, "symbol": SYMBOL,
                    "side": "SELL", "positionSide": "LONG", "algoStatus": "NEW"}
        with patch.object(ex, "_trade", AsyncMock(side_effect=send)) as trade:
            first = await ex.async_create_sl_market_order(SYMBOL, "SELL", "LONG", 90)
            db.init_db()
            self.assertIsNotNone(db.get_setting(key))
            self.assertIsNone(db.get_hedge(SYMBOL)["sl_order_id"])
            with patch.object(ex, "async_find_algo_order", AsyncMock(return_value=first)) as lookup:
                recovered = await ex.async_create_sl_market_order(SYMBOL, "SELL", "LONG", 90)
            lookup.assert_awaited_once_with(SYMBOL, client_id=first["clientAlgoId"])
            trade.assert_awaited_once()
            db.update_hedge_orders(SYMBOL, sl_order_id=recovered["algoId"], intent_key=key)
            self.assertIsNone(db.get_setting(key))
            self.assertEqual(db.get_hedge(SYMBOL)["sl_order_id"], 12)

    async def test_grid_ack_must_match_and_persist_atomically(self):
        db.save_hedge(SYMBOL, "short", "down", 1, 90, "SELL", "LONG", [])
        key = risk.hedge_key(SYMBOL, "limit")
        with patch.object(ex, "_trade", AsyncMock(return_value={"orderId": 10})) as trade:
            with self.assertRaises(RuntimeError):
                await ex.async_create_limit_order(SYMBOL, "BUY", 1, 95, "SHORT")
            client = trade.await_args.kwargs["client_id"]
            self.results[client] = dict(symbol=SYMBOL, side="BUY", positionSide="SHORT",
                                        clientOrderId=client, orderId=10)
            result = await ex.async_create_limit_order(SYMBOL, "BUY", 1, 95, "SHORT")
            trade.assert_awaited_once()
            with self.assertRaises(RuntimeError):
                db.update_grid_orders(SYMBOL, [10], intent_key="invalid")
            self.assertFalse(db.get_hedge(SYMBOL)["order_ids"])
            self.assertIsNotNone(db.get_setting(key))
            db.update_grid_orders(SYMBOL, [result["orderId"]], intent_key=key)
            self.assertEqual(db.get_hedge(SYMBOL)["order_ids"], [10])
            self.assertIsNone(db.get_setting(key))

    async def test_replaced_tp_invalidates_preview_before_submission(self):
        db.save_tp_monitor(SYMBOL, 1, "LONG")
        plan = await closer.prepare(closer.Target(scope="SYMBOL", symbol=SYMBOL))
        db.save_tp_monitor(SYMBOL, 2, "LONG")
        result = await closer.execute(uuid4().hex, plan)
        self.assertEqual(result["status"], "SKIPPED")
        self.sent.assert_not_awaited()

    async def test_global_does_not_report_flat_with_ambiguous_entry(self):
        db.reserve_entry("pending", "OTHERUSDT", "{}", {})
        result = await self.close(scope="ACCOUNT")
        self.assertEqual(result["status"], "REVIEW")
        self.assertEqual(result["pending_symbols"], ["OTHERUSDT"])
        db.update_entry("pending", "REJECTED", {})
        await closer.run(result, recovery=True)
        self.assertEqual(result["status"], "VERIFIED")
        self.assertEqual(self.sent.await_count, 2)

    async def test_global_removes_own_grid_without_position(self):
        self.protect()
        self.legs.clear()
        result = await self.close(scope="ACCOUNT")
        self.assertEqual(result["status"], "VERIFIED")
        self.assertFalse(self.orders or self.algos)
        self.sent.assert_not_awaited()

    async def test_account_change_does_not_inherit_limits_actions_or_tickets(self):
        api.verify_account_binding()
        await api.safety_limits(risk.Limits(positions=1))
        await self.close(scope="SYMBOL", symbol=SYMBOL)
        ticket = risk.ticket("entry", {}, {})
        with patch.object(risk, "LIVE_ACCOUNT", "other"):
            self.assertIsNone(risk.limits().positions)
            self.assertFalse(db.safety_actions(risk.account()))
            with self.assertRaises(HTTPException):
                risk.consume(ticket["plan_id"], "entry", {})
            with self.assertRaises(HTTPException):
                api.verify_account_binding()

    async def test_recovery_during_entry_pause_sends_only_base_protection(self):
        risk.pause("entries", True)
        plan = {**strategy.calculate_entry_by_trigger("LONG", 100, 90, 10, 3, 2, RULES), "balance": 1000}
        with (patch.object(protection, "async_create_limit_order", AsyncMock()) as limit,
              patch.object(protection, "async_create_stop_market_qty_order", AsyncMock(return_value={"algoId": 7})) as stop):
            await protection._place_protection_orders(
                SYMBOL, "LONG", 100, plan["entry_qty"], 1, 3, 2, "MARK_PRICE", [4], 0,
                entry_request_id="client", authorized=plan)
        limit.assert_not_awaited()
        stop.assert_awaited_once()
        self.assertEqual(stop.await_args.args[4], plan["entry_qty"])
        self.assertEqual(db.get_protection(SYMBOL)["num_recompras"], 0)

    async def test_global_confirm_once_and_cleanup_after_flat(self):
        self.protect()
        preview = await api.safety_preview(closer.Target(scope="ACCOUNT"))
        with self.assertRaises(HTTPException):
            await api.safety_execute(closer.Confirmation(plan_id=preview["plan_id"], confirmation=""))
        self.sent.assert_not_called()
        preview = await api.safety_preview(closer.Target(scope="ACCOUNT"))
        req = closer.Confirmation(plan_id=preview["plan_id"], confirmation=preview["phrase"])
        first = await api.safety_execute(req)
        second = await api.safety_execute(req)
        self.assertEqual(first["id"], second["id"])
        self.assertEqual(first["status"], "VERIFIED")
        self.assertEqual(self.sent.await_count, 2)
        self.assertFalse(self.algos or self.orders or self.legs)
        self.assertTrue(risk.paused("entries"))

    async def test_timeout_not_resent_after_restart(self):
        self.sent.side_effect = TimeoutError
        action = await self.close(scope="SYMBOL", symbol=SYMBOL)
        self.assertEqual(action["status"], "REVIEW")
        db.init_db()
        await closer.run(db.safety_actions(risk.account(), pending=True)[0], recovery=True)
        with self.assertRaises(HTTPException):
            await self.close(scope="SYMBOL", symbol=SYMBOL)
        self.sent.assert_awaited_once()

    async def test_zero_fills_do_not_confirm_even_if_position_disappears(self):
        def no_fill(symbol, side, qty, mode, client):
            result = self.fill(symbol, side, qty, mode, client)
            result.update(status="NEW", executedQty="0")
            return result
        self.sent.side_effect = no_fill
        action = await self.close(scope="SYMBOL", symbol=SYMBOL)
        self.assertFalse(self.legs)
        self.assertEqual(action["status"], "REVIEW")
        for result in self.results.values():
            result.update(status="EXPIRED")
        await closer.run(action, recovery=True)
        self.assertEqual(action["status"], "RECONCILED")
        self.assertEqual(self.sent.await_count, 2)

    async def test_terminal_partial_does_not_retry_remaining(self):
        def expired(symbol, side, qty, mode, client):
            result = self.fill(symbol, side, "0.2", mode, client)
            result.update(status="EXPIRED", origQty=qty)
            return result
        self.sent.side_effect = expired
        action = await self.close(scope="LEG", symbol=SYMBOL, leg="LONG", percent=75)
        self.assertEqual(action["status"], "PARTIAL")
        self.assertEqual(action["rows"][0]["remaining"]["LONG"], "1.8")
        await closer.run(action, recovery=True)
        self.assertEqual(action["status"], "RECONCILED")
        self.sent.assert_awaited_once()

    async def test_overlapping_confirmations_cannot_both_reduce(self):
        target = closer.Target(scope="LEG", symbol=SYMBOL, leg="LONG", percent=50)
        first, second = await asyncio.gather(closer.prepare(target), closer.prepare(target))
        entered, release = asyncio.Event(), asyncio.Event()
        async def hold(*args):
            entered.set()
            await release.wait()
            return self.fill(*args)
        self.sent.side_effect = hold
        task = asyncio.create_task(closer.execute(uuid4().hex, first))
        try:
            await asyncio.wait_for(entered.wait(), 2)
            self.assertTrue(risk.held(SYMBOL))
            with self.assertRaises(HTTPException):
                await closer.execute(uuid4().hex, second)
        finally:
            release.set()
            await task
        self.assertEqual(self.legs["LONG"], "1.0")
        self.sent.assert_awaited_once()

    async def test_cancel_raced_with_exchange_fill(self):
        self.protect()
        ex.async_cancel_tracked_order.side_effect = lambda s, oid: {"orderId": oid, "status": "FILLED"}
        action = await self.close(scope="SYMBOL", symbol=SYMBOL)
        self.assertEqual(action["status"], "REVIEW")
        self.sent.assert_not_awaited()
        ex.cancel_checked_algo.assert_not_awaited()

    async def test_global_includes_pending_own_without_position(self):
        self.legs.clear()
        db.reserve_entry("client", SYMBOL, "{}", {})
        db.update_entry("client", "DONE", {"order": {"orderId": 10, "status": "NEW"}})
        self.orders.append({"symbol": SYMBOL, "orderId": 10, "clientOrderId": "client"})
        action = await self.close(scope="ACCOUNT")
        self.assertEqual(action["status"], "VERIFIED")
        self.assertFalse(self.orders)
        self.sent.assert_not_awaited()

    async def test_global_reports_other_symbols_with_external_orders(self):
        ex.async_get_all_open_orders.side_effect = lambda: [{"symbol": "ZUSDT", "orderId": 1}]
        action = await self.close(scope="ACCOUNT")
        self.assertEqual(action["status"], "REVIEW")
        self.assertEqual(action["untouched"], ["ZUSDT"])
        self.assertEqual(action["outstanding"], ["ZUSDT"])
        ex.async_cancel_tracked_order.assert_not_awaited()

    async def test_cost_only_with_fresh_sufficient_depth(self):
        row = {"symbol": SYMBOL, "close": {"LONG": "2"}}
        book = {"T": time.time()*1000, "bids": [["100", "1"], ["99", "1"]]}
        with (patch.object(ex, "binance_client", Mock(futures_order_book=Mock(return_value=book))),
              patch.object(ex, "async_get_taker_rate", AsyncMock(return_value="0.001"))):
            estimate = await closer.estimate(row)
            self.assertEqual(D(estimate["fee"]), D("0.199"))
            self.assertEqual(D(estimate["slippage"]), 1)
            book["T"] -= 30000
            self.assertIsNone(await closer.estimate(row))
            book.update(T=time.time()*1000, bids=[["100", "0.1"]])
            self.assertIsNone(await closer.estimate(row))

    async def test_one_way_close_and_changed_mode(self):
        del self.legs["SHORT"]
        ex.async_get_positions.side_effect = lambda symbol: (
            {**self.positions(symbol)[0], "position_side": "BOTH"} if self.legs else None, None)
        ex.position_mode.return_value = "ONE_WAY"
        plan = await closer.prepare(closer.Target(scope="SYMBOL", symbol=SYMBOL))
        ex.position_mode.return_value = "HEDGE"
        with self.assertRaises(HTTPException):
            await closer.execute(uuid4().hex, plan)
        self.sent.assert_not_awaited()
        ex.position_mode.return_value = "ONE_WAY"
        def fill(*args):
            result = self.fill(*args)
            result.update(positionSide="BOTH")
            return result
        self.sent.side_effect = fill
        action = await self.close(scope="SYMBOL", symbol=SYMBOL)
        self.assertEqual(action["status"], "VERIFIED")
        self.assertEqual(self.sent.await_args.args[3], "ONE_WAY")

    async def test_partial_fill_and_late_confirmation(self):
        def partial(symbol, side, qty, mode, client):
            result = self.fill(symbol, side, "0.5", mode, client)
            result.update(status="PARTIALLY_FILLED", origQty=qty)
            raise TimeoutError()
        self.sent.side_effect = partial
        action = await self.close(scope="LEG", symbol=SYMBOL, leg="LONG", percent=50)
        self.assertEqual(action["status"], "REVIEW")
        self.assertEqual(action["rows"][0]["remaining"]["LONG"], "1.5")
        client = next(iter(self.results))
        self.results[client].update(status="FILLED", executedQty="1.0")
        self.legs["LONG"] = "1.0"
        await closer.run(action, recovery=True)
        self.assertEqual(action["status"], "VERIFIED")
        self.sent.assert_awaited_once()

    async def test_external_orders_survive(self):
        self.protect()
        self.orders.append({"symbol": SYMBOL, "orderId": 90})
        self.algos.append({"symbol": SYMBOL, "algoId": 88})
        result = await self.close(scope="SYMBOL", symbol=SYMBOL)
        self.assertEqual(result["status"], "REVIEW")
        self.assertEqual(result["rows"][0]["orders_left"], ["90", "Algo 88"])
        self.assertEqual(self.orders[0]["orderId"], 90)

    async def test_failed_cancel_does_not_claim_success(self):
        self.protect()
        ex.async_cancel_tracked_order.side_effect = TimeoutError
        action = await self.close(scope="SYMBOL", symbol=SYMBOL)
        self.assertEqual(action["status"], "REVIEW")
        self.sent.assert_not_called()
        self.assertEqual(len(self.algos), 1)

    async def test_only_tracked_pending_entry(self):
        db.reserve_entry("client", SYMBOL, "{}", {})
        db.update_entry("client", "DONE", {"order": {"orderId": 10, "status": "NEW"}})
        self.orders = [{"symbol": SYMBOL, "orderId": 10, "clientOrderId": "client"},
                       {"symbol": SYMBOL, "orderId": 11, "clientOrderId": "external"}]
        await self.close(scope="CANCEL")
        self.assertEqual([o["orderId"] for o in self.orders], [11])
        self.sent.assert_not_called()

    async def test_changed_leg_invalidates_close(self):
        plan = await closer.prepare(closer.Target(scope="SYMBOL", symbol=SYMBOL))
        self.legs["LONG"] = "1.8"
        result = await closer.execute(uuid4().hex, plan)
        self.assertEqual(result["status"], "SKIPPED")
        self.sent.assert_not_called()

    async def test_both_order_modes(self):
        fake = Mock()
        with patch.object(ex, "_trade", AsyncMock()) as send, patch.object(ex, "binance_client", fake):
            # Llamar al adaptador real sin transporte.
            await self.adapter(SYMBOL, "LONG", "1.0", "ONE_WAY", "a")
            self.assertEqual(send.await_args.kwargs["reduceOnly"], "true")
            self.assertEqual(send.await_args.kwargs["positionSide"], "BOTH")
            await self.adapter(SYMBOL, "SHORT", "1.0", "HEDGE", "b")
            self.assertNotIn("reduceOnly", send.await_args.kwargs)
            self.assertEqual(send.await_args.kwargs["side"], "BUY")
            with self.assertRaises(ValueError):
                await self.adapter(SYMBOL, "SHORT", "11.0", "HEDGE", "c")

    adapter = staticmethod(ex.reduce_market)

    async def test_long_short_and_rounding_regression(self):
        for side, trigger in (("LONG", 90), ("SHORT", 110)):
            plan = strategy.calculate_entry_by_trigger(side, 100, trigger, 10, 3, 2, RULES)
            plan["balance"] = 1000
            with (patch.object(protection, "async_create_limit_order", AsyncMock(side_effect=[{"orderId": 1}, {"orderId": 2}])),
                  patch.object(protection, "async_create_stop_market_qty_order", AsyncMock(return_value={"algoId": 3})) as stop):
                placed = await protection._place_protection_orders(
                    SYMBOL, side, 100, plan["entry_qty"], 1, 3, 2, "MARK_PRICE", [], 0, authorized=plan)
            self.assertEqual(placed["total_qty"], plan["total_qty"])
            self.assertEqual(stop.await_args.args[3:5], (trigger, plan["total_qty"]))
            self.assertEqual(placed["levels"][2][1], 2 * plan["entry_qty"])

    async def test_scope_and_direction_cannot_change(self):
        for key, val in (("direction", "SHORT"), ("symbol", "OTHERUSDT")):
            draft = {"symbol": SYMBOL, "direction": "LONG"}
            ticket = risk.ticket("entry", draft, {})
            with self.assertRaises(HTTPException):
                risk.consume(ticket["plan_id"], "entry", {**draft, key: val})

    async def test_block_stale_mode_or_missing_header(self):
        with patch.object(api, "ENGINE_API_SECRET", "x" * 40):
            client = TestClient(api.app)
            headers = {"Authorization": "Bearer " + "x" * 40, "X-Execution-Context": risk.context()}
            db.set_dry_run_mode(True)
            for path in ("entry/execute", "safety/execute", "tp/start"):
                self.assertEqual(client.post("/api/" + path, headers=headers, json={}).status_code, 409)
            self.assertEqual(client.post("/api/positions/TESTUSDT/close-all", headers=headers).status_code, 404)

    async def test_loss_of_data_preserves_last_reading(self):
        with (patch.object(api, "BINANCE_CONFIGURED", True), patch.object(api, "snapshot_lock", asyncio.Lock()),
              patch.object(api, "snapshot_account_data", None), patch.object(api, "snapshot_valid_until", 0),
              patch.object(api, "async_get_account_summary", AsyncMock(return_value={"walletBalance": 20})),
              patch.object(api, "async_get_all_open_orders", AsyncMock(return_value=[])),
              patch.object(api, "async_get_all_active_positions", AsyncMock(side_effect=[
                  [{**l, "leverage": 5, "markPrice": 101, "unrealizedProfit": 1} for l in self.all_positions()],
                  TimeoutError()]))):
            first = await api.build_live_snapshot()
            self.assertTrue(first["fresh"])
            self.assertEqual(first["active_counts"]["positions"], 2)
            self.assertEqual(first["positions"][0]["symbol"], SYMBOL)
            self.assertIsNotNone(first["as_of"])
            api.snapshot_valid_until = 0
            second = await api.build_live_snapshot()
            self.assertFalse(second["fresh"])
            self.assertEqual(second["account"]["walletBalance"], 20)
            self.assertIsNone(second["safety"]["exposure"])
            self.assertEqual(first["positions"], second["positions"])
            self.assertEqual(first["as_of"], second["as_of"])

    async def test_leverage_failure_blocks_entry(self):
        self.legs.clear()
        with (patch.object(api, "async_get_positions", AsyncMock(return_value=(None, None))),
              patch.object(api, "async_get_ticker_price", AsyncMock(return_value=100)),
              patch.object(ex, "mark_price", AsyncMock(return_value=100)),
              patch.object(api, "async_set_leverage", AsyncMock(side_effect=TimeoutError)),
              patch.object(api, "send_reserved_entry", AsyncMock()) as send):
            with self.assertRaises(HTTPException):
                await api.submit_live_entry(api.EntryExecuteRequest(symbol=SYMBOL, direction="LONG", risk_pct=1),
                                            "{}", "id", {"symbol": SYMBOL, "trigger_price": 90})
            send.assert_not_called()

    async def test_risk_caps_persist_and_do_not_block_exit(self):
        await api.safety_limits(risk.Limits(trade="2", aggregate="3"))
        db.init_db()
        plan = strategy.calculate_entry_by_trigger("LONG", 100, 90, 10, 3, 2, RULES)
        with self.assertRaises(HTTPException):
            await risk.authorize({**plan, "symbol": SYMBOL, "auto_protect": True})
        await api.safety_pause(api.PauseRequest(control="entries", enabled=True))
        action = await self.close(scope="SYMBOL", symbol=SYMBOL)
        self.assertEqual(action["status"], "VERIFIED")

    async def test_full_entry_preview_and_dry_run_are_bound(self):
        db.set_dry_run_mode(True)
        data = dict(symbol=SYMBOL, direction="LONG", risk_pct=1, entry_price=100, trigger_price=90)
        preview = await api.entry_preview(api.EntryPreviewRequest(**data))
        req = api.EntryExecuteRequest(**data, plan_id=preview["plan_id"], request_id=uuid4())
        result = await api.entry_execute(req)
        self.assertTrue(result["dry_run"])
        self.assertEqual(result["levels"], preview["levels"])
        self.assertEqual([l["qty"] for l in preview["levels"]], [0.3, 0.3, 0.6])
        with self.assertRaises(HTTPException):
            await api.entry_execute(req)
        self.sent.assert_not_awaited()

    async def test_expiry_and_pause_invalidate_tickets(self):
        with patch.object(time, "monotonic", return_value=0):
            ticket = risk.ticket("safety", None, {})
        with patch.object(time, "monotonic", return_value=31), self.assertRaises(HTTPException):
            risk.consume(ticket["plan_id"], "safety", None)
        ticket = risk.ticket("safety", None, {})
        await api.safety_pause(api.PauseRequest(control="automation", enabled=True))
        with self.assertRaises(HTTPException):
            risk.consume(ticket["plan_id"], "safety", None)
        self.assertTrue(risk.paused("automation"))
        self.assertFalse(risk.paused("entries"))

    async def test_risk_unknown_and_margin_block_new_exposure(self):
        plan = {**strategy.calculate_entry_by_trigger("LONG", 100, 90, 10, 3, 2, RULES),
                "symbol": "OTHERUSDT", "auto_protect": True}
        with patch.object(ex, "async_get_account_summary", AsyncMock(return_value={"availableExact": "1"})):
            for cap in (risk.Limits(aggregate="100"), risk.Limits(), risk.Limits(positions=1),
                        risk.Limits(leverage=2), risk.Limits(exposure="200")):
                await api.safety_limits(cap)
                with self.assertRaises(HTTPException):
                    await risk.authorize(plan)
        self.sent.assert_not_awaited()

    async def test_new_limit_is_not_reported_as_filled(self):
        req = api.EntryPreviewRequest(symbol=SYMBOL, direction="LONG", risk_pct=1, auto_protect=False)
        plan = {"symbol": SYMBOL, "entry_qty": 1, "entry_price": 100}
        db.reserve_entry("client", SYMBOL, req.model_dump_json(), plan)
        with patch.object(api.event_bus, "emit", AsyncMock()) as emit:
            await api.finish_entry("client", req, plan, {"orderId": 20, "status": "NEW", "executedQty": "0"})
        self.assertEqual(emit.await_args.args[1], "info")
        self.assertIn("aceptada", emit.await_args.args[2])
        self.assertTrue(risk.paused("manual:" + SYMBOL))
        self.results["client"] = dict(symbol=SYMBOL, clientOrderId="client", orderId=20, status="FILLED",
                                      executedQty="1", origQty="1")
        with patch.object(api, "async_find_order", ex.async_find_order):
            await api.reconcile_working_entry(db.tracked_entries()[0])
        ex.async_find_order.assert_awaited_once_with(SYMBOL, client_id="client")
        self.assertFalse(db.tracked_entries())

    async def test_coverage_requires_open_algo_and_correct_quantity(self):
        self.protect()
        p = db.get_protection(SYMBOL)
        self.assertTrue(risk.coverage(p, self.algos))
        self.assertFalse(risk.coverage(p, []))
        self.assertFalse(risk.coverage(p, [{**self.algos[0], "quantity": "3.9"}]))
        self.assertFalse(risk.coverage(p, [{**self.algos[0], "positionSide": "LONG"}]))
        del self.legs["SHORT"]
        self.assertIsNone(risk.exposure(self.all_positions(), [p], self.algos, [])["open"])
        self.orders[0].update(origQty="2", executedQty="0")
        self.assertEqual(risk.exposure(self.all_positions(), [p], self.algos, self.orders)["open"], "40.0")

    async def test_protection_for_pending_order_is_not_a_position(self):
        self.protect()
        self.legs.clear()
        db.save_protection(SYMBOL, "LONG", 1, 40, 3, 1, 100, 2, 4, 98.5, 90, [4], [5], 7, "MARK_PRICE")
        self.orders.append({"symbol": SYMBOL, "orderId": 4})
        with (patch.object(api, "BINANCE_CONFIGURED", True), patch.object(api, "snapshot_lock", asyncio.Lock()),
              patch.object(api, "snapshot_account_data", None), patch.object(api, "snapshot_valid_until", 0),
              patch.object(api, "async_get_account_summary", AsyncMock(return_value={"walletBalance": 20})),
              patch.object(api, "async_get_all_active_positions", AsyncMock(return_value=[])),
              patch.object(api, "async_get_all_open_orders", AsyncMock(return_value=self.orders))):
            snapshot = await api.build_live_snapshot()
            self.assertTrue(snapshot["fresh"])
            self.assertEqual(snapshot["positions"][0]["phase"], "PENDING_ENTRY")
            self.assertIsNone(snapshot["positions"][0]["markPrice"])
            self.assertEqual(snapshot["active_counts"]["positions"], 0)

    async def test_cannot_take_down_active_stop_or_restart_grid_while_paused(self):
        self.protect()
        with (patch.object(protection, "async_get_positions", AsyncMock(return_value=self.positions(SYMBOL))),
              patch.object(protection, "_remove_protection_orders", AsyncMock()) as remove):
            with self.assertRaises(ValueError):
                await protection.cancel_protection(SYMBOL)
            remove.assert_not_awaited()
        risk.pause("entries", True)
        with self.assertRaises(ValueError):
            await risk.check_grid(SYMBOL, [(100, 1), (97, 1)], 90)
        self.assertEqual(db.get_protection(SYMBOL)["status"], "ACTIVE")

    def test_frozen_wrong_symbol_and_future_quote(self):
        for symbol, delta in ((SYMBOL, -12000), ("OTHERUSDT", 0), (SYMBOL, 5000)):
            with self.assertRaises(ValueError):
                ex.checked_price(SYMBOL, dict(symbol=symbol, price="1", time=time.time() * 1000 + delta))
