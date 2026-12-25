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

    async def test_tick_can_exceed_target_and_is_disclosed(self):
        req = self.req.model_copy(update=dict(sizing_mode="by_size", num_recompras=0,
                                               margin_usdt=10, risk_pct=0.1001))
        estimate = await api.entry_estimate(req, risk.context())
        summary = estimate["summary"]
        self.assertEqual(Decimal(summary["target"]), Decimal("1.001"))
        self.assertEqual(Decimal(summary["risk"]), Decimal("1.01"))
        self.assertTrue(summary["over_target"])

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
