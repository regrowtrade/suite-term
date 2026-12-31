import time
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException

import api_server as api
import binance_service as exchange
import database as db
import exit_adjustment as exits
import risk_manager as risk
import simulator
from test_phase4 import SimulationFixture, SYMBOL


def request(role, oid, previous, price, *, direction="LONG", dry=True):
    return exits.ExitMove(symbol=SYMBOL, role=role, order_id=oid, previous=previous,
                          price=price, direction=direction, dry_run=dry)


def confirm(req, plan):
    return exits.ConfirmMove(**req.model_dump(), plan_id=plan["plan_id"])


class AdjustExitTests(SimulationFixture):
    async def quote(self, price):
        await simulator.process_quotes([{"symbol": SYMBOL, "price": price, "time": int(time.time() * 1000)}])
        return await api.build_live_snapshot()

    async def test_profit_stop_and_manual_tp(self):
        await self.open()
        snap = await self.quote(110)
        orders = {o["role"]: o for o in snap["simulation"]["open_orders"]}
        tp = request("tp", orders["tp"]["id"], 115, 120)
        preview = await api.preview_exit(tp)
        self.assertEqual((await self.quote(110))["positions"][0]["tp"]["mode"], "clean")
        await api.execute_exit(confirm(tp, preview))
        self.assertEqual((await self.quote(110))["positions"][0]["tp"]["mode"], "manual")
        stop = request("sl", orders["coverage"]["id"], 90, 105)
        preview = await api.preview_exit(stop)
        self.assertGreater(float(preview["pnl"]), 0)
        await api.execute_exit(confirm(stop, preview))
        with self.assertRaises(HTTPException):
            await api.execute_exit(confirm(stop, preview))
        snap = await self.quote(116)
        self.assertTrue(snap["positions"])
        self.assertEqual(snap["positions"][0]["protection"]["risk_usd"], 0)
        snap = await self.quote(105)
        self.assertFalse(snap["positions"])
        trade = snap["simulation"]["trades"][0]
        self.assertEqual(trade["reason"], "SL")
        self.assertGreater(float(trade["net_pnl"]), 0)

    async def test_short_direction_stale_prices_and_hedge_mode(self):
        await self.open(direction="SHORT", trigger_price=110)
        snap = await self.quote(91)
        oid = snap["positions"][0]["protection"]["protection_order_id"]
        for previous, price in [(110, 111), (110, 90), (109, 94), (110, 94.005)]:
            with self.assertRaises(HTTPException):
                await api.preview_exit(request("sl", oid, previous, price, direction="SHORT"))
        move = request("sl", oid, 110, 94, direction="SHORT")
        plan = await api.preview_exit(move)
        await self.quote(96)
        with self.assertRaises(HTTPException):
            await api.execute_exit(confirm(move, plan))
        await self.quote(91)
        await simulator.update_config({"hedge_mode": True})
        with self.assertRaises(HTTPException):
            await api.preview_exit(move)

    def live(self):
        db.set_dry_run_mode(False)
        self.enterContext(patch.object(exits, "execution_env_info", return_value={"trading_enabled": True}))
        leg = {"position_side": "LONG", "exact_qty": "1", "precio_entrada": 100, "update_time": 21}
        self.enterContext(patch.object(exchange, "async_get_positions", AsyncMock(return_value=(leg, None))))
        self.enterContext(patch.object(exchange, "ticker", AsyncMock(return_value={
            "symbol": SYMBOL, "price": 110, "time": int(time.time()*1000)})))
        self.enterContext(patch.object(exchange, "async_get_exit_quote", AsyncMock(return_value="109.99")))

    async def test_native_limit_modifies_only_registered_order_once(self):
        self.live()
        db.save_tp_monitor(SYMBOL, 15, "LONG", "clean")
        db.update_tp_monitor(SYMBOL, 12, 100)
        row = dict(symbol=SYMBOL, orderId=12, side="SELL", positionSide="LONG", type="LIMIT",
                   price="115", status="NEW", origQty="1", executedQty="0", timeInForce="GTC")
        send = AsyncMock(return_value={**row, "price": "120"})
        with (patch.object(exchange, "async_get_order", AsyncMock(return_value=row)),
              patch.object(exchange, "async_amend_limit", send), patch.object(exits, "restore_tp_monitor")):
            with self.assertRaises(HTTPException):
                await api.preview_exit(request("tp", 11, 115, 120, dry=False))
            move = request("tp", 12, 115, 120, dry=False)
            preview = await api.preview_exit(move)
            send.assert_not_awaited()
            await api.execute_exit(confirm(move, preview))
            with self.assertRaises(HTTPException):
                await api.execute_exit(confirm(move, preview))
            send.assert_awaited_once_with(SYMBOL, 12, "SELL", "1", "120")
            self.assertEqual(db.get_tp_monitor(SYMBOL)["take_profit"], 20)

    async def test_stop_requires_verified_replacement_before_retiring_original(self):
        self.live()
        db.save_hedge(SYMBOL, "short", "down", 1, 90, "SELL", "LONG", [10])
        db.update_hedge_orders(SYMBOL, sl_order_id=12)
        row = dict(symbol=SYMBOL, algoId=12, side="SELL", positionSide="LONG", orderType="STOP_MARKET",
                   triggerPrice="90", algoStatus="NEW", closePosition=True, workingType="CONTRACT_PRICE")
        move = request("hedge_sl", 12, 90, 105, dry=False)
        cancel, send, lookup = AsyncMock(), AsyncMock(), AsyncMock(return_value=None)
        with (patch.object(exchange, "async_get_sl_order", AsyncMock(return_value=row)),
              patch.object(exchange, "async_create_sl_market_order", send),
              patch.object(exchange, "async_find_algo_order", lookup),
              patch.object(exchange, "cancel_checked_algo", cancel)):
            plan = await api.preview_exit(move)
            with self.assertRaises(HTTPException):
                await api.execute_exit(confirm(move, plan))
            cancel.assert_not_awaited()
            self.assertEqual(db.get_hedge(SYMBOL)["sl_order_id"], 12)
            lookup.return_value = {**row, "triggerPrice": "105", "algoId": 15,
                                   "clientAlgoId": send.await_args.kwargs["client_id"]}
            await exits.reconcile_stop(db.get_hedge(SYMBOL))
            send.assert_awaited_once()
            cancel.assert_awaited_once_with(SYMBOL, 12)
            self.assertEqual(db.get_hedge(SYMBOL)["sl_price"], 105)
            self.assertIsNone(db.get_setting(risk.hedge_key(SYMBOL, "move_sl")))
