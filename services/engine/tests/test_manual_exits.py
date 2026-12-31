import time
from decimal import Decimal
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException

import api_server as api
import binance_service as ex
import database as db
import manual_exits as manual
import order_center
import position_closer
import risk_manager as risk
import simulator
from test_phase4 import SimulationFixture, SYMBOL


def request(direction="LONG", dry=True, **changes):
    return manual.ManualExit(symbol=SYMBOL, direction=direction, dry_run=dry, **changes)


def confirmation(req, plan):
    return manual.ConfirmManual(**req.model_dump(), plan_id=plan["plan_id"])


class ManualExitTests(SimulationFixture):
    async def quote(self, price):
        await simulator.process_quotes([dict(symbol=SYMBOL, price=price, time=int(time.time()*1000))])
        return (await api.build_live_snapshot())["positions"]

    async def enter(self, direction="LONG"):
        await self.open(direction=direction, auto_protect=False, sizing_mode="by_size", margin_usdt=20,
                        trigger_price=None)
        await self.quote(100)

    async def submit(self, req):
        plan = await api.preview_manual(req)
        await api.execute_manual(confirmation(req, plan))
        return plan

    async def test_pair_partial_then_stop_never_reopens(self):
        await self.enter()
        req = request(tp=dict(unit="usdt", value=5), sl=dict(unit="pct", value=3), percent=50)
        plan = await api.preview_manual(req)
        self.assertFalse((await self.quote(100))[0]["manual_exits"])
        self.assertEqual([Decimal(c["price"]) for c in plan["changes"]], [97, 105])
        await api.execute_manual(confirmation(req, plan))
        self.assertIsNone(simulator.exposure()["open"])
        pos = (await self.quote(106))[0]
        self.assertEqual(Decimal(simulator.exposure()["open"]), 3)
        self.assertEqual(pos["long"]["amount"], 1)
        self.assertEqual([o["role"] for o in pos["manual_exits"]], ["sl"])
        self.assertFalse(await self.quote(96))
        trades = simulator.snapshot_view()["simulation"]["trades"]
        self.assertEqual(sorted(t["reason"] for t in trades), ["SL", "TP"])

    async def test_short_be_fees_replace_cancel_and_stale_plan(self):
        await self.enter("SHORT")
        await self.quote(90)
        plan = await self.submit(request("SHORT", sl=dict(unit="fees")))
        self.assertEqual(Decimal(plan["changes"][0]["price"]), Decimal("99.90"))
        old = (await self.quote(90))[0]["manual_exits"][0]
        with self.assertRaises(HTTPException):
            await api.preview_manual(request("SHORT", sl=dict(unit="price", value=101, order_id=old["id"])))
        await self.submit(request("SHORT", sl=dict(unit="price", value=95, order_id=old["id"])))
        pos = (await self.quote(90))[0]
        self.assertEqual(len(pos["manual_exits"]), 1)
        oid = pos["manual_exits"][0]["id"]
        await self.submit(request("SHORT", sl=dict(unit="cancel", order_id=oid)))
        self.assertFalse((await self.quote(90))[0]["manual_exits"])
        req = request("SHORT", sl=dict(unit="be"))
        preview = await api.preview_manual(req)
        await self.quote(101)
        with self.assertRaises(HTTPException):
            await api.execute_manual(confirmation(req, preview))

    async def test_reject_coverage_without_modifying_it(self):
        await self.open(num_recompras=1)
        await self.quote(100)
        with self.assertRaises(HTTPException):
            await api.preview_manual(request(sl=dict(unit="price", value=95)))
        self.assertEqual((await self.quote(100))[0]["protection"]["trigger_price"], 90)

    async def test_expired_or_modified_request_and_full_tp_cancels_stop(self):
        await self.enter()
        req = request(tp=dict(unit="pct", value=2), sl=dict(unit="usdt", value=1))
        plan = await api.preview_manual(req)
        with self.assertRaises(HTTPException):
            await api.execute_manual(confirmation(req.model_copy(update={"percent": 25}), plan))
        plan = await api.preview_manual(req)
        with patch.object(risk.time, "monotonic", return_value=time.monotonic()+31):
            with self.assertRaises(HTTPException):
                await api.execute_manual(confirmation(req, plan))
        self.assertFalse((await self.quote(100))[0]["manual_exits"])
        await self.submit(req)
        self.assertEqual(Decimal(simulator.exposure()["open"]), 1)
        self.assertFalse(await self.quote(102))
        self.assertFalse(simulator.snapshot_view()["simulation"]["open_orders"])

    def live(self, mode="LONG"):
        db.set_dry_run_mode(False)
        self.enterContext(patch.object(manual, "execution_env_info", return_value={"trading_enabled": True}))
        self.leg = dict(position_side=mode, update_time=1, exact_qty="2", precio_entrada=100)
        self.algos = []
        self.enterContext(patch.object(ex, "async_get_positions", AsyncMock(return_value=(self.leg, None))))
        self.enterContext(patch.object(ex, "async_checked_open_orders", AsyncMock(return_value=[])))
        self.enterContext(patch.object(ex, "async_open_algos", AsyncMock(return_value=self.algos)))
        self.enterContext(patch.object(ex, "mark_price", AsyncMock(return_value=110)))

        async def trade(fn, **params):
            self.algos.append({**params, "algoId": 9007199254740993 + len(self.algos), "algoStatus": "NEW"})
            raise TimeoutError()

        self.send = self.enterContext(patch.object(ex, "_trade", AsyncMock(side_effect=trade)))
        self.enterContext(patch.object(ex, "async_find_algo_order", AsyncMock(
            side_effect=lambda sym, client_id: next((a for a in self.algos if a["clientAlgoId"] == client_id), None))))
        self.cancel = self.enterContext(patch.object(ex, "cancel_checked_algo", AsyncMock()))

    async def test_live_pair_lost_ack_and_cleanup_only_registered(self):
        self.live()
        req = request(dry=False, tp=dict(unit="price", value=115), sl=dict(unit="be"))
        plan = await self.submit(req)
        self.assertEqual([o["type"] for o in self.algos], ["STOP_MARKET", "TAKE_PROFIT_MARKET"])
        for o in self.algos:
            self.assertEqual((o["positionSide"], o["side"]), ("LONG", "SELL"))
            self.assertNotIn("reduceOnly", o)
        self.assertEqual(position_closer.owners(SYMBOL)[-1], {o["algoId"] for o in self.algos})
        with self.assertRaises(HTTPException):
            await api.execute_manual(confirmation(req, plan))
        self.assertEqual(self.send.await_count, 2)
        self.algos[0]["algoStatus"] = "FINISHED"
        ex.async_get_positions.return_value = (None, None)
        await manual.reconcile(SYMBOL)
        self.cancel.assert_awaited_once_with(SYMBOL, self.algos[1]["algoId"])

    async def test_live_one_way_reduction_stale_position_and_single_use(self):
        self.live("BOTH")
        req = request(dry=False, sl=dict(unit="price", value=102))
        plan = await api.preview_manual(req)
        self.leg["update_time"] = 2
        with self.assertRaises(HTTPException):
            await api.execute_manual(confirmation(req, plan))
        self.send.assert_not_awaited()
        await self.submit(req)
        self.assertEqual(self.algos[0]["reduceOnly"], "true")
        level = manual.snapshot(self.algos, manual.registry())[0]
        cancel = request(dry=False, sl=dict(unit="cancel", order_id=level["id"]))
        plan = await self.submit(cancel)
        with self.assertRaises(HTTPException):
            await api.execute_manual(confirmation(cancel, plan))
        self.cancel.assert_awaited_once_with(SYMBOL, int(level["id"]))

    async def test_foreign_order_and_unknown_replacement(self):
        self.live()
        self.algos.append(dict(symbol=SYMBOL, algoId=12))
        req = request(dry=False, sl=dict(unit="be"))
        with self.assertRaises(HTTPException):
            await api.preview_manual(req)
        self.algos.clear()
        await self.submit(req)
        oid = str(self.algos[0]["algoId"])
        ex.async_find_algo_order.side_effect = None
        ex.async_find_algo_order.return_value = None
        with self.assertRaises(HTTPException):
            await self.submit(request(dry=False, sl=dict(unit="price", value=105, order_id=oid)))
        self.cancel.assert_not_awaited()

    async def test_live_risk_only_counts_verified_full_stop(self):
        self.live()
        await self.submit(request(dry=False, sl=dict(unit="price", value=97), tp=dict(unit="pct", value=15)))
        legs = [dict(symbol=SYMBOL, side="LONG", amount=2, entryPrice=100, notional=220)]
        self.assertEqual(Decimal(risk.exposure(legs, [], self.algos, [])["open"]), 6)
        self.algos[0]["quantity"] = "1"
        self.assertIsNone(risk.exposure(legs, [], self.algos, [])["open"])
        self.algos[0].update(quantity="2", clientAlgoId="external")
        self.assertIsNone(risk.exposure(legs, [], self.algos, [])["open"])

    async def test_live_stop_remains_if_position_changes_before_tp(self):
        self.live()
        req = request(dry=False, sl=dict(unit="be"), tp=dict(unit="price", value=113))
        plan = await api.preview_manual(req)
        ex.async_get_positions.side_effect = [(self.leg, None), (None, None)]
        with self.assertRaises(HTTPException):
            await api.execute_manual(confirmation(req, plan))
        self.send.assert_awaited_once()
        self.assertEqual(self.algos[0]["type"], "STOP_MARKET")
        self.cancel.assert_not_awaited()

    async def test_adjust_remaining_quantity_and_keep_order_history(self):
        self.live()
        await self.submit(request(dry=False, sl=dict(unit="price", value=96)))
        original = self.algos[0]
        self.leg.update(exact_qty="1", update_time=2)
        move = request(dry=False, sl=dict(unit="price", value=105, order_id=str(original["algoId"])))
        plan = await self.submit(move)
        self.assertEqual(Decimal(plan["changes"][0]["quantity"]), 1)
        self.cancel.assert_awaited_once_with(SYMBOL, original["algoId"])
        original.update(algoStatus="CANCELED")
        book = order_center.classify_orders(SYMBOL, [], self.algos[1:], [], [original], entries=[])
        self.assertEqual(book["history"][0]["role"], "manual_sl")
        self.assertEqual(book["open_algos"][0]["owner"], "own")
