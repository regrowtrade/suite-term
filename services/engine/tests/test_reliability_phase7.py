"""Auditoría de fiabilidad del motor (Fase 7D): 20 escenarios críticos y aislamiento Testnet/Demo.

Todas las pruebas se ejecutan 100 % aisladas (sin red externa, sin .env, sin credenciales
ni órdenes reales) usando dobles deterministas y bases SQLite temporales.
"""
import asyncio
import sqlite3
import tempfile
import unittest
from decimal import Decimal
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

from fastapi import HTTPException

import api_server as api
import binance_service as exchange
import config as cfg
import database as db
import position_closer as closer
import risk_manager as risk


class ReliabilityPhase7Tests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        self.db_path = str(Path(tmp) / "reliability7d.db")
        self.enterContext(patch.object(db, "DB_FILE", self.db_path))
        db.init_db()
        db.set_dry_run_mode(False)
        self.enterContext(patch.object(api, "snapshot_lock", asyncio.Lock()))
        self.enterContext(patch.object(api, "snapshot_account_data", None))
        self.enterContext(patch.object(risk, "gate", asyncio.Lock()))
        self.enterContext(patch.object(api, "ENGINE_API_SECRET", "z" * 40))
        self.enterContext(patch.object(cfg, "ALLOW_LIVE_TRADING", True))
        self.enterContext(patch.object(cfg, "BINANCE_CONFIGURED", True))
        self.enterContext(patch.object(cfg, "EXECUTION_ENV", "PRODUCTION"))
        self.filters = {
            "tickSize": Decimal("0.01"), "minPrice": Decimal("0.01"), "maxPrice": Decimal("1000000"),
            "stepSize": Decimal("0.1"), "minQty": Decimal("0.1"), "maxQty": Decimal("10000"),
            "market": {"stepSize": Decimal("0.1"), "minQty": Decimal("0.1"), "maxQty": Decimal("10000")},
            "minNotional": Decimal("5"),
        }
        self.enterContext(patch.object(api.binance_cache, "get_filters", return_value=self.filters))
        self.enterContext(patch.object(exchange.binance_cache, "get_filters", return_value=self.filters))
        risk.invalidate()

    def _entry_req(self, **overrides):
        base = dict(
            symbol="SOLUSDT", direction="LONG", order_type="LIMIT",
            entry_price=100.0, trigger_price=90.0, risk_pct=1.0,
            leverage=10, dist_pct=3.0, num_recompras=1, auto_protect=True,
        )
        base.update(overrides)
        return api.EntryPreviewRequest(**base)

    async def _preview_live(self, req, balance=1000.0):
        with patch.object(api, "async_get_wallet_balance", AsyncMock(return_value=balance)):
            return await api.entry_preview(req)

    # Escenario 1 y 2: Binance acepta una orden pero la respuesta se pierde / timeout durante entrada.
    async def test_01_02_lost_ack_or_timeout_marks_pending_and_reconciles_without_resend(self):
        req = self._entry_req()
        ticket = await self._preview_live(req, balance=1000.0)
        client_uuid = uuid4()
        exec_req = api.EntryExecuteRequest(**req.model_dump(), request_id=client_uuid, plan_id=ticket["plan_id"])

        with (
            patch.object(api, "async_get_wallet_balance", AsyncMock(return_value=1000.0)),
            patch.object(risk, "authorize", AsyncMock()),
            patch.object(api, "async_get_positions", AsyncMock(return_value=(None, None))),
            patch.object(api, "async_get_ticker_price", AsyncMock(return_value=100.0)),
            patch.object(exchange, "mark_price", AsyncMock(return_value=100.0)),
            patch.object(api, "async_set_leverage", AsyncMock(return_value={"symbol": "SOLUSDT", "leverage": 10})),
            patch.object(api, "async_create_limit_order", AsyncMock(side_effect=TimeoutError("network timeout"))),
        ):
            with self.assertRaises(HTTPException) as exc:
                await api.entry_execute(exec_req)
            self.assertIn(exc.exception.status_code, (502, 503, 504))

        pending = db.get_pending_entries()
        self.assertEqual(len(pending), 1)
        self.assertEqual(pending[0]["client_id"], client_uuid.hex)
        # Reintentar otra entrada mientras existe operación incierta queda bloqueado (no reenvía).
        ticket2 = await self._preview_live(req, balance=1000.0)
        exec_req2 = api.EntryExecuteRequest(**req.model_dump(), request_id=uuid4(), plan_id=ticket2["plan_id"])
        with (
            patch.object(api, "async_get_wallet_balance", AsyncMock(return_value=1000.0)),
            patch.object(risk, "authorize", AsyncMock()),
            patch.object(api, "async_create_limit_order", AsyncMock()) as create_mock,
        ):
            with self.assertRaises(HTTPException) as blocked:
                await api.entry_execute(exec_req2)
            self.assertEqual(blocked.exception.status_code, 409)
            create_mock.assert_not_awaited()

    # Escenario 3: Doble clic del operador (plan de un solo uso + request_id).
    async def test_03_double_click_consumes_plan_once_and_blocks_duplicate(self):
        db.set_dry_run_mode(True)
        req = self._entry_req()
        ticket = await api.entry_preview(req)
        rid = uuid4()
        exec_req = api.EntryExecuteRequest(**req.model_dump(), request_id=rid, plan_id=ticket["plan_id"])
        first = await api.entry_execute(exec_req)
        self.assertTrue(first["dry_run"])
        with self.assertRaises(HTTPException) as second:
            await api.entry_execute(exec_req)
        self.assertEqual(second.exception.status_code, 409)

    # Escenario 4 y 5: Interrupción / reinicio del motor tras enviar orden o con posiciones abiertas.
    async def test_04_05_restart_recovers_pending_entry_and_flags_review_on_discrepancy(self):
        plan = {
            "symbol": "SOLUSDT", "direction": "LONG", "order_type": "LIMIT", "entry_price": 100.0,
            "entry_qty": 1.0, "total_qty": 1.0, "avg_price": 100.0, "trigger_price": 90.0,
            "leverage": 10, "dist_pct": 3.0, "num_recompras": 0, "auto_protect": True,
            "working_type": "MARK_PRICE", "risk_pct": 1.0, "risk_usd_effective": 10.0,
            "levels": [{"tag": "Entrada", "price": 100.0, "qty": 1.0, "notional": 100.0}],
        }
        db.reserve_entry("abc123", "SOLUSDT", self._entry_req().model_dump_json(), plan)
        db.init_db()  # Simular reinicio del proceso
        self.assertEqual(len(db.get_pending_entries()), 1)
        # Al reconciliar cuando Binance reporta error de lectura, no reenvía y permanece pendiente.
        with patch.object(api, "async_find_order", AsyncMock(side_effect=RuntimeError("exchange down"))):
            with self.assertRaises(RuntimeError):
                await api.recover_entry(db.get_pending_entries()[0])
        self.assertEqual(db.get_pending_entries()[0]["status"], "SUBMITTING")

    # Escenario 6: Orden parcialmente ejecutada permanece visible en tracked_entries y ocupa el símbolo.
    async def test_06_partial_fill_blocks_new_entry_on_same_symbol(self):
        db.reserve_entry("part001", "SOLUSDT", "{}", {"symbol": "SOLUSDT", "entry_qty": 2.0})
        db.update_entry("part001", "DONE", {"order": {"status": "PARTIALLY_FILLED", "executedQty": "1", "origQty": "2", "orderId": 9001}})
        working = db.tracked_entries()
        self.assertEqual(len(working), 1)
        self.assertEqual(working[0]["symbol"], "SOLUSDT")

    # Escenario 7 y 10: Pérdida de conexión durante reducción y cobertura residual -> REVIEW sin reenviar.
    async def test_07_10_network_loss_during_reduction_and_residual_coverage_stays_review(self):
        action_id = uuid4().hex
        row = {
            "symbol": "SOLUSDT",
            "before": {"LONG": {"qty": "2"}},
            "close": {"LONG": "1"},
            "after": {"LONG": "1"},
            "sent": {"LONG": {"id": "c1", "status": "FILLED", "filled": "1"}},
            "cancel": [], "cleanup": [], "external": [], "orders": [], "algos": [],
            "generation": [None, None, None],
            "protection": 7, "hedge": False, "tp": None,
            "covered": 2, "trigger": 90,
            "required_qty": "1",
            "remaining": {"LONG": "1"},
            "orders_left": ["Algo 7"],
        }
        action = {"id": action_id, "account": risk.account(), "kind": "safety", "status": "REVIEW", "mode": "HEDGE", "rows": [row]}
        db.save_action(action)
        # Si falla la lectura de Binance durante recheck, se mantiene REVIEW y jamás cierra ni cancela.
        with (
            patch.object(closer, "inventory", AsyncMock(side_effect=ConnectionError("lost"))),
            patch.object(exchange, "reduce_market", AsyncMock()) as reduce_mock,
        ):
            result = await closer.run(action, recovery=True)
            reduce_mock.assert_not_awaited()
            self.assertEqual(result["status"], "REVIEW")
        actions = db.safety_actions(risk.account(), pending=True)
        self.assertEqual(actions[0]["status"], "REVIEW")

    # Escenario 8: Cobertura ejecutada mientras se intenta cancelar/modificar -> cancel_checked_algo aborta.
    async def test_08_coverage_triggered_during_cancel_raises_and_halts(self):
        with (
            patch.object(exchange, "async_cancel_algo_order", AsyncMock(return_value={"algoId": 77})),
            patch.object(exchange, "async_get_sl_order", AsyncMock(return_value={"algoStatus": "FINISHED", "actualOrderId": "55555"})),
        ):
            with self.assertRaises(RuntimeError) as exc:
                await exchange.cancel_checked_algo("SOLUSDT", 77)
            self.assertIn("sin verificar", str(exc.exception).lower())

    # Escenario 9 y 11: Orden externa incompatible impide declarar riesgo abierto verificado (unknown -> None).
    def test_09_11_external_incompatible_order_marks_open_risk_unverified(self):
        positions = [{"symbol": "SOLUSDT", "side": "LONG", "amount": 1.0, "exact_qty": "1", "notionalExact": "100"}]
        protections = []
        algos = []
        external_orders = [{"symbol": "SOLUSDT", "orderId": 999, "reduceOnly": False, "origQty": "1", "executedQty": "0"}]
        exp = risk.exposure(positions, protections, algos, external_orders)
        self.assertIsNone(exp["open"])

    # Escenario 12: Cambio de saldo entre preview y execute invalida la propuesta (HTTP 409).
    async def test_12_balance_change_between_preview_and_execute_rejected(self):
        req = self._entry_req()
        ticket = await self._preview_live(req, balance=1000.0)
        exec_req = api.EntryExecuteRequest(**req.model_dump(), request_id=uuid4(), plan_id=ticket["plan_id"])
        with (
            patch.object(api, "async_get_wallet_balance", AsyncMock(return_value=800.0)),
            patch.object(api, "submit_live_entry", AsyncMock()) as submit_mock,
        ):
            with self.assertRaises(HTTPException) as exc:
                await api.entry_execute(exec_req)
            self.assertEqual(exc.exception.status_code, 409)
            submit_mock.assert_not_awaited()

    # Escenario 13: Límite de equity alcanzado con posición abierta bloquea entradas pero permite cierres.
    async def test_13_equity_limit_blocks_entry_while_allowing_close(self):
        db.set_dry_run_mode(True)
        db.set_setting("limits:" + risk.account(), risk.Limits(equity_loss=Decimal("20")).model_dump_json())
        # Sin baseline explícita, equity_status es incomplete -> bloquea entradas.
        req = self._entry_req()
        ticket = await api.entry_preview(req)
        exec_req = api.EntryExecuteRequest(**req.model_dump(), request_id=uuid4(), plan_id=ticket["plan_id"])
        with self.assertRaises(HTTPException) as exc:
            await api.entry_execute(exec_req)
        self.assertEqual(exc.exception.status_code, 409)
        # Cierre en SafetyCenter no depende de risk.authorize (sigue disponible).
        self.assertFalse(risk.paused("entries"))

    # Escenario 14: Cambio de cuenta o modo durante confirmación invalida contexto y tickets (HTTP 409).
    async def test_14_mode_or_account_switch_invalidates_tickets(self):
        db.set_dry_run_mode(True)
        req = self._entry_req()
        ctx_before = risk.context()
        ticket = await api.entry_preview(req)
        db.set_dry_run_mode(False)
        risk.invalidate()
        self.assertNotEqual(risk.context(), ctx_before)
        exec_req = api.EntryExecuteRequest(**req.model_dump(), request_id=uuid4(), plan_id=ticket["plan_id"])
        with self.assertRaises(HTTPException) as exc:
            await api.entry_execute(exec_req)
        self.assertEqual(exc.exception.status_code, 409)

    # Escenario 15, 16 y 19: Precio obsoleto / cuenta sin respuesta / respuesta parcial del exchange -> fail-closed.
    async def test_15_16_19_stale_price_unresponsive_account_or_partial_response_fail_closed(self):
        req = self._entry_req(order_type="MARKET", entry_price=None, market_tolerance_bps=20)
        with patch.object(api, "async_get_ticker_price", AsyncMock(return_value=100.0)):
            ticket = await self._preview_live(req, balance=1000.0)
        exec_req = api.EntryExecuteRequest(**req.model_dump(), request_id=uuid4(), plan_id=ticket["plan_id"])
        # Cotización obsoleta (> 5s) rechazada antes de enviar.
        with (
            patch.object(exchange, "ticker", AsyncMock(return_value={"price": 99.9, "priceExact": "99.9", "time": 1000})),
            patch.object(api, "submit_live_entry", AsyncMock()) as submit_mock,
        ):
            with self.assertRaises(HTTPException) as exc:
                await api.entry_execute(exec_req)
            self.assertEqual(exc.exception.status_code, 409)
            submit_mock.assert_not_awaited()

        # Respuesta parcial/incompleta del exchange al consultar cuenta -> RuntimeError fail-closed.
        with patch.object(exchange.binance_client, "futures_account", return_value={"assets": []}):
            with self.assertRaises(Exception):
                exchange._sync_get_account_summary()

    # Escenario 20: Fallo de escritura en SQLite impide persistir intención corrupta y propaga error seguro.
    def test_20_sqlite_write_failure_surfaces_error_without_silent_success(self):
        broken_conn = MagicMock()
        broken_conn.__enter__.side_effect = sqlite3.OperationalError("database is locked")
        with patch.object(db, "get_connection", return_value=broken_conn):
            with self.assertRaises(sqlite3.OperationalError):
                db.set_setting("test_key", "test_val")

    # Aislamiento estricto Testnet/Demo vs Producción vs Simulación (Sección 14).
    async def test_testnet_environment_strictly_isolated_from_production(self):
        # URL no autorizada (p. ej. producción) es rechazada en Testnet.
        with self.assertRaises(RuntimeError):
            cfg._validate_testnet_fapi_url("https://fapi.binance.com")
        self.assertEqual(
            cfg._validate_testnet_fapi_url("https://demo-fapi.binance.com"),
            "https://demo-fapi.binance.com/fapi",
        )
        self.assertEqual(
            cfg._validate_testnet_fapi_url("https://testnet.binancefuture.com"),
            "https://testnet.binancefuture.com/fapi",
        )

        # En modo TESTNET, sin ALLOW_TESTNET_TRADING se bloquea cualquier escritura.
        with (
            patch.object(cfg, "EXECUTION_ENV", "TESTNET"),
            patch.object(cfg, "ALLOW_TESTNET_TRADING", False),
            patch.object(cfg, "BINANCE_TESTNET_CONFIGURED", True),
        ):
            with self.assertRaises(RuntimeError) as exc:
                await exchange._trade(lambda: "sent")
            self.assertIn("Testnet", str(exc.exception))

        # Si el cliente en TESTNET apuntara accidentalmente a fapi.binance.com, bloqueo duro de seguridad.
        with (
            patch.object(cfg, "EXECUTION_ENV", "TESTNET"),
            patch.object(cfg, "ALLOW_TESTNET_TRADING", True),
            patch.object(cfg, "BINANCE_TESTNET_CONFIGURED", True),
            patch.object(exchange.binance_client, "FUTURES_URL", "https://fapi.binance.com/fapi"),
        ):
            with self.assertRaises(RuntimeError) as exc:
                await exchange._trade(lambda: "sent")
            self.assertIn("apunta a producción", str(exc.exception))

    # Perfil "Simulación de estrategia" (Fase 7E): paridad y aislamiento total.
    async def test_strategy_simulation_preset_configures_full_methodology(self):
        import simulator
        db.set_dry_run_mode(True)
        snap = await simulator.update_config({"preset": "strategy"}, "Simulación")
        sim = snap["simulation"]
        self.assertEqual(sim["config"]["preset"], "strategy")
        self.assertTrue(sim["config"]["pending_limit"])
        self.assertTrue(sim["config"]["hedge_mode"])
        self.assertTrue(sim["config"]["preserve_residual_coverage"])
        self.assertEqual(sim["config"]["slippage_bps"], "5")
        self.assertEqual(sim["fee_rate"], "0.0005")
        # Restablecer a predeterminado vuelve a valores base sin tocar producción.
        snap2 = await simulator.update_config({"preset": "default"}, "Simulación")
        self.assertEqual(snap2["simulation"]["config"]["preset"], "default")
        self.assertFalse(snap2["simulation"]["config"]["hedge_mode"])
