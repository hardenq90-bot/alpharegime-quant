import type {
  Candle,
  EngineConfig,
  MacroIndicators,
  MacroTimeframe,
  MarketRegime,
  RegimeMachineState,
  RegimeRuleCheck,
  RegimeSnapshot,
  SentimentBias,
  StrategyId,
  TrendDirection,
} from './types.ts';
import { computeMacroIndicatorsSeries } from './indicators.ts';

export function createInitialRegimeState(timestamp = 0): RegimeMachineState {
  return {
    currentRegime: 'RANGING',
    trendDirection: 'NONE',
    sentimentBias: 'NEUTRAL',
    trendConfirmCount: 0,
    pendingTrendDirection: 'NONE',
    barsInCurrentRegime: 0,
    lastRegimeChangeTs: timestamp,
  };
}

export function mapRegimeToStrategy(
  regime: MarketRegime,
  enableExtremeReversal = false
): StrategyId {
  switch (regime) {
    case 'HIGH_VOLATILITY':
      return 'RISK_LOCKDOWN';
    case 'EXTREME_SENTIMENT':
      return enableExtremeReversal ? 'EXTREME_FUNDING_REVERSAL' : 'CASH_FLAT';
    case 'TRENDING':
      return 'BREAKOUT_MOMENTUM';
    case 'RANGING':
    case 'INSUFFICIENT_DATA':
      return 'CASH_FLAT';
  }
}

export function getRegimeLabel(regime: MarketRegime, trendDirection: TrendDirection = 'NONE'): string {
  switch (regime) {
    case 'HIGH_VOLATILITY':
      return '高危波动';
    case 'EXTREME_SENTIMENT':
      return '极端情绪';
    case 'TRENDING':
      if (trendDirection === 'BULL') return '单边多头趋势';
      if (trendDirection === 'BEAR') return '单边空头趋势';
      return '单边趋势';
    case 'RANGING':
      return '宽幅震荡';
    case 'INSUFFICIENT_DATA':
      return '数据不足';
  }
}

export function getStrategyLabel(strategy: StrategyId): string {
  switch (strategy) {
    case 'RISK_LOCKDOWN':
      return '熔断锁仓 · 禁止开新单 (1.0×ATR收紧)';
    case 'EXTREME_FUNDING_REVERSAL':
      return '极端费率背离反转 (50%仓位 · 可选)';
    case 'BREAKOUT_MOMENTUM':
      return '放量突破动量 (1.5R分批+2.0×ATR追踪)';
    case 'CASH_FLAT':
      return '空仓观望 (CASH/FLAT · 仅顺大周期均线放量突破直通)';
    case 'BOLLINGER_RSI_MEAN_REVERSION':
      return '布林带+RSI均值回归 (已从默认路由剥离)';
  }
}

/**
 * Pure deterministic single-bar state machine transition for Market Regime Detection.
 *
 * Strict Priority Order:
 * 1. HIGH_VOLATILITY (0-bar debounce): BarRange > 3*ATR(14) OR ATR(20)/ATR(60) > 1.5
 * 2. EXTREME_SENTIMENT: |FundingRate| > 0.05% AND (RSI > 75 OR RSI < 25 OR RSI Divergence)
 * 3. TRENDING (Debounce: N consecutive macro bars; Hysteresis: stays TRENDING until ADX < 20):
 *    Entry requires ADX(14) > 25 AND clear EMA20/EMA60 bull/bear alignment.
 * 4. RANGING: ADX(14) < 20 (or neutral pre-confirmation state) with no higher priority triggers.
 */
export function createInsufficientDataSnapshot(
  symbol: string,
  timeframe: MacroTimeframe,
  timestamp = 0,
  config: EngineConfig,
  indicators?: MacroIndicators,
  barCount = 0
): RegimeSnapshot {
  const debounceRequired = Math.max(1, Math.round(config.trendDebounceBars));
  const ind: MacroIndicators = indicators ?? {
    timestamp,
    open: NaN,
    high: NaN,
    low: NaN,
    close: NaN,
    volume: 0,
    adx14: NaN,
    plusDI14: NaN,
    minusDI14: NaN,
    ema20: NaN,
    ema50: NaN,
    ema60: NaN,
    emaSpreadPct: NaN,
    emaAlignment: 'NONE',
    atr14: NaN,
    atr20: NaN,
    atr60: NaN,
    atrRatio: NaN,
    barRange: NaN,
    barRangeAtrMult: NaN,
    bollinger: {
      upper: NaN,
      middle: NaN,
      lower: NaN,
      stdDev: NaN,
      bandwidth: NaN,
      percentB: NaN,
    },
    rsi14: NaN,
    rsiDivergence: 'NONE',
    fundingRate: 0,
    openInterest: 0,
    oiChangeRate: 0,
    warmupComplete: false,
  };
  const state: RegimeMachineState = {
    currentRegime: 'INSUFFICIENT_DATA',
    trendDirection: 'NONE',
    sentimentBias: 'NEUTRAL',
    trendConfirmCount: 0,
    pendingTrendDirection: 'NONE',
    barsInCurrentRegime: 1,
    lastRegimeChangeTs: timestamp,
  };
  const detailHint =
    barCount > 0
      ? `当前仅有 ${barCount} 根已收盘 ${timeframe} K线，不足 60 根无法完成 EMA60 / ATR60 预热`
      : `当前已收盘 ${timeframe} K线不足 60 根，EMA60 / ATR60 预热未完成`;

  return {
    symbol,
    timeframe,
    timestamp,
    regime: 'INSUFFICIENT_DATA',
    activeStrategy: 'CASH_FLAT',
    entryLocked: false,
    positionSizeMultiplier: 1.0,
    trendDirection: 'NONE',
    sentimentBias: 'NEUTRAL',
    hysteresisActive: false,
    debounceProgress: {
      current: 0,
      required: debounceRequired,
      pendingDirection: 'NONE',
    },
    triggerReason: `数据不足：${detailHint}`,
    ruleChecks: [
      {
        priority: 1,
        regime: 'HIGH_VOLATILITY',
        label: 'P1 高危波动 (波动预警 · 主引擎不锁仓)',
        triggered: false,
        detail: 'ATR60 预热未完成，暂不判定',
      },
      {
        priority: 2,
        regime: 'EXTREME_SENTIMENT',
        label: config.enableExtremeReversal
          ? 'P2 极端情绪 (可选反转已开启 · 50%轻仓)'
          : 'P2 极端情绪 (反转开关默认关闭)',
        triggered: false,
        detail: '指标预热未完成，暂不判定',
      },
      {
        priority: 3,
        regime: 'TRENDING',
        label: `P3 单边趋势 (EMA20/60 状态排列 · 防抖${debounceRequired}根)`,
        triggered: false,
        detail: 'EMA60 / ADX14 预热未完成，暂不判定',
      },
      {
        priority: 4,
        regime: 'RANGING',
        label: 'P4 宽幅震荡 (默认观望 · 顺 EMA20/50 突破过滤直通)',
        triggered: false,
        detail: '指标预热未完成，标为数据不足（不归类为震荡）',
      },
    ],
    indicators: ind,
    state,
  };
}

export function evaluateRegimeBar(
  symbol: string,
  timeframe: MacroTimeframe,
  indicators: MacroIndicators,
  prevState: RegimeMachineState,
  config: EngineConfig
): RegimeSnapshot {
  const debounceRequired = Math.max(1, Math.round(config.trendDebounceBars));

  // Strict indicator warmup guard: NEVER fabricate EMA60/ATR60 from close price and misclassify as RANGING
  const hasCoreIndicators =
    indicators.warmupComplete !== false &&
    Number.isFinite(indicators.ema20) &&
    Number.isFinite(indicators.ema60) &&
    Number.isFinite(indicators.atr14) &&
    Number.isFinite(indicators.atr20) &&
    Number.isFinite(indicators.atr60) &&
    Number.isFinite(indicators.adx14);

  if (!hasCoreIndicators) {
    return createInsufficientDataSnapshot(
      symbol,
      timeframe,
      indicators.timestamp,
      config,
      indicators
    );
  }

  // Priority 1: High Volatility (Zero-Delay Volatility Alert; lockdown active only in Backtest DYNAMIC_ROUTER)
  const barSpike = indicators.barRangeAtrMult > config.highVolBarAtrMult;
  const atrRatioSpike = indicators.atrRatio > config.highVolAtrRatio;
  const isHighVol = barSpike || atrRatioSpike;

  // Priority 2: Extreme Sentiment
  const absFunding = Math.abs(indicators.fundingRate);
  const fundingExtreme = absFunding > config.fundingRateThreshold;
  const rsiOverbought = indicators.rsi14 > config.rsiOverbought;
  const rsiOversold = indicators.rsi14 < config.rsiOversold;
  const hasDivergence = indicators.rsiDivergence !== 'NONE';
  const isExtremeSentiment = fundingExtreme && (rsiOverbought || rsiOversold || hasDivergence);

  // Priority 3: Trend Qualification (re-check EMA alignment against current config spread)
  const emaSpreadAbs = Math.abs(indicators.emaSpreadPct);
  const alignment: TrendDirection =
    indicators.ema20 > indicators.ema60 &&
    emaSpreadAbs >= config.minEmaSpreadPct &&
    indicators.close > indicators.ema60
      ? 'BULL'
      : indicators.ema20 < indicators.ema60 &&
          emaSpreadAbs >= config.minEmaSpreadPct &&
          indicators.close < indicators.ema60
        ? 'BEAR'
        : 'NONE';

  const rawTrendQualified = indicators.adx14 > config.adxTrendThreshold && alignment !== 'NONE';
  const wasTrending = prevState.currentRegime === 'TRENDING';

  let nextRegime: MarketRegime = 'RANGING';
  let nextTrendDir: TrendDirection = 'NONE';
  let nextSentimentBias: SentimentBias = 'NEUTRAL';
  let nextConfirmCount = 0;
  let nextPendingDir: TrendDirection = 'NONE';
  let hysteresisActive = false;
  let triggerReason = '';

  if (isHighVol) {
    // Priority 1 wins with zero delay
    nextRegime = 'HIGH_VOLATILITY';
    nextTrendDir = 'NONE';
    nextSentimentBias = 'NEUTRAL';
    nextConfirmCount = 0;
    nextPendingDir = 'NONE';

    const reasons: string[] = [];
    if (barSpike) {
      reasons.push(
        `单根振幅 ${indicators.barRangeAtrMult.toFixed(2)}×ATR(14) > ${config.highVolBarAtrMult.toFixed(1)}×`
      );
    }
    if (atrRatioSpike) {
      reasons.push(
        `ATR(20)/ATR(60) = ${indicators.atrRatio.toFixed(2)} > ${config.highVolAtrRatio.toFixed(2)}`
      );
    }
    triggerReason = `【波动预警】${reasons.join(' 且 ')}`;
  } else if (isExtremeSentiment) {
    // Priority 2 wins over Trend and Range
    nextRegime = 'EXTREME_SENTIMENT';
    nextTrendDir = 'NONE';
    nextConfirmCount = 0;
    nextPendingDir = 'NONE';

    if (
      indicators.fundingRate > 0 &&
      (rsiOverbought || indicators.rsiDivergence === 'BEARISH')
    ) {
      nextSentimentBias = 'OVERHEATED_LONG';
    } else if (
      indicators.fundingRate < 0 &&
      (rsiOversold || indicators.rsiDivergence === 'BULLISH')
    ) {
      nextSentimentBias = 'PANIC_SHORT';
    } else {
      nextSentimentBias = indicators.fundingRate > 0 ? 'OVERHEATED_LONG' : 'PANIC_SHORT';
    }

    const rsiTags: string[] = [];
    if (rsiOverbought) rsiTags.push(`RSI=${indicators.rsi14.toFixed(1)} > ${config.rsiOverbought}`);
    if (rsiOversold) rsiTags.push(`RSI=${indicators.rsi14.toFixed(1)} < ${config.rsiOversold}`);
    if (hasDivergence) {
      rsiTags.push(indicators.rsiDivergence === 'BEARISH' ? 'RSI顶背离' : 'RSI底背离');
    }
    const oiTag = `OI变化 ${(indicators.oiChangeRate * 100 >= 0 ? '+' : '')}${(indicators.oiChangeRate * 100).toFixed(2)}%`;
    triggerReason = `|费率| ${(absFunding * 100).toFixed(4)}% > ${(config.fundingRateThreshold * 100).toFixed(2)}% 且 ${rsiTags.join('/')} (${oiTag})`;
  } else if (wasTrending) {
    // Already in TRENDING: hysteresis rule requires ADX < adxRangeThreshold (20) to drop back to RANGING
    if (indicators.adx14 < config.adxRangeThreshold) {
      nextRegime = 'RANGING';
      nextTrendDir = 'NONE';
      nextConfirmCount = 0;
      nextPendingDir = 'NONE';
      triggerReason = `ADX(14)=${indicators.adx14.toFixed(1)} < ${config.adxRangeThreshold}，趋势衰减退回宽幅震荡`;
    } else {
      nextRegime = 'TRENDING';
      // Handle trend continuation vs opposite direction reversal
      if (alignment !== 'NONE' && alignment === prevState.trendDirection) {
        nextTrendDir = alignment;
        nextConfirmCount = debounceRequired;
        nextPendingDir = alignment;
      } else if (
        alignment !== 'NONE' &&
        alignment !== prevState.trendDirection &&
        indicators.adx14 > config.adxTrendThreshold
      ) {
        // Flip direction only after debounce confirmation
        const flipCount =
          prevState.pendingTrendDirection === alignment
            ? prevState.trendConfirmCount + 1
            : 1;
        if (flipCount >= debounceRequired) {
          nextTrendDir = alignment;
          nextConfirmCount = debounceRequired;
          nextPendingDir = alignment;
        } else {
          nextTrendDir = prevState.trendDirection;
          nextConfirmCount = flipCount;
          nextPendingDir = alignment;
        }
      } else {
        // Hysteresis hold in [20, 25] or temporary pullback while ADX >= 20
        nextTrendDir = prevState.trendDirection !== 'NONE' ? prevState.trendDirection : alignment;
        nextConfirmCount = debounceRequired;
        nextPendingDir = nextTrendDir;
      }

      hysteresisActive = indicators.adx14 <= config.adxTrendThreshold;
      const dirLabel = nextTrendDir === 'BULL' ? '多头' : nextTrendDir === 'BEAR' ? '空头' : '';
      triggerReason = hysteresisActive
        ? `【滞回保持】ADX(14)=${indicators.adx14.toFixed(1)} ≥ ${config.adxRangeThreshold}，维持${dirLabel}趋势直至ADX<${config.adxRangeThreshold}`
        : `ADX(14)=${indicators.adx14.toFixed(1)} > ${config.adxTrendThreshold} 且 EMA20/60 ${dirLabel}排列`;
    }
  } else {
    // Currently NOT in TRENDING (from RANGING or recovering after HIGH_VOL / EXTREME_SENTIMENT)
    if (rawTrendQualified) {
      const sameDir = prevState.pendingTrendDirection === alignment;
      const count = sameDir ? prevState.trendConfirmCount + 1 : 1;
      if (count >= debounceRequired) {
        nextRegime = 'TRENDING';
        nextTrendDir = alignment;
        nextConfirmCount = count;
        nextPendingDir = alignment;
        const dirLabel = alignment === 'BULL' ? '多头' : '空头';
        triggerReason = `连续 ${count}/${debounceRequired} 根${timeframe} K线满足 ADX(14)=${indicators.adx14.toFixed(1)} > ${config.adxTrendThreshold} 且 EMA20/60 ${dirLabel}排列`;
      } else {
        // Debounce holds it in RANGING until N consecutive bars confirm
        nextRegime = 'RANGING';
        nextTrendDir = 'NONE';
        nextConfirmCount = count;
        nextPendingDir = alignment;
        const dirLabel = alignment === 'BULL' ? '多头' : '空头';
        triggerReason = `防抖确认中 (${count}/${debounceRequired} 根${timeframe} ${dirLabel}信号)，暂维持宽幅震荡`;
      }
    } else {
      nextRegime = 'RANGING';
      nextTrendDir = 'NONE';
      nextConfirmCount = 0;
      nextPendingDir = 'NONE';
      if (indicators.adx14 < config.adxRangeThreshold) {
        triggerReason = `ADX(14)=${indicators.adx14.toFixed(1)} < ${config.adxRangeThreshold}，无高危与极端情绪，进入宽幅震荡`;
      } else if (alignment === 'NONE') {
        triggerReason = `EMA20/EMA60 纠缠未形成明显排列 (间距 ${(emaSpreadAbs * 100).toFixed(2)}%)，维持震荡态`;
      } else {
        triggerReason = `ADX(14)=${indicators.adx14.toFixed(1)} 位于 [${config.adxRangeThreshold}, ${config.adxTrendThreshold}] 过渡带，维持震荡态`;
      }
    }
  }

  const changed = nextRegime !== prevState.currentRegime;
  const nextState: RegimeMachineState = {
    currentRegime: nextRegime,
    trendDirection: nextTrendDir,
    sentimentBias: nextSentimentBias,
    trendConfirmCount: nextConfirmCount,
    pendingTrendDirection: nextPendingDir,
    barsInCurrentRegime: changed ? 1 : prevState.barsInCurrentRegime + 1,
    lastRegimeChangeTs: changed ? indicators.timestamp : prevState.lastRegimeChangeTs,
  };

  const activeStrategy = mapRegimeToStrategy(nextRegime, config.enableExtremeReversal);
  const entryLocked = nextRegime === 'HIGH_VOLATILITY';
  const positionSizeMultiplier =
    nextRegime === 'HIGH_VOLATILITY'
      ? 0
      : nextRegime === 'EXTREME_SENTIMENT' && config.enableExtremeReversal
        ? config.extremeSentimentSizeRatio
        : 1.0;

  const ruleChecks: RegimeRuleCheck[] = [
    {
      priority: 1,
      regime: 'HIGH_VOLATILITY',
      label: 'P1 高危波动 (波动预警 · 主引擎不锁仓/不收紧)',
      triggered: isHighVol,
      detail: `振幅 ${indicators.barRangeAtrMult.toFixed(2)}×ATR (阈值>${config.highVolBarAtrMult.toFixed(1)}×) | ATR20/60=${indicators.atrRatio.toFixed(2)} (阈值>${config.highVolAtrRatio.toFixed(2)})`,
    },
    {
      priority: 2,
      regime: 'EXTREME_SENTIMENT',
      label: config.enableExtremeReversal
        ? 'P2 极端情绪 (可选反转已开启 · 50%轻仓)'
        : 'P2 极端情绪 (反转模块已关闭 · 仅情绪预警)',
      triggered: !isHighVol && isExtremeSentiment,
      detail: `|费率|=${(absFunding * 100).toFixed(4)}% (阈值>${(config.fundingRateThreshold * 100).toFixed(2)}%) | RSI=${indicators.rsi14.toFixed(1)} | 背离=${indicators.rsiDivergence === 'NONE' ? '无' : indicators.rsiDivergence === 'BEARISH' ? '顶背离' : '底背离'}`,
    },
    {
      priority: 3,
      regime: 'TRENDING',
      label: `P3 单边趋势 (EMA20/60 状态排列 · 防抖${debounceRequired}根 / ADX<${config.adxRangeThreshold}退出)`,
      triggered: nextRegime === 'TRENDING',
      detail: `ADX=${indicators.adx14.toFixed(1)} (入>${config.adxTrendThreshold}/退<${config.adxRangeThreshold}) | EMA20/60排列=${alignment === 'BULL' ? '多头' : alignment === 'BEAR' ? '空头' : '纠缠'} | 确认=${nextConfirmCount}/${debounceRequired}${hysteresisActive ? ' · 滞回维持' : ''}`,
    },
    {
      priority: 4,
      regime: 'RANGING',
      label: 'P4 宽幅震荡 (不逆势做均值回归 · 仅顺 EMA20/50 突破直通)',
      triggered: nextRegime === 'RANGING',
      detail: `ADX=${indicators.adx14.toFixed(1)} | 震荡期不做均值回归 · 放量突破仍按大周期 EMA20/50 方向过滤执行`,
    },
  ];

  return {
    symbol,
    timeframe,
    timestamp: indicators.timestamp,
    regime: nextRegime,
    activeStrategy,
    entryLocked,
    positionSizeMultiplier,
    trendDirection: nextTrendDir,
    sentimentBias: nextSentimentBias,
    hysteresisActive,
    debounceProgress: {
      current: nextConfirmCount,
      required: debounceRequired,
      pendingDirection: nextPendingDir,
    },
    triggerReason,
    ruleChecks,
    indicators: {
      ...indicators,
      emaAlignment: alignment,
    },
    state: nextState,
  };
}

/**
 * Evaluates a full sequence of macro candles (1H or 4H) sequentially with state carry-over.
 */
export function evaluateRegimeSeries(
  symbol: string,
  timeframe: MacroTimeframe,
  macroCandles: Candle[],
  config: EngineConfig
): { indicators: MacroIndicators[]; snapshots: RegimeSnapshot[] } {
  const indicators = computeMacroIndicatorsSeries(macroCandles, config.minEmaSpreadPct);
  const snapshots: RegimeSnapshot[] = [];
  let state = createInitialRegimeState(macroCandles[0]?.timestamp ?? 0);

  for (let i = 0; i < indicators.length; i++) {
    const snap = evaluateRegimeBar(symbol, timeframe, indicators[i], state, config);
    snapshots.push(snap);
    state = snap.state;
  }

  return { indicators, snapshots };
}
