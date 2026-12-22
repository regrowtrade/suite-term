import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import database


class ExitStrategyStateTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(dir=os.environ.get("TEMP"))
        self.db_patch = patch.object(database, "DB_FILE", str(Path(self.tmp.name) / "state.db"))
        self.db_patch.start()
        database.init_db()

    def tearDown(self):
        self.db_patch.stop()
        self.tmp.cleanup()

    def test_intention_survives_restart_and_cannot_be_overwritten(self):
        state = {"phase": "SUBMITTING", "client_id": "exit-1", "quantity": 0.5}
        self.assertTrue(database.create_exit_strategy_state("BTCUSDT", "cycle-1", state))
        database.init_db()
        self.assertFalse(database.create_exit_strategy_state("BTCUSDT", "cycle-2", {}))
        saved = database.get_exit_strategy_state("BTCUSDT")
        self.assertEqual(saved["state"], state)
        self.assertEqual(saved["revision"], 0)

    def test_compare_and_swap_rejects_stale_revision_or_wrong_cycle(self):
        self.assertTrue(database.create_exit_strategy_state("BTCUSDT", "cycle-1", {"phase": "IDLE"}))
        self.assertTrue(database.update_exit_strategy_state("BTCUSDT", "cycle-1", 0, {"phase": "PENDING"}))
        self.assertFalse(database.update_exit_strategy_state("BTCUSDT", "cycle-1", 0, {"phase": "IDLE"}))
        self.assertFalse(database.update_exit_strategy_state("BTCUSDT", "cycle-2", 1, {"phase": "IDLE"}))
        self.assertEqual(database.get_exit_strategy_state("BTCUSDT")["state"]["phase"], "PENDING")

    def test_nonfinite_values_are_not_persisted(self):
        with self.assertRaises(ValueError):
            database.create_exit_strategy_state("BTCUSDT", "cycle-1", {"price": float("nan")})
        self.assertIsNone(database.get_exit_strategy_state("BTCUSDT"))


if __name__ == "__main__":
    unittest.main()
