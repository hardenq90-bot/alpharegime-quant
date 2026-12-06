from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Tuple


@dataclass
class Candle:
    timestamp: int  # ms
    open: float
    high: float
    low: float
    close: float
    volume: float
    funding_rate: float = 0.0001
    open_interest: float = 500_000_000.0


def compute_sma(values: List[float], period: int) -> List[float]:
    n = len(values)
    out = [math.nan] * n
    if period <= 0 or n < period:
        return out
    s = 0.0
    for i, v in enumerate(values):
        s += v
        if i >= period:
            s -= values[i - period]
        if i >= period - 1:
            out[i] = s / period
    return out


def compute_ema(values: List[float], period: int) -> List[float]:
    n = len(values)
    out = [math.nan] * n
    if period <= 0 or n < period:
        return out
    out[period - 1] = sum(values[:period]) / period
    k = 2.0 / (period + 1)
    for i in range(period, n):
        out[i] = values[i] * k + out[i - 1] * (1.0 - k)
    return out


def compute_true_range(candles: List[Candle]) -> List[float]:
    n = len(candles)
    if n == 0:
        return []
    tr = [0.0] * n
    tr[0] = candles[0].high - candles[0].low
    for i in range(1, n):
        h = candles[i].high
        l = candles[i].low
        pc = candles[i - 1].close
        tr[i] = max(h - l, abs(h - pc), abs(l - pc))
    return tr


def compute_wilder_atr(candles: List[Candle], period: int) -> List[float]:
    n = len(candles)
    atr = [math.nan] * n
    if period <= 0 or n < period:
        return atr
    tr = compute_true_range(candles)
    atr[period - 1] = sum(tr[:period]) / period
    for i in range(period, n):
        atr[i] = (atr[i - 1] * (period - 1) + tr[i]) / period
    return atr


def compute_wilder_adx(candles: List[Candle], period: int = 14) -> Tuple[List[float], List[float], List[float]]:
    n = len(candles)
    adx = [math.nan] * n
    pdi = [math.nan] * n
    mdi = [math.nan] * n
    if n <= period:
        return adx, pdi, mdi

    tr = compute_true_range(candles)
    pdm = [0.0] * n
    mdm = [0.0] * n
    for i in range(1, n):
        up = candles[i].high - candles[i - 1].high
        dn = candles[i - 1].low - candles[i].low
        pdm[i] = up if (up > dn and up > 0) else 0.0
        mdm[i] = dn if (dn > up and dn > 0) else 0.0

    smooth_tr = sum(tr[1 : period + 1])
    smooth_pdm = sum(pdm[1 : period + 1])
    smooth_mdm = sum(mdm[1 : period + 1])
    dx = [math.nan] * n

    def calc(idx: int) -> None:
        p = 100.0 * (smooth_pdm / smooth_tr) if smooth_tr > 0 else 0.0
        m = 100.0 * (smooth_mdm / smooth_tr) if smooth_tr > 0 else 0.0
        pdi[idx] = p
        mdi[idx] = m
        dx[idx] = 100.0 * abs(p - m) / (p + m) if (p + m) > 0 else 0.0

    calc(period)
    for i in range(period + 1, n):
        smooth_tr = smooth_tr - smooth_tr / period + tr[i]
        smooth_pdm = smooth_pdm - smooth_pdm / period + pdm[i]
        smooth_mdm = smooth_mdm - smooth_mdm / period + mdm[i]
        calc(i)

    first_adx = 2 * period - 1
    if n > first_adx:
        adx[first_adx] = sum(dx[period : first_adx + 1]) / period
        for i in range(first_adx + 1, n):
            adx[i] = (adx[i - 1] * (period - 1) + dx[i]) / period

    return adx, pdi, mdi


def compute_wilder_rsi(closes: List[float], period: int = 14) -> List[float]:
    n = len(closes)
    rsi = [math.nan] * n
    if n <= period:
        return rsi

    avg_gain = 0.0
    avg_loss = 0.0
    for i in range(1, period + 1):
        diff = closes[i] - closes[i - 1]
        if diff > 0:
            avg_gain += diff
        else:
            avg_loss -= diff
    avg_gain /= period
    avg_loss /= period

    def to_rsi(g: float, l: float) -> float:
        if l == 0.0:
            return 50.0 if g == 0.0 else 100.0
        return 100.0 - 100.0 / (1.0 + g / l)

    rsi[period] = to_rsi(avg_gain, avg_loss)
    for i in range(period + 1, n):
        diff = closes[i] - closes[i - 1]
        gain = diff if diff > 0 else 0.0
        loss = -diff if diff < 0 else 0.0
        avg_gain = (avg_gain * (period - 1) + gain) / period
        avg_loss = (avg_loss * (period - 1) + loss) / period
        rsi[i] = to_rsi(avg_gain, avg_loss)
    return rsi


def compute_bollinger(closes: List[float], period: int = 20, mult: float = 2.0) -> List[Dict[str, float]]:
    n = len(closes)
    out: List[Dict[str, float]] = []
    for i in range(n):
        if i < period - 1:
            out.append({"upper": math.nan, "middle": math.nan, "lower": math.nan, "percent_b": 0.5})
            continue
        window = closes[i - period + 1 : i + 1]
        mean = sum(window) / period
        var = sum((x - mean) ** 2 for x in window) / period
        sd = math.sqrt(var)
        up = mean + mult * sd
        lo = mean - mult * sd
        width = up - lo
        pb = (closes[i] - lo) / width if width > 0 else 0.5
        out.append({"upper": up, "middle": mean, "lower": lo, "percent_b": pb})
    return out


def detect_rsi_divergence(candles: List[Candle], rsi_arr: List[float], idx: int) -> str:
    if idx < 24 or math.isnan(rsi_arr[idx]):
        return "NONE"

    prior_high = -math.inf
    prior_high_rsi = -math.inf
    prior_low = math.inf
    prior_low_rsi = math.inf
    for j in range(idx - 22, idx - 5):
        if math.isnan(rsi_arr[j]):
            continue
        if candles[j].high > prior_high:
            prior_high = candles[j].high
            prior_high_rsi = rsi_arr[j]
        if candles[j].low < prior_low:
            prior_low = candles[j].low
            prior_low_rsi = rsi_arr[j]

    recent_high = -math.inf
    recent_high_rsi = -math.inf
    recent_low = math.inf
    recent_low_rsi = math.inf
    for j in range(idx - 5, idx + 1):
        if math.isnan(rsi_arr[j]):
            continue
        if candles[j].high > recent_high:
            recent_high = candles[j].high
            recent_high_rsi = rsi_arr[j]
        if candles[j].low < recent_low:
            recent_low = candles[j].low
            recent_low_rsi = rsi_arr[j]

    if (
        recent_high > prior_high * 1.001
        and prior_high_rsi >= 62
        and recent_high_rsi <= prior_high_rsi - 3.5
        and rsi_arr[idx] >= 54
    ):
        return "BEARISH"
    if (
        recent_low < prior_low * 0.999
        and prior_low_rsi <= 38
        and recent_low_rsi >= prior_low_rsi + 3.5
        and rsi_arr[idx] <= 46
    ):
        return "BULLISH"
    return "NONE"


def aggregate_candles(candles_15m: List[Candle], group_size: int) -> List[Candle]:
    bucket_ms = group_size * 15 * 60 * 1000
    result: List[Candle] = []
    cur_key = -1
    for c in candles_15m:
        key = (c.timestamp // bucket_ms) * bucket_ms
        if key != cur_key or not result:
            cur_key = key
            result.append(
                Candle(
                    timestamp=key,
                    open=c.open,
                    high=c.high,
                    low=c.low,
                    close=c.close,
                    volume=c.volume,
                    funding_rate=c.funding_rate,
                    open_interest=c.open_interest,
                )
            )
        else:
            last = result[-1]
            if c.high > last.high:
                last.high = c.high
            if c.low < last.low:
                last.low = c.low
            last.close = c.close
            last.volume += c.volume
            last.funding_rate = c.funding_rate
            last.open_interest = c.open_interest
    return result


def evaluate_regime_latest(
    symbol: str,
    candles_15m: List[Candle],
    cfg: Dict[str, Any],
) -> Dict[str, Any]:
    """
    Runs the full Priority 1 -> 4 Market Regime Detector on 1H or 4H aggregated candles
    plus zero-delay intrabar High-Volatility circuit-breaker check on the forming macro bar.
    """
    tf = cfg.get("macroTimeframe", "1H")
    group_size = 16 if tf == "4H" else 4
    macro_candles = aggregate_candles(candles_15m, group_size)
    closes = [c.close for c in macro_candles]

    ema20_arr = compute_ema(closes, 20)
    ema60_arr = compute_ema(closes, 60)
    atr14_arr = compute_wilder_atr(macro_candles, 14)
    atr20_arr = compute_wilder_atr(macro_candles, 20)
    atr60_arr = compute_wilder_atr(macro_candles, 60)
    adx_arr, _, _ = compute_wilder_adx(macro_candles, 14)
    rsi_arr = compute_wilder_rsi(closes, 14)
    bb_arr = compute_bollinger(closes, 20, 2.0)

    min_spread = float(cfg.get("minEmaSpreadPct", 0.0015))
    adx_trend = float(cfg.get("adxTrendThreshold", 25.0))
    adx_range = float(cfg.get("adxRangeThreshold", 20.0))
    funding_th = float(cfg.get("fundingRateThreshold", 0.0005))
    rsi_ob = float(cfg.get("rsiOverbought", 75.0))
    rsi_os = float(cfg.get("rsiOversold", 25.0))
    hv_bar_mult = float(cfg.get("highVolBarAtrMult", 3.0))
    hv_atr_ratio = float(cfg.get("highVolAtrRatio", 1.5))
    debounce_req = max(1, int(round(float(cfg.get("trendDebounceBars", 2)))))

    cur_regime = "RANGING"
    trend_dir = "NONE"
    sentiment_bias = "NEUTRAL"
    confirm_count = 0
    pending_dir = "NONE"
    trigger_reason = ""
    latest_ind: Dict[str, Any] = {}

    for i, c in enumerate(macro_candles):
        ema20 = ema20_arr[i] if math.isfinite(ema20_arr[i]) else c.close
        ema60 = ema60_arr[i] if math.isfinite(ema60_arr[i]) else c.close
        spread = (ema20 - ema60) / ema60 if ema60 > 0 else 0.0
        atr14 = atr14_arr[i] if math.isfinite(atr14_arr[i]) else max(c.high - c.low, c.close * 0.005)
        atr20 = atr20_arr[i] if math.isfinite(atr20_arr[i]) else atr14
        atr60 = atr60_arr[i] if math.isfinite(atr60_arr[i]) else atr20
        atr_ratio = atr20 / atr60 if atr60 > 0 else 1.0
        bar_range = c.high - c.low
        bar_mult = bar_range / atr14 if atr14 > 0 else 0.0
        adx14 = adx_arr[i] if math.isfinite(adx_arr[i]) else 15.0
        rsi14 = rsi_arr[i] if math.isfinite(rsi_arr[i]) else 50.0
        div = detect_rsi_divergence(macro_candles, rsi_arr, i)
        bb = bb_arr[i]

        alignment = "NONE"
        if math.isfinite(ema20_arr[i]) and math.isfinite(ema60_arr[i]):
            if ema20 > ema60 and spread >= min_spread and c.close > ema60:
                alignment = "BULL"
            elif ema20 < ema60 and abs(spread) >= min_spread and c.close < ema60:
                alignment = "BEAR"

        is_high_vol = (bar_mult > hv_bar_mult) or (atr_ratio > hv_atr_ratio)
        is_extreme = abs(c.funding_rate) > funding_th and (
            rsi14 > rsi_ob or rsi14 < rsi_os or div != "NONE"
        )
        raw_trend = adx14 > adx_trend and alignment != "NONE"

        if is_high_vol:
            cur_regime = "HIGH_VOLATILITY"
            trend_dir = "NONE"
            sentiment_bias = "NEUTRAL"
            confirm_count = 0
            pending_dir = "NONE"
            trigger_reason = f"高危波动零延迟触发 (振幅 {bar_mult:.2f}×ATR / 比值 {atr_ratio:.2f})"
        elif is_extreme:
            cur_regime = "EXTREME_SENTIMENT"
            trend_dir = "NONE"
            confirm_count = 0
            pending_dir = "NONE"
            if c.funding_rate > 0 and (rsi14 > rsi_ob or div == "BEARISH"):
                sentiment_bias = "OVERHEATED_LONG"
            elif c.funding_rate < 0 and (rsi14 < rsi_os or div == "BULLISH"):
                sentiment_bias = "PANIC_SHORT"
            else:
                sentiment_bias = "OVERHEATED_LONG" if c.funding_rate > 0 else "PANIC_SHORT"
            trigger_reason = f"极端情绪 (费率 {c.funding_rate*100:.4f}% / RSI {rsi14:.1f})"
        elif cur_regime == "TRENDING":
            if adx14 < adx_range:
                cur_regime = "RANGING"
                trend_dir = "NONE"
                confirm_count = 0
                pending_dir = "NONE"
                trigger_reason = f"ADX={adx14:.1f} < {adx_range:.0f}，退回宽幅震荡"
            else:
                if alignment != "NONE" and alignment == trend_dir:
                    confirm_count = debounce_req
                elif alignment != "NONE" and alignment != trend_dir and adx14 > adx_trend:
                    flip_cnt = confirm_count + 1 if pending_dir == alignment else 1
                    if flip_cnt >= debounce_req:
                        trend_dir = alignment
                        confirm_count = debounce_req
                        pending_dir = alignment
                    else:
                        confirm_count = flip_cnt
                        pending_dir = alignment
                trigger_reason = f"单边趋势 ({trend_dir}, ADX={adx14:.1f})"
        else:
            if raw_trend:
                cnt = confirm_count + 1 if pending_dir == alignment else 1
                if cnt >= debounce_req:
                    cur_regime = "TRENDING"
                    trend_dir = alignment
                    confirm_count = cnt
                    pending_dir = alignment
                    trigger_reason = f"连续 {cnt} 根满足单边趋势 ({alignment}, ADX={adx14:.1f})"
                else:
                    cur_regime = "RANGING"
                    trend_dir = "NONE"
                    confirm_count = cnt
                    pending_dir = alignment
                    trigger_reason = f"防抖确认中 ({cnt}/{debounce_req})"
            else:
                cur_regime = "RANGING"
                trend_dir = "NONE"
                confirm_count = 0
                pending_dir = "NONE"
                trigger_reason = f"宽幅震荡 (ADX={adx14:.1f})"

        latest_ind = {
            "close": c.close,
            "adx14": adx14,
            "ema20": ema20,
            "ema60": ema60,
            "ema_alignment": alignment,
            "atr14": atr14,
            "atr_ratio": atr_ratio,
            "bar_range_atr_mult": bar_mult,
            "rsi14": rsi14,
            "rsi_divergence": div,
            "funding_rate": c.funding_rate,
            "open_interest": c.open_interest,
            "bb_upper": bb["upper"] if math.isfinite(bb["upper"]) else c.close * 1.02,
            "bb_middle": bb["middle"] if math.isfinite(bb["middle"]) else c.close,
            "bb_lower": bb["lower"] if math.isfinite(bb["lower"]) else c.close * 0.98,
        }

    strategy_map = {
        "HIGH_VOLATILITY": "RISK_LOCKDOWN",
        "EXTREME_SENTIMENT": "EXTREME_FUNDING_REVERSAL",
        "TRENDING": "BREAKOUT_MOMENTUM",
        "RANGING": "BOLLINGER_RSI_MEAN_REVERSION",
    }

    return {
        "symbol": symbol,
        "timeframe": tf,
        "regime": cur_regime,
        "active_strategy": strategy_map[cur_regime],
        "trend_direction": trend_dir,
        "sentiment_bias": sentiment_bias,
        "entry_locked": cur_regime == "HIGH_VOLATILITY",
        "size_multiplier": 0.0
        if cur_regime == "HIGH_VOLATILITY"
        else float(cfg.get("extremeSentimentSizeRatio", 0.5))
        if cur_regime == "EXTREME_SENTIMENT"
        else 1.0,
        "trigger_reason": trigger_reason,
        "indicators": latest_ind,
    }


def compute_latest_micro(candles_15m: List[Candle], lookback: int = 20) -> Tuple[Dict[str, float], Optional[Dict[str, float]]]:
    closes = [c.close for c in candles_15m]
    vols = [c.volume for c in candles_15m]
    ema9 = compute_ema(closes, 9)
    ema20 = compute_ema(closes, 20)
    ema60 = compute_ema(closes, 60)
    atr14 = compute_wilder_atr(candles_15m, 14)
    rsi14 = compute_wilder_rsi(closes, 14)
    bb = compute_bollinger(closes, 20, 2.0)
    vol_sma = compute_sma(vols, 20)

    def pack(idx: int) -> Dict[str, float]:
        c = candles_15m[idx]
        start = max(0, idx - lookback)
        prev_high = max((candles_15m[j].high for j in range(start, idx)), default=c.high)
        prev_low = min((candles_15m[j].low for j in range(start, idx)), default=c.low)
        vs = vol_sma[idx] if math.isfinite(vol_sma[idx]) and vol_sma[idx] > 0 else max(c.volume, 1.0)
        b = bb[idx]
        return {
            "timestamp": float(c.timestamp),
            "open": c.open,
            "high": c.high,
            "low": c.low,
            "close": c.close,
            "volume": c.volume,
            "ema9": ema9[idx] if math.isfinite(ema9[idx]) else c.close,
            "ema20": ema20[idx] if math.isfinite(ema20[idx]) else c.close,
            "ema60": ema60[idx] if math.isfinite(ema60[idx]) else c.close,
            "atr14": atr14[idx] if math.isfinite(atr14[idx]) else max(c.high - c.low, c.close * 0.003),
            "rsi14": rsi14[idx] if math.isfinite(rsi14[idx]) else 50.0,
            "bb_upper": b["upper"] if math.isfinite(b["upper"]) else c.close * 1.01,
            "bb_middle": b["middle"] if math.isfinite(b["middle"]) else c.close,
            "bb_lower": b["lower"] if math.isfinite(b["lower"]) else c.close * 0.99,
            "volume_ratio": c.volume / vs if vs > 0 else 1.0,
            "prev_high": prev_high,
            "prev_low": prev_low,
        }

    if len(candles_15m) == 0:
        return {}, None
    cur = pack(len(candles_15m) - 1)
    prev = pack(len(candles_15m) - 2) if len(candles_15m) >= 2 else None
    return cur, prev


def evaluate_routed_15m_signal(
    regime_snap: Dict[str, Any],
    micro: Dict[str, float],
    prev_micro: Optional[Dict[str, float]],
    cfg: Dict[str, Any],
) -> Optional[Dict[str, Any]]:
    """Evaluates the active strategy signal on 15m based on the routed market regime."""
    if not micro or not prev_micro or micro.get("atr14", 0) <= 0:
        return None

    regime = regime_snap["regime"]
    if regime == "HIGH_VOLATILITY":
        return None

    close = micro["close"]
    atr14 = micro["atr14"]

    if regime == "TRENDING":
        tdir = regime_snap["trend_direction"]
        vol_mult = float(cfg.get("breakoutVolumeMult", 1.8))
        if micro["volume_ratio"] < vol_mult:
            return None
        stop_dist = max(atr14 * float(cfg.get("breakoutInitialStopAtr", 1.5)), close * 0.004)
        if tdir == "BULL" and close > micro["prev_high"] and close > micro["open"] and close > micro["ema20"]:
            return {
                "side": "LONG",
                "strategy": "BREAKOUT_MOMENTUM",
                "entry_price": close,
                "stop_loss": close - stop_dist,
                "take_profit": None,
                "size_multiplier": 1.0,
                "reason": f"15m放量突破({micro['volume_ratio']:.2f}×均量)，顺大周期多头",
            }
        if tdir == "BEAR" and close < micro["prev_low"] and close < micro["open"] and close < micro["ema20"]:
            return {
                "side": "SHORT",
                "strategy": "BREAKOUT_MOMENTUM",
                "entry_price": close,
                "stop_loss": close + stop_dist,
                "take_profit": None,
                "size_multiplier": 1.0,
                "reason": f"15m放量跌破({micro['volume_ratio']:.2f}×均量)，顺大周期空头",
            }
        return None

    if regime == "RANGING":
        upper = micro["bb_upper"]
        middle = micro["bb_middle"]
        lower = micro["bb_lower"]
        if upper <= lower:
            return None
        stop_dist = max(atr14 * float(cfg.get("rangeStopAtr", 1.5)), close * 0.004)
        rsi_os = float(cfg.get("rangeRsiOversold", 32.0))
        rsi_ob = float(cfg.get("rangeRsiOverbought", 68.0))
        tp_mode = cfg.get("rangeTakeProfitMode", "MID_BAND")

        touched_lower = micro["low"] <= lower * 1.001 or prev_micro["low"] <= prev_micro["bb_lower"] * 1.001
        if touched_lower and (micro["rsi14"] <= rsi_os or prev_micro["rsi14"] <= rsi_os) and (close >= micro["open"] or close > prev_micro["close"]) and close < middle:
            target = upper if tp_mode == "OPPOSITE_BAND" else middle
            if target > close * 1.0025:
                return {
                    "side": "LONG",
                    "strategy": "BOLLINGER_RSI_MEAN_REVERSION",
                    "entry_price": close,
                    "stop_loss": min(micro["low"], close) - stop_dist * 0.85,
                    "take_profit": target,
                    "size_multiplier": 1.0,
                    "reason": f"触及布林下轨且RSI={micro['rsi14']:.1f}超卖反抽，目标{'上轨' if tp_mode == 'OPPOSITE_BAND' else '中轨'}",
                }

        touched_upper = micro["high"] >= upper * 0.999 or prev_micro["high"] >= prev_micro["bb_upper"] * 0.999
        if touched_upper and (micro["rsi14"] >= rsi_ob or prev_micro["rsi14"] >= rsi_ob) and (close <= micro["open"] or close < prev_micro["close"]) and close > middle:
            target = lower if tp_mode == "OPPOSITE_BAND" else middle
            if target < close * 0.9975:
                return {
                    "side": "SHORT",
                    "strategy": "BOLLINGER_RSI_MEAN_REVERSION",
                    "entry_price": close,
                    "stop_loss": max(micro["high"], close) + stop_dist * 0.85,
                    "take_profit": target,
                    "size_multiplier": 1.0,
                    "reason": f"触及布林上轨且RSI={micro['rsi14']:.1f}超买回落，目标{'下轨' if tp_mode == 'OPPOSITE_BAND' else '中轨'}",
                }
        return None

    if regime == "EXTREME_SENTIMENT":
        macro = regime_snap["indicators"]
        bias = regime_snap["sentiment_bias"]
        tight_dist = max(atr14 * float(cfg.get("extremeReversalTightStopAtr", 1.1)), close * 0.003)
        size_cap = float(cfg.get("extremeSentimentSizeRatio", 0.5))

        if bias == "OVERHEATED_LONG":
            reject = (close < micro["open"] and (close < micro["ema9"] or micro["rsi14"] < prev_micro["rsi14"])) or (
                prev_micro["rsi14"] >= 68 and micro["rsi14"] < prev_micro["rsi14"] - 1.5
            )
            if reject:
                cands = [p for p in [macro["ema20"], micro["ema60"], micro["bb_middle"]] if p < close - tight_dist * 1.25]
                target = min(cands) if cands else close - tight_dist * 2.1
                return {
                    "side": "SHORT",
                    "strategy": "EXTREME_FUNDING_REVERSAL",
                    "entry_price": close,
                    "stop_loss": max(micro["high"], prev_micro["high"]) + tight_dist * 0.65,
                    "take_profit": target,
                    "size_multiplier": size_cap,
                    "reason": f"极端正费率过热，50%轻仓紧止损做空回归均线",
                }
        elif bias == "PANIC_SHORT":
            bounce = (close > micro["open"] and (close > micro["ema9"] or micro["rsi14"] > prev_micro["rsi14"])) or (
                prev_micro["rsi14"] <= 32 and micro["rsi14"] > prev_micro["rsi14"] + 1.5
            )
            if bounce:
                cands = [p for p in [macro["ema20"], micro["ema60"], micro["bb_middle"]] if p > close + tight_dist * 1.25]
                target = max(cands) if cands else close + tight_dist * 2.1
                return {
                    "side": "LONG",
                    "strategy": "EXTREME_FUNDING_REVERSAL",
                    "entry_price": close,
                    "stop_loss": min(micro["low"], prev_micro["low"]) - tight_dist * 0.65,
                    "take_profit": target,
                    "size_multiplier": size_cap,
                    "reason": f"极端负费率恐慌，50%轻仓紧止损做多回归均线",
                }
        return None

    return None
