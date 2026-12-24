"""Puente local de QA por stdin/stdout. Sin servidor de red ni tareas de producción."""
import asyncio
import json
import sys
from decimal import Decimal
from pathlib import Path
from unittest.mock import patch

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "services" / "engine"))
from test_offline import offline_environment


async def run():
    import api_server as api
    import database as db
    import simulator

    assert not api.ALLOW_LIVE_TRADING and not api.BINANCE_CONFIGURED
    db.init_db()
    db.set_dry_run_mode(True)
    api.ENGINE_API_SECRET = "offline" * 6
    api.event_bus.subscribe(api.journal_event_listener)
    lot = {"minQty": Decimal("0.1"), "stepSize": Decimal("0.1"), "maxQty": Decimal(100)}
    rules = dict(**lot, market=lot, minPrice=Decimal(".01"), maxPrice=Decimal(10000),
                 minNotional=Decimal(5), tickSize=Decimal(".01"))
    prices = {"SOLUSDT": 100, "BTCUSDT": 80000, "ETHUSDT": 3500, "BNBUSDT": 600,
              "DOGEUSDT": .2, "XRPUSDT": .5}
    api.binance_cache._symbols_info = dict.fromkeys(prices, rules)
    api.binance_cache._last_update = api.time.monotonic()

    def quotes():
        return [{"symbol": s, "price": str(p), "time": simulator._now_ms()} for s, p in prices.items()]

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=api.app), base_url="http://offline") as client:
        with patch.object(api.exchange.binance_client, "futures_symbol_ticker", side_effect=quotes):
            for line in sys.stdin:
                req = json.loads(line)
                if "tick" in req:
                    prices["SOLUSDT"] = req["tick"]
                    api.display_reads.quotes.invalidate()
                    await simulator.process_quotes(quotes())
                if req.get("expire"):
                    state = simulator._read_state()
                    state["last_prices"]["SOLUSDT"]["time"] -= 15000
                    simulator._save_state(state)
                headers = {"Authorization": "Bearer " + api.ENGINE_API_SECRET}
                if req.get("context"):
                    headers["X-Execution-Context"] = req["context"]
                response = await client.request(req.get("method", "GET"), req.get("path", "/api/state"),
                                                headers=headers, json=req.get("body"))
                assert db.is_dry_run_mode(True)
                print(json.dumps({"status": response.status_code, "json": response.json()}, allow_nan=False), flush=True)


if __name__ == "__main__":
    with offline_environment():
        asyncio.run(run())
