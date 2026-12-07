from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from database import PaperDatabase
from indicators_regime import Candle
from notifier import AlertNotifier
from paper_engine import (
    PaperTradingEngine,
    calc_isolated_liquidation_price,
)


def make_flat_candles(base: float, count: int = 120, funding: float = 0.0001) -> list[Candle]:
    start = 1_765_000_000_000
    out = []
    for i in range(count):
        p = base + (i % 4 - 1.5) * (base * 0.001)
        out.append(
            Candle(
                timestamp=start + i * 15 * 60 * 1000,
                open=p,
                high=p * 1.003,
                low=p * 0.997,
                close=p,
                volume=1000.0,
                funding_rate=funding,
                open_interest=1_000_000_000.0,
            )
        )
    return out


class TestPaperTradingEngine(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.db_path = Path(self._tmp.name) / "test_paper.db"
        self.db = PaperDatabase(self.db_path)
        self.notifier = AlertNotifier(self.db)
        self.engine = PaperTradingEngine(self.db, self.notifier)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_default_account_and_isolated_liquidation_math(self) -> None:
        acct = self.db.get_account()
        self.assertEqual(acct["initial_balance"], 10000.0)
        self.assertEqual(acct["wallet_balance"], 10000.0)
        self.assertAlmostEqual(acct["taker_fee_rate"], 0.0005)
        self.assertAlmostEqual(acct["slippage_rate"], 0.0005)

        liq_long = calc_isolated_liquidation_price("LONG", 50000.0, 5, 0.005)
        # 50000 * (1 - 0.2 + 0.005) = 40250
        self.assertAlmostEqual(liq_long, 40250.0, places=2)

        liq_short = calc_isolated_liquidation_price("SHORT", 50000.0, 5, 0.005)
        # 50000 * (1 + 0.2 - 0.005) = 59750
        self.assertAlmostEqual(liq_short, 59750.0, places=2)

    def test_open_fee_slippage_and_risk_guards(self) -> None:
        self.db.update_account(max_concurrent_positions=2, leverage=5)
        pos, err = self.engine.open_position(
            symbol="BTCUSDT",
            side="LONG",
            raw_price=46000.0,
            stop_loss=45000.0,
            take_profit=None,
            origin_strategy="BREAKOUT_MOMENTUM",
            entry_regime="TRENDING",
            size_multiplier=1.0,
            reason="unit test breakout",
        )
        self.assertIsNone(err)
        self.assertIsNotNone(pos)
        assert pos is not None

        # Verify 0.05% adverse slippage on LONG entry
        self.assertAlmostEqual(pos["entry_price"], 46000.0 * 1.0005, places=4)
        # Verify 0.05% Taker fee deducted from wallet balance
        acct = self.db.get_account()
        expected_fee = pos["isolated_margin"] * 5 * 0.0005
        self.assertAlmostEqual(acct["wallet_balance"], 10000.0 - expected_fee, places=4)

        # Duplicate symbol blocked
        pos_dup, err_dup = self.engine.open_position(
            symbol="BTCUSDT",
            side="LONG",
            raw_price=46100.0,
            stop_loss=45100.0,
            take_profit=None,
            origin_strategy="BREAKOUT_MOMENTUM",
            entry_regime="TRENDING",
        )
        self.assertIsNone(pos_dup)
        self.assertIn("已有持仓", err_dup or "")

        # High volatility no longer blocks Pure Breakout Momentum entries!
        pos_hv, err_hv = self.engine.open_position(
            symbol="ETHUSDT",
            side="LONG",
            raw_price=1400.0,
            stop_loss=1360.0,
            take_profit=None,
            origin_strategy="BREAKOUT_MOMENTUM",
            entry_regime="HIGH_VOLATILITY",
        )
        self.assertIsNone(err_hv)
        self.assertIsNotNone(pos_hv)

    def test_auto_1_5r_partial_close_breakeven_and_atr_trailing_exit(self) -> None:
        self.db.update_account(auto_enabled=True, leverage=5)
        pos, err = self.engine.open_position(
            symbol="BTCUSDT",
            side="LONG",
            raw_price=46000.0,
            stop_loss=45000.0,
            take_profit=None,
            origin_strategy="BREAKOUT_MOMENTUM",
            entry_regime="TRENDING",
            reason="breakout test",
        )
        assert pos is not None
        entry_p = float(pos["entry_price"])
        r_val = float(pos["initial_risk_r"])
        init_qty = float(pos["initial_qty"])
        init_margin = float(pos["isolated_margin"])

        # Step 1: Price reaches +1.5R -> auto close 40%, move SL to breakeven, activate 2.0x ATR trailing
        target_1_5r = entry_p + 1.55 * r_val
        candles = make_flat_candles(target_1_5r, 120)
        res1 = self.engine.run_scan_cycle(
            {
                "BTCUSDT": {
                    "symbol": "BTCUSDT",
                    "mark_price": target_1_5r,
                    "funding_rate": 0.0001,
                    "candles_15m": candles,
                }
            }
        )
        self.assertEqual(res1["partial_closed"], 1)
        self.assertEqual(res1["closed"], 0)

        updated = self.db.get_position(pos["id"])
        assert updated is not None
        self.assertTrue(updated["partial_tp_done"])
        self.assertAlmostEqual(updated["remaining_qty"], init_qty * 0.6, places=6)
        self.assertAlmostEqual(updated["isolated_margin"], init_margin * 0.6, places=4)
        self.assertGreaterEqual(updated["current_stop_loss"], entry_p)
        self.assertEqual(updated["trailing_atr_mult"], 2.0)

        # Partial trade recorded in SQLite
        trades = self.db.list_trades()
        self.assertEqual(len(trades), 1)
        self.assertTrue(trades[0]["is_partial"])
        self.assertIn("1.5R 减仓", trades[0]["close_reason"])
        self.assertGreater(trades[0]["net_pnl"], 0)

        # Step 2: Price drops back to hit trailing / breakeven stop -> auto closes remaining 60%
        stop_trigger_p = float(updated["current_stop_loss"]) - 10.0
        res2 = self.engine.run_scan_cycle(
            {
                "BTCUSDT": {
                    "symbol": "BTCUSDT",
                    "mark_price": stop_trigger_p,
                    "funding_rate": 0.0001,
                    "candles_15m": make_flat_candles(stop_trigger_p, 120),
                }
            }
        )
        self.assertEqual(res2["closed"], 1)
        self.assertEqual(len(self.db.list_positions()), 0)
        self.assertEqual(len(self.db.list_trades()), 2)

    def test_simulated_liquidation_and_sqlite_restart_persistence(self) -> None:
        self.db.update_account(auto_enabled=True, leverage=10)
        pos, err = self.engine.open_position(
            symbol="SOLUSDT",
            side="LONG",
            raw_price=60.0,
            stop_loss=50.0,  # Far below 10x liq (~54.3) so liquidation triggers first
            take_profit=None,
            origin_strategy="BREAKOUT_MOMENTUM",
            entry_regime="TRENDING",
        )
        assert pos is not None
        liq_p = float(pos["liq_price"])

        res = self.engine.run_scan_cycle(
            {
                "SOLUSDT": {
                    "symbol": "SOLUSDT",
                    "mark_price": liq_p - 0.1,
                    "funding_rate": 0.0001,
                    "candles_15m": make_flat_candles(liq_p - 0.1, 120),
                }
            }
        )
        self.assertEqual(res["closed"], 1)
        trades = self.db.list_trades()
        self.assertIn("强平", trades[0]["close_reason"])
        self.assertLess(trades[0]["net_pnl"], 0)

        # Simulate full backend restart by creating a brand new PaperDatabase pointing to same SQLite file
        restarted_db = PaperDatabase(self.db_path)
        restarted_engine = PaperTradingEngine(restarted_db, AlertNotifier(restarted_db))
        summary = restarted_engine.compute_account_summary()
        self.assertEqual(len(summary["trades"]), 1)
        self.assertLess(summary["account"]["wallet_balance"], 10000.0)
        self.assertGreaterEqual(len(summary["equity_snapshots"]), 2)
        self.assertGreaterEqual(len(summary["alerts"]), 2)

    def test_shared_pool_unlimited_positions_caps_invariant_and_hard_rejections(self) -> None:
        # Defaults: 10,000 USDT, max_concurrent_positions=0 (unlimited), max_position_margin_pct=20%
        acct = self.db.get_account()
        self.assertEqual(acct["max_concurrent_positions"], 0)
        self.assertAlmostEqual(acct["max_position_margin_pct"], 20.0)
        self.db.update_account(risk_per_trade_pct=0.8)

        # Open 6 distinct symbols (proves <=5 cap is removed while <=20%/<=10% margin caps hold)
        orders = [
            ("BTCUSDT", "LONG", 46000.0, 45300.0, "BREAKOUT_MOMENTUM", "TRENDING", 1.0),
            ("ETHUSDT", "SHORT", 1420.0, 1445.0, "BOLLINGER_RSI_MEAN_REVERSION", "RANGING", 1.0),
            ("SOLUSDT", "LONG", 60.0, 58.8, "BREAKOUT_MOMENTUM", "TRENDING", 1.0),
            ("BNBUSDT", "SHORT", 450.0, 458.0, "BOLLINGER_RSI_MEAN_REVERSION", "RANGING", 1.0),
            ("DOGEUSDT", "SHORT", 0.048, 0.049, "EXTREME_FUNDING_REVERSAL", "EXTREME_SENTIMENT", 0.5),
            ("XRPUSDT", "LONG", 0.77, 0.75, "BREAKOUT_MOMENTUM", "TRENDING", 1.0),
        ]

        total_entry_fees = 0.0
        for sym, side, px, sl, strat, reg, smult in orders:
            pos, err = self.engine.open_position(
                symbol=sym,
                side=side,
                raw_price=px,
                stop_loss=sl,
                take_profit=None,
                origin_strategy=strat,
                entry_regime=reg,
                size_multiplier=smult,
            )
            self.assertIsNone(err, f"Expected {sym} to open, got {err}")
            assert pos is not None
            total_entry_fees += float(pos["entry_fee_remaining"])

            # Enforce per-position cap: <= 20% normal, <= 10% extreme sentiment
            if reg == "EXTREME_SENTIMENT":
                self.assertLessEqual(float(pos["isolated_margin"]), 1000.0 + 1e-6)
            else:
                self.assertLessEqual(float(pos["isolated_margin"]), 2000.0 + 1e-6)

        summary = self.engine.compute_account_summary()
        self.assertEqual(len(summary["positions"]), 6)
        sum_used_margin = sum(float(p["isolated_margin"]) for p in summary["positions"])
        avail = float(summary["account"]["available_balance"])
        wallet = float(summary["account"]["wallet_balance"])

        # STRICT INVARIANT 1: sum(isolated_margin) + available_balance == wallet_balance
        self.assertAlmostEqual(sum_used_margin + avail, wallet, places=6)
        # STRICT INVARIANT 2: sum(isolated_margin) + available_balance + paid_entry_fees == initial_balance (10,000)
        self.assertAlmostEqual(sum_used_margin + avail + total_entry_fees, 10000.0, places=6)
        self.assertGreaterEqual(avail, 0.0)

        # Verify each enriched position has remaining_ratio_pct == 100% and accurate margin_share_pct
        for p in summary["positions"]:
            self.assertAlmostEqual(p["remaining_ratio_pct"], 100.0, places=4)
            self.assertGreater(p["margin_share_pct"], 0.0)

        # Hard Rejection 1: Duplicate same symbol MUST still be REJECTED
        pos_dup, err_dup = self.engine.open_position(
            symbol="BTCUSDT",
            side="LONG",
            raw_price=46200.0,
            stop_loss=45500.0,
            take_profit=None,
            origin_strategy="BREAKOUT_MOMENTUM",
            entry_regime="TRENDING",
        )
        self.assertIsNone(pos_dup)
        self.assertIn("已有持仓", err_dup or "")

        # Hard Rejection 2: Test insufficient available margin (overdraft strictly prevented!)
        self.db.reset_account(10000.0)
        # Configure unlimited positions, 20% cap -> 4 positions at 20% = $8,000, leaving ~$1,980 available.
        # Opening a 5th position requiring $2,000 + fee ($2,005) > ~$1,980 MUST be hard-rejected!
        self.db.update_account(max_concurrent_positions=0, max_position_margin_pct=20.0, risk_per_trade_pct=5.0)
        for sym, px, sl in [("BTCUSDT", 46000.0, 45540.0), ("ETHUSDT", 1420.0, 1405.0), ("SOLUSDT", 60.0, 59.4), ("BNBUSDT", 450.0, 445.5)]:
            p, e = self.engine.open_position(sym, "LONG", px, sl, None, "BREAKOUT_MOMENTUM", "TRENDING", 1.0)
            self.assertIsNone(e)
            assert p is not None

        # 5th position needs ~20% (~$1996) + fee (~$5) > remaining available (~$1980) -> MUST REJECT!
        p_over, err_over = self.engine.open_position(
            "AVAXUSDT", "LONG", 5.6, 5.54, None, "BREAKOUT_MOMENTUM", "TRENDING", 1.0
        )
        self.assertIsNone(p_over)
        self.assertIn("可用保证金不足", err_over or "")
        s_after = self.engine.compute_account_summary()
        self.assertEqual(len(s_after["positions"]), 4)
        self.assertGreaterEqual(s_after["account"]["available_balance"], 0.0)
        self.assertAlmostEqual(
            s_after["account"]["used_margin"] + s_after["account"]["available_balance"],
            s_after["account"]["wallet_balance"],
            places=6,
        )


if __name__ == "__main__":
    unittest.main()
