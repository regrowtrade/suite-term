import unittest
from decimal import Decimal
from unittest.mock import AsyncMock, Mock, patch

import hedge_manager


class ImmediateStopTests(unittest.IsolatedAsyncioTestCase):
    async def test_filled_full_close_arms_stop_before_starting_monitor(self):
        position = {"cantidad": 10, "precio_entrada": 100}
        filters = {
            "tickSize": Decimal("0.1"),
            "stepSize": Decimal("1"),
            "minQty": Decimal("1"),
            "minNotional": Decimal("5"),
        }
        events = []

        async def create_sl(*args):
            events.append("sl")
            return {"algoId": 42}

        def start_monitor(coro):
            events.append("monitor")
            coro.close()
            return Mock()

        with patch.object(hedge_manager, "is_dry_run_mode", return_value=False), \
             patch.object(hedge_manager.risk, "account", return_value="offline"), \
             patch.object(hedge_manager.binance_cache, "get_filters", return_value=filters), \
             patch.object(hedge_manager, "async_get_wallet_balance", AsyncMock(return_value=1000.0)), \
             patch.object(hedge_manager, "get_hedge", return_value=None), \
             patch.object(hedge_manager, "MONITORING_TASKS", {}), \
             patch.object(hedge_manager, "async_get_positions", AsyncMock(return_value=(position, position))), \
             patch.object(hedge_manager, "save_hedge"), \
             patch.object(hedge_manager, "update_grid_orders"), \
             patch.object(hedge_manager, "update_hedge_orders") as persist, \
             patch.object(hedge_manager, "async_create_limit_order", AsyncMock(return_value={"orderId": 1})), \
             patch.object(hedge_manager, "async_get_order", AsyncMock(return_value={"executedQty": "10"})), \
             patch.object(hedge_manager, "async_create_sl_market_order", AsyncMock(side_effect=create_sl)), \
             patch.object(hedge_manager.event_bus, "emit", AsyncMock()), \
             patch.object(hedge_manager.asyncio, "create_task", side_effect=start_monitor):
            await hedge_manager.start_hedge_dismantle("BTCUSDT", "short", 100, 100.0, 10.0)
            self.assertEqual(events, ["sl", "monitor"])
            persist.assert_called_once_with("BTCUSDT", sl_order_id=42,
                                            intent_key=hedge_manager.risk.hedge_key("BTCUSDT", "sl"))
            self.assertEqual(hedge_manager.MONITORING_TASKS["BTCUSDT"]["sl_order_id"], 42)


if __name__ == "__main__":
    unittest.main()
