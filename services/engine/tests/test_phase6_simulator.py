"""Pruebas offline de la simulación avanzada (Fase 6E).

Verifica LIMIT pendiente hasta cruce, llenado parcial, Hedge Mode virtual de dos patas,
trailing, descarga en break even + rearme, desmonte virtual, reducción parcial con cobertura
residual, comisiones/deslizamiento configurables y aislamiento absoluto de Binance.
"""
import time
from decimal import Decimal
from unittest.mock import AsyncMock, patch

import api_server as api
import simulator
from test_phase4 import SimulationFixture, SYMBOL


class Phase6AdvancedSimulationTests(SimulationFixture):
    async def test_pending_limit_waits_for_cross_and_supports_partial_fills_and_cancel(self):
        await simulator.update_config({"pending_limit": True, "partial_fill_pct": 50})
        res, preview = await self.open(order_type="LIMIT", entry_price=100, trigger_price=90, num_recompras=0)
        self.assertTrue(res["simulation"]["pending"])
        self.assertFalse(res["simulation"]["opened"])
        snap = await api.build_live_snapshot()
        self.assertEqual(snap["positions"][0]["phase"], "PENDING_ENTRY")
        self.assertIsNone(snap["positions"][0]["long"])
        self.assertLess(snap["account"]["availableBalance"], 1000)

        now = int(time.time() * 1000) + 100
        # Precio por encima del límite LONG (101 > 100): NO debe llenar.
        events = await simulator.process_quotes([{"symbol": SYMBOL, "price": "101", "time": now}])
        self.assertEqual(events, [])
        self.assertIsNone((await api.build_live_snapshot())["positions"][0]["long"])

        # Precio cruza el límite (99.5 <= 100): llena 50 % (PARTIALLY_FILLED).
        events = await simulator.process_quotes([{"symbol": SYMBOL, "price": "99.5", "time": now + 10}])
        self.assertTrue(any(e["payload"]["event"] == "SIM_LIMIT_ENTRY_FILLED" for e in events))
        snap = await api.build_live_snapshot()
        self.assertEqual(snap["positions"][0]["long"]["amount"], preview["entry_qty"] / 2)
        entry_order = next(o for o in snap["simulation"]["open_orders"] if o["role"] == "entry")
        self.assertEqual(entry_order["status"], "PARTIALLY_FILLED")

        # Segundo tick en cruce completa el 100 % restante.
        await simulator.process_quotes([{"symbol": SYMBOL, "price": "99.4", "time": now + 20}])
        snap = await api.build_live_snapshot()
        self.assertEqual(snap["positions"][0]["long"]["amount"], preview["entry_qty"])

        # Cancelación de otra LIMIT pendiente libera el símbolo.
        res2, _ = await self.open(symbol="ETHUSDT", order_type="LIMIT", entry_price=100, trigger_price=90, num_recompras=0)
        order_id = res2["simulation"]["order"]["id"]
        canceled = await api.api_simulation_cancel_order(order_id)
        self.assertTrue(canceled["ok"])

    async def test_virtual_hedge_mode_opens_opposite_leg_and_supports_dismantle(self):
        await simulator.update_config({"hedge_mode": True, "slippage_bps": 10})
        with patch.object(api, "async_get_ticker_price", AsyncMock(return_value=100.0)):
            await self.open(order_type="MARKET", entry_price=None, trigger_price=90, num_recompras=1)
        now = int(time.time() * 1000) + 500
        # Cruza gatillo 90: abre pata SHORT contraria en lugar de cerrar como stop.
        events = await simulator.process_quotes([{"symbol": SYMBOL, "price": "89.5", "time": now}])
        self.assertTrue(any(e["payload"]["event"] == "SIM_HEDGE_TRIGGERED" for e in events))
        snap = await api.build_live_snapshot()
        pos = snap["positions"][0]
        self.assertEqual(pos["phase"], "HEDGED")
        self.assertIsNotNone(pos["long"])
        self.assertIsNotNone(pos["short"])
        self.assertEqual(pos["long"]["amount"], pos["short"]["amount"])
        # Exposición neta = 0 en cobertura 1:1, bruta > 0.
        self.assertEqual(Decimal(snap["safety"]["exposure"]["net"]), Decimal("0"))
        self.assertGreater(Decimal(snap["safety"]["exposure"]["gross"]), Decimal("0"))

        # Desmonte virtual vía endpoints reutilizados /api/hedge/preview y /api/hedge/start.
        req = api.HedgeRequest(symbol=SYMBOL, lado="short", pct=25, precio_inicio=88.0, perdida_max_usd=15.0)
        h_preview = await api.api_hedge_preview(req)
        self.assertTrue(h_preview["valid"])
        started = await api.api_hedge_start(req.model_copy(update={"plan_id": h_preview["plan_id"]}))
        self.assertTrue(started["dry_run"])
        snap = await api.build_live_snapshot()
        self.assertEqual(snap["positions"][0]["phase"], "DISMANTLING")

        # Tick a 88 llena primer nivel de la grilla de desmonte y reduce la pata SHORT.
        events = await simulator.process_quotes([{"symbol": SYMBOL, "price": "88", "time": now + 10}])
        self.assertTrue(any(e["payload"]["event"] == "SIM_HEDGE_GRID_FILLED" for e in events))
        after_grid = (await api.build_live_snapshot())["positions"][0]
        self.assertLess(after_grid["short"]["amount"], pos["short"]["amount"])

        # Abortar desmonte virtual conserva posiciones y cancela grilla.
        aborted = await api.api_hedge_abort(SYMBOL)
        self.assertEqual(aborted["failures"], [])

    async def test_trailing_unload_be_rearm_and_residual_coverage(self):
        # 1. Trailing virtual a +1.2R -> mueve cobertura a +1.0R
        await self.open(num_recompras=0, trailing=True)
        now = int(time.time() * 1000) + 100
        # Entrada 100, trigger 90 -> R=10 -> +1.2R = 112 -> mueve trigger a 110 (+1R)
        events = await simulator.process_quotes([{"symbol": SYMBOL, "price": "112", "time": now}])
        self.assertTrue(any(e["payload"]["event"] == "SIM_TRAILING_MOVED" for e in events))
        pos = (await api.build_live_snapshot())["positions"][0]
        self.assertEqual(pos["protection"]["trigger_price"], 110.0)
        # Retroceso a 110 cierra por trailing en ganancia!
        events = await simulator.process_quotes([{"symbol": SYMBOL, "price": "110", "time": now + 10}])
        self.assertTrue(any(e["payload"]["event"] == "SIM_CLOSE_TRAILING_SL" for e in events))

        # 2. Descarga en break even + rearme tras recompra
        await self.open(symbol="ETHUSDT", num_recompras=1, unload=True)
        t2 = int(time.time() * 1000) + 500
        await simulator.process_quotes([{"symbol": "ETHUSDT", "price": "96", "time": t2}])
        before_be = next(p for p in (await api.build_live_snapshot())["positions"] if p["symbol"] == "ETHUSDT")
        self.assertGreater(before_be["long"]["amount"], before_be["protection"]["entry_qty"])
        events = await simulator.process_quotes([{"symbol": "ETHUSDT", "price": "100", "time": t2 + 10}])
        self.assertTrue(any(e["payload"]["event"] == "SIM_UNLOAD_BE" for e in events))
        after_be = next(p for p in (await api.build_live_snapshot())["positions"] if p["symbol"] == "ETHUSDT")
        self.assertEqual(after_be["long"]["amount"], after_be["protection"]["entry_qty"])

        # 3. Cobertura residual tras reducción parcial + reconciliación manual virtual
        await simulator.update_config({"preserve_residual_coverage": True})
        await simulator.process_quotes([{"symbol": "ETHUSDT", "price": "101", "time": t2 + 20}])
        close_plan = await simulator.preview_close({"scope": "LEG", "symbol": "ETHUSDT", "leg": "LONG", "percent": 50})
        await simulator.execute_close(close_plan["rows"], scope="LEG")
        review_pos = next(p for p in (await api.build_live_snapshot())["positions"] if p["symbol"] == "ETHUSDT")
        self.assertEqual(review_pos["phase"], "REVIEW")
        self.assertGreater(review_pos["protection"]["total_qty"], review_pos["long"]["amount"])
        await api.api_simulation_sync_residual("ETHUSDT")
        synced = next(p for p in (await api.build_live_snapshot())["positions"] if p["symbol"] == "ETHUSDT")
        self.assertEqual(synced["phase"], "PROTECTED")
        self.assertEqual(synced["protection"]["total_qty"], synced["long"]["amount"])

    async def test_simulator_never_imports_or_calls_binance_service(self):
        self.assertNotIn("binance_service", simulator.__dict__)
        with patch.object(api.exchange, "async_create_market_order", side_effect=AssertionError("Prohibido Binance")), \
             patch.object(api, "async_get_ticker_price", AsyncMock(return_value=100.0)):
            await simulator.update_config({"fee_rate": 0.001, "slippage_bps": 15})
            res, _ = await self.open(order_type="MARKET", entry_price=None, trigger_price=90, num_recompras=0)
            self.assertTrue(res["dry_run"])
