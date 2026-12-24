import asyncio
import tempfile
import time
import unittest
from decimal import Decimal
from pathlib import Path
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from fastapi import HTTPException
from fastapi.testclient import TestClient
from pydantic import ValidationError

import api_server as api
import database as db
import journal as journal_log
import position_closer as closer
import risk_manager as risk
import sessions
import simulator


SYMBOL = "TESTUSDT"
LOT = dict(minQty=Decimal("0.1"), stepSize=Decimal("0.1"), maxQty=Decimal("30"))
RULES = dict(**LOT, tickSize=Decimal("0.01"), minNotional=Decimal("5"), minPrice=Decimal("0.01"),
             maxPrice=Decimal("99999"), market={**LOT, "maxQty": Decimal("10")})


class SimulationFixture(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(db, "DB_FILE", str(Path(folder) / "phase4.db")))
        db.init_db()
        db.set_dry_run_mode(True)
        self.enterContext(patch.object(api, "entry_lock", asyncio.Lock()))
        self.enterContext(patch.object(risk, "gate", asyncio.Lock()))
        self.enterContext(patch.object(simulator, "gate", asyncio.Lock()))
        self.enterContext(patch.object(api.binance_cache, "get_filters", return_value=RULES))
        self.enterContext(patch.object(api, "ENGINE_API_SECRET", "x" * 40))
        risk.invalidate()

    async def limits(self, **values):
        await api.safety_limits(risk.Limits(**values))

    async def open(self, symbol=SYMBOL, **changes):
        data = dict(
            symbol=symbol, direction="LONG", order_type="LIMIT", entry_price=100, trigger_price=90,
            risk_pct=1, dist_pct=3, num_recompras=0, leverage=10, auto_protect=True,
            working_type="MARK_PRICE",
        )
        data.update(changes)
        req = api.EntryPreviewRequest(**data)
        preview = await api.entry_preview(req)
        execute = api.EntryExecuteRequest(**req.model_dump(), plan_id=preview["plan_id"], request_id=uuid4())
        return await api.entry_execute(execute), preview


class Phase4Tests(SimulationFixture):
    async def test_simulated_entry_persists_wallet_orders_position_and_session(self):
        result, preview = await self.open(num_recompras=1)
        self.assertTrue(result["dry_run"])
        self.assertTrue(result["simulation"]["opened"])
        self.assertEqual(result["levels"], preview["levels"])
        snap = await api.build_live_snapshot()
        self.assertTrue(snap["dry_run"] and snap["fresh"])
        self.assertEqual(snap["active_counts"]["positions"], 1)
        self.assertEqual(len(snap["positions"]), 1)
        pos = snap["positions"][0]
        self.assertEqual(pos["phase"], "PROTECTED")
        self.assertTrue(pos["protection"]["confirmed"])
        self.assertEqual(pos["protection"]["trigger_price"], 90.0)
        self.assertIsNotNone(pos["tp"])
        open_orders = snap["simulation"]["open_orders"]
        roles = {order["role"] for order in open_orders}
        self.assertEqual(roles, {"rebuy", "coverage", "tp"})
        # La comisión simulada ya está descontada; no hay órdenes ni escrituras en Binance.
        self.assertLess(snap["account"]["walletBalance"], 1000)
        self.assertEqual(snap["active_counts"]["protections"], 1)
        self.assertEqual(snap["session"]["entries"], 1)
        self.assertEqual(snap["session"]["baseline_wallet"], "1000")
        self.assertEqual(snap["session"]["status"], "active")
        self.assertIsNotNone(snap["journal"])
        self.assertTrue(any(entry["category"] == "SIMULATION" for entry in snap["journal"]))
        db.init_db()
        persisted = await api.build_live_snapshot()
        self.assertEqual(persisted["positions"][0]["symbol"], SYMBOL)
        self.assertEqual(persisted["account"]["walletBalance"], snap["account"]["walletBalance"])

    async def test_tick_fills_rebuys_tp_stop_and_updates_session(self):
        _, preview = await self.open(num_recompras=1)
        rebuy_price = preview["levels"][1]["price"]
        first = await simulator.process_quotes([
            {"symbol": SYMBOL, "price": rebuy_price, "time": int(time.time() * 1000)},
        ])
        self.assertTrue(any(item["title"].startswith("Recompra simulada") for item in first))
        snap = await api.build_live_snapshot()
        self.assertGreater(snap["positions"][0]["long"]["amount"], preview["entry_qty"])
        filled_rebuy = next(order for order in snap["simulation"]["history"] if order["role"] == "rebuy")
        self.assertEqual(filled_rebuy["status"], "FILLED")
        tp_order = next(order for order in snap["simulation"]["open_orders"] if order["role"] == "tp")
        self.assertAlmostEqual(float(tp_order["quantity"]), snap["positions"][0]["long"]["amount"], places=8)

        second = await simulator.process_quotes([
            {"symbol": SYMBOL, "price": float(tp_order["price"]), "time": int(time.time() * 1000)},
        ])
        self.assertTrue(second)
        after_tp = await api.build_live_snapshot()
        self.assertEqual(after_tp["positions"], [])
        self.assertEqual(after_tp["simulation"]["open_orders"], [])
        trade = after_tp["simulation"]["trades"][0]
        self.assertEqual(trade["reason"], "TP")
        self.assertGreater(float(trade["net_pnl"]), 0)
        self.assertGreater(after_tp["session"]["entries"], 0)
        self.assertTrue(any(entry["category"] == "SIMULATION" and "TP" in entry["title"]
                            for entry in after_tp["journal"]))

    async def test_stop_realizes_loss_blocks_new_risk_and_session_reset_restores(self):
        await self.limits(daily_loss="5")
        await self.open(num_recompras=0)
        events = await simulator.process_quotes([
            {"symbol": SYMBOL, "price": 89, "time": int(time.time() * 1000)},
        ])
        self.assertTrue(any(item["title"].startswith("Cobertura simulada") for item in events))
        snap = await api.build_live_snapshot()
        self.assertEqual(snap["positions"], [])
        self.assertGreater(float(snap["session"]["loss"]), 5)
        self.assertTrue(snap["session"]["blocked"])
        self.assertEqual(snap["session"]["status"], "active")
        with self.assertRaises(HTTPException) as blocked:
            await self.open(symbol="OTHERUSDT")
        self.assertEqual(blocked.exception.status_code, 409)
        self.assertIn("Pérdida máxima de sesión", blocked.exception.detail)
        with self.assertRaisesRegex(ValueError, "Pérdida máxima de sesión"):
            await risk.check_grid(SYMBOL, [(100, 1), (97, 1)], 90)

        with self.assertRaises(HTTPException) as bad:
            await api.api_session_reset(api.SessionResetRequest(confirmation="NUEVA SESION "))
        self.assertEqual(bad.exception.status_code, 409)
        reset = await api.api_session_reset(
            api.SessionResetRequest(confirmation=sessions.RESET_PHRASE),
        )
        self.assertTrue(reset["ok"])
        self.assertEqual(reset["session"]["entries"], 0)
        fresh = await api.build_live_snapshot()
        self.assertFalse(fresh["session"]["blocked"])
        self.assertEqual(
            Decimal(fresh["session"]["baseline_wallet"]), Decimal(str(fresh["account"]["walletBalance"])),
        )
        reopened, _ = await self.open(symbol="OTHERUSDT")
        self.assertTrue(reopened["simulation"]["opened"])

    async def test_session_limits_validation_and_reset_baseline(self):
        for values in ({"daily_loss": 0}, {"daily_trades": 0}, {"balance_reserve": 0},
                       {"daily_loss": "nan"}, {"unexpected": 1}):
            with self.subTest(values=values), self.assertRaises(ValidationError):
                risk.Limits(**values)
        await self.limits(daily_trades=1)
        await self.open()
        snap = await api.build_live_snapshot()
        self.assertEqual(snap["session"]["entries"], 1)
        with self.assertRaises(HTTPException) as blocked:
            await self.open(symbol="OTHERUSDT")
        self.assertEqual(blocked.exception.status_code, 409)
        self.assertIn("Límite de 1 entrada", blocked.exception.detail)

        reset = await api.api_session_reset(api.SessionResetRequest(confirmation=sessions.RESET_PHRASE))
        self.assertTrue(reset["ok"])
        self.assertEqual(reset["session"]["entries"], 0)
        self.assertEqual(Decimal(reset["session"]["baseline_wallet"]), Decimal(str(snap["account"]["walletBalance"])))
        reopened, _ = await self.open(symbol="OTHERUSDT")
        self.assertTrue(reopened["simulation"]["opened"])
        after = await api.build_live_snapshot()
        self.assertEqual(after["session"]["entries"], 1)
        self.assertEqual({p["symbol"] for p in after["positions"]}, {SYMBOL, "OTHERUSDT"})

    async def test_live_daily_loss_uses_fresh_wallet_and_blocks_entry_and_grid(self):
        db.set_dry_run_mode(False)
        risk.invalidate()
        await self.limits(daily_loss="5")
        sessions.view(risk.account(), 1000)
        plan = {
            "symbol": SYMBOL, "leverage": 10, "auto_protect": True,
            "entry_price": 100, "entry_qty": 1, "total_qty": 1, "trigger_price": 90,
            "levels": [{"price": 100, "qty": 1}], "balance": 1000, "risk_pct": 1,
        }
        summary = {"walletBalance": 990, "availableExact": "900"}
        with (
            patch.object(risk.exchange, "async_get_account_summary", AsyncMock(return_value=summary)),
            patch.object(risk.exchange, "async_get_all_active_positions", AsyncMock(return_value=[])),
            patch.object(risk.exchange, "async_get_all_open_orders", AsyncMock(return_value=[])),
            patch.object(risk.exchange, "async_open_algos", AsyncMock(return_value=[])),
            patch.object(risk.exchange, "position_mode", AsyncMock(return_value="HEDGE")),
        ):
            with self.assertRaises(HTTPException) as blocked:
                await risk.authorize(plan)
            self.assertEqual(blocked.exception.status_code, 409)
            self.assertIn("Pérdida máxima de sesión", blocked.exception.detail)
            with self.assertRaisesRegex(ValueError, "Pérdida máxima de sesión"):
                await risk.check_grid(SYMBOL, [(100, 1), (97, 1)], 90)
        with (
            patch.object(risk.exchange, "async_get_account_summary", AsyncMock(side_effect=RuntimeError("red"))),
        ):
            with self.assertRaises(HTTPException) as unknown:
                await risk.authorize(plan)
            self.assertEqual(unknown.exception.status_code, 409)

    async def test_balance_reserve_blocks_plan_until_limit_is_removed(self):
        await self.limits(balance_reserve="990")
        with self.assertRaises(HTTPException) as blocked:
            await self.open(num_recompras=0)
        self.assertEqual(blocked.exception.status_code, 409)
        self.assertIn("reserva mínima de saldo", blocked.exception.detail)
        await self.limits(balance_reserve=None)
        result, _ = await self.open(num_recompras=0)
        self.assertTrue(result["simulation"]["opened"])

    async def test_simulation_close_preview_execute_and_reuse_guard(self):
        await self.open(num_recompras=0)
        with self.assertRaisesRegex(ValueError, "cotización pública"):
            await simulator.preview_close({"scope": "ACCOUNT"})
        await simulator.process_quotes([{"symbol": SYMBOL, "price": 100, "time": simulator._now_ms()}])
        before = await api.build_live_snapshot()
        qty_before = Decimal(str(before["positions"][0]["long"]["amount"]))
        plan = await api.api_simulation_close_preview(
            closer.Target(scope="LEG", symbol=SYMBOL, leg="LONG", percent=50),
        )
        self.assertEqual(plan["mode"], "SIM")
        self.assertEqual(Decimal(plan["rows"][0]["close"]), qty_before / 2)
        result = await api.api_simulation_close_execute(api.SimCloseExecuteRequest(plan_id=plan["plan_id"]))
        self.assertEqual(result["status"], "VERIFIED")
        after = await api.build_live_snapshot()
        self.assertEqual(Decimal(str(after["positions"][0]["long"]["amount"])), qty_before / 2)
        self.assertEqual(len(after["simulation"]["trades"]), 1)
        with self.assertRaises(HTTPException) as reused:
            await api.api_simulation_close_execute(api.SimCloseExecuteRequest(plan_id=plan["plan_id"]))
        self.assertEqual(reused.exception.status_code, 409)

        plan_full = await api.api_simulation_close_preview(
            closer.Target(scope="LEG", symbol=SYMBOL, leg="LONG", percent=100),
        )
        await api.api_simulation_close_execute(api.SimCloseExecuteRequest(plan_id=plan_full["plan_id"]))
        closed = await api.build_live_snapshot()
        self.assertEqual(closed["positions"], [])
        self.assertEqual(closed["simulation"]["open_orders"], [])
        self.assertTrue(any("Cierre simulado" in entry["title"] for entry in closed["journal"]))

    async def test_simulation_reset_and_corrupt_state_fail_closed(self):
        await self.open(num_recompras=0)
        with self.assertRaises(HTTPException) as bad:
            await api.api_simulation_reset(api.SimulationResetRequest(confirmation="OTRA"))
        self.assertEqual(bad.exception.status_code, 409)
        snap = await api.build_live_snapshot()
        self.assertEqual(len(snap["positions"]), 1)

        reset = await api.api_simulation_reset(
            api.SimulationResetRequest(confirmation=simulator.RESET_PHRASE),
        )
        self.assertTrue(reset["ok"])
        fresh = await api.build_live_snapshot()
        self.assertEqual(fresh["positions"], [])
        self.assertEqual(
            Decimal(str(fresh["account"]["walletBalance"])),
            Decimal(simulator.default_state()["initial_balance"]),
        )
        self.assertEqual(fresh["simulation"]["trades"], [])
        self.assertEqual(fresh["session"]["entries"], 0)
        self.assertEqual(fresh["session"]["baseline_wallet"], simulator.default_state()["initial_balance"])

        db.set_setting(simulator.STATE_KEY, "corrupt")
        corrupt = await api.build_live_snapshot()
        self.assertFalse(corrupt["fresh"])
        self.assertIsNone(corrupt["account"])
        self.assertTrue(corrupt["simulation"]["error"])
        with self.assertRaises(HTTPException) as blocked:
            await self.open()
        self.assertEqual(blocked.exception.status_code, 409)
        with self.assertRaises(HTTPException):
            await api.api_simulation_reset(api.SimulationResetRequest(confirmation="INCORRECTA"))
        self.assertEqual(db.get_setting(simulator.STATE_KEY), "corrupt")
        await api.api_simulation_reset(api.SimulationResetRequest(confirmation=simulator.RESET_PHRASE))
        self.assertTrue((await api.build_live_snapshot())["fresh"])

    def test_journal_filters_and_records_without_duplicating_simulation(self):
        journal_log.record("Simulación", "SESSION", "info", "Sesión", "Detalle")
        recorded = journal_log.record_engine_event("Simulación", {
            "category": "ENTRY", "severity": "success", "title": "Entrada real",
            "message": "Evento", "symbol": SYMBOL,
        })
        skipped = journal_log.record_engine_event("Simulación", {
            "category": "SIMULATION", "severity": "info", "title": "No duplicar", "message": "x",
        })
        self.assertIsNotNone(recorded)
        self.assertIsNone(skipped)
        recent = journal_log.recent("Simulación", 10)
        self.assertEqual([entry["title"] for entry in recent], ["Entrada real", "Sesión"])
        self.assertEqual(journal_log.recent("Otra cuenta", 10), [])

    def test_new_routes_require_auth_and_current_context(self):
        client = TestClient(api.app)
        for route, body in (
            ("/api/session/reset", {"confirmation": sessions.RESET_PHRASE}),
            ("/api/simulation/reset", {"confirmation": simulator.RESET_PHRASE}),
            ("/api/simulation/close/preview", {"scope": "ACCOUNT"}),
            ("/api/simulation/close/execute", {"plan_id": "a" * 32}),
        ):
            self.assertEqual(client.post(route, json=body).status_code, 401)
            headers = {"Authorization": "Bearer " + "x" * 40, "X-Execution-Context": "viejo"}
            self.assertEqual(client.post(route, json=body, headers=headers).status_code, 409)
        headers = {"Authorization": "Bearer " + "x" * 40, "X-Execution-Context": risk.context()}
        self.assertEqual(client.post("/api/session/reset", json={"confirmation": "MAL"},
                                     headers=headers).status_code, 409)
        self.assertEqual(client.post("/api/simulation/reset", json={"confirmation": "MAL"},
                                     headers=headers).status_code, 409)
