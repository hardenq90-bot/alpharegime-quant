import type {
  ActivePosition,
  BacktestComparisonBundle,
  BacktestMetrics,
  BacktestMode,
  BacktestResult,
  Candle,
  ClosedTrade,
  EngineConfig,
  EquityPoint,
  ExecutionEvent,
  MarketRegime,
  RegimeAttribution,
  RegimeSnapshot,
} from './types.ts';
import { aggregateCandles, computeMicroIndicatorsSeries } from './indicators.ts';
import { evaluateRegimeSeries } from './regimeDetector.ts';
import { processRouterBar } from './strategyRouter.ts';
import type { RouterStepCounters } from './strategyRouter.ts';

const MODE_LABELS: Record<BacktestMode, string> = {
  DYNAMIC_ROUTER: '动态行情路由组合策略',
  SINGLE_BREAKOUT: '单一策略：放量突破动量',
  SINGLE_BOLLINGER_RSI: '单一策略：布林带+RSI回归',
  SINGLE_FUNDING_REVERSAL: '单一策略：极端费率反转',
};

/**
 * Aligns each 15m bar with its macro regime snapshot WITHOUT look-ahead bias:
 * - Uses the latest COMPLETED macro bar (bucketEnd <= bar.timestamp)
 * - Exception: Priority 1 HIGH_VOLATILITY zero-delay check also monitors live intrabar spike
 *   using running high/low of the forming macro bucket vs prior completed ATR(14)!
 */
function buildAlignedRegimePer15m(
  symbol: string,
  candles15m: Candle[],
  config: EngineConfig
): {
  macroSnapshots: RegimeSnapshot[];
  alignedPer15m: RegimeSnapshot[];
  warmupBars15m: number;
} {
  const groupSize: 4 | 16 = config.macroTimeframe === '4H' ? 16 : 4;
  const bucketMs = groupSize * 15 * 60 * 1000;
  const macroCandles = aggregateCandles(candles15m, groupSize);
  const { snapshots: macroSnapshots } = evaluateRegimeSeries(
    symbol,
    config.macroTimeframe,
    macroCandles,
    config
  );

  // Map bucket timestamp -> index in macroCandles
  const bucketToIdx = new Map<number, number>();
  macroCandles.forEach((mc, idx) => bucketToIdx.set(mc.timestamp, idx));

  const alignedPer15m: RegimeSnapshot[] = new Array(candles15m.length);
  let formingBucketTs = -1;
  let formingHigh = -Infinity;
  let formingLow = Infinity;

  for (let i = 0; i < candles15m.length; i++) {
    const c = candles15m[i];
    const currentBucketTs = Math.floor(c.timestamp / bucketMs) * bucketMs;
    if (currentBucketTs !== formingBucketTs) {
      formingBucketTs = currentBucketTs;
      formingHigh = c.high;
      formingLow = c.low;
    } else {
      if (c.high > formingHigh) formingHigh = c.high;
      if (c.low < formingLow) formingLow = c.low;
    }

    const currentIdx = bucketToIdx.get(currentBucketTs) ?? 0;
    // Use previous COMPLETED macro bar (strictly no lookahead into future 15m bars of same hour)
    const completedIdx = Math.max(0, currentIdx - 1);
    const baseSnap = macroSnapshots[completedIdx];

    // Zero-delay Priority 1 check on forming macro bar range > highVolBarAtrMult * prev ATR(14)
    const formingRange = formingHigh - formingLow;
    const prevAtr14 = baseSnap.indicators.atr14;
    const liveSpikeMult = prevAtr14 > 0 ? formingRange / prevAtr14 : 0;

    if (
      baseSnap.regime !== 'HIGH_VOLATILITY' &&
      liveSpikeMult > config.highVolBarAtrMult
    ) {
      alignedPer15m[i] = {
        ...baseSnap,
        timestamp: c.timestamp,
        regime: 'HIGH_VOLATILITY',
        activeStrategy: 'RISK_LOCKDOWN',
        entryLocked: true,
        positionSizeMultiplier: 0,
        triggerReason: `【盘中零延迟熔断】当前${config.macroTimeframe}形成中K线振幅 ${liveSpikeMult.toFixed(2)}×ATR(14) > ${config.highVolBarAtrMult.toFixed(1)}×`,
        indicators: {
          ...baseSnap.indicators,
          barRange: formingRange,
          barRangeAtrMult: liveSpikeMult,
        },
      };
    } else {
      alignedPer15m[i] = baseSnap;
    }
  }

  // Warmup: need at least 60 macro bars for ATR(60) & EMA(60) to stabilize
  const warmupBars15m = Math.min(candles15m.length - 10, 60 * groupSize);
  return { macroSnapshots, alignedPer15m, warmupBars15m };
}

function computeSharpeRatio(equityCurve: EquityPoint[]): number {
  if (equityCurve.length < 96) return 0;
  // Daily equity return sampling (96 x 15m bars = 24h), annualized by sqrt(365) for 24/7 crypto
  const step = 96;
  const returns: number[] = [];
  for (let i = step; i < equityCurve.length; i += step) {
    const prevEq = equityCurve[i - step].equity;
    const currEq = equityCurve[i].equity;
    if (prevEq > 0) {
      returns.push((currEq - prevEq) / prevEq);
    }
  }
  if (returns.length < 2) return 0;
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance =
    returns.reduce((acc, r) => acc + (r - mean) * (r - mean), 0) / (returns.length - 1);
  const std = Math.sqrt(variance);
  if (std <= 1e-10) return 0;
  return (mean / std) * Math.sqrt(365);
}

function computeAttribution(trades: ClosedTrade[]): RegimeAttribution[] {
  const regimes: MarketRegime[] = [
    'TRENDING',
    'RANGING',
    'EXTREME_SENTIMENT',
    'HIGH_VOLATILITY',
  ];
  return regimes.map((regime) => {
    const bucket = trades.filter((t) => t.entryRegime === regime);
    const wins = bucket.filter((t) => t.netPnl > 0).length;
    const netPnl = bucket.reduce((acc, t) => acc + t.netPnl, 0);
    const avgR =
      bucket.length > 0
        ? bucket.reduce((acc, t) => acc + t.rMultiple, 0) / bucket.length
        : 0;
    return {
      regime,
      tradeCount: bucket.length,
      winRatePct: bucket.length > 0 ? (wins / bucket.length) * 100 : 0,
      netPnl,
      avgRMultiple: avgR,
    };
  });
}

function summarizeBacktest(params: {
  mode: BacktestMode;
  symbolLabel: string;
  config: EngineConfig;
  trades: ClosedTrade[];
  events: ExecutionEvent[];
  equityCurve: EquityPoint[];
  counters: RouterStepCounters;
}): BacktestResult {
  const { mode, symbolLabel, config, trades, events, equityCurve, counters } = params;
  const initialCapital = config.initialCapital;
  const finalEquity =
    equityCurve.length > 0 ? equityCurve[equityCurve.length - 1].equity : initialCapital;

  const totalReturnPct = ((finalEquity - initialCapital) / initialCapital) * 100;
  const startTime = equityCurve[0]?.timestamp ?? 0;
  const endTime = equityCurve[equityCurve.length - 1]?.timestamp ?? startTime;
  const days = Math.max(1, (endTime - startTime) / (24 * 60 * 60 * 1000));
  const annualizedReturnPct =
    finalEquity > 0
      ? (Math.pow(finalEquity / initialCapital, 365 / days) - 1) * 100
      : -100;

  const wins = trades.filter((t) => t.netPnl > 0);
  const losses = trades.filter((t) => t.netPnl <= 0);
  const winRatePct = trades.length > 0 ? (wins.length / trades.length) * 100 : 0;

  const totalWinPnl = wins.reduce((acc, t) => acc + t.netPnl, 0);
  const totalLossAbs = Math.abs(losses.reduce((acc, t) => acc + t.netPnl, 0));

  const avgWin = wins.length > 0 ? totalWinPnl / wins.length : 0;
  const avgLoss = losses.length > 0 ? totalLossAbs / losses.length : 0;
  const profitLossRatio = avgLoss > 0 ? avgWin / avgLoss : avgWin > 0 ? 9.99 : 0;
  const profitFactor = totalLossAbs > 0 ? totalWinPnl / totalLossAbs : totalWinPnl > 0 ? 9.99 : 0;

  let maxDrawdownPct = 0;
  for (const pt of equityCurve) {
    if (pt.drawdownPct > maxDrawdownPct) maxDrawdownPct = pt.drawdownPct;
  }

  const grossPnl = trades.reduce((acc, t) => acc + t.grossPnl, 0);
  const totalFees = trades.reduce((acc, t) => acc + t.fees, 0);
  const totalSlippage = trades.reduce((acc, t) => acc + t.slippageCost, 0);
  const totalFundingPnl = trades.reduce((acc, t) => acc + t.fundingPnl, 0);
  const netPnl = finalEquity - initialCapital;

  const metrics: BacktestMetrics = {
    mode,
    label: MODE_LABELS[mode],
    initialCapital,
    finalEquity,
    totalReturnPct,
    annualizedReturnPct,
    totalTrades: trades.length,
    winningTrades: wins.length,
    losingTrades: losses.length,
    winRatePct,
    avgWin,
    avgLoss,
    profitLossRatio,
    profitFactor,
    sharpeRatio: computeSharpeRatio(equityCurve),
    maxDrawdownPct,
    grossPnl,
    totalFees,
    totalSlippage,
    totalFundingPnl,
    netPnl,
    partialTpTriggerCount: counters.partialTpTriggerCount,
    highVolBlockedSignals: counters.highVolBlockedSignals,
    highVolTightenCount: counters.highVolTightenCount,
    oldPositionProtectedCount: counters.oldPositionProtectedCount,
  };

  return {
    mode,
    label: MODE_LABELS[mode],
    symbolLabel,
    metrics,
    equityCurve,
    trades,
    events,
    attribution: computeAttribution(trades),
  };
}

/**
 * Runs a single-symbol backtest for a specific BacktestMode.
 */
export function runSingleSymbolBacktest(
  symbol: string,
  candles15m: Candle[],
  config: EngineConfig,
  mode: BacktestMode
): BacktestResult {
  const microSeries = computeMicroIndicatorsSeries(candles15m, config.breakoutLookbackBars);
  const { alignedPer15m, warmupBars15m } = buildAlignedRegimePer15m(
    symbol,
    candles15m,
    config
  );

  let equity = config.initialCapital;
  let peakEquity = equity;
  let position: ActivePosition | null = null;
  let tradeSeq = 1;

  const trades: ClosedTrade[] = [];
  const events: ExecutionEvent[] = [];
  const equityCurve: EquityPoint[] = [];
  const counters: RouterStepCounters = {
    partialTpTriggerCount: 0,
    highVolBlockedSignals: 0,
    highVolTightenCount: 0,
    oldPositionProtectedCount: 0,
  };

  for (let i = warmupBars15m; i < candles15m.length; i++) {
    const bar = candles15m[i];
    const micro = microSeries[i];
    const prevMicro = i > 0 ? microSeries[i - 1] : null;
    const regimeSnap = alignedPer15m[i];

    const step = processRouterBar({
      symbol,
      bar,
      micro,
      prevMicro,
      regimeSnap,
      position,
      equity,
      config,
      mode,
      tradeSeq,
    });

    const openedNew = !position && step.position !== null;
    if (openedNew) tradeSeq++;

    position = step.position;
    equity = step.equity;
    if (step.closedTrade) trades.push(step.closedTrade);
    if (step.events.length > 0) events.push(...step.events);

    counters.partialTpTriggerCount += step.countersDelta.partialTpTriggerCount;
    counters.highVolBlockedSignals += step.countersDelta.highVolBlockedSignals;
    counters.highVolTightenCount += step.countersDelta.highVolTightenCount;
    counters.oldPositionProtectedCount += step.countersDelta.oldPositionProtectedCount;

    // Mark-to-market equity including unrealized PnL of open position
    let markEquity = equity;
    if (position) {
      const unreal =
        position.side === 'LONG'
          ? (bar.close - position.entryPrice) * position.remainingQty
          : (position.entryPrice - bar.close) * position.remainingQty;
      markEquity = equity + unreal;
    }

    if (markEquity > peakEquity) peakEquity = markEquity;
    const drawdownPct = peakEquity > 0 ? ((peakEquity - markEquity) / peakEquity) * 100 : 0;

    equityCurve.push({
      timestamp: bar.timestamp,
      equity: markEquity,
      drawdownPct,
      regime: regimeSnap.regime,
      price: bar.close,
    });
  }

  // Close any open position cleanly at final bar close for accurate end-of-test accounting
  if (position && candles15m.length > 0) {
    const lastBar = candles15m[candles15m.length - 1];
    const lastSnap = alignedPer15m[alignedPer15m.length - 1];
    const isBuy = position.side === 'SHORT';
    const slipPerUnit = lastBar.close * config.slippageRate;
    const fillPrice = isBuy ? lastBar.close + slipPerUnit : lastBar.close - slipPerUnit;
    const exitNotional = position.remainingQty * fillPrice;
    const exitFee = exitNotional * config.takerFeeRate;
    const exitSlip = position.remainingQty * slipPerUnit;

    const remPnlWithSlip =
      position.side === 'LONG'
        ? (fillPrice - position.entryPrice) * position.remainingQty
        : (position.entryPrice - fillPrice) * position.remainingQty;
    const remGross =
      position.side === 'LONG'
        ? (lastBar.close - position.rawEntryPrice) * position.remainingQty
        : (position.rawEntryPrice - lastBar.close) * position.remainingQty;

    equity += remPnlWithSlip - exitFee;
    const totalFees = position.accumulatedFees + exitFee;
    const totalSlip = position.accumulatedSlippage + exitSlip;
    const totalGross = position.partialRealizedGrossPnl + remGross;
    const totalNet = totalGross - totalFees - totalSlip + position.accumulatedFundingPnl;
    const riskUsd = Math.max(position.initialRiskR * position.initialQty, 1e-6);

    trades.push({
      id: position.id,
      symbol,
      side: position.side,
      originStrategy: position.originStrategy,
      entryRegime: position.entryRegime,
      exitRegime: lastSnap.regime,
      entryTime: position.entryTime,
      exitTime: lastBar.timestamp,
      holdingBars15m: Math.max(1, Math.round((lastBar.timestamp - position.entryTime) / (15 * 60 * 1000))),
      entryPrice: position.entryPrice,
      exitPrice: fillPrice,
      initialNotional: position.initialNotional,
      sizeMultiplier: position.sizeMultiplier,
      partialTpDone: position.partialTpDone,
      partialTpPrice: position.partialTpPrice,
      tightenedByHighVol: position.tightenedByHighVol,
      regimeSwitchProtectedCount: position.regimeSwitchProtectedCount,
      exitReason: '回测期末平仓结算',
      grossPnl: totalGross,
      fees: totalFees,
      slippageCost: totalSlip,
      fundingPnl: position.accumulatedFundingPnl,
      netPnl: totalNet,
      returnOnNotionalPct: (totalNet / position.initialNotional) * 100,
      rMultiple: totalNet / riskUsd,
    });

    if (equityCurve.length > 0) {
      const lastPt = equityCurve[equityCurve.length - 1];
      lastPt.equity = equity;
      if (equity > peakEquity) peakEquity = equity;
      lastPt.drawdownPct = peakEquity > 0 ? ((peakEquity - equity) / peakEquity) * 100 : 0;
    }
  }

  return summarizeBacktest({
    mode,
    symbolLabel: symbol,
    config,
    trades,
    events,
    equityCurve,
    counters,
  });
}

/**
 * One-click comparison across Dynamic Regime Router vs all 3 Single Strategies
 * on either a single symbol OR an equal-weight multi-symbol portfolio.
 */
export function runBacktestComparison(
  datasets: Array<{ symbol: string; candles15m: Candle[] }>,
  config: EngineConfig
): BacktestComparisonBundle {
  const modes: BacktestMode[] = [
    'DYNAMIC_ROUTER',
    'SINGLE_BREAKOUT',
    'SINGLE_BOLLINGER_RSI',
    'SINGLE_FUNDING_REVERSAL',
  ];

  const isPortfolio = datasets.length > 1;
  const symbolLabel = isPortfolio
    ? `多标的组合 (${datasets.length} 个永续合约)`
    : datasets[0]?.symbol ?? 'BTCUSDT';

  const results = {} as Record<BacktestMode, BacktestResult>;

  if (!isPortfolio) {
    const ds = datasets[0];
    for (const mode of modes) {
      results[mode] = runSingleSymbolBacktest(ds.symbol, ds.candles15m, config, mode);
    }
  } else {
    // Equal-weight capital allocation across symbols
    const perSymbolConfig: EngineConfig = {
      ...config,
      initialCapital: config.initialCapital / datasets.length,
    };

    for (const mode of modes) {
      const subResults = datasets.map((ds) =>
        runSingleSymbolBacktest(ds.symbol, ds.candles15m, perSymbolConfig, mode)
      );

      // Combine equity curves bar-by-bar
      const minLen = Math.min(...subResults.map((r) => r.equityCurve.length));
      const combinedCurve: EquityPoint[] = [];
      let peak = config.initialCapital;
      for (let i = 0; i < minLen; i++) {
        let eq = 0;
        for (const r of subResults) eq += r.equityCurve[i].equity;
        if (eq > peak) peak = eq;
        const dd = peak > 0 ? ((peak - eq) / peak) * 100 : 0;
        combinedCurve.push({
          timestamp: subResults[0].equityCurve[i].timestamp,
          equity: eq,
          drawdownPct: dd,
          regime: subResults[0].equityCurve[i].regime,
          price: subResults[0].equityCurve[i].price,
        });
      }

      const allTrades = subResults
        .flatMap((r) => r.trades)
        .sort((a, b) => a.entryTime - b.entryTime);
      const allEvents = subResults
        .flatMap((r) => r.events)
        .sort((a, b) => a.timestamp - b.timestamp);

      const counters: RouterStepCounters = subResults.reduce(
        (acc, r) => ({
          partialTpTriggerCount: acc.partialTpTriggerCount + r.metrics.partialTpTriggerCount,
          highVolBlockedSignals: acc.highVolBlockedSignals + r.metrics.highVolBlockedSignals,
          highVolTightenCount: acc.highVolTightenCount + r.metrics.highVolTightenCount,
          oldPositionProtectedCount:
            acc.oldPositionProtectedCount + r.metrics.oldPositionProtectedCount,
        }),
        {
          partialTpTriggerCount: 0,
          highVolBlockedSignals: 0,
          highVolTightenCount: 0,
          oldPositionProtectedCount: 0,
        }
      );

      results[mode] = summarizeBacktest({
        mode,
        symbolLabel,
        config,
        trades: allTrades,
        events: allEvents,
        equityCurve: combinedCurve,
        counters,
      });
    }
  }

  const refCurve = results.DYNAMIC_ROUTER.equityCurve;
  const counts: Record<MarketRegime, number> = {
    HIGH_VOLATILITY: 0,
    EXTREME_SENTIMENT: 0,
    TRENDING: 0,
    RANGING: 0,
  };
  for (const pt of refCurve) counts[pt.regime]++;
  const totalPts = Math.max(1, refCurve.length);

  return {
    symbolLabel,
    macroTimeframe: config.macroTimeframe,
    barsCount15m: refCurve.length,
    startTime: refCurve[0]?.timestamp ?? 0,
    endTime: refCurve[refCurve.length - 1]?.timestamp ?? 0,
    regimeDistribution: {
      HIGH_VOLATILITY: (counts.HIGH_VOLATILITY / totalPts) * 100,
      EXTREME_SENTIMENT: (counts.EXTREME_SENTIMENT / totalPts) * 100,
      TRENDING: (counts.TRENDING / totalPts) * 100,
      RANGING: (counts.RANGING / totalPts) * 100,
    },
    results,
  };
}
