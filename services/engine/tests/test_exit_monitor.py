import tempfile
import unittest
from decimal import Decimal
from pathlib import Path
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException

import api_server
import binance_service as exchange
import database
import exit_monitor
import protection

SYMBOL = "SOLUSDT"
FILTERS = {"tickSize": Decimal("0.01"), "stepSize": Decimal("0.001"),
           "minQty": Decimal("0.001"), "minNotional": Decimal(5)}


class ExitMonitorTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(database, "DB_FILE", str(Path(folder) / "engine.db")))
        database.init_db()
        self.enterContext(patch.object(exchange.binance_cache, "get_filters", return_value=FILTERS))
        self.enterContext(patch.object(exchange, "binance_client", spec_set=[]))
        self.pos = {"cantidad": 1, "precio_entrada": 100, "position_side": "LONG",
                    "mark_price": "112", "break_even": "100.05"}
        self.other = None
        self.algo = {"symbol": SYMBOL, "orderType": "STOP_MARKET", "workingType": "MARK_PRICE",
                     "algoStatus": "NEW", "algoId": 20, "quantity": "4", "triggerPrice": "90",
                     "positionSide": "SHORT", "side": "SELL"}
        self.orders = {i: {"orderId": i, "status": "NEW", "executedQty": "0", "price": "97",
                           "origQty": str(i - 9)}
                       for i in (10, 11)}
        self.submitted = {}
        self.lost_ack = None
        self.cancel = AsyncMock(side_effect=self.cancel_order)
        self.create = AsyncMock(side_effect=self.send)
        self.find = AsyncMock(side_effect=lambda symbol, client_id: self.submitted.get(client_id))
        self.quote = AsyncMock(return_value="103")
        self.stop = AsyncMock(return_value=False)
        self.algos = AsyncMock(return_value=[self.algo])
        self.enterContext(patch.object(protection, "_sync_clean_tp", AsyncMock(return_value=None)))
        for module in (exchange, protection):
            self.enterContext(patch.object(module, "async_get_positions", AsyncMock(side_effect=self.positions)))
            self.enterContext(patch.object(module, "async_get_order", AsyncMock(
                side_effect=lambda symbol, oid: self.orders[oid])))
            self.enterContext(patch.object(module, "async_cancel_tracked_order", self.cancel))
        for name, mock in {
            "async_open_algos": self.algos,
            "async_get_sl_order": AsyncMock(return_value={"algoStatus": "CANCELED"}),
            "async_get_taker_rate": AsyncMock(return_value="0.001"),
            "async_get_exit_quote": self.quote,
            "async_checked_open_orders": AsyncMock(side_effect=lambda symbol: [
                o for o in self.orders.values() if o["status"] in exchange.OPEN_ORDER_STATUSES
            ]),
            "async_create_limit_order": self.create,
            "async_find_order": self.find,
        }.items():
            self.enterContext(patch.object(exchange, name, mock))
        self.save()

    def save(self, direction="LONG", trigger=90):
        database.save_protection(
            SYMBOL, direction, 5, 25, 3, 2, 100, 1, 4, 96, trigger,
            [], [10, 11], 20, "MARK_PRICE", clean_tp_enabled=True,
            exit_state=exit_monitor.initial_state(True, True, 100, trigger),
        )

    def positions(self, symbol):
        return (self.pos, self.other) if self.pos["position_side"] == "LONG" else (self.other, self.pos)

    def cancel_order(self, symbol, oid):
        if self.orders[oid]["status"] != "FILLED":
            self.orders[oid]["status"] = "CANCELED"
        return self.orders[oid]

    def send(self, symbol, side, qty, price, direction, *, client_id, time_in_force):
        unloading = time_in_force == "FOK"
        oid = 40 + len(self.submitted)
        self.assertNotIn(client_id, self.submitted)
        order = {"orderId": oid, "origQty": str(qty), "price": str(price), "clientOrderId": client_id,
                 "symbol": symbol, "side": side, "positionSide": direction,
                 "status": "FILLED" if unloading else "NEW", "executedQty": str(qty if unloading else 0)}
        self.submitted[client_id] = self.orders[oid] = order
        if unloading:
            self.pos["cantidad"] -= qty
        if time_in_force == self.lost_ack:
            self.lost_ack = None
            raise TimeoutError
        return order

    def rebuy(self, first="1", second="0"):
        for oid, qty, full in ((10, first, "1"), (11, second, "2")):
            self.orders[oid].update(executedQty=qty, status="FILLED" if qty == full else
                                    "PARTIALLY_FILLED" if float(qty) else "NEW")
        self.pos.update(cantidad=1 + float(first) + float(second), precio_entrada=98.5,
                        break_even="98.55", mark_price="99")

    async def tick(self):
        return await protection._sync_protection(database.get_protection(SYMBOL), {})

    def state(self):
        return database.get_protection(SYMBOL)["exit_strategy"]

    async def test_pause_does_not_replace_hedge_or_cancel_tp_then_confirms_manual_adjustment(self):
        with patch.object(protection, "_stop_clean_tp", self.stop):
            events, _ = await self.tick()
            self.assertEqual(events[0]["payload"]["event"], "TRAIL_PAUSED")
            self.assertEqual(self.state()["target"], 110)
            self.pos["mark_price"] = "115"
            self.assertEqual(await self.tick(), ([], False))
            database.init_db()
            self.pos["mark_price"] = "114"
            await self.tick()
            self.assertEqual(self.state()["target"], 113)
            self.cancel.assert_not_awaited()
            self.stop.assert_not_awaited()
            self.algo.update(algoId=21, triggerPrice="113", quantity="1")
            await self.tick()
            self.assertEqual(self.state()["phase"], "TRAILING")
            self.assertEqual(database.get_protection(SYMBOL)["protection_order_id"], 21)
            self.assertEqual(self.cancel.await_count, 2)
            self.stop.assert_awaited_with(SYMBOL, "TRAILING")
            self.pos["mark_price"] = "116"
            await self.tick()
            self.assertEqual(self.state()["target"], 114)
            self.create.assert_not_awaited()

    async def test_wrong_side_and_overlapping_hedges_do_not_authorize_cleanup(self):
        await self.tick()
        self.algo.update(algoId=21, triggerPrice="110", quantity="1", positionSide="LONG")
        await self.tick()
        self.algo["positionSide"] = "SHORT"
        self.algos.return_value = [self.algo, self.algo]
        await self.tick()
        self.cancel.assert_not_awaited()
        self.assertEqual(self.state()["phase"], "TRAIL_PAUSED")

    async def test_limit_fill_pins_r_to_actual_price_once(self):
        database.save_protection(
            SYMBOL, "LONG", 5, 25, 3, 2, 100, 1, 4, 96, 90,
            [9], [10, 11], 20, "MARK_PRICE", clean_tp_enabled=True,
            exit_state=exit_monitor.initial_state(True, True, 100, 90),
        )
        self.orders[9] = {"executedQty": "1", "avgPrice": "99", "status": "FILLED"}
        self.pos.update(precio_entrada=99, mark_price="109.8")
        await self.tick()
        self.assertEqual(self.state()["initial_entry"], 99)
        self.assertEqual(self.state()["target"], 108)
        del self.orders[9]
        database.init_db()
        self.pos["mark_price"] = "110.8"
        await self.tick()
        self.assertEqual(self.state()["target"], 109)

    async def test_hedge_still_clears_known_rebuys_with_lost_order_ack(self):
        p = database.get_protection(SYMBOL)
        exit_monitor._save(p, {"pending": {"client_id": "unknown-order"}})
        self.other = {"cantidad": 1, "precio_entrada": 90}
        with self.assertRaisesRegex(RuntimeError, "No se reenviará"):
            await self.tick()
        self.assertEqual({c.args[1] for c in self.cancel.await_args_list}, {10, 11})
        self.create.assert_not_awaited()

    async def test_protection_request_persists_settings_and_opens_opposite_leg(self):
        database.mark_protection_status(SYMBOL, "CLOSED")
        request = api_server.ProtectionRequest(symbol=SYMBOL, risk_pct=5, dist_pct=3,
                                               num_recompras=1, trailing=True, unload=True)
        with (
            patch.object(protection, "is_dry_run_mode", return_value=False),
            patch.object(protection, "async_get_wallet_balance", AsyncMock(return_value=500)),
            patch.object(protection, "async_open_algos", AsyncMock(return_value=[])),
            patch.object(protection, "async_create_limit_order", AsyncMock(return_value={"orderId": 35})),
            patch.object(protection, "async_create_stop_market_qty_order",
                         AsyncMock(return_value={"algoId": 55})) as hedge,
            patch.object(protection, "_start_protection_monitor") as start,
            patch.object(protection.event_bus, "emit", AsyncMock()),
        ):
            preview = await api_server.api_protection_preview(request)
            self.assertTrue(preview["valid"] and preview["trailing"] and preview["unload"])
            await api_server.api_protection_place(request)
        start.assert_called_once_with(SYMBOL)
        self.assertEqual(hedge.await_args.args[:3], (SYMBOL, "SELL", "SHORT"))
        self.assertEqual(hedge.await_args.args[4], 2)
        state = database.get_active_protections()[0]["exit_strategy"]
        self.assertTrue(state["unload"] and state["trailing"])
        self.assertEqual(state["initial_trigger"], preview["trigger_price"])

    async def test_hedge_execution_removes_terminal_tp_even_during_pause(self):
        await self.tick()
        database.save_tp_monitor(SYMBOL, 3, "LONG", mode="manual")
        database.update_tp_monitor(SYMBOL, 99, 100)
        self.other = {"cantidad": 1, "precio_entrada": 110}
        self.orders[110] = {"symbol": SYMBOL, "positionSide": "SHORT", "side": "SELL",
                            "status": "FILLED", "executedQty": "1"}
        with patch.object(protection, "read_tp_fill", AsyncMock(return_value={"orderId": 99, "status": "NEW"})), \
             patch.object(protection, "async_get_sl_order", AsyncMock(return_value={"actualOrderId": 110})), \
             patch.object(protection, "_cancel_tp_order", AsyncMock()) as cancel:
            events, done = await self.tick()
        self.assertTrue(done)
        cancel.assert_awaited_once_with(SYMBOL, 99)
        self.assertEqual(database.get_tp_monitor(SYMBOL)["status"], "HEDGE_ACTIVATED")
        self.assertEqual(events[0]["payload"]["frozen_loss"], 0)

    async def test_partial_rebuy_waits_for_net_be_and_rebuilds_from_remaining_average(self):
        self.rebuy("0.25")
        self.quote.return_value = "98.64"
        await self.tick()
        self.assertEqual(self.state()["break_even"], 98.65)
        self.create.assert_not_awaited()
        self.cancel.assert_not_awaited()
        self.quote.return_value = "98.65"
        await self.tick()
        self.assertEqual(self.create.await_args_list[0].args, (SYMBOL, "SELL", 0.25, 98.65, "LONG"))
        self.assertEqual(self.create.await_args_list[1].args, (SYMBOL, "BUY", 1, 95.54, "LONG"))
        self.assertEqual(self.create.await_args_list[2].args[2], 2)
        p = database.get_protection(SYMBOL)
        self.assertEqual(p["recompra_order_ids"], [41, 42])
        self.assertEqual(p["entry_price"], 98.5)
        self.assertEqual(p["protection_order_id"], 20)
        self.assertEqual(self.pos["cantidad"], 1)
        await self.tick()
        self.assertEqual(self.create.await_count, 3)

    async def test_short_two_rebuys_buy_only_the_excess(self):
        self.save("SHORT", 111)
        self.rebuy("1", "2")
        self.pos.update(position_side="SHORT", precio_entrada=103.7, break_even="103.6")
        self.algo.update(side="BUY", positionSide="LONG", triggerPrice="111")
        await self.tick()
        self.assertEqual(self.create.await_args_list[0].args, (SYMBOL, "BUY", 3, 103.49, "SHORT"))
        self.assertEqual(self.pos["cantidad"], 1)
        self.assertEqual(self.state()["phase"], "REARMED")

    async def test_replacement_needed_pauses_before_cancellation_or_unload(self):
        self.rebuy()
        self.pos.update(precio_entrada=94, break_even="94.1")
        await self.tick()
        self.assertEqual(self.state()["phase"], "BE_PAUSED")
        self.cancel.assert_not_awaited()
        self.create.assert_not_awaited()
        self.algo.update(algoId=21, triggerPrice=str(self.state()["target"]))
        await self.tick()
        self.assertEqual(database.get_protection(SYMBOL)["protection_order_id"], 21)
        self.assertEqual(self.state()["phase"], "REARMED")

    async def test_cancel_failure_rechecks_fills_after_restart(self):
        self.rebuy()
        self.cancel.side_effect = TimeoutError
        with self.assertRaises(TimeoutError):
            await self.tick()
        self.create.assert_not_awaited()
        self.cancel.side_effect = self.cancel_order
        self.rebuy("1", "0.5")
        database.init_db()
        await self.tick()
        self.assertEqual(self.create.await_args_list[0].args[2], 1.5)
        self.assertEqual(self.pos["cantidad"], 1)

    async def test_lost_unload_ack_and_unknown_lookup_never_resubmit(self):
        self.rebuy()
        self.lost_ack = "FOK"
        with self.assertRaises(TimeoutError):
            await self.tick()
        database.init_db()
        with patch.object(exchange, "async_find_order", AsyncMock(return_value=None)), \
             self.assertRaisesRegex(RuntimeError, "No se reenviará"):
            await self.tick()
        self.create.assert_awaited_once()
        await self.tick()
        self.assertEqual(self.create.await_count, 3)
        self.assertEqual(self.state()["phase"], "REARMED")

    async def test_quote_retreat_restores_only_unfilled_rebuy_balances(self):
        self.rebuy("0.25")
        self.quote.side_effect = ["100", "98"]
        await self.tick()
        self.assertEqual(self.state()["phase"], "BE")
        self.assertEqual([call.args[2] for call in self.create.await_args_list], [0.75, 2])
        self.assertEqual(self.pos["cantidad"], 1.25)
        self.assertEqual(database.get_protection(SYMBOL)["recompra_order_ids"], [10, 40, 41])

    async def test_expired_fok_does_not_drain_twice(self):
        self.rebuy()

        def expire(*args, **kwargs):
            order = self.send(*args, **kwargs)
            if kwargs["time_in_force"] == "FOK":
                self.pos["cantidad"] = 2
                order.update(status="EXPIRED", executedQty="0")
            return order

        self.create.side_effect = expire
        await self.tick()
        await self.tick()
        self.assertEqual(self.create.await_count, 2)
        self.assertEqual(self.state()["phase"], "BE")
        self.assertEqual(self.pos["cantidad"], 2)

    async def test_lost_grid_ack_continues_at_second_level(self):
        self.rebuy()
        self.lost_ack = "GTC"
        with self.assertRaises(TimeoutError):
            await self.tick()
        database.init_db()
        await self.tick()
        self.assertEqual(self.create.await_count, 3)
        self.assertEqual(database.get_protection(SYMBOL)["recompra_order_ids"], [41, 42])

    async def test_missing_economic_data_or_external_reduction_blocks_unload(self):
        self.rebuy()
        self.pos["break_even"] = None
        with self.assertRaisesRegex(RuntimeError, "break even"):
            await self.tick()
        self.pos["cantidad"] = 1.2
        await self.tick()
        self.assertEqual(self.state()["phase"], "SIZE_CHECK")
        self.create.assert_not_awaited()
        self.cancel.assert_not_awaited()

    async def test_request_guards_and_simulated_preview(self):
        req = api_server.EntryPreviewRequest(symbol=SYMBOL, direction="LONG", entry_price=100,
                                             trigger_price=90, risk_pct=5, trailing=True, unload=True)
        with self.assertRaises(HTTPException):
            await api_server.entry_preview(req.model_copy(update={"auto_protect": False}))
        with self.assertRaises(HTTPException):
            await api_server.entry_preview(req.model_copy(update={"num_recompras": 0}))
        database.set_dry_run_mode(True)
        plan = await api_server.entry_preview(req)
        self.assertTrue(plan["trailing"] and plan["unload"])
        self.create.assert_not_awaited()

    def test_stale_cycle_cannot_modify_reused_symbol(self):
        stale = database.get_protection(SYMBOL)
        self.save()
        with self.assertRaises(RuntimeError):
            exit_monitor._save(stale, {"phase": "GRID"}, recompra_order_ids=[])
        self.assertEqual(database.get_protection(SYMBOL)["recompra_order_ids"], [10, 11])
