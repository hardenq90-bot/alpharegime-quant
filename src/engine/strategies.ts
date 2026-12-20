import type {
  EngineConfig,
  MacroIndicators,
  MicroIndicators,
  RegimeSnapshot,
  SignalCandidate,
  TrendDirection,
} from './types.ts';

/**
 * Core Engine Strategy: 放量突破动量策略 (Volume Breakout Momentum)
 * - Breaks key 20-bar range high/low on active signal timeframe (15m / 30m / 1h)
 * - Volume >= 1.8x 20-bar average volume
 * - Zero-lag macro EMA direction filter: EMA20 > EMA50 allows LONG, EMA20 < EMA50 allows SHORT
 *   (no longer forced to wait for delayed ADX/debounce TRENDING tag when ignition happens!)
 * - No fixed take-profit target (uses dynamic 1.5R 40% partial TP + BE + 2.0x ATR trailing)
 */
export function evaluateBreakoutMomentumSignal(
  micro: MicroIndicators,
  prevMicro: MicroIndicators | null,
  macro: MacroIndicators,
  trendDirection: TrendDirection,
  config: EngineConfig
): SignalCandidate | null {
  if (!prevMicro || micro.atr14 <= 0) return null;

  // Macro EMA20 vs EMA50 directional filter (fallback to EMA60 if ema50 missing in legacy fixtures)
  const slowEma = Number.isFinite(macro.ema50) ? (macro.ema50 as number) : macro.ema60;
  if (!Number.isFinite(macro.ema20) || !Number.isFinite(slowEma)) return null;
  const macroEmaDir: TrendDirection =
    macro.ema20 > slowEma ? 'BULL' : macro.ema20 < slowEma ? 'BEAR' : 'NONE';

  // Prefer live macro EMA20 vs EMA50 directional filter directly (eliminates lagged hysteresis direction)
  const dir: TrendDirection =
    macroEmaDir !== 'NONE' ? macroEmaDir : trendDirection;

  if (dir === 'NONE') return null;

  const volConfirmed = micro.volumeRatio >= config.breakoutVolumeMult;
  if (!volConfirmed) return null;

  const tfLabel = config.signalTimeframe || '15m';
  const stopDist = Math.max(micro.atr14 * config.breakoutInitialStopAtr, micro.close * 0.004);
  const emaSpreadScore = Math.min(2.0, Math.abs(macro.emaSpreadPct || 0) * 100);

  if (dir === 'BULL') {
    const brokeResistance =
      micro.close > micro.prevHigh20 &&
      micro.close > micro.open &&
      micro.close > micro.ema20;
    if (brokeResistance) {
      const breakoutExtAtr = Math.max(0, (micro.close - micro.prevHigh20) / micro.atr14);
      const signalScore = Number(
        (micro.volumeRatio * 10 + Math.min(3.0, breakoutExtAtr) * 3 + emaSpreadScore).toFixed(2)
      );
      return {
        side: 'LONG',
        strategy: 'BREAKOUT_MOMENTUM',
        entryPrice: micro.close,
        stopLoss: micro.close - stopDist,
        takeProfit: null, // Dynamic partial TP + 2.0x ATR trailing, no rigid fixed TP
        sizeMultiplier: 1.0,
        volumeRatio: micro.volumeRatio,
        signalScore,
        reason: `${tfLabel}放量突破前${config.breakoutLookbackBars}根高点 (${micro.prevHigh20.toFixed(2)})，量比 ${micro.volumeRatio.toFixed(2)}× ≥ ${config.breakoutVolumeMult}×，大周期 EMA20>EMA50 顺势做多`,
      };
    }
  } else if (dir === 'BEAR') {
    const brokeSupport =
      micro.close < micro.prevLow20 &&
      micro.close < micro.open &&
      micro.close < micro.ema20;
    if (brokeSupport) {
      const breakoutExtAtr = Math.max(0, (micro.prevLow20 - micro.close) / micro.atr14);
      const signalScore = Number(
        (micro.volumeRatio * 10 + Math.min(3.0, breakoutExtAtr) * 3 + emaSpreadScore).toFixed(2)
      );
      return {
        side: 'SHORT',
        strategy: 'BREAKOUT_MOMENTUM',
        entryPrice: micro.close,
        stopLoss: micro.close + stopDist,
        takeProfit: null,
        sizeMultiplier: 1.0,
        volumeRatio: micro.volumeRatio,
        signalScore,
        reason: `${tfLabel}放量跌破前${config.breakoutLookbackBars}根低点 (${micro.prevLow20.toFixed(2)})，量比 ${micro.volumeRatio.toFixed(2)}× ≥ ${config.breakoutVolumeMult}×，大周期 EMA20<EMA50 顺势做空`,
      };
    }
  }

  return null;
}

/**
 * Strategy 2 (for RANGING): 布林带 + RSI 均值回归策略 (Bollinger + RSI Mean Reversion)
 * - Price touches/pierces lower or upper Bollinger Band (20, 2) with extreme RSI
 * - Counter-trend entry with fixed take-profit at BB Middle Band or Opposite Band
 */
export function evaluateBollingerRsiSignal(
  micro: MicroIndicators,
  prevMicro: MicroIndicators | null,
  config: EngineConfig
): SignalCandidate | null {
  if (!prevMicro || micro.atr14 <= 0) return null;
  const { upper, middle, lower } = micro.bollinger;
  if (!Number.isFinite(upper) || !Number.isFinite(lower) || upper <= lower) return null;

  const stopDist = Math.max(micro.atr14 * config.rangeStopAtr, micro.close * 0.004);

  // Oversold mean reversion LONG: touched lower BB + RSI oversold + stabilization sign
  const touchedLower =
    micro.low <= lower * 1.001 || prevMicro.low <= prevMicro.bollinger.lower * 1.001;
  const rsiOversold =
    micro.rsi14 <= config.rangeRsiOversold || prevMicro.rsi14 <= config.rangeRsiOversold;
  const bullishStabilize = micro.close >= micro.open || micro.close > prevMicro.close;

  if (touchedLower && rsiOversold && bullishStabilize && micro.close < middle) {
    const targetPrice = config.rangeTakeProfitMode === 'OPPOSITE_BAND' ? upper : middle;
    if (targetPrice > micro.close * 1.0025) {
      return {
        side: 'LONG',
        strategy: 'BOLLINGER_RSI_MEAN_REVERSION',
        entryPrice: micro.close,
        stopLoss: Math.min(micro.low, micro.close) - stopDist * 0.85,
        takeProfit: targetPrice,
        sizeMultiplier: 1.0,
        reason: `15m触及布林下轨 (${lower.toFixed(2)}) 且 RSI=${micro.rsi14.toFixed(1)} 超卖反抽，目标${config.rangeTakeProfitMode === 'OPPOSITE_BAND' ? '上轨' : '中轨'} (${targetPrice.toFixed(2)})`,
      };
    }
  }

  // Overbought mean reversion SHORT: touched upper BB + RSI overbought + rejection sign
  const touchedUpper =
    micro.high >= upper * 0.999 || prevMicro.high >= prevMicro.bollinger.upper * 0.999;
  const rsiOverbought =
    micro.rsi14 >= config.rangeRsiOverbought || prevMicro.rsi14 >= config.rangeRsiOverbought;
  const bearishReject = micro.close <= micro.open || micro.close < prevMicro.close;

  if (touchedUpper && rsiOverbought && bearishReject && micro.close > middle) {
    const targetPrice = config.rangeTakeProfitMode === 'OPPOSITE_BAND' ? lower : middle;
    if (targetPrice < micro.close * 0.9975) {
      return {
        side: 'SHORT',
        strategy: 'BOLLINGER_RSI_MEAN_REVERSION',
        entryPrice: micro.close,
        stopLoss: Math.max(micro.high, micro.close) + stopDist * 0.85,
        takeProfit: targetPrice,
        sizeMultiplier: 1.0,
        reason: `15m触及布林上轨 (${upper.toFixed(2)}) 且 RSI=${micro.rsi14.toFixed(1)} 超买回落，目标${config.rangeTakeProfitMode === 'OPPOSITE_BAND' ? '下轨' : '中轨'} (${targetPrice.toFixed(2)})`,
      };
    }
  }

  return null;
}

/**
 * Strategy 3 (for EXTREME_SENTIMENT): 极端费率背离反转策略 (Extreme Funding Divergence Reversal)
 * - Triggered under extreme funding + RSI overbought/oversold or divergence
 * - Position size automatically capped at 50% (config.extremeSentimentSizeRatio)
 * - Strict tight stop-loss (1.1x ATR15m)
 * - Take-profit target: mean reversion to macro EMA20 / 15m EMA60
 */
export function evaluateExtremeFundingReversalSignal(
  micro: MicroIndicators,
  prevMicro: MicroIndicators | null,
  regimeSnap: RegimeSnapshot,
  config: EngineConfig,
  enforceRegimeFundingCheck = false
): SignalCandidate | null {
  if (!prevMicro || micro.atr14 <= 0) return null;

  const macro = regimeSnap.indicators;
  const absFunding = Math.abs(macro.fundingRate);

  if (enforceRegimeFundingCheck) {
    const cond =
      absFunding > config.fundingRateThreshold &&
      (macro.rsi14 > config.rsiOverbought ||
        macro.rsi14 < config.rsiOversold ||
        macro.rsiDivergence !== 'NONE');
    if (!cond) return null;
  }

  const tightStopDist = Math.max(
    micro.atr14 * config.extremeReversalTightStopAtr,
    micro.close * 0.003
  );

  // Overheated long sentiment -> Reversal SHORT toward EMA mean
  const isOverheatedShort =
    regimeSnap.sentimentBias === 'OVERHEATED_LONG' ||
    (enforceRegimeFundingCheck &&
      macro.fundingRate > config.fundingRateThreshold &&
      (macro.rsi14 > config.rsiOverbought || macro.rsiDivergence === 'BEARISH'));

  if (isOverheatedShort) {
    const microReject =
      (micro.close < micro.open && (micro.close < micro.ema9 || micro.rsi14 < prevMicro.rsi14)) ||
      (prevMicro.rsi14 >= 68 && micro.rsi14 < prevMicro.rsi14 - 1.5);

    if (microReject) {
      // Mean reversion target: macro EMA20 or 15m EMA60 (whichever gives clean mean reversion below price)
      const candidates = [macro.ema20, micro.ema60, micro.bollinger.middle].filter(
        (p) => Number.isFinite(p) && p < micro.close - tightStopDist * 1.25
      );
      const targetMean =
        candidates.length > 0
          ? Math.min(...candidates) // aim for macro mean reversion
          : micro.close - tightStopDist * 2.1;

      return {
        side: 'SHORT',
        strategy: 'EXTREME_FUNDING_REVERSAL',
        entryPrice: micro.close,
        stopLoss: Math.max(micro.high, prevMicro.high) + tightStopDist * 0.65,
        takeProfit: targetMean,
        sizeMultiplier: config.extremeSentimentSizeRatio, // 50% cap
        reason: `极端正费率 ${(macro.fundingRate * 100).toFixed(4)}% + ${macro.rsiDivergence === 'BEARISH' ? 'RSI顶背离' : `RSI=${macro.rsi14.toFixed(1)}超买`}，50%轻仓紧止损做空回归均线 (${targetMean.toFixed(2)})`,
      };
    }
  }

  // Panic short sentiment -> Reversal LONG toward EMA mean
  const isPanicLong =
    regimeSnap.sentimentBias === 'PANIC_SHORT' ||
    (enforceRegimeFundingCheck &&
      macro.fundingRate < -config.fundingRateThreshold &&
      (macro.rsi14 < config.rsiOversold || macro.rsiDivergence === 'BULLISH'));

  if (isPanicLong) {
    const microBounce =
      (micro.close > micro.open && (micro.close > micro.ema9 || micro.rsi14 > prevMicro.rsi14)) ||
      (prevMicro.rsi14 <= 32 && micro.rsi14 > prevMicro.rsi14 + 1.5);

    if (microBounce) {
      const candidates = [macro.ema20, micro.ema60, micro.bollinger.middle].filter(
        (p) => Number.isFinite(p) && p > micro.close + tightStopDist * 1.25
      );
      const targetMean =
        candidates.length > 0
          ? Math.max(...candidates)
          : micro.close + tightStopDist * 2.1;

      return {
        side: 'LONG',
        strategy: 'EXTREME_FUNDING_REVERSAL',
        entryPrice: micro.close,
        stopLoss: Math.min(micro.low, prevMicro.low) - tightStopDist * 0.65,
        takeProfit: targetMean,
        sizeMultiplier: config.extremeSentimentSizeRatio, // 50% cap
        reason: `极端负费率 ${(macro.fundingRate * 100).toFixed(4)}% + ${macro.rsiDivergence === 'BULLISH' ? 'RSI底背离' : `RSI=${macro.rsi14.toFixed(1)}超卖`}，50%轻仓紧止损做多回归均线 (${targetMean.toFixed(2)})`,
      };
    }
  }

  return null;
}
