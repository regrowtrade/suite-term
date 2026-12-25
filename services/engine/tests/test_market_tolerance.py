import sys
import unittest
from decimal import Decimal as D, localcontext
from pathlib import Path
from typing import Any, TypedDict, cast

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import strategy
from market_tolerance import Level, assess_market_tolerance


class Arguments(TypedDict):
    direction: str
    levels: list[Level]
    expected_rebuys: int
    expected_total_qty: D
    trigger_price: D
    quote_price: D
    quote_time: D
    now: D
    tick_size: D
    step_size: D
    max_risk: D
    tolerance_bps: D
    enabled: bool


class MarketToleranceTests(unittest.TestCase):
    def args(self, direction: str = "LONG") -> Arguments:
        short = direction == "SHORT"
        return {
            "direction": direction,
            "levels": [Level(D("100"), D("1")),
                       Level(D("101") if short else D("99"), D("1")),
                       Level(D("102") if short else D("98"), D("2"))],
            "expected_rebuys": 2, "expected_total_qty": D("4"),
            "trigger_price": D("110") if short else D("90"),
            "quote_price": D("100.5") if short else D("99.5"),
            "quote_time": D("100"), "now": D("105"), "tick_size": D("0.1"),
            "step_size": D("0.1"), "max_risk": D("35"), "tolerance_bps": D("100"),
            "enabled": True,
        }

    def changed(self, changes: dict[str, Any], direction: str = "LONG") -> Arguments:
        args = self.args(direction)
        cast(dict[str, Any], args).update(changes)
        return args

    def test_disabled_by_default_and_strict_boolean(self) -> None:
        args = self.args()
        for enabled in (False, 1, None, "true"):
            with self.subTest(enabled=enabled), self.assertRaises(ValueError):
                assess_market_tolerance(**self.changed({"enabled": enabled}))
        del cast(dict[str, Any], args)["enabled"]
        with self.assertRaises(ValueError):
            assess_market_tolerance(**args)

    def test_favorable_both_sides_and_risk(self) -> None:
        for side in ("LONG", "SHORT"):
            with self.subTest(side=side):
                result = assess_market_tolerance(**self.args(side))
                self.assertEqual(result.original_risk, D("35"))
                self.assertEqual(result.estimated_risk, D("34.5"))
                self.assertEqual(result.movement_bps, D("50"))

    def test_adverse_both_sides(self) -> None:
        for side, quote in (("LONG", "100.01"), ("SHORT", "99.99")):
            with self.subTest(side=side), self.assertRaises(ValueError):
                assess_market_tolerance(**self.changed({"quote_price": D(quote)}, side))

    def test_conservative_rounding(self) -> None:
        for side, quote, expected in (("LONG", "99.51", "99.6"), ("SHORT", "100.49", "100.4")):
            result = assess_market_tolerance(**self.changed({"quote_price": D(quote)}, side))
            self.assertEqual(result.risk_price, D(expected))
            self.assertEqual(result.estimated_risk, D("34.6"))

    def test_age_tolerance_and_budget_boundaries(self) -> None:
        assess_market_tolerance(**self.changed({"quote_price": D("99")}))
        for changes in ({"now": D("105.00000001")}, {"now": D("99")},
                        {"quote_price": D("98.99999999")}, {"tolerance_bps": D("100.00000001")},
                        {"max_risk": D("34.99999999")}, {"tolerance_bps": D("0")}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                assess_market_tolerance(**self.changed(changes))
        assess_market_tolerance(**self.changed({"quote_price": D("100"), "tolerance_bps": D("0")}))
        assess_market_tolerance(**self.changed({"now": D("100")}))

    def test_clocks_and_decimal_context(self) -> None:
        with localcontext() as ctx:
            ctx.prec = 5
            assess_market_tolerance(**self.changed({"now": D("10000000000000000"),
                                                    "quote_time": D("9999999999999995")}))
            with self.assertRaises(ValueError):
                assess_market_tolerance(**self.changed({"now": D("10000000000000000"),
                                                        "quote_time": D("9999999999999994.99999999")}))
        for changes in ({"now": D("-1")}, {"quote_time": D("-1")}, {"now": D("NaN")},
                        {"quote_time": D("Infinity")}, {"now": 100}, {"quote_time": None}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                assess_market_tolerance(**self.changed(changes))

    def test_invalid_and_false_levels(self) -> None:
        for changes in (
            {"direction": "BUY"}, {"levels": []}, {"levels": None},
            {"levels": [Level(D("100"), D("1"))] * 4},
            {"levels": [Level(D("100"), D("1"))]},
            {"expected_rebuys": True}, {"expected_rebuys": 3},
            {"expected_total_qty": D("3")}, {"expected_total_qty": None},
            {"levels": [Level(D("100"), D("1")), Level(D("99"), D("2")),
                        Level(D("98"), D("1"))]},
            {"levels": [Level(D("100"), D("1")), Level(D("101"), D("1")),
                        Level(D("98"), D("2"))]},
            {"levels": [Level(D("100"), D("1")), Level(D("99"), D("1")),
                        Level(D("89"), D("2"))]},
            {"levels": [Level(D("100.01"), D("1"))], "expected_rebuys": 0},
            {"levels": [Level(D("100"), D("1.01"))], "expected_rebuys": 0},
            {"levels": [Level(D("100"), D("0"))], "expected_rebuys": 0},
            {"levels": [("100", "1")], "expected_rebuys": 0},
            {"trigger_price": D("100")}, {"trigger_price": D("90.01")},
            {"quote_price": D("90")}, {"quote_price": D("NaN")},
            {"quote_price": D("Infinity")}, {"quote_price": 99.5},
            {"max_risk": True}, {"tick_size": D("0")}, {"step_size": D("-1")},
            {"tolerance_bps": D("-1")}, {"now": D("1E+100")}, {"quote_time": D("1E-9")},
        ):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                assess_market_tolerance(**self.changed(changes))

    def test_strategy_alignment_for_both_modes_sides_and_level_counts(self) -> None:
        filters = {"tickSize": D("0.1"), "stepSize": D("0.1"),
                   "minQty": D("0.1"), "minNotional": D("5")}
        for side in ("LONG", "SHORT"):
            for rebuys in (0, 1, 2):
                for mode in ("trigger", "size"):
                    with self.subTest(side=side, rebuys=rebuys, mode=mode):
                        if mode == "trigger":
                            plan = strategy.calculate_entry_by_trigger(
                                side, 100, 90 if side == "LONG" else 110, 40, 1, rebuys, filters)
                        else:
                            plan = strategy.calculate_entry_by_size(side, 100, 10, 10, 40, 1, rebuys, filters)
                        self.assertTrue(plan["valid"], plan["errors"])
                        levels = [Level(D(str(row["price"])), D(str(row["qty"])))
                                  for row in plan["levels"]]
                        trigger = D(str(plan["trigger_price"]))
                        exact_risk = sum((abs(level.price - trigger) * level.quantity
                                          for level in levels), D(0))
                        args = self.changed({
                            "levels": levels, "expected_rebuys": rebuys,
                            "expected_total_qty": D(str(plan["total_qty"])),
                            "trigger_price": trigger, "max_risk": exact_risk,
                            "quote_price": D("99.5") if side == "LONG" else D("100.5"),
                        }, side)
                        result = assess_market_tolerance(**args)
                        self.assertEqual(result.original_risk, exact_risk)
                        self.assertLessEqual(result.estimated_risk, exact_risk)
                        # strategy.py exposes a float risk rounded to cents, not a cap.
                        self.assertLessEqual(abs(D(str(plan["risk_usd_effective"])) - exact_risk), D("0.0051"))


if __name__ == "__main__":
    unittest.main()
