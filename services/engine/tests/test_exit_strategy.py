import unittest

from exit_strategy import (
    break_even_price,
    plan_rebuy_unload,
    rebuy_unload_quantity,
    trailing_stop,
)


class ExitStrategyTests(unittest.TestCase):
    def test_long_trailing_activation_and_following(self):
        self.assertIsNone(trailing_stop("LONG", 100, 90, 111.99, 111.99, 0.01))
        self.assertEqual(trailing_stop("LONG", 100, 90, 112, 112, 0.01), 110)
        self.assertEqual(trailing_stop("LONG", 100, 90, 115, 115, 0.01, 110), 113)
        self.assertEqual(trailing_stop("LONG", 100, 90, 114, 114, 0.01, 113), 113)
        self.assertIsNone(trailing_stop("LONG", 100, 90, 115, 113, 0.01, 113))

    def test_short_trailing_activation_and_following(self):
        self.assertIsNone(trailing_stop("SHORT", 100, 110, 88.01, 88.01, 0.01))
        self.assertEqual(trailing_stop("SHORT", 100, 110, 88, 88, 0.01), 90)
        self.assertEqual(trailing_stop("SHORT", 100, 110, 85, 85, 0.01, 90), 87)
        self.assertEqual(trailing_stop("SHORT", 100, 110, 86, 86, 0.01, 87), 87)

    def test_rounding_protects_at_least_one_r(self):
        self.assertEqual(trailing_stop("LONG", 100, 90.03, 111.964, 112, 0.1), 110)
        self.assertEqual(trailing_stop("SHORT", 100, 109.97, 88.036, 88, 0.1), 90)

    def test_break_even_includes_known_cost_and_estimated_closing_fee(self):
        for direction in ("LONG", "SHORT"):
            price = break_even_price(direction, 100, 2, 0.5, 0.001)
            sign = 1 if direction == "LONG" else -1
            self.assertAlmostEqual(sign * (price - 100) * 2 - 0.5 - price * 2 * 0.001, 0)

    def test_unload_actual_rebuy_fills_without_consuming_base(self):
        self.assertEqual(rebuy_unload_quantity([1], 2, 1), 1)
        self.assertEqual(rebuy_unload_quantity([1, 2], 4, 1), 3)
        self.assertEqual(rebuy_unload_quantity([0.3, 0.2], 1.5, 1), 0.5)
        self.assertEqual(rebuy_unload_quantity([1, 2], 2, 1), 1)

    def test_invalid_inputs_fail_closed(self):
        with self.assertRaises(ValueError):
            trailing_stop("LONG", 100, 110, 112, 112, 0.01)
        with self.assertRaises(ValueError):
            break_even_price("LONG", 100, 1, 0, float("nan"))
        with self.assertRaises(ValueError):
            rebuy_unload_quantity([-1], 2, 1)

    def test_unload_plan_waits_for_economic_break_even_in_both_directions(self):
        for direction, before, after in (("LONG", 100, 101), ("SHORT", 100, 99)):
            args = (direction, 100, 2, 1, [0.37, 0.5])
            self.assertIsNone(plan_rebuy_unload(*args, before, 0.5, 0.001, 0.1))
            plan = plan_rebuy_unload(*args, after, 0.5, 0.001, 0.1)
            self.assertEqual(plan["quantity"], 0.8)

    def test_unload_plan_respects_base_and_exchange_minimums(self):
        self.assertEqual(
            plan_rebuy_unload("LONG", 100, 1.25, 1, [1], 101, 0, 0, 0.1)["quantity"],
            0.2,
        )
        self.assertIsNone(plan_rebuy_unload("LONG", 100, 1.25, 1, [1], 101, 0, 0, 0.1, min_qty=0.3))
        self.assertIsNone(plan_rebuy_unload("LONG", 100, 1.25, 1, [1], 101, 0, 0, 0.1, min_notional=21))
        self.assertIsNone(plan_rebuy_unload("LONG", 100, 1, 1, [1], 101, 0, 0, 0.1))

    def test_unload_plan_rejects_unknown_costs_and_invalid_limits(self):
        with self.assertRaises(ValueError):
            plan_rebuy_unload("LONG", 100, 2, 1, [1], 101, None, 0.001, 0.1)
        with self.assertRaises(ValueError):
            plan_rebuy_unload("LONG", 100, 2, 1, [1], 101, 0, 0.001, 0)
        with self.assertRaises(ValueError):
            plan_rebuy_unload("LONG", 100, 2, 1, [1], 101, 0, 0.001, 0.1, min_qty=-1)


if __name__ == "__main__":
    unittest.main()
