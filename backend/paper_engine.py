from __future__ import annotations

import math
import uuid
from typing import Any, Dict, List, Optional, Tuple

from database import PaperDatabase, now_ms, utc_date_str
from indicators_regime import (
    Candle,
    aggregate_candles,
    compute_latest_micro,
    evaluate_regime_latest,
    evaluate_routed_15m_signal,
    get_signal_group_size,
)

STRATEGY_LABELS = {
    "BREAKOUT_MOMENTUM": "放量突破动量 (EMA20/50)",
    "EXTREME_FUNDING_REVERSAL": "极端费率反转 (可选50%仓)",
    "RISK_LOCKDOWN": "高危波动风控熔断",
    "STOP_LOSS_COOLDOWN": "止损冷却期防打损",
    "CASH_FLAT": "震荡空仓观望",
}
from notifier import AlertNotifier


def calc_isolated_liquidation_price(
    side: str, entry_price: float, leverage: int, mmr: float = 0.005
) -> float:
    """Isolated-margin estimated liquidation price accounting for maintenance margin rate."""
    lev = max(1, int(leverage))
    if side == "LONG":
        return max(entry_price * 0.01, entry_price * (1.0 - (1.0 / lev) + mmr))
    return entry_price * (1.0 + (1.0 / lev) - mmr)


def apply_slippage(price: float, side: str, is_entry: bool, slippage_rate: float) -> Tuple[float, float]:
    """Adverse directional slippage: buying slips UP, selling slips DOWN."""
    is_buy = (side == "LONG" and is_entry) or (side == "SHORT" and not is_entry)
    slip_unit = price * slippage_rate
    fill = price + slip_unit if is_buy else max(price * 0.0001, price - slip_unit)
    return fill, slip_unit


def calc_unrealized_pnl(side: str, entry_price: float, mark_price: float, qty: float) -> float:
    if side == "LONG":
        return (mark_price - entry_price) * qty
    return (entry_price - mark_price) * qty


class PaperTradingEngine:
    """
    Isolated-margin Auto Paper Trading Engine backed by SQLite.
    Handles:
      - Virtual account balance, isolated margin, available balance, unrealized PnL, liquidation price
      - Real friction costs (default 0.05% Taker fee + 0.05% directional slippage)
      - Pre-entry risk checks (High-Vol lock, Daily Max Loss, Max Concurrent Positions, No Duplicate Symbol)
      - Full auto-monitoring & auto-exits (SL, 1.5R 40% partial close + breakeven, ATR trailing / BB fixed TP, Liquidation)
      - Old-position protection across regime changes + 1.0x ATR High-Vol stop tightening
      - Linked notifications (SQLite alerts for Desktop popup + Sound + async remote Webhook)
    """

    def __init__(self, db: PaperDatabase, notifier: AlertNotifier) -> None:
        self.db = db
        self.notifier = notifier
        self.last_regime_map: Dict[str, Dict[str, Any]] = {}
        self.symbol_cooldown_until: Dict[str, int] = {}
        self.last_scan_summary: str = "等待首次扫描"

    # ---------- Account Metrics & State Serialization ----------

    def compute_account_summary(self) -> Dict[str, Any]:
        acct = self.db.get_account()
        positions = self.db.list_positions()
        trades = self.db.list_trades(limit=500)
        snapshots = self.db.list_equity_snapshots(limit=500)

        used_margin = sum(float(p["isolated_margin"]) for p in positions)
        unrealized_pnl = sum(
            calc_unrealized_pnl(
                p["side"], float(p["entry_price"]), float(p["mark_price"]), float(p["remaining_qty"])
            )
            for p in positions
        )
        wallet_balance = float(acct["wallet_balance"])
        available_balance = max(0.0, wallet_balance - used_margin)
        total_equity = wallet_balance + unrealized_pnl
        initial_balance = float(acct["initial_balance"])
        total_return_pct = ((total_equity - initial_balance) / initial_balance) * 100.0 if initial_balance > 0 else 0.0

        daily_start = float(acct["daily_start_equity"]) or initial_balance
        daily_pnl_usd = total_equity - daily_start
        daily_pnl_pct = (daily_pnl_usd / daily_start) * 100.0 if daily_start > 0 else 0.0

        # Trade performance statistics
        total_trades = len(trades)
        wins = [t for t in trades if float(t["net_pnl"]) > 0]
        losses = [t for t in trades if float(t["net_pnl"]) <= 0]
        win_rate_pct = (len(wins) / total_trades) * 100.0 if total_trades > 0 else 0.0

        avg_win = sum(float(t["net_pnl"]) for t in wins) / len(wins) if wins else 0.0
        avg_loss = abs(sum(float(t["net_pnl"]) for t in losses) / len(losses)) if losses else 0.0
        profit_loss_ratio = (avg_win / avg_loss) if avg_loss > 0 else (avg_win > 0 and 9.99 or 0.0)

        total_fees = sum(float(t["fee"]) for t in trades) + sum(float(p["entry_fee_remaining"]) for p in positions)
        total_slippage = sum(float(t["slippage"]) for t in trades) + sum(float(p["entry_slippage_remaining"]) for p in positions)
        realized_net_pnl = sum(float(t["net_pnl"]) for t in trades)

        # Max drawdown from equity snapshots
        peak = initial_balance
        max_dd_pct = 0.0
        for snap in snapshots:
            eq = float(snap["total_equity"])
            if eq > peak:
                peak = eq
            dd = ((peak - eq) / peak) * 100.0 if peak > 0 else 0.0
            if dd > max_dd_pct:
                max_dd_pct = dd
        if total_equity > peak:
            peak = total_equity
        cur_dd = ((peak - total_equity) / peak) * 100.0 if peak > 0 else 0.0
        max_dd_pct = max(max_dd_pct, cur_dd)

        enriched_positions = []
        for p in positions:
            upnl = calc_unrealized_pnl(
                p["side"], float(p["entry_price"]), float(p["mark_price"]), float(p["remaining_qty"])
            )
            margin = float(p["isolated_margin"])
            roe_pct = (upnl / margin) * 100.0 if margin > 0 else 0.0
            notional = float(p["remaining_qty"]) * float(p["mark_price"])
            init_qty = float(p["initial_qty"])
            rem_qty = float(p["remaining_qty"])
            remaining_ratio_pct = (rem_qty / init_qty) * 100.0 if init_qty > 0 else 100.0
            margin_share_pct = (margin / total_equity) * 100.0 if total_equity > 0 else 0.0
            enriched_positions.append(
                {
                    **p,
                    "notional": notional,
                    "unrealized_pnl": upnl,
                    "unrealized_roe_pct": roe_pct,
                    "remaining_ratio_pct": remaining_ratio_pct,
                    "margin_share_pct": margin_share_pct,
                }
            )

        return {
            "account": {
                **acct,
                "wallet_balance": wallet_balance,
                "available_balance": available_balance,
                "used_margin": used_margin,
                "unrealized_pnl": unrealized_pnl,
                "total_equity": total_equity,
                "total_return_pct": total_return_pct,
                "daily_pnl_usd": daily_pnl_usd,
                "daily_pnl_pct": daily_pnl_pct,
            },
            "stats": {
                "total_trades": total_trades,
                "winning_trades": len(wins),
                "losing_trades": len(losses),
                "win_rate_pct": win_rate_pct,
                "avg_win": avg_win,
                "avg_loss": avg_loss,
                "profit_loss_ratio": profit_loss_ratio,
                "max_drawdown_pct": max_dd_pct,
                "total_fees": total_fees,
                "total_slippage": total_slippage,
                "realized_net_pnl": realized_net_pnl,
            },
            "positions": enriched_positions,
            "trades": trades[:100],
            "equity_snapshots": snapshots,
            "alerts": self.db.list_alerts(50),
            "last_scan_summary": self.last_scan_summary,
            "server_time_ms": now_ms(),
        }

    # ---------- Core Order Execution Primitives ----------

    def open_position(
        self,
        symbol: str,
        side: str,
        raw_price: float,
        stop_loss: float,
        take_profit: Optional[float],
        origin_strategy: str,
        entry_regime: str,
        size_multiplier: float = 1.0,
        reason: str = "",
        timestamp_ms: Optional[int] = None,
    ) -> Tuple[Optional[Dict[str, Any]], Optional[str]]:
        """
        Opens a new Isolated-Margin simulated futures position with real fee & slippage deduction
        and full risk pre-checks.
        """
        acct = self.db.get_account()
        positions = self.db.list_positions()
        ts = timestamp_ms if timestamp_ms is not None else now_ms()

        # Pre-check 1: No duplicate symbol
        if any(p["symbol"] == symbol for p in positions):
            return None, "该币种已有持仓"

        # Pre-check 2: Max concurrent positions (hard block + log)
        max_pos = int(acct["max_concurrent_positions"])
        if len(positions) >= max_pos:
            msg = f"当前同时持仓数已达上限 ({len(positions)}/{max_pos})，已拦截 {symbol} 新开仓请求"
            self.notifier.emit(
                event_type="RISK_ENTRY_BLOCKED",
                severity="WARNING",
                symbol=symbol,
                title=f"开仓风控拦截：{symbol} (持仓数上限)",
                message=msg,
                schedule_webhook=False,
            )
            return None, msg

        # Pre-check 3: High volatility block
        if entry_regime == "HIGH_VOLATILITY":
            msg = f"{symbol} 处于高危波动状态，全局锁仓禁止开新单"
            self.notifier.emit(
                event_type="RISK_ENTRY_BLOCKED",
                severity="WARNING",
                symbol=symbol,
                title=f"开仓风控拦截：{symbol} (高危熔断)",
                message=msg,
                schedule_webhook=False,
            )
            return None, msg

        # Pre-check 4: Daily max loss guard
        summary = self.compute_account_summary()
        total_equity = summary["account"]["total_equity"]
        daily_pnl_pct = summary["account"]["daily_pnl_pct"]
        max_daily_loss = float(acct["max_daily_loss_pct"])
        if acct["daily_loss_locked"] or daily_pnl_pct <= -max_daily_loss:
            if not acct["daily_loss_locked"]:
                self.db.update_account(daily_loss_locked=True)
                self.notifier.emit(
                    event_type="RISK_DAILY_LOSS_LOCK",
                    severity="CRITICAL",
                    symbol="ACCOUNT",
                    title="触发单日最大亏损风控熔断",
                    message=f"当日浮盈亏 {daily_pnl_pct:.2f}% 达到 -{max_daily_loss:.1f}% 上限，已自动停止今日新开仓。",
                )
            return None, "触发单日最大亏损上限"

        leverage = max(1, int(acct["leverage"]))
        fee_rate = float(acct["taker_fee_rate"])
        slip_rate = float(acct["slippage_rate"])
        mmr = float(acct["maintenance_margin_rate"])
        wallet_balance = float(acct["wallet_balance"])
        used_margin = sum(float(p["isolated_margin"]) for p in positions)
        available = max(0.0, wallet_balance - used_margin)

        if raw_price <= 0:
            return None, "无效价格"

        fill_price, slip_per_unit = apply_slippage(raw_price, side, True, slip_rate)
        # Validate stop direction after slippage
        if side == "LONG" and stop_loss >= fill_price * 0.9985:
            stop_loss = fill_price * 0.985
        elif side == "SHORT" and stop_loss <= fill_price * 1.0015:
            stop_loss = fill_price * 1.015

        initial_risk_r = abs(fill_price - stop_loss)
        stop_dist_pct = initial_risk_r / fill_price

        # Risk-based sizing: Risk USD = total_equity * risk_per_trade_pct% (1%~2% default 1.5%)
        risk_usd = total_equity * (float(acct["risk_per_trade_pct"]) / 100.0) * size_multiplier
        target_notional = risk_usd / max(stop_dist_pct, 0.004)
        risk_based_margin = target_notional / leverage

        # Hard per-trade isolated margin cap: <= 20% of total equity (<= 10% for EXTREME_SENTIMENT)
        configured_cap_pct = min(20.0, float(acct["max_position_margin_pct"]))
        effective_cap_pct = (
            min(10.0, configured_cap_pct * 0.5)
            if entry_regime == "EXTREME_SENTIMENT"
            else configured_cap_pct * min(1.0, size_multiplier)
        )
        max_margin_by_cap = total_equity * (effective_cap_pct / 100.0)
        isolated_margin = min(risk_based_margin, max_margin_by_cap)

        if isolated_margin < 15.0:
            return None, "单笔计算保证金过低 (< $15)"

        notional = isolated_margin * leverage
        entry_fee = notional * fee_rate
        required_cash = isolated_margin + entry_fee

        # Hard overdraft guard: strictly reject if shared available margin cannot cover margin + entry fee!
        if available < required_cash:
            msg = (
                f"可用保证金不足：开仓 {symbol} 需占用保证金 ${isolated_margin:.2f} + 手续费 ${entry_fee:.2f} "
                f"(共 ${required_cash:.2f})，当前可用仅 ${available:.2f}，严禁透支开仓"
            )
            self.notifier.emit(
                event_type="RISK_ENTRY_BLOCKED",
                severity="WARNING",
                symbol=symbol,
                title=f"开仓风控拦截：{symbol} (可用保证金不足)",
                message=msg,
                schedule_webhook=False,
            )
            return None, msg

        qty = notional / fill_price
        entry_slippage = qty * slip_per_unit
        liq_price = calc_isolated_liquidation_price(side, fill_price, leverage, mmr)

        new_wallet = wallet_balance - entry_fee
        # Final sanity invariant: new_wallet - (used_margin + isolated_margin) >= 0
        if new_wallet - (used_margin + isolated_margin) < -1e-6:
            return None, "保证金安全校验未通过，拒绝透支"
        self.db.update_account(wallet_balance=new_wallet)

        pos_id = f"POS-{symbol}-{uuid.uuid4().hex[:8].upper()}"
        pos: Dict[str, Any] = {
            "id": pos_id,
            "symbol": symbol,
            "side": side,
            "origin_strategy": origin_strategy,
            "entry_regime": entry_regime,
            "last_observed_regime": entry_regime,
            "leverage": leverage,
            "entry_price": fill_price,
            "raw_entry_price": raw_price,
            "mark_price": raw_price,
            "initial_qty": qty,
            "remaining_qty": qty,
            "isolated_margin": isolated_margin,
            "liq_price": liq_price,
            "initial_stop_loss": stop_loss,
            "current_stop_loss": stop_loss,
            "initial_risk_r": initial_risk_r,
            "take_profit": take_profit,
            "partial_tp_done": False,
            "partial_tp_price": None,
            "trailing_atr_mult": None,
            "tightened_by_high_vol": False,
            "regime_switch_protected_count": 0,
            "highest_price": max(raw_price, fill_price),
            "lowest_price": min(raw_price, fill_price),
            "size_multiplier": size_multiplier,
            "entry_fee_remaining": entry_fee,
            "entry_slippage_remaining": entry_slippage,
            "entry_reason": reason,
            "opened_at": ts,
            "updated_at": ts,
        }
        self.db.upsert_position(pos)

        self._snapshot_equity(force=True, ts=ts)
        side_cn = "做多 LONG" if side == "LONG" else "做空 SHORT"
        strat_label = STRATEGY_LABELS.get(origin_strategy, origin_strategy)
        self.notifier.emit(
            event_type="AUTO_OPEN",
            severity="INFO",
            symbol=symbol,
            title=f"自动开仓 {symbol} {side_cn} ({leverage}× 逐仓)",
            message=(
                f"触发策略: {strat_label} | 成交价 {fill_price:.4f} | 保证金 {isolated_margin:.2f} USDT (名义 {notional:.1f} U) "
                f"| 止损 {stop_loss:.4f} | 预估强平 {liq_price:.4f} | 手续费 {entry_fee:.2f} U — {reason}"
            ),
        )
        return pos, None

    def close_position(
        self,
        position_id: str,
        raw_exit_price: float,
        exit_regime: str,
        close_reason: str,
        close_ratio: float = 1.0,
        is_liquidation: bool = False,
        timestamp_ms: Optional[int] = None,
    ) -> Optional[Dict[str, Any]]:
        """
        Executes a partial (e.g. 40% at 1.5R) or full close on an open simulated position,
        strictly deducting Taker fee + directional slippage and updating SQLite atomically.
        """
        pos = self.db.get_position(position_id)
        if not pos:
            return None

        acct = self.db.get_account()
        ts = timestamp_ms if timestamp_ms is not None else now_ms()
        ratio = max(0.05, min(1.0, float(close_ratio)))
        is_partial = ratio < 0.999

        rem_qty = float(pos["remaining_qty"])
        close_qty = rem_qty * ratio if is_partial else rem_qty
        margin_before = float(pos["isolated_margin"])
        margin_released = margin_before * ratio if is_partial else margin_before

        entry_fee_share = float(pos["entry_fee_remaining"]) * ratio if is_partial else float(pos["entry_fee_remaining"])
        entry_slip_share = float(pos["entry_slippage_remaining"]) * ratio if is_partial else float(pos["entry_slippage_remaining"])

        fee_rate = float(acct["taker_fee_rate"])
        slip_rate = float(acct["slippage_rate"])
        side = pos["side"]
        entry_price = float(pos["entry_price"])
        raw_entry_price = float(pos["raw_entry_price"])

        if is_liquidation:
            fill_price = float(pos["liq_price"])
            exit_slip = 0.0
            exit_notional = close_qty * fill_price
            exit_fee = exit_notional * fee_rate
            # Isolated liquidation caps loss at the isolated margin (wallet already paid entry fee)
            pnl_to_wallet = -margin_released
            gross_pnl = -margin_released
            total_fee = entry_fee_share + exit_fee
            total_slip = entry_slip_share
            net_pnl = -margin_released - entry_fee_share
        else:
            fill_price, slip_unit = apply_slippage(raw_exit_price, side, False, slip_rate)
            exit_notional = close_qty * fill_price
            exit_fee = exit_notional * fee_rate
            exit_slip = close_qty * slip_unit

            # Realized PnL from entry fill to exit fill (both already include slippage!)
            pnl_with_slip = calc_unrealized_pnl(side, entry_price, fill_price, close_qty)
            gross_pnl = calc_unrealized_pnl(side, raw_entry_price, raw_exit_price, close_qty)
            total_fee = entry_fee_share + exit_fee
            total_slip = entry_slip_share + exit_slip

            # Wallet receives realized PnL minus exit fee (entry fee was already deducted at open)
            # Isolated loss floor: never lose more than isolated margin
            pnl_to_wallet = max(-margin_released, pnl_with_slip - exit_fee)
            net_pnl = max(-margin_released - entry_fee_share, pnl_with_slip - total_fee)

        new_wallet = max(0.0, float(acct["wallet_balance"]) + pnl_to_wallet)
        self.db.update_account(wallet_balance=new_wallet)

        roe_pct = (net_pnl / margin_released) * 100.0 if margin_released > 0 else 0.0
        risk_usd = max(float(pos["initial_risk_r"]) * close_qty, 1e-6)
        r_multiple = net_pnl / risk_usd

        trade_id = f"TRD-{pos['symbol']}-{uuid.uuid4().hex[:8].upper()}"
        trade: Dict[str, Any] = {
            "id": trade_id,
            "position_id": pos["id"],
            "symbol": pos["symbol"],
            "side": side,
            "leverage": int(pos["leverage"]),
            "strategy": pos["origin_strategy"],
            "entry_regime": pos["entry_regime"],
            "exit_regime": exit_regime,
            "opened_at": int(pos["opened_at"]),
            "closed_at": ts,
            "entry_price": entry_price,
            "exit_price": fill_price,
            "qty": close_qty,
            "notional": close_qty * fill_price,
            "margin_released": margin_released,
            "fee": total_fee,
            "slippage": total_slip,
            "gross_pnl": gross_pnl,
            "net_pnl": net_pnl,
            "roe_pct": roe_pct,
            "r_multiple": r_multiple,
            "close_reason": close_reason,
            "is_partial": is_partial,
        }
        self.db.insert_trade(trade)

        if is_partial:
            pos["remaining_qty"] = max(0.0, rem_qty - close_qty)
            pos["isolated_margin"] = max(0.0, margin_before - margin_released)
            pos["entry_fee_remaining"] = max(0.0, float(pos["entry_fee_remaining"]) - entry_fee_share)
            pos["entry_slippage_remaining"] = max(0.0, float(pos["entry_slippage_remaining"]) - entry_slip_share)
            pos["updated_at"] = ts
            self.db.upsert_position(pos)
        else:
            self.db.delete_position(pos["id"])

        self._snapshot_equity(force=True, ts=ts)

        severity = "CRITICAL" if is_liquidation else ("SUCCESS" if net_pnl >= 0 else "WARNING")
        event_type = (
            "LIQUIDATION"
            if is_liquidation
            else ("PARTIAL_CLOSE_1_5R" if is_partial else "AUTO_CLOSE")
        )
        strat_label = STRATEGY_LABELS.get(str(pos.get("origin_strategy", "")), str(pos.get("origin_strategy", "")))
        self.notifier.emit(
            event_type=event_type,
            severity=severity,
            symbol=pos["symbol"],
            title=f"{'部分减仓' if is_partial else ('模拟强平' if is_liquidation else '自动平仓')} {pos['symbol']} ({close_reason})",
            message=(
                f"触发策略: {strat_label} | 平仓价 {fill_price:.4f} | 净盈亏 {'+' if net_pnl >= 0 else ''}{net_pnl:.2f} USDT "
                f"({'+' if roe_pct >= 0 else ''}{roe_pct:.2f}% ROE) | 手续费 {total_fee:.2f} U | 滑点 {total_slip:.2f} U"
            ),
        )
        return trade

    # ---------- Full Auto-Execution Scan Cycle ----------

    def run_scan_cycle(
        self,
        market_snapshot: Dict[str, Dict[str, Any]],
        force_monitor_even_if_paused: bool = False,
        override_ts_ms: Optional[int] = None,
    ) -> Dict[str, Any]:
        """
        Executes one complete automated paper-trading tick across all symbols:
          1. Roll UTC day tracking if date changed
          2. Update live mark prices & evaluate Regime Detector (1H/4H) per symbol
          3. Monitor open positions (old-pos protection, High-Vol 1.0xATR tighten, Liq, SL, 1.5R 40% + BE, ATR trail, Fixed TP)
          4. If auto_enabled=True, evaluate routed 15m entry signals & auto-open passing risk checks
          5. Persist equity snapshot & scan counters to SQLite
        """
        acct = self.db.get_account()
        cfg = acct["engine_config"]
        ts = override_ts_ms if override_ts_ms is not None else now_ms()

        # Roll UTC day counter if crossed midnight UTC
        today_utc = utc_date_str(ts)
        if acct["daily_date_utc"] != today_utc:
            cur_eq = self.compute_account_summary()["account"]["total_equity"]
            acct = self.db.update_account(
                daily_date_utc=today_utc,
                daily_start_equity=cur_eq,
                daily_loss_locked=False,
            )

        auto_enabled = bool(acct["auto_enabled"])
        opened_count = 0
        closed_count = 0
        partial_count = 0

        # Step 1: Evaluate regimes & signal-timeframe micro indicators for all symbols
        sig_tf = str(cfg.get("signalTimeframe", "15m"))
        sig_group = get_signal_group_size(sig_tf)
        cooldown_bars = max(0, int(round(float(cfg.get("stopLossCooldownBars", 3)))))
        cooldown_ms = cooldown_bars * sig_group * 15 * 60 * 1000

        regimes: Dict[str, Dict[str, Any]] = {}
        micros: Dict[str, Tuple[Dict[str, float], Optional[Dict[str, float]]]] = {}
        for sym, payload in market_snapshot.items():
            candles_15m: List[Candle] = payload["candles_15m"]
            if len(candles_15m) < 60:
                continue
            regimes[sym] = evaluate_regime_latest(sym, candles_15m, cfg)
            sig_candles = aggregate_candles(candles_15m, sig_group)
            micros[sym] = compute_latest_micro(sig_candles, int(cfg.get("breakoutLookbackBars", 20)))

        self.last_regime_map = regimes

        # Step 2: Monitor all open simulated positions
        for pos in self.db.list_positions():
            sym = pos["symbol"]
            snap = market_snapshot.get(sym)
            if not snap:
                continue

            mark_price = float(snap["mark_price"])
            latest_bar: Candle = snap["candles_15m"][-1]
            reg = regimes.get(sym)
            cur_regime = reg["regime"] if reg else pos["last_observed_regime"]
            micro = micros.get(sym, ({}, None))[0]
            atr15m = float(micro.get("atr14", mark_price * 0.005))

            # Always update mark_price & HWM/LWM so UI displays live PnL accurately
            pos["mark_price"] = mark_price
            pos["highest_price"] = max(float(pos["highest_price"]), mark_price, latest_bar.high)
            pos["lowest_price"] = min(float(pos["lowest_price"]), mark_price, latest_bar.low)
            pos["updated_at"] = ts

            if not (auto_enabled or force_monitor_even_if_paused):
                self.db.upsert_position(pos)
                continue

            # 2A. Old Position Protection: record regime transition, NEVER force close!
            if pos["last_observed_regime"] != cur_regime:
                pos["regime_switch_protected_count"] = int(pos["regime_switch_protected_count"]) + 1
                pos["last_observed_regime"] = cur_regime

            # 2B. High Volatility safety: tighten stop to 1.0x ATR without market liquidation
            if cur_regime == "HIGH_VOLATILITY":
                tight_mult = float(cfg.get("highVolTightenAtr", 1.0))
                dist = tight_mult * atr15m
                if pos["side"] == "LONG":
                    tight_stop = max(float(pos["current_stop_loss"]), float(pos["highest_price"]) - dist)
                else:
                    tight_stop = min(float(pos["current_stop_loss"]), float(pos["lowest_price"]) + dist)

                first_tight = not bool(pos["tightened_by_high_vol"])
                pos["trailing_atr_mult"] = tight_mult
                if first_tight or abs(tight_stop - float(pos["current_stop_loss"])) > 1e-8:
                    pos["tightened_by_high_vol"] = True
                    pos["current_stop_loss"] = tight_stop
                    if first_tight:
                        self.notifier.emit(
                            event_type="RISK_HIGH_VOL_TIGHTEN",
                            severity="WARNING",
                            symbol=sym,
                            title=f"高危波动熔断：{sym} 止损收紧至 {tight_mult:.1f}×ATR",
                            message=f"旧持仓不强平，移动止损已自动收紧至 {tight_stop:.4f}，同时全局锁定新开仓。",
                        )

            self.db.upsert_position(pos)

            # 2C. Check Simulated Liquidation FIRST
            liq = float(pos["liq_price"])
            liq_hit = (pos["side"] == "LONG" and mark_price <= liq) or (
                pos["side"] == "SHORT" and mark_price >= liq
            )
            if liq_hit:
                self.close_position(
                    pos["id"],
                    raw_exit_price=liq,
                    exit_regime=cur_regime,
                    close_reason="触发预估强平价 (逐仓强平)",
                    close_ratio=1.0,
                    is_liquidation=True,
                    timestamp_ms=ts,
                )
                if cooldown_ms > 0:
                    self.symbol_cooldown_until[sym] = ts + cooldown_ms
                closed_count += 1
                continue

            # 2D. Check Stop-Loss / Trailing Stop trigger
            sl = float(pos["current_stop_loss"])
            sl_hit = (pos["side"] == "LONG" and mark_price <= sl) or (
                pos["side"] == "SHORT" and mark_price >= sl
            )
            if sl_hit:
                if pos["tightened_by_high_vol"]:
                    reason = f"高危波动收紧止损 ({cfg.get('highVolTightenAtr', 1.0)}×ATR)"
                elif pos["partial_tp_done"]:
                    if abs(sl - float(pos["entry_price"])) <= float(pos["entry_price"]) * 0.0008:
                        reason = "保本止损触发"
                    else:
                        reason = f"ATR 移动止盈 ({pos['trailing_atr_mult'] or cfg.get('breakoutTrailingAtr', 2.0)}×ATR)"
                else:
                    reason = "触发初始止损"

                tr = self.close_position(
                    pos["id"],
                    raw_exit_price=mark_price,
                    exit_regime=cur_regime,
                    close_reason=reason,
                    close_ratio=1.0,
                    timestamp_ms=ts,
                )
                if cooldown_ms > 0 and (not bool(pos["partial_tp_done"]) or (tr and float(tr["net_pnl"]) < 0)):
                    self.symbol_cooldown_until[sym] = ts + cooldown_ms
                closed_count += 1
                continue

            # 2E. Check 1.5R Partial Take-Profit (40% close + Breakeven + 2.0x ATR trailing)
            if pos["origin_strategy"] == "BREAKOUT_MOMENTUM" and not bool(pos["partial_tp_done"]):
                r_mult = float(cfg.get("breakoutPartialTpR", 1.5))
                close_ratio = float(cfg.get("breakoutPartialCloseRatio", 0.4))
                entry_p = float(pos["entry_price"])
                r_val = float(pos["initial_risk_r"])
                trigger_p = entry_p + r_mult * r_val if pos["side"] == "LONG" else entry_p - r_mult * r_val
                reached = (pos["side"] == "LONG" and mark_price >= trigger_p) or (
                    pos["side"] == "SHORT" and mark_price <= trigger_p
                )
                if reached:
                    self.close_position(
                        pos["id"],
                        raw_exit_price=mark_price,
                        exit_regime=cur_regime,
                        close_reason=f"{r_mult:.1f}R 减仓 ({int(close_ratio * 100)}%) + 止损移至保本",
                        close_ratio=close_ratio,
                        timestamp_ms=ts,
                    )
                    # Reload updated position & move SL to breakeven + enable 2.0x ATR trail
                    updated = self.db.get_position(pos["id"])
                    if updated:
                        updated["partial_tp_done"] = True
                        updated["partial_tp_price"] = mark_price
                        if updated["side"] == "LONG":
                            updated["current_stop_loss"] = max(float(updated["current_stop_loss"]), entry_p)
                        else:
                            updated["current_stop_loss"] = min(float(updated["current_stop_loss"]), entry_p)
                        updated["trailing_atr_mult"] = (
                            float(cfg.get("highVolTightenAtr", 1.0))
                            if updated["tightened_by_high_vol"]
                            else float(cfg.get("breakoutTrailingAtr", 2.0))
                        )
                        updated["updated_at"] = ts
                        self.db.upsert_position(updated)
                        pos = updated
                    partial_count += 1

            # 2F. Check Fixed Target Take-Profit (Bollinger+RSI / Extreme Reversal)
            elif pos["take_profit"] is not None:
                tp = float(pos["take_profit"])
                tp_hit = (pos["side"] == "LONG" and mark_price >= tp) or (
                    pos["side"] == "SHORT" and mark_price <= tp
                )
                if tp_hit:
                    reason = (
                        f"布林带{'对侧轨' if cfg.get('rangeTakeProfitMode') == 'OPPOSITE_BAND' else '中轨'}固定止盈"
                        if pos["origin_strategy"] == "BOLLINGER_RSI_MEAN_REVERSION"
                        else "极端费率均线回归止盈"
                    )
                    self.close_position(
                        pos["id"],
                        raw_exit_price=mark_price,
                        exit_regime=cur_regime,
                        close_reason=reason,
                        close_ratio=1.0,
                        timestamp_ms=ts,
                    )
                    closed_count += 1
                    continue

            # 2G. Ratchet Dynamic Trailing Stop monotonically if active
            if pos["trailing_atr_mult"] is not None and atr15m > 0:
                trail_dist = float(pos["trailing_atr_mult"]) * atr15m
                if pos["side"] == "LONG":
                    cand = float(pos["highest_price"]) - trail_dist
                    if cand > float(pos["current_stop_loss"]):
                        pos["current_stop_loss"] = cand
                        self.db.upsert_position(pos)
                else:
                    cand = float(pos["lowest_price"]) + trail_dist
                    if cand < float(pos["current_stop_loss"]):
                        pos["current_stop_loss"] = cand
                        self.db.upsert_position(pos)

        # Step 3: Auto-Entry Scanning when Auto Paper Trading is ENABLED
        if auto_enabled:
            for sym, reg in regimes.items():
                if reg["entry_locked"]:
                    continue
                if self.symbol_cooldown_until.get(sym, 0) > ts:
                    continue
                micro, prev_micro = micros.get(sym, ({}, None))
                sig = evaluate_routed_15m_signal(reg, micro, prev_micro, cfg)
                if not sig:
                    continue

                mark_price = float(market_snapshot[sym]["mark_price"])
                opened, _ = self.open_position(
                    symbol=sym,
                    side=sig["side"],
                    raw_price=mark_price,
                    stop_loss=float(sig["stop_loss"]),
                    take_profit=float(sig["take_profit"]) if sig["take_profit"] is not None else None,
                    origin_strategy=sig["strategy"],
                    entry_regime=reg["regime"],
                    size_multiplier=float(sig["size_multiplier"]),
                    reason=sig["reason"],
                    timestamp_ms=ts,
                )
                if opened:
                    opened_count += 1

        # Step 4: Update scan telemetry & equity curve snapshot
        self.db.update_account(
            last_scan_at=ts,
            total_scans=int(acct["total_scans"]) + 1,
        )
        self._snapshot_equity(force=(opened_count > 0 or closed_count > 0 or partial_count > 0), ts=ts)

        self.last_scan_summary = (
            f"扫描 {len(regimes)} 标的 | 新开 {opened_count} | 1.5R减仓 {partial_count} | 平仓 {closed_count}"
        )
        return {
            "scanned_symbols": len(regimes),
            "opened": opened_count,
            "partial_closed": partial_count,
            "closed": closed_count,
            "summary": self.last_scan_summary,
            "timestamp_ms": ts,
        }

    def _snapshot_equity(self, force: bool = False, ts: Optional[int] = None) -> None:
        acct = self.db.get_account()
        positions = self.db.list_positions()
        used_margin = sum(float(p["isolated_margin"]) for p in positions)
        unreal = sum(
            calc_unrealized_pnl(
                p["side"], float(p["entry_price"]), float(p["mark_price"]), float(p["remaining_qty"])
            )
            for p in positions
        )
        wallet = float(acct["wallet_balance"])
        self.db.record_equity_snapshot(
            total_equity=wallet + unreal,
            wallet_balance=wallet,
            unrealized_pnl=unreal,
            used_margin=used_margin,
            open_positions_count=len(positions),
            force=force,
            ts=ts,
        )
