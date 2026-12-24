import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException
from fastapi.testclient import TestClient

import api_server as api
import binance_service as exchange
import database as db
import order_center as orders
import risk_manager as risk


SYMBOL = "TESTUSDT"
NOW = int(time.time() * 1000)


def raw_order(order_id, **values):
    return {
        "symbol": SYMBOL, "orderId": order_id, "clientOrderId": f"c-{order_id}",
        "side": "BUY", "positionSide": "LONG", "type": "LIMIT", "status": "NEW",
        "origQty": "2", "executedQty": "0", "price": "100", "avgPrice": "0",
        "reduceOnly": False, "closePosition": False, "time": NOW - 5000, "updateTime": NOW,
        **values,
    }


def raw_algo(algo_id, **values):
    return {
        "symbol": SYMBOL, "algoId": algo_id, "clientAlgoId": f"a-{algo_id}",
        "orderType": "STOP_MARKET", "algoStatus": "NEW", "side": "SELL", "positionSide": "SHORT",
        "triggerPrice": "90", "quantity": "4", "workingType": "MARK_PRICE",
        "reduceOnly": False, "closePosition": False, "bookTime": NOW - 4000, "updateTime": NOW,
        **values,
    }


class OrderCenterTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(db, "DB_FILE", str(Path(folder) / "orders.db")))
        db.init_db()
        db.set_dry_run_mode(True)
        risk.invalidate()
        self.enterContext(patch.object(orders, "BINANCE_CONFIGURED", True))
        self.enterContext(patch.object(orders.exchange.binance_cache, "get_filters", return_value={"tickSize": 1}))

    def test_classifies_own_and_external_without_hiding_unknowns(self):
        protection = {
            "entry_order_ids": [101], "recompra_order_ids": [102, 103], "protection_order_id": 201,
            "pending_order": "stop:pending-stop",
        }
        hedge = {"order_ids": [104], "tp_order_id": 106, "sl_order_id": 202}
        tp = {"order_id": 107, "pending_client_id": None}
        entries = [
            {"client_id": "c-101", "status": "DONE", "updated_at": "2026-01-01T00:00:00",
             "order_id": 101, "order_status": "PARTIALLY_FILLED", "executed_qty": "1", "quantity": "2"},
            {"client_id": "c-rejected", "status": "REJECTED", "updated_at": "2026-01-01T00:00:01",
             "order_id": None, "order_status": None, "executed_qty": None, "quantity": None},
        ]
        open_orders = [
            raw_order(101, status="PARTIALLY_FILLED", executedQty="1", avgPrice="100.5"),
            raw_order(102),
            raw_order(104, side="SELL", positionSide="SHORT"),
            raw_order(107, side="SELL", reduceOnly=True),
            raw_order(900, clientOrderId="manual-order", reduceOnly=None),
        ]
        open_algos = [
            raw_algo(201),
            raw_algo(202),
            raw_algo(203, clientAlgoId="manual-stop"),
            raw_algo(204, clientAlgoId="pending-stop"),
        ]
        history_orders = [
            raw_order(101, status="PARTIALLY_FILLED", executedQty="1"),
            raw_order(103, status="CANCELED", updateTime=NOW - 1000),
            raw_order(908, clientOrderId="manual-old", status="FILLED", executedQty="2", avgPrice="99"),
        ]
        history_algos = [
            raw_algo(205, clientAlgoId="manual-old-stop", algoStatus="CANCELED", updateTime=NOW - 500),
        ]
        result = orders.classify_orders(
            SYMBOL, open_orders, open_algos, history_orders, history_algos,
            protection=protection, hedge=hedge, tp=tp, entries=entries,
        )
        by_id = {item["id"]: item for item in result["open_orders"]}
        self.assertEqual(by_id[101]["role"], "entry")
        self.assertEqual(by_id[101]["owner"], "own")
        self.assertEqual(by_id[101]["status"], "PARTIALLY_FILLED")
        self.assertEqual((by_id[101]["executed_qty"], by_id[101]["quantity"]), ("1", "2"))
        self.assertEqual(by_id[102]["role"], "rebuy")
        self.assertEqual(by_id[104]["role"], "grid")
        self.assertEqual(by_id[107]["role"], "tp")
        self.assertEqual(by_id[900]["owner"], "external")
        self.assertEqual(by_id[900]["role"], "external")
        self.assertEqual(by_id[900]["role_label"], "Externa")
        self.assertIsNone(by_id[900]["reduce_only"])
        algos = {item["id"]: item for item in result["open_algos"]}
        self.assertEqual(algos[201]["role"], "coverage")
        self.assertEqual(algos[202]["role"], "hedge_sl")
        self.assertEqual(algos[203]["owner"], "external")
        self.assertEqual(algos[204]["role"], "coverage")
        self.assertEqual(algos[204]["owner"], "own")
        history = {item["id"]: item for item in result["history"]}
        self.assertNotIn(101, history)
        self.assertEqual(history[103]["role"], "rebuy")
        self.assertEqual(history[908]["owner"], "external")
        self.assertEqual(history[205]["status"], "CANCELED")
        self.assertEqual([row["status"] for row in result["entries"]], ["DONE", "REJECTED"])
        self.assertEqual(result["entries"][0]["order_id"], 101)
        # Una respuesta con otro símbolo o forma inesperada no se presenta como lista vacía.
        with self.assertRaises(RuntimeError):
            orders.classify_orders(SYMBOL, [raw_order(1, symbol="OTHERUSDT")], [], [], [])
        with self.assertRaises(RuntimeError):
            orders.classify_orders(SYMBOL, {}, [], [], [])

    async def test_fetch_reads_binance_and_returns_authoritative_order_book(self):
        db.set_dry_run_mode(False)
        db.save_protection(SYMBOL, "LONG", 1, 10, 3, 1, 100, 2, 4, 98.5, 90, [101], [102, 103], 201, "MARK_PRICE")
        db.save_tp_monitor(SYMBOL, 2, "LONG", "manual")
        db.update_tp_monitor(SYMBOL, 107, 100)
        db.reserve_entry("a" * 32, SYMBOL, "{}", {})
        db.update_entry("a" * 32, "DONE", {"order": {
            "orderId": 101, "status": "PARTIALLY_FILLED", "executedQty": "1", "origQty": "2",
        }})
        open_orders = [raw_order(101, status="PARTIALLY_FILLED", executedQty="1"), raw_order(900)]
        with (
            patch.object(orders.exchange, "async_get_all_open_orders", AsyncMock(return_value=open_orders)) as open_mock,
            patch.object(orders.exchange, "async_open_algos", AsyncMock(return_value=[raw_algo(201), raw_algo(203)])),
            patch.object(orders.exchange, "async_get_all_orders", AsyncMock(return_value=[raw_order(103, status="CANCELED")])),
            patch.object(orders.exchange, "async_get_all_algo_orders", AsyncMock(return_value=[])),
        ):
            data = await orders.fetch_symbol_orders(SYMBOL)
            self.assertFalse(data["dry_run"])
            self.assertEqual(data["symbol"], SYMBOL)
            self.assertIsInstance(data["as_of"], int)
            self.assertEqual(open_mock.await_args.args, (SYMBOL,))
            roles = {item["id"]: item["role"] for item in data["open_orders"]}
            self.assertEqual(roles[101], "entry")
            self.assertEqual(roles[900], "external")
            self.assertEqual({item["id"]: item["role"] for item in data["open_algos"]},
                             {201: "coverage", 203: "external"})
            self.assertEqual(data["history"][0]["role"], "rebuy")
            self.assertEqual(data["entries"][0]["status"], "DONE")
            self.assertEqual(data["entries"][0]["order_id"], 101)

            with patch.object(orders.exchange, "async_open_algos", AsyncMock(side_effect=RuntimeError("caído"))):
                with self.assertRaises(HTTPException) as failed:
                    await orders.fetch_symbol_orders(SYMBOL)
                self.assertEqual(failed.exception.status_code, 503)

            with patch.object(orders.exchange, "async_get_all_open_orders", AsyncMock(return_value={})):
                with self.assertRaises(HTTPException) as malformed:
                    await orders.fetch_symbol_orders(SYMBOL)
                self.assertEqual(malformed.exception.status_code, 503)

        db.set_dry_run_mode(True)
        with patch.object(orders.exchange, "async_get_all_open_orders", AsyncMock()) as open_mock:
            simulated = await orders.fetch_symbol_orders(SYMBOL)
            open_mock.assert_not_awaited()
            self.assertTrue(simulated["dry_run"])
            self.assertEqual((simulated["open_orders"], simulated["open_algos"], simulated["entries"]), ([], [], []))
        with self.assertRaises(ValueError):
            await orders.fetch_symbol_orders("bad symbol")

    def test_routes_require_auth_validate_quotes_and_do_not_hide_failures(self):
        self.enterContext(patch.object(api, "ENGINE_API_SECRET", "x" * 40))
        client = TestClient(api.app)
        headers = {"Authorization": "Bearer " + "x" * 40}
        self.assertEqual(client.get("/api/orders/" + SYMBOL).status_code, 401)
        self.assertEqual(client.get("/api/market/quotes?symbols=" + SYMBOL).status_code, 401)
        with patch.object(orders, "fetch_symbol_orders", AsyncMock(return_value={"symbol": SYMBOL, "open_orders": []})) as fetch:
            res = client.get("/api/orders/" + SYMBOL, headers=headers)
            self.assertEqual(res.status_code, 200)
            fetch.assert_awaited_once_with(SYMBOL)
        with patch.object(orders, "fetch_symbol_orders", AsyncMock(side_effect=ValueError("inválido"))):
            self.assertEqual(client.get("/api/orders/" + SYMBOL, headers=headers).status_code, 400)
        with patch.object(orders, "fetch_symbol_orders", AsyncMock(side_effect=HTTPException(503, "sin lectura"))):
            self.assertEqual(client.get("/api/orders/" + SYMBOL, headers=headers).status_code, 503)
        with patch.object(orders, "fetch_symbol_orders", AsyncMock(side_effect=RuntimeError("secreto"))):
            res = client.get("/api/orders/" + SYMBOL, headers=headers)
            self.assertEqual(res.status_code, 503)
            self.assertNotIn("secreto", res.text)

        failure = AsyncMock(side_effect=RuntimeError("red"))
        with patch.object(api.exchange, "async_get_quotes", failure):
            self.assertEqual(
                client.get("/api/market/quotes?symbols=" + SYMBOL, headers=headers).status_code, 503,
            )
        for path in ("", "?symbols=", "?symbols=BAD", "?symbols=" + ",".join(f"C{i}USDT" for i in range(17))):
            self.assertEqual(client.get("/api/market/quotes" + path, headers=headers).status_code, 400)
        quoted = {"quotes": [{"symbol": SYMBOL, "price": 123.0, "time": NOW}], "missing": [], "as_of": NOW}
        with patch.object(api.exchange, "async_get_quotes", AsyncMock(return_value=quoted)) as get_quotes:
            res = client.get(f"/api/market/quotes?symbols={SYMBOL},{SYMBOL}", headers=headers)
            self.assertEqual(res.status_code, 200)
            self.assertEqual(res.json(), quoted)
            get_quotes.assert_awaited_once_with([SYMBOL])

    def test_quotes_keep_stale_invalid_and_missing_symbols_unverified(self):
        now = int(time.time() * 1000)
        rows = [
            {"symbol": SYMBOL, "price": "123.45", "time": now},
            {"symbol": "OLDUSDT", "price": "1", "time": now - 20000},
            {"symbol": "ZEROUSDT", "price": "0", "time": now},
        ]
        with patch.object(exchange.binance_client, "futures_symbol_ticker", return_value=rows):
            result = exchange._sync_get_quotes([SYMBOL, "OLDUSDT", "ZEROUSDT", "MISSINGUSDT"])
        self.assertEqual(result["quotes"], [{"symbol": SYMBOL, "price": 123.45, "time": now}])
        self.assertEqual(result["missing"], ["OLDUSDT", "ZEROUSDT", "MISSINGUSDT"])
        self.assertIsInstance(result["as_of"], int)
        with patch.object(exchange.binance_client, "futures_symbol_ticker", return_value={"symbol": SYMBOL}):
            with self.assertRaises(RuntimeError):
                exchange._sync_get_quotes([SYMBOL])
