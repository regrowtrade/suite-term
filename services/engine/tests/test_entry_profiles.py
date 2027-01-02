import asyncio
import tempfile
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
import entry_profiles as profiles
import risk_manager as risk


class TicketTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(db, "DB_FILE", str(Path(tmp) / "offline.db")))
        db.init_db()
        db.set_dry_run_mode(True)
        self.enterContext(patch.object(api, "snapshot_lock", asyncio.Lock()))
        self.enterContext(patch.object(api, "snapshot_account_data", None))
        self.enterContext(patch.object(risk, "gate", asyncio.Lock()))
        self.enterContext(patch.object(api, "ENGINE_API_SECRET", "x" * 40))
        self.enterContext(patch.object(api.binance_cache, "get_filters", return_value={
            "tickSize": Decimal("0.01"), "stepSize": Decimal("0.1"),
            "minQty": Decimal("0.1"), "minNotional": Decimal("5")}))
        risk.invalidate()
        self.profile = dict(id=str(uuid4()), name="  Mi   perfil ", sizing_mode="by_trigger",
                            order_type="LIMIT", risk_pct=1, dist_pct=3, num_recompras=2,
                            leverage=10, working_type="MARK_PRICE", trailing=False, unload=True)
        self.req = api.EntryPreviewRequest(symbol="TESTUSDT", direction="LONG", entry_price=100,
                                          trigger_price=90, risk_pct=1)

    async def test_profile_roundtrip_revision_and_delete(self):
        before = risk.settings()
        initial = profiles.Profiles(revision=0, items=[self.profile])
        saved = await api.save_profiles(initial)
        self.assertEqual(saved.items[0].name, "Mi perfil")
        db.init_db()
        self.assertEqual((await api.build_live_snapshot())["profiles"], saved.model_dump(mode="json"))
        with self.assertRaises(HTTPException) as stale:
            await api.save_profiles(initial)
        self.assertEqual(stale.exception.status_code, 409)
        saved.items[0].name = "Actualizado"
        edited = await api.save_profiles(saved)
        self.assertEqual(profiles.read().items[0].name, "Actualizado")
        await api.save_profiles(profiles.Profiles(revision=edited.revision, items=[]))
        self.assertEqual(profiles.read().items, [])
        self.assertEqual(risk.settings(), before)
        self.assertFalse(db.get_pending_entries())

    async def test_profiles_isolated_by_engine_account_and_mode(self):
        await api.save_profiles(profiles.Profiles(revision=0, items=[self.profile]))
        db.set_dry_run_mode(False)
        self.assertFalse(profiles.read().items)
        await api.save_profiles(profiles.Profiles(revision=0, items=[self.profile]))
        with patch.object(risk, "LIVE_ACCOUNT", "offline-alternative"):
            self.assertFalse(profiles.read().items)
        db.set_dry_run_mode(True)
        self.assertEqual(profiles.read().revision, 1)

    async def test_unreadable_profiles_preserve_safety_and_do_not_overwrite(self):
        key = "profiles:" + risk.account()
        db.set_setting(key, "invalid")
        snap = await api.build_live_snapshot()
        self.assertIsNone(snap["profiles"])
        self.assertTrue(snap["fresh"])
        self.assertEqual(snap["safety"]["context"], risk.context())
        with self.assertRaises(HTTPException):
            await api.save_profiles(profiles.Profiles(revision=0, items=[]))
        self.assertEqual(db.get_setting(key), "invalid")

    def test_forbidden_fields_bad_limits_and_duplicates(self):
        for key, value in (("direction", "SHORT"), ("symbol", "TESTUSDT"), ("entry_price", 10),
                           ("auto_protect", False), ("dry_run", False), ("plan_id", "x"),
                           ("name", " "), ("num_recompras", 0), ("trailing", 1), ("risk_pct", 0),
                           ("risk_pct", float("nan")), ("leverage", 126), ("leverage", True)):
            with self.subTest(key=key), self.assertRaises(ValidationError):
                profiles.Profile(**{**self.profile, key: value})
        for extra in (dict(name="Mi PERFIL", id=str(uuid4())), dict(name="Copia")):
            with self.assertRaises(ValidationError):
                profiles.Profiles(revision=0, items=[self.profile, {**self.profile, **extra}])

    def test_routes_require_auth_and_current_session(self):
        client = TestClient(api.app)
        for send, route, body in ((client.put, "profiles", dict(revision=0, items=[self.profile])),
                                  (client.post, "estimate", self.req.model_dump())):
            url = "/api/entry/" + route
            self.assertEqual(send(url, json=body).status_code, 401)
            headers = {"Authorization": "Bearer " + "x" * 40, "X-Execution-Context": "old"}
            self.assertEqual(send(url, json=body, headers=headers).status_code, 409)
            headers["X-Execution-Context"] = risk.context()
            self.assertEqual(send(url, json=body, headers=headers).status_code, 200)

    async def test_estimate_has_no_authority_and_shares_normalized_budget(self):
        with patch.object(api, "submit_live_entry", AsyncMock()) as submit:
            estimate = await api.entry_estimate(self.req, risk.context())
            self.assertNotIn("plan_id", estimate)
            self.assertFalse(risk._plans)
            preview = await api.entry_preview(self.req)
            self.assertEqual(preview["summary"], estimate["summary"])
            cost = sum(Decimal(str(x["price"])) * Decimal(str(x["qty"])) for x in estimate["levels"])
            hedge = Decimal("1.2") * 90
            self.assertEqual(Decimal(estimate["summary"]["risk"]), cost - hedge)
            self.assertEqual(Decimal(estimate["summary"]["gross"]), cost + hedge)
            self.assertEqual(Decimal(estimate["summary"]["margin"]), (cost + hedge) / 10)
            self.assertEqual(Decimal(estimate["summary"]["initial_margin"]), 3)
            self.assertEqual(Decimal(estimate["summary"]["target"]), 10)
            self.assertFalse(estimate["summary"]["over_target"])
            submit.assert_not_awaited()

    async def test_tick_rounds_towards_target(self):
        req = self.req.model_copy(update=dict(sizing_mode="by_size", num_recompras=0,
                                               margin_usdt=10, risk_pct=0.1001))
        estimate = await api.entry_estimate(req, risk.context())
        summary = estimate["summary"]
        self.assertEqual(Decimal(summary["target"]), Decimal("1.001"))
        self.assertEqual(Decimal(summary["risk"]), Decimal("1.00"))
        self.assertFalse(summary["over_target"])

    async def test_notional_with_rebuys_respects_risk(self):
        req = self.req.model_copy(update=dict(sizing_mode="by_notional", notional_usdt=200,
                                               num_recompras=2, dist_pct=1, risk_pct=1))
        plan = await api._compute_entry_plan(req, balance=100)
        self.assertFalse(plan["valid"])
        self.assertEqual(plan["mode"], "by_notional")
        self.assertEqual(plan["entry_notional"], 200)
        maximum = plan["max_initial_notional_by_risk"]
        self.assertGreater(maximum, 0)
        self.assertLess(maximum, 200)
        valid = await api._compute_entry_plan(req.model_copy(update={"notional_usdt": maximum}), balance=100)
        self.assertTrue(valid["valid"], valid["errors"])
        self.assertFalse(risk.entry_summary(valid)["over_target"])

    async def test_unprotected_margin_has_no_confirmed_risk(self):
        req = self.req.model_copy(update=dict(auto_protect=False, sizing_mode="by_size",
                                               margin_usdt=10, num_recompras=0))
        summary = (await api.entry_estimate(req, risk.context()))["summary"]
        self.assertIsNone(summary["risk"])
        self.assertEqual(Decimal(summary["margin"]), 10)
        self.assertEqual(Decimal(summary["gross"]), 100)

    async def test_short_by_margin_market_and_changed_parameters(self):
        req = self.req.model_copy(update=dict(direction="SHORT", sizing_mode="by_size", order_type="MARKET",
                                               entry_price=None, trigger_price=None, margin_usdt=3))
        with (patch.object(api, "async_get_ticker_price", AsyncMock(return_value=100)),
              patch.object(api, "submit_live_entry", AsyncMock()) as send):
            estimate = await api.entry_estimate(req, risk.context())
            self.assertEqual([x["qty"] for x in estimate["levels"]], [0.3, 0.3, 0.6])
            self.assertGreater(estimate["trigger_price"], max(x["price"] for x in estimate["levels"]))
            cost = sum(Decimal(str(x["price"])) * Decimal(str(x["qty"])) for x in estimate["levels"])
            opposite = Decimal(str(estimate["trigger_price"])) * Decimal("1.2")
            self.assertEqual(Decimal(estimate["summary"]["risk"]), opposite - cost)
            self.assertEqual(Decimal(estimate["summary"]["gross"]), opposite + cost)
            ticket = await api.entry_preview(req)
            self.assertEqual(ticket["summary"], estimate["summary"])
            changed = api.EntryExecuteRequest(**req.model_dump(), request_id=uuid4(), plan_id=ticket["plan_id"])
            changed.leverage = 12
            with self.assertRaises(HTTPException) as rejected:
                await api.entry_execute(changed)
            self.assertEqual(rejected.exception.status_code, 409)
            self.assertNotIn(ticket["plan_id"], risk._plans)
            send.assert_not_awaited()

    async def test_stale_or_changed_session_cannot_publish_estimate(self):
        with patch.object(api, "build_live_snapshot", AsyncMock(return_value={"fresh": False})):
            with self.assertRaises(HTTPException):
                await api.entry_estimate(self.req, risk.context())
        with patch.object(api, "_compute_entry_plan", AsyncMock(side_effect=lambda *a, **k: risk.invalidate())):
            with self.assertRaises(HTTPException):
                await api.entry_estimate(self.req, risk.context())

    async def test_risk_usdt_validated_by_backend_and_profile_default_id(self):
        req = self.req.model_copy(update=dict(risk_usdt=15.0))
        estimate = await api.entry_estimate(req, risk.context())
        self.assertEqual(estimate["risk_usdt"], 15.0)
        self.assertEqual(Decimal(estimate["summary"]["target"]), Decimal("15"))
        # Exceder el 50 % del saldo (500 USDT sobre 1000) debe rechazarse con HTTP 400.
        over = self.req.model_copy(update=dict(risk_usdt=501.0))
        with self.assertRaises(HTTPException) as exc:
            await api.entry_estimate(over, risk.context())
        self.assertEqual(exc.exception.status_code, 400)
        # default_id válido se persiste; default_id inexistente se rechaza.
        pid = uuid4()
        profile = dict(id=pid, name="Base", order_type="LIMIT", sizing_mode="by_trigger",
                       risk_pct=1.0, leverage=10, dist_pct=3.0, num_recompras=2,
                       working_type="MARK_PRICE", trailing=False, unload=False)
        saved = profiles.save(profiles.Profiles(revision=0, items=[profile], default_id=pid))
        self.assertEqual(saved.default_id, pid)
        with self.assertRaises(Exception):
            profiles.Profiles(revision=1, items=[profile], default_id=uuid4())

    async def test_usdt_profile_persists_fixed_amount_across_balance_changes_and_restart(self):
        # Perfil fijo de 25 USDT guardado y recargado tras reinicio: nunca se convierte a porcentaje.
        pid = uuid4()
        usdt_profile = dict(
            id=pid, name="Fijo 25 USDT", order_type="LIMIT", sizing_mode="by_trigger",
            risk_unit="USDT", risk_value=25.0, leverage=10, dist_pct=3.0, num_recompras=2,
            working_type="MARK_PRICE", trailing=False, unload=False,
        )
        saved = await api.save_profiles(profiles.Profiles(revision=0, items=[usdt_profile], default_id=pid))
        self.assertEqual(saved.items[0].risk_unit, "USDT")
        self.assertEqual(saved.items[0].risk_value, 25.0)
        self.assertIsNone(saved.items[0].risk_pct)

        # Persistencia después de reiniciar la DB.
        db.init_db()
        reloaded = profiles.read()
        self.assertEqual(reloaded.items[0].risk_unit, "USDT")
        self.assertEqual(reloaded.items[0].risk_value, 25.0)
        self.assertIsNone(reloaded.items[0].risk_pct)

        # Duplicación de perfil monetario conserva unidad y valor.
        dup = reloaded.items[0].model_copy(update={"id": uuid4(), "name": "Fijo 25 copia"})
        saved2 = await api.save_profiles(profiles.Profiles(revision=reloaded.revision, items=[reloaded.items[0], dup]))
        self.assertEqual(saved2.items[1].risk_unit, "USDT")
        self.assertEqual(saved2.items[1].risk_value, 25.0)
        self.assertIsNone(saved2.items[1].risk_pct)

        # Evaluar el mismo perfil fijo de 25 USDT con saldos de 1000, 2000 y 500 USDT.
        for bal, expected_pct in ((1000.0, 2.5), (2000.0, 1.25), (500.0, 5.0)):
            req = api.EntryPreviewRequest(
                symbol="ETHUSDT", direction="LONG", entry_price=100, trigger_price=90,
                risk_unit="USDT", risk_usdt=reloaded.items[0].risk_value,
            )
            plan = await api._compute_entry_plan(req, balance=bal)
            summary = risk.entry_summary(plan)
            self.assertEqual(plan["risk_unit"], "USDT")
            self.assertEqual(plan["risk_usdt"], 25.0)
            self.assertAlmostEqual(plan["risk_pct"], expected_pct, places=6)
            self.assertEqual(Decimal(summary["target"]), Decimal("25"))
            self.assertEqual(summary["risk_unit"], "USDT")
            self.assertEqual(Decimal(summary["rounding_diff"]), Decimal(summary["risk"]) - Decimal("25"))

        # Perfil porcentual (2.5%) sí escala con el saldo (1000 -> 25, 2000 -> 50).
        for bal, expected_target in ((1000.0, Decimal("25")), (2000.0, Decimal("50"))):
            req = api.EntryPreviewRequest(
                symbol="SOLUSDT", direction="LONG", entry_price=100, trigger_price=90,
                risk_unit="PERCENT", risk_pct=2.5,
            )
            plan = await api._compute_entry_plan(req, balance=bal)
            summary = risk.entry_summary(plan)
            self.assertEqual(plan["risk_unit"], "PERCENT")
            self.assertEqual(Decimal(summary["target"]), expected_target)

        # Saldo insuficiente: 25 USDT sobre 40 USDT supera el 50 % (20 USDT) -> HTTP 400.
        with self.assertRaises(HTTPException) as low_bal:
            await api._compute_entry_plan(
                api.EntryPreviewRequest(
                    symbol="BTCUSDT", direction="LONG", entry_price=100, trigger_price=90,
                    risk_unit="USDT", risk_usdt=25.0,
                ),
                balance=40.0,
            )
        self.assertEqual(low_bal.exception.status_code, 400)

        # Límite de riesgo autorizado por operación (10 USDT) bloquea un perfil fijo de 25 USDT.
        db.set_setting("limits:" + risk.account(), risk.Limits(trade=Decimal("10")).model_dump_json())
        plan_25 = await api._compute_entry_plan(
            api.EntryPreviewRequest(
                symbol="BTCUSDT", direction="LONG", entry_price=100, trigger_price=90,
                risk_unit="USDT", risk_usdt=25.0,
            ),
            balance=1000.0,
        )
        with self.assertRaises(HTTPException) as cap_exc:
            await risk.authorize(plan_25)
        self.assertEqual(cap_exc.exception.status_code, 409)

    async def test_legacy_profile_without_risk_unit_migrates_compatibly(self):
        legacy_json = (
            '{"revision":3,"items":[{"id":"11111111-1111-4111-8111-111111111111",'
            '"name":"Legacy 2%","order_type":"LIMIT","sizing_mode":"by_trigger",'
            '"risk_pct":2,"leverage":10,"dist_pct":3,"num_recompras":1,'
            '"working_type":"MARK_PRICE","trailing":false,"unload":false}]}'
        )
        db.set_setting("profiles:" + risk.account(), legacy_json)
        loaded = profiles.read()
        self.assertIsNotNone(loaded)
        self.assertEqual(loaded.revision, 3)
        self.assertEqual(loaded.items[0].risk_unit, "PERCENT")
        self.assertEqual(loaded.items[0].risk_value, 2.0)
        self.assertEqual(loaded.items[0].risk_pct, 2.0)

    async def test_session_klines_paginates_from_utc_midnight_with_quote_volume(self):
        import binance_service as bs
        # Simular 1m a las 16:00 UTC (960 velas desde 00:00 UTC) cuando el visual pide 240.
        day_start = 1700006400  # 2023-11-15 00:00:00 UTC (múltiplo exacto de 86400)
        assert day_start % 86400 == 0
        end_sec = day_start + 959 * 60

        def make_row(ts_sec, price, vol):
            return [ts_sec * 1000, str(price), str(price + 1), str(price - 1), str(price),
                    str(vol), (ts_sec + 59) * 1000, str(price * vol)]

        def fake_futures_klines(**params):
            lim = params.get("limit", 240)
            st = params.get("startTime")
            et = params.get("endTime")
            if st is None:
                # Últimas 240 velas hasta end_sec
                first = end_sec - (lim - 1) * 60
                return [make_row(first + i * 60, 100.0 + (i % 5), 10.0) for i in range(lim)]
            start_s = st // 1000
            stop_s = et // 1000 if et is not None else end_sec
            rows = []
            cur = start_s
            while cur <= stop_s and len(rows) < lim:
                rows.append(make_row(cur, 100.0, 10.0))
                cur += 60
            return rows

        with patch.object(bs.binance_client, "futures_klines", side_effect=fake_futures_klines):
            res = bs._sync_get_session_klines(
                "BTCUSDT", "1m", limit=240,
                session_start_ms=day_start * 1000, end_time_ms=end_sec * 1000,
            )
        self.assertTrue(res["session_complete"])
        self.assertFalse(res["has_gaps"])
        self.assertEqual(res["vwap_method"], "quote_volume")
        self.assertEqual(len(res["candles"]), 240)
        self.assertEqual(len(res["session_candles"]), 960)
        self.assertEqual(res["session_candles"][0]["time"], day_start)
        self.assertEqual(res["session_candles"][-1]["time"], end_sec)
        self.assertGreater(res["session_candles"][0]["quote_volume"], 0)
