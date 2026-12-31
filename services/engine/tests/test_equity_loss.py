"""Pruebas offline de la política fail-closed de equity."""
import asyncio
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException
from pydantic import ValidationError

import api_server as api
import database as db
import risk_manager as risk
import simulator
from test_phase4 import SimulationFixture


class EquityLossTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(db, "DB_FILE", str(Path(folder) / "equity.db")))
        db.init_db()
        db.set_dry_run_mode(True)
        self.enterContext(patch.object(risk, "gate", asyncio.Lock()))
        self.enterContext(patch.object(simulator, "gate", asyncio.Lock()))
        risk.invalidate()

    async def test_default_disabled_and_validation(self):
        self.assertIsNone(risk.limits().equity_loss)
        self.assertEqual(risk.settings()["equity_loss"]["status"], "disabled")
        for invalid in ("0", "-1", "NaN", "Infinity", "0.000000001"):
            with self.subTest(invalid=invalid), self.assertRaises(ValidationError):
                risk.Limits(equity_loss=invalid)

    async def test_incomplete_blocks_entry_and_grid_without_external_reads(self):
        await api.safety_limits(risk.Limits(equity_loss="0.00000001"))
        with patch.object(risk.exchange, "async_get_account_summary",
                          side_effect=AssertionError("No se debe consultar la red")):
            with self.assertRaises(HTTPException) as result:
                await risk.authorize({"symbol": "TESTUSDT"})
            self.assertEqual(result.exception.status_code, 409)
            with self.assertRaisesRegex(ValueError, "equity incompleta"):
                await risk.check_grid("TESTUSDT", [], "1")
        status = risk.settings()["equity_loss"]
        self.assertEqual(status["status"], "incomplete")
        self.assertIsNone(status["loss"])
        self.assertIsNone(status["baseline_equity"])
        self.assertIsNone(status["current_equity"])
        self.assertIn("equity incompleta", risk.session_status()["blocked"][0])

    async def test_independent_limits_and_legacy_update(self):
        await api.safety_limits(risk.Limits(daily_loss="5", equity_loss="2"))
        await api.safety_limits(risk.Limits(daily_loss="3"))
        self.assertEqual(str(risk.limits().equity_loss), "2")
        self.assertEqual(str(risk.limits().daily_loss), "3")
        await api.safety_limits(risk.Limits(daily_loss="3", equity_loss=None))
        self.assertIsNone(risk.limits().equity_loss)
        self.assertEqual(str(risk.limits().daily_loss), "3")
        self.assertEqual(risk.settings()["equity_loss"]["status"], "disabled")

    async def test_simulated_exact_equity_threshold_and_unverified_quotes(self):
        await api.safety_limits(risk.Limits(equity_loss="0.00000001"))
        now = int(time.time() * 1000)
        state = simulator.default_state()
        state["positions"] = [{
            "symbol": "TESTUSDT", "direction": "LONG", "entry_client_id": "test",
            "qty": "0.00000001", "avg_price": "100", "leverage": "1",
            "auto_protect": False, "trigger_price": None,
        }]
        state["last_prices"]["TESTUSDT"] = {"price": "100", "time": now, "source": "market"}
        simulator._save_state(state)
        result = await risk.start_equity_baseline("INICIAR EQUITY")
        self.assertEqual(result["baseline_equity"], "1000")
        self.assertEqual(result["loss"], "0")
        self.assertIsNone(risk.equity_block_reason())
        state["last_prices"]["TESTUSDT"]["price"] = "99"
        simulator._save_state(state)
        result = risk.equity_status()
        self.assertEqual(result["current_equity"], "999.99999999")
        self.assertEqual(result["loss"], "0.00000001")
        self.assertIn("alcanzada", result["reason"])
        with self.assertRaisesRegex(ValueError, "alcanzada"):
            await risk.check_grid("TESTUSDT", [], "1")
        state["last_prices"]["TESTUSDT"]["source"] = "fill"
        simulator._save_state(state)
        self.assertEqual(risk.equity_status()["status"], "incomplete")
        state["last_prices"]["TESTUSDT"].update(source="market", time=now - 11000)
        simulator._save_state(state)
        self.assertEqual(risk.equity_status()["status"], "incomplete")

    async def test_baseline_explicit_reset_and_reenable(self):
        await api.safety_limits(risk.Limits(equity_loss="5"))
        with self.assertRaises(PermissionError):
            await risk.start_equity_baseline("incorrecta")
        self.assertEqual(risk.equity_status()["status"], "incomplete")
        status = await risk.start_equity_baseline("INICIAR EQUITY")
        self.assertEqual(status["status"], "verified")
        self.assertIsNotNone(status["started_at"])
        await simulator.reset(simulator.RESET_PHRASE)
        self.assertEqual(risk.equity_status()["status"], "incomplete")
        await risk.start_equity_baseline("INICIAR EQUITY")
        await api.safety_limits(risk.Limits(equity_loss=None))
        await api.safety_limits(risk.Limits(equity_loss="5"))
        self.assertEqual(risk.equity_status()["status"], "incomplete")

    async def test_live_stays_incomplete_without_external_history(self):
        db.set_dry_run_mode(False)
        await api.safety_limits(risk.Limits(equity_loss="5"))
        with patch.object(risk.exchange, "async_get_account_summary",
                          side_effect=AssertionError("No se debe consultar la red")):
            self.assertEqual(risk.equity_status()["status"], "incomplete")
            with self.assertRaises(ValueError):
                await risk.start_equity_baseline("INICIAR EQUITY")

    async def test_short_and_corrupt_baseline(self):
        await api.safety_limits(risk.Limits(equity_loss="3"))
        state = simulator.default_state()
        state["positions"] = [{
            "symbol": "TESTUSDT", "direction": "SHORT", "entry_client_id": "test",
            "qty": "2", "avg_price": "100", "leverage": "1",
            "auto_protect": False, "trigger_price": None,
        }]
        state["last_prices"]["TESTUSDT"] = {
            "price": "100", "time": int(time.time() * 1000), "source": "market",
        }
        simulator._save_state(state)
        await risk.start_equity_baseline("INICIAR EQUITY")
        state["last_prices"]["TESTUSDT"]["price"] = "102"
        simulator._save_state(state)
        self.assertEqual(risk.equity_status()["loss"], "4")
        db.set_setting(risk.equity_key(), "{broken")
        self.assertEqual(risk.equity_status()["status"], "incomplete")


class EquitySimulationIntegrationTests(SimulationFixture):
    async def test_verified_baseline_allows_entry_then_loss_blocks_new_entries(self):
        await self.limits(equity_loss="0.1")
        await risk.start_equity_baseline("INICIAR EQUITY")
        await self.open(num_recompras=0)
        # El precio inicial es un fill, no una cotización de mercado.
        self.assertEqual(risk.equity_status()["status"], "incomplete")
        now = int(time.time() * 1000) + 500
        await simulator.process_quotes([{"symbol": "TESTUSDT", "price": "99", "time": now}])
        status = risk.equity_status()
        self.assertEqual(status["status"], "verified")
        self.assertIn("alcanzada", status["reason"])
        with self.assertRaises(HTTPException) as result:
            await risk.authorize({"symbol": "OTHERUSDT"})
        self.assertIn("alcanzada", result.exception.detail)

    async def test_pending_rebuy_blocked_but_stop_can_close(self):
        await self.open(num_recompras=1)
        await self.limits(equity_loss="5")
        now = int(time.time() * 1000) + 500
        events = await simulator.process_quotes([{"symbol": "TESTUSDT", "price": "96", "time": now}])
        self.assertFalse(any(e["payload"]["event"] == "SIM_REBUY_FILLED" for e in events))
        self.assertEqual(risk.equity_status()["status"], "incomplete")
        events = await simulator.process_quotes([{"symbol": "TESTUSDT", "price": "89", "time": now + 1}])
        self.assertTrue(any(e["payload"]["event"] == "SIM_CLOSE_SL" for e in events))
        self.assertEqual(simulator.snapshot_view()["positions"], [])


class LiveEquityLossTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(db, "DB_FILE", str(Path(folder) / "live_equity.db")))
        db.init_db()
        db.set_dry_run_mode(False)
        self.enterContext(patch.object(risk, "gate", asyncio.Lock()))
        self.enterContext(patch.object(risk.cfg, "BINANCE_CONFIGURED", True))
        risk.invalidate()

    def _summary(self, margin="1000", wallet="1000", unreal="0", multi=False):
        return {
            "walletBalance": float(wallet),
            "availableBalance": float(wallet),
            "unrealizedProfit": float(unreal),
            "marginBalance": float(margin),
            "initialMargin": 0.0,
            "availableExact": str(wallet),
            "walletExact": str(wallet),
            "marginBalanceExact": str(margin),
            "unrealizedExact": str(unreal),
            "multiAssetsMargin": multi,
            "marginRatio": 0.0,
        }

    async def test_live_equity_adjusts_transfers_without_duplicating_trading_flows(self):
        await api.safety_limits(risk.Limits(equity_loss="50"))
        now = int(time.time() * 1000)
        initial_events = [
            {"tranId": "pre-1", "symbol": "", "incomeType": "TRANSFER", "income": "1000", "asset": "USDT", "time": now - 100},
        ]
        with patch.object(risk.exchange, "async_get_account_summary", return_value=self._summary("1000")), \
             patch.object(risk.exchange, "async_get_income_events", return_value=initial_events):
            started = await risk.start_equity_baseline("INICIAR EQUITY")
        self.assertEqual(started["status"], "verified")
        self.assertEqual(started["baseline_equity"], "1000")
        self.assertEqual(started["net_external_flow"], "0")
        self.assertEqual(started["loss"], "0")

        # Depósito +500, retiro -200 (flujo externo neto +300 -> base ajustada 1300).
        # Trading: -40 REALIZED_PNL, -1 COMMISSION, -0.5 FUNDING_FEE ya están en marginBalance=1258.5.
        later_events = [
            *initial_events,
            {"tranId": "t-dep", "symbol": "", "incomeType": "TRANSFER", "income": "500", "asset": "USDT", "time": now + 10},
            {"tranId": "t-wd", "symbol": "", "incomeType": "TRANSFER", "income": "-200", "asset": "USDT", "time": now + 20},
            {"tranId": "t-pnl", "symbol": "BTCUSDT", "incomeType": "REALIZED_PNL", "income": "-40", "asset": "USDT", "time": now + 30},
            {"tranId": "t-fee", "symbol": "BTCUSDT", "incomeType": "COMMISSION", "income": "-1", "asset": "USDT", "time": now + 31},
            {"tranId": "t-fnd", "symbol": "BTCUSDT", "incomeType": "FUNDING_FEE", "income": "-0.5", "asset": "USDT", "time": now + 32},
        ]
        with patch.object(risk.exchange, "async_get_income_events", return_value=later_events):
            status = await risk.verify_live_equity(self._summary("1258.5", wallet="1258.5"), force=True)
        self.assertEqual(status["status"], "verified")
        self.assertEqual(status["net_external_flow"], "300")
        self.assertEqual(status["adjusted_baseline"], "1300")
        self.assertEqual(status["loss"], "41.5")
        self.assertIsNone(status["reason"])

        # Pérdida adicional flotante de -8.5 -> marginBalance=1250 -> loss=50 == límite -> bloquea!
        with patch.object(risk.exchange, "async_get_income_events", return_value=later_events):
            blocked = await risk.verify_live_equity(self._summary("1250", wallet="1258.5", unreal="-8.5"), force=True)
        self.assertEqual(blocked["status"], "verified")
        self.assertEqual(blocked["loss"], "50")
        self.assertIn("alcanzada", blocked["reason"])

        with patch.object(risk.exchange, "async_get_account_summary", return_value=self._summary("1250")), \
             patch.object(risk.exchange, "async_get_income_events", return_value=later_events):
            with self.assertRaisesRegex(ValueError, "alcanzada"):
                await risk.check_grid("BTCUSDT", [(100, 1)], 90)

    async def test_live_equity_fails_closed_on_unclassified_flow_multi_asset_or_withdrawal_exceeding_base(self):
        await api.safety_limits(risk.Limits(equity_loss="50"))
        now = int(time.time() * 1000)
        with patch.object(risk.exchange, "async_get_account_summary", return_value=self._summary("1000")), \
             patch.object(risk.exchange, "async_get_income_events", return_value=[]):
            await risk.start_equity_baseline("INICIAR EQUITY")

        # Movimiento no clasificable
        with patch.object(risk.exchange, "async_get_income_events", return_value=[
            {"tranId": "x1", "symbol": "", "incomeType": "WELCOME_BONUS", "income": "10", "asset": "USDT", "time": now + 1},
        ]):
            res = await risk.verify_live_equity(self._summary("1010"), force=True)
        self.assertEqual(res["status"], "incomplete")
        self.assertIn("no clasificable", res["reason"])

        # Transferencia en otro activo
        with patch.object(risk.exchange, "async_get_income_events", return_value=[
            {"tranId": "x2", "symbol": "", "incomeType": "TRANSFER", "income": "1", "asset": "BNB", "time": now + 2},
        ]):
            res = await risk.verify_live_equity(self._summary("1000"), force=True)
        self.assertEqual(res["status"], "incomplete")
        self.assertIn("distinto de USDT", res["reason"])

        # Multi-asset margin activado
        with patch.object(risk.exchange, "async_get_income_events", return_value=[]):
            res = await risk.verify_live_equity(self._summary("1000", multi=True), force=True)
        self.assertEqual(res["status"], "incomplete")
        self.assertIn("activo único", res["reason"])

        # Retiro que supera la línea base
        with patch.object(risk.exchange, "async_get_income_events", return_value=[
            {"tranId": "x3", "symbol": "", "incomeType": "TRANSFER", "income": "-1000", "asset": "USDT", "time": now + 3},
        ]):
            res = await risk.verify_live_equity(self._summary("50"), force=True)
        self.assertEqual(res["status"], "incomplete")
        self.assertIn("retiros", res["reason"])

        # Error de lectura de ingresos
        with patch.object(risk.exchange, "async_get_income_events", side_effect=RuntimeError("timeout")):
            res = await risk.verify_live_equity(self._summary("1000"), force=True)
        self.assertEqual(res["status"], "incomplete")

    def test_income_pagination_fails_closed_on_same_millisecond_truncation(self):
        same_ms = [{"tranId": str(i), "symbol": "", "incomeType": "TRANSFER", "income": "1", "asset": "USDT", "time": 1000}
                   for i in range(1000)]
        with patch.object(risk.exchange.binance_client, "futures_income_history", return_value=same_ms):
            with self.assertRaisesRegex(RuntimeError, "truncado"):
                risk.exchange._sync_get_income_events(1000, 2000)
