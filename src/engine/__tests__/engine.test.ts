import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_ENGINE_CONFIG } from '../types.ts';
import type {
  Candle,
  EngineConfig,
  MacroIndicators,
  MicroIndicators,
} from '../types.ts';
import {
  aggregateCandles,
  computeBollingerBands,
  computeEMA,
  computeWilderADX,
  computeWilderATR,
  computeWilderRSI,
} from '../indicators.ts';
import {
  createInitialRegimeState,
  evaluateRegimeBar,
  evaluateRegimeSeries,
} from '../regimeDetector.ts';
import { processRouterBar } from '../strategyRouter.ts';
import { generateMultiRegimeSeries, SYMBOL_POOL } from '../marketSimulator.ts';
import { runBacktestComparison } from '../backtester.ts';
import { exportTradesToCsv, parseCustomCandlesData } from '../binanceFeed.ts';
import { runParameterGridOptimization } from '../optimizer.ts';
import {
  buildPaperStateResponse,
  closePaperPosition,
  createDefaultPaperDoc,
  openPaperPosition,
} from '../localPaperEngine.ts';
import {
  evaluateAntiOverwriteGuard,
  pushPaperStateToCloud,
} from '../../services/paperCloudSync.ts';

function makeMacroIndicator(overrides: Partial<MacroIndicators> = {}): MacroIndicators {
  return {
    timestamp: Date.UTC(2026, 11, 1, 0, 0, 0),
    open: 100,
    high: 101,
    low: 99,
    close: 100.5,
    volume: 1000,
    adx14: 16,
    plusDI14: 18,
    minusDI14: 17,
    ema20: 100,
    ema60: 100,
    emaSpreadPct: 0,
    emaAlignment: 'NONE',
    atr14: 1.5,
    atr20: 1.5,
    atr60: 1.5,
    atrRatio: 1.0,
    barRange: 2.0,
    barRangeAtrMult: 1.33,
    bollinger: {
      upper: 103,
      middle: 100,
      lower: 97,
      stdDev: 1.5,
      bandwidth: 0.06,
      percentB: 0.58,
    },
    rsi14: 50,
    rsiDivergence: 'NONE',
    fundingRate: 0.0001,
    openInterest: 1_000_000_000,
    oiChangeRate: 0.005,
    ...overrides,
  };
}

function makeMicroIndicator(overrides: Partial<MicroIndicators> = {}): MicroIndicators {
  return {
    timestamp: Date.UTC(2026, 11, 1, 0, 15, 0),
    open: 100,
    high: 101,
    low: 99.5,
    close: 100.8,
    volume: 1000,
    ema9: 100.2,
    ema20: 100,
    ema60: 99.5,
    atr14: 1.0,
    rsi14: 55,
    bollinger: {
      upper: 102,
      middle: 100,
      lower: 98,
      stdDev: 1.0,
      bandwidth: 0.04,
      percentB: 0.7,
    },
    volSma20: 500,
    volumeRatio: 2.0,
    prevHigh20: 100.5,
    prevLow20: 98.5,
    ...overrides,
  };
}

test('Indicators: EMA, ATR, ADX, Bollinger, RSI mathematical properties', () => {
  const uptrend: Candle[] = [];
  for (let i = 0; i < 120; i++) {
    const base = 100 + i * 0.8;
    uptrend.push({
      timestamp: i * 3600_000,
      open: base - 0.2,
      high: base + 0.6,
      low: base - 0.5,
      close: base + 0.3,
      volume: 1000,
      fundingRate: 0.0001,
      openInterest: 100_000_000,
    });
  }
  const closes = uptrend.map((c) => c.close);
  const ema20 = computeEMA(closes, 20);
  const ema60 = computeEMA(closes, 60);
  const atr14 = computeWilderATR(uptrend, 14);
  const { adx, plusDI, minusDI } = computeWilderADX(uptrend, 14);
  const bb = computeBollingerBands(closes, 20, 2);
  const rsi = computeWilderRSI(closes, 14);

  const last = uptrend.length - 1;
  assert.ok(ema20[last] > ema60[last], 'EMA20 should exceed EMA60 in steady uptrend');
  assert.ok(adx[last] > 40, `ADX should be strong in steady uptrend, got ${adx[last]}`);
  assert.ok(plusDI[last] > minusDI[last], '+DI should exceed -DI in uptrend');
  assert.ok(atr14[last] > 0.8 && atr14[last] < 2.0, 'ATR14 should match bar range');
  assert.ok(
    Math.abs((bb[last].upper - bb[last].middle) - (bb[last].middle - bb[last].lower)) < 1e-9,
    'Bollinger Bands must be symmetric around SMA20'
  );
  assert.ok(rsi[last] > 70 && rsi[last] <= 100, `RSI should be high in steady uptrend, got ${rsi[last]}`);
});

test('Regime Detector: Priority 1 HIGH_VOLATILITY triggers with zero delay over all other regimes', () => {
  const cfg: EngineConfig = { ...DEFAULT_ENGINE_CONFIG };
  const state = createInitialRegimeState();

  // Simultaneously meets Extreme Sentiment + Trend + High Vol bar range spike (>3x ATR)
  const ind1 = makeMacroIndicator({
    barRangeAtrMult: 3.25,
    atrRatio: 1.1,
    fundingRate: 0.0012,
    rsi14: 82,
    adx14: 35,
    ema20: 105,
    ema60: 100,
    emaSpreadPct: 0.05,
    close: 106,
  });
  const snap1 = evaluateRegimeBar('BTCUSDT', '1H', ind1, state, cfg);
  assert.equal(snap1.regime, 'HIGH_VOLATILITY');
  assert.equal(snap1.activeStrategy, 'RISK_LOCKDOWN');
  assert.equal(snap1.entryLocked, true);
  assert.equal(snap1.positionSizeMultiplier, 0);

  // ATR(20)/ATR(60) > 1.5 also triggers immediately
  const ind2 = makeMacroIndicator({
    barRangeAtrMult: 1.2,
    atrRatio: 1.62,
  });
  const snap2 = evaluateRegimeBar('BTCUSDT', '1H', ind2, state, cfg);
  assert.equal(snap2.regime, 'HIGH_VOLATILITY');
});

test('Regime Detector: Priority 2 EXTREME_SENTIMENT requires |funding| > 0.05% AND (RSI extreme or divergence)', () => {
  const cfg: EngineConfig = { ...DEFAULT_ENGINE_CONFIG };
  const state = createInitialRegimeState();

  // Funding extreme alone with neutral RSI and no divergence -> NOT extreme sentiment
  const noRsiExtreme = makeMacroIndicator({
    fundingRate: 0.0008,
    rsi14: 55,
    rsiDivergence: 'NONE',
    adx14: 15,
  });
  const snapNeutral = evaluateRegimeBar('BTCUSDT', '1H', noRsiExtreme, state, cfg);
  assert.equal(snapNeutral.regime, 'RANGING');

  // Funding extreme + RSI > 75 -> EXTREME_SENTIMENT (overrides strong ADX trend!)
  const overheated = makeMacroIndicator({
    fundingRate: 0.0008,
    rsi14: 78,
    adx14: 34,
    ema20: 105,
    ema60: 100,
    emaSpreadPct: 0.05,
    close: 106,
  });
  const snapExtreme = evaluateRegimeBar('BTCUSDT', '1H', overheated, state, cfg);
  assert.equal(snapExtreme.regime, 'EXTREME_SENTIMENT');
  assert.equal(snapExtreme.activeStrategy, 'EXTREME_FUNDING_REVERSAL');
  assert.equal(snapExtreme.sentimentBias, 'OVERHEATED_LONG');
  assert.equal(snapExtreme.positionSizeMultiplier, 0.5);

  // Funding negative extreme + bullish divergence (even if RSI=35) -> EXTREME_SENTIMENT
  const divBottom = makeMacroIndicator({
    fundingRate: -0.0007,
    rsi14: 35,
    rsiDivergence: 'BULLISH',
  });
  const snapDiv = evaluateRegimeBar('BTCUSDT', '1H', divBottom, state, cfg);
  assert.equal(snapDiv.regime, 'EXTREME_SENTIMENT');
  assert.equal(snapDiv.sentimentBias, 'PANIC_SHORT');
});

test('Regime Detector: Priority 3 TRENDING requires 2-bar debounce and stays until ADX < 20 (hysteresis)', () => {
  const cfg: EngineConfig = { ...DEFAULT_ENGINE_CONFIG, trendDebounceBars: 2 };
  let state = createInitialRegimeState();

  const bullBar = makeMacroIndicator({
    adx14: 28,
    ema20: 104,
    ema60: 100,
    emaSpreadPct: 0.04,
    close: 105,
  });

  // Bar 1: debounce 1/2 -> still RANGING
  const s1 = evaluateRegimeBar('BTCUSDT', '1H', bullBar, state, cfg);
  assert.equal(s1.regime, 'RANGING');
  assert.equal(s1.debounceProgress.current, 1);
  assert.equal(s1.debounceProgress.required, 2);
  state = s1.state;

  // Bar 2: debounce 2/2 -> enters TRENDING (BULL)
  const s2 = evaluateRegimeBar('BTCUSDT', '1H', bullBar, state, cfg);
  assert.equal(s2.regime, 'TRENDING');
  assert.equal(s2.trendDirection, 'BULL');
  assert.equal(s2.activeStrategy, 'BREAKOUT_MOMENTUM');
  assert.equal(s2.hysteresisActive, false);
  state = s2.state;

  // Bar 3: ADX drops to 22 (between 20 and 25) -> HYSTERESIS holds TRENDING!
  const s3 = evaluateRegimeBar(
    'BTCUSDT',
    '1H',
    makeMacroIndicator({ adx14: 22, ema20: 103, ema60: 100, emaSpreadPct: 0.03, close: 103.5 }),
    state,
    cfg
  );
  assert.equal(s3.regime, 'TRENDING');
  assert.equal(s3.hysteresisActive, true);
  state = s3.state;

  // Bar 4: ADX drops to 19.2 (< 20) -> exits back to RANGING
  const s4 = evaluateRegimeBar(
    'BTCUSDT',
    '1H',
    makeMacroIndicator({ adx14: 19.2, ema20: 101, ema60: 100, emaSpreadPct: 0.01, close: 101 }),
    state,
    cfg
  );
  assert.equal(s4.regime, 'RANGING');
  assert.equal(s4.activeStrategy, 'BOLLINGER_RSI_MEAN_REVERSION');
});

test('Strategy Router: Breakout 1.5R partial TP (40% + BE + 2.0xATR trail), Old Position Protection, High-Vol 1.0xATR tighten', () => {
  const cfg: EngineConfig = { ...DEFAULT_ENGINE_CONFIG, slippageRate: 0, takerFeeRate: 0.0004 };
  let state = createInitialRegimeState();

  // Confirm TRENDING BULL
  const bullMacro = makeMacroIndicator({
    adx14: 30,
    ema20: 104,
    ema60: 100,
    emaSpreadPct: 0.04,
    close: 105,
  });
  state = evaluateRegimeBar('BTCUSDT', '1H', bullMacro, state, cfg).state;
  const trendSnap = evaluateRegimeBar('BTCUSDT', '1H', bullMacro, state, cfg);
  assert.equal(trendSnap.regime, 'TRENDING');

  // Bar 1: Volume breakout LONG (volRatio = 2.1 >= 1.8, close 101 > prevHigh20 100.5)
  const prevMicro = makeMicroIndicator({ close: 100, atr14: 1.0 });
  const entryBar: Candle = {
    timestamp: Date.UTC(2026, 11, 1, 1, 0, 0),
    open: 100.2,
    high: 101.2,
    low: 100.0,
    close: 101.0,
    volume: 1050,
    fundingRate: 0.0001,
    openInterest: 1e9,
  };
  const entryMicro = makeMicroIndicator({
    timestamp: entryBar.timestamp,
    open: entryBar.open,
    high: entryBar.high,
    low: entryBar.low,
    close: entryBar.close,
    atr14: 1.0,
    volumeRatio: 2.1,
    prevHigh20: 100.5,
    ema20: 100.0,
  });

  const step1 = processRouterBar({
    symbol: 'BTCUSDT',
    bar: entryBar,
    micro: entryMicro,
    prevMicro,
    regimeSnap: trendSnap,
    position: null,
    equity: 100_000,
    config: cfg,
    mode: 'DYNAMIC_ROUTER',
    tradeSeq: 1,
  });

  assert.ok(step1.position, 'Should open LONG breakout position');
  assert.equal(step1.position.originStrategy, 'BREAKOUT_MOMENTUM');
  assert.equal(step1.position.takeProfit, null, 'Breakout momentum must NOT set rigid fixed TP');
  assert.equal(step1.position.sizeMultiplier, 1.0);
  const initialQty = step1.position.initialQty;
  const R = step1.position.initialRiskR; // 1.5 * ATR = 1.5

  // Bar 2: Regime switches to RANGING while position is open -> MUST NOT force-close!
  const rangeSnap = evaluateRegimeBar(
    'BTCUSDT',
    '1H',
    makeMacroIndicator({ adx14: 15 }),
    trendSnap.state,
    cfg
  );
  assert.equal(rangeSnap.regime, 'RANGING');

  // Price reaches +1.5R (101 + 1.5 * 1.5 = 103.25) -> triggers 40% partial TP + move SL to breakeven!
  const partialBar: Candle = {
    timestamp: Date.UTC(2026, 11, 1, 1, 15, 0),
    open: 101.5,
    high: 101.0 + 1.5 * R + 0.2,
    low: 101.2,
    close: 103.2,
    volume: 900,
    fundingRate: 0.0001,
    openInterest: 1e9,
  };
  const step2 = processRouterBar({
    symbol: 'BTCUSDT',
    bar: partialBar,
    micro: makeMicroIndicator({ timestamp: partialBar.timestamp, close: partialBar.close, atr14: 1.0 }),
    prevMicro: entryMicro,
    regimeSnap: rangeSnap,
    position: step1.position,
    equity: step1.equity,
    config: cfg,
    mode: 'DYNAMIC_ROUTER',
    tradeSeq: 2,
  });

  assert.ok(step2.position, 'Old position MUST be protected across regime switch to RANGING');
  assert.equal(step2.closedTrade, null, 'Must not force close');
  assert.equal(step2.position.regimeSwitchProtectedCount, 1);
  assert.equal(step2.position.partialTpDone, true, 'Should trigger 1.5R partial TP');
  assert.ok(
    Math.abs(step2.position.remainingQty - initialQty * 0.6) < 1e-6,
    'Should close 40% leaving 60% runner'
  );
  assert.ok(
    step2.position.currentStopLoss >= step2.position.entryPrice,
    'Stop loss must be moved to at least breakeven'
  );
  assert.equal(step2.position.trailingAtrMult, 2.0, 'Remaining 60% must trail with 2.0x ATR');

  // Bar 3: Regime spikes to HIGH_VOLATILITY -> old position NOT force closed, stop tightened to 1.0x ATR!
  const highVolSnap = evaluateRegimeBar(
    'BTCUSDT',
    '1H',
    makeMacroIndicator({ barRangeAtrMult: 3.6 }),
    rangeSnap.state,
    cfg
  );
  assert.equal(highVolSnap.regime, 'HIGH_VOLATILITY');

  const highVolBar: Candle = {
    timestamp: Date.UTC(2026, 11, 1, 1, 30, 0),
    open: 103.3,
    high: 104.0,
    low: 103.0, // stays above 103.45 - 1.0 = 102.45
    close: 103.6,
    volume: 2000,
    fundingRate: 0.0001,
    openInterest: 1e9,
  };
  const step3 = processRouterBar({
    symbol: 'BTCUSDT',
    bar: highVolBar,
    micro: makeMicroIndicator({ timestamp: highVolBar.timestamp, close: highVolBar.close, atr14: 1.0 }),
    prevMicro: entryMicro,
    regimeSnap: highVolSnap,
    position: step2.position,
    equity: step2.equity,
    config: cfg,
    mode: 'DYNAMIC_ROUTER',
    tradeSeq: 2,
  });

  assert.ok(step3.position, 'Position still open if tightened stop not breached');
  assert.equal(step3.position.tightenedByHighVol, true);
  assert.equal(step3.position.trailingAtrMult, 1.0, 'Trailing stop must tighten to 1.0x ATR');
  assert.ok(
    step3.position.currentStopLoss >= 102.4,
    `Stop should tighten near high-water-mark - 1.0*ATR, got ${step3.position.currentStopLoss}`
  );

  // Verify HIGH_VOLATILITY blocks new entries when flat
  const blockedStep = processRouterBar({
    symbol: 'BTCUSDT',
    bar: entryBar,
    micro: entryMicro,
    prevMicro,
    regimeSnap: highVolSnap,
    position: null,
    equity: 100_000,
    config: cfg,
    mode: 'DYNAMIC_ROUTER',
    tradeSeq: 3,
  });
  assert.equal(blockedStep.position, null, 'HIGH_VOLATILITY must block all new orders');
  assert.equal(blockedStep.countersDelta.highVolBlockedSignals, 1);
});

test('Strategy Router: Extreme Sentiment enforces 50% size cap & 8H Funding settlement applies', () => {
  const cfg: EngineConfig = { ...DEFAULT_ENGINE_CONFIG, slippageRate: 0, takerFeeRate: 0.0004 };
  const extSnap = evaluateRegimeBar(
    'DOGEUSDT',
    '1H',
    makeMacroIndicator({
      fundingRate: 0.001, // +0.10%
      rsi14: 80,
      ema20: 95,
      close: 102,
    }),
    createInitialRegimeState(),
    cfg
  );
  assert.equal(extSnap.regime, 'EXTREME_SENTIMENT');

  const prevMicro = makeMicroIndicator({ rsi14: 74, high: 102.3, close: 102.2, atr14: 1.0 });
  const bar: Candle = {
    timestamp: Date.UTC(2026, 11, 1, 7, 45, 0),
    open: 102.2,
    high: 102.3,
    low: 101.2,
    close: 101.5,
    volume: 1000,
    fundingRate: 0.001,
    openInterest: 1e9,
  };
  const micro = makeMicroIndicator({
    timestamp: bar.timestamp,
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    ema9: 101.9,
    ema60: 97,
    rsi14: 69,
    atr14: 1.0,
  });

  const stepOpen = processRouterBar({
    symbol: 'DOGEUSDT',
    bar,
    micro,
    prevMicro,
    regimeSnap: extSnap,
    position: null,
    equity: 100_000,
    config: cfg,
    mode: 'DYNAMIC_ROUTER',
    tradeSeq: 1,
  });

  assert.ok(stepOpen.position, 'Should open extreme sentiment reversal SHORT');
  assert.equal(stepOpen.position.side, 'SHORT');
  assert.equal(stepOpen.position.sizeMultiplier, 0.5, 'Extreme sentiment must cap size at 50%');
  const expectedNormalNotional = 100_000 * cfg.baseNotionalPct * cfg.leverage;
  assert.ok(
    Math.abs(stepOpen.position.initialNotional - expectedNormalNotional * 0.5) < 1e-3,
    'Notional must equal 50% of regular notional'
  );

  // Next bar lands at 08:00 UTC -> 8H funding settlement: SHORT receives positive funding!
  const fundBar: Candle = {
    timestamp: Date.UTC(2026, 11, 1, 8, 0, 0),
    open: 101.5,
    high: 101.8,
    low: 100.8,
    close: 101.0,
    volume: 900,
    fundingRate: 0.001,
    openInterest: 1e9,
  };
  const stepFund = processRouterBar({
    symbol: 'DOGEUSDT',
    bar: fundBar,
    micro: makeMicroIndicator({ timestamp: fundBar.timestamp, close: fundBar.close, atr14: 1.0 }),
    prevMicro: micro,
    regimeSnap: extSnap,
    position: stepOpen.position,
    equity: stepOpen.equity,
    config: cfg,
    mode: 'DYNAMIC_ROUTER',
    tradeSeq: 2,
  });

  assert.ok(stepFund.position);
  assert.ok(
    stepFund.position.accumulatedFundingPnl > 0,
    'SHORT position must RECEIVE positive funding rate at 8h boundary'
  );
  assert.equal(stepFund.position.fundingEventsCount, 1);
});

test('Backtest Comparison & Multi-Symbol Simulation: exercises all 4 regimes and accounts fees/slippage/funding', () => {
  const datasets = SYMBOL_POOL.slice(0, 4).map((p) => ({
    symbol: p.symbol,
    candles15m: generateMultiRegimeSeries(p, 2400),
  }));

  // Ensure all 4 regimes appear across the generated market data
  const btc1h = aggregateCandles(datasets[0].candles15m, 4);
  const { snapshots } = evaluateRegimeSeries('BTCUSDT', '1H', btc1h, DEFAULT_ENGINE_CONFIG);
  const seen = new Set(snapshots.map((s) => s.regime));
  assert.ok(seen.has('HIGH_VOLATILITY'), 'Dataset should include HIGH_VOLATILITY regime');
  assert.ok(seen.has('EXTREME_SENTIMENT'), 'Dataset should include EXTREME_SENTIMENT regime');
  assert.ok(seen.has('TRENDING'), 'Dataset should include TRENDING regime');
  assert.ok(seen.has('RANGING'), 'Dataset should include RANGING regime');

  const bundle = runBacktestComparison(datasets, DEFAULT_ENGINE_CONFIG);
  const dyn = bundle.results.DYNAMIC_ROUTER.metrics;
  const brk = bundle.results.SINGLE_BREAKOUT.metrics;
  const rng = bundle.results.SINGLE_BOLLINGER_RSI.metrics;
  const ext = bundle.results.SINGLE_FUNDING_REVERSAL.metrics;

  assert.ok(dyn.totalTrades > 5, `Dynamic router should execute trades, got ${dyn.totalTrades}`);
  assert.ok(dyn.totalFees > 0, 'Fees must be strictly accounted (>0)');
  assert.ok(dyn.totalSlippage > 0, 'Slippage must be strictly accounted (>0)');
  assert.ok(
    dyn.totalFundingPnl !== 0,
    'Funding PnL should be non-zero across multi-day positions'
  );
  assert.ok(Number.isFinite(dyn.sharpeRatio), 'Sharpe ratio must be finite');
  assert.ok(dyn.maxDrawdownPct >= 0 && dyn.maxDrawdownPct <= 100, 'Max drawdown in valid range');

  // Print summary table for verification during test run
  console.log('\n=== Backtest Comparison Sanity Check (4-Pair Portfolio, 25 Days) ===');
  for (const m of [dyn, brk, rng, ext]) {
    console.log(
      `${m.mode.padEnd(24)} | Ret: ${m.totalReturnPct.toFixed(2).padStart(7)}% | Win: ${m.winRatePct.toFixed(1).padStart(5)}% | P/L: ${m.profitLossRatio.toFixed(2).padStart(5)} | Sharpe: ${m.sharpeRatio.toFixed(2).padStart(6)} | MaxDD: ${m.maxDrawdownPct.toFixed(2).padStart(5)}% | Trades: ${String(m.totalTrades).padStart(3)} | Fees: $${m.totalFees.toFixed(0)} | Slip: $${m.totalSlippage.toFixed(0)} | Fund: $${m.totalFundingPnl.toFixed(0)} | PartialTP: ${m.partialTpTriggerCount} | HVBlk: ${m.highVolBlockedSignals} | Protect: ${m.oldPositionProtectedCount}`
    );
  }
});

test('CSV/JSON Custom Importer & Exporter + Grid Optimizer', () => {
  const btc = generateMultiRegimeSeries(SYMBOL_POOL[0], 420);
  const csvLines = [
    'timestamp,open,high,low,close,volume,fundingRate,openInterest',
    ...btc.map(
      (c) =>
        `${c.timestamp},${c.open.toFixed(2)},${c.high.toFixed(2)},${c.low.toFixed(2)},${c.close.toFixed(2)},${c.volume.toFixed(2)},${c.fundingRate},${c.openInterest.toFixed(0)}`
    ),
  ].join('\n');

  const parsed = parseCustomCandlesData(csvLines, 'btcusdt');
  assert.equal(parsed.symbol, 'BTCUSDT');
  assert.equal(parsed.candles15m.length, 420);
  assert.ok(parsed.candles15m[0].close > 10000 && parsed.candles15m[0].close < 75000);

  // Test optimizer 5x3 grid sweep
  const opt = runParameterGridOptimization(
    [{ symbol: 'BTCUSDT', candles15m: generateMultiRegimeSeries(SYMBOL_POOL[0], 1200) }],
    DEFAULT_ENGINE_CONFIG,
    'ADX_X_DEBOUNCE'
  );
  assert.equal(opt.cells.length, 15, '5 ADX thresholds x 3 debounce values = 15 cells');
  assert.ok(opt.bestCell, 'Optimizer must select a best parameter cell');

  // Test CSV trade ledger export
  const bundle = runBacktestComparison(
    [{ symbol: 'BTCUSDT', candles15m: generateMultiRegimeSeries(SYMBOL_POOL[0], 1200) }],
    DEFAULT_ENGINE_CONFIG
  );
  const csvOut = exportTradesToCsv(bundle.results.DYNAMIC_ROUTER.trades);
  assert.ok(csvOut.startsWith('trade_id,symbol,side,strategy,'));
});

test('Pure-Frontend Paper Engine: shared 10,000 USDT pool, 20%/10% cap, 5/5 block, 1.5R partial & exact conservation', () => {
  let doc = createDefaultPaperDoc(10000, DEFAULT_ENGINE_CONFIG, 'test-client');

  const specs: Array<[string, 'LONG' | 'SHORT', number, number, string, 'TRENDING' | 'RANGING' | 'EXTREME_SENTIMENT', number]> = [
    ['BTCUSDT', 'LONG', 46000, 45300, 'BREAKOUT_MOMENTUM', 'TRENDING', 1.0],
    ['ETHUSDT', 'SHORT', 1420, 1445, 'BOLLINGER_RSI_MEAN_REVERSION', 'RANGING', 1.0],
    ['SOLUSDT', 'LONG', 60, 58.8, 'BREAKOUT_MOMENTUM', 'TRENDING', 1.0],
    ['BNBUSDT', 'SHORT', 450, 458, 'BOLLINGER_RSI_MEAN_REVERSION', 'RANGING', 1.0],
    ['DOGEUSDT', 'SHORT', 0.048, 0.049, 'EXTREME_FUNDING_REVERSAL', 'EXTREME_SENTIMENT', 0.5],
  ];

  for (const [symbol, side, rawPrice, stopLoss, originStrategy, entryRegime, sizeMultiplier] of specs) {
    const res = openPaperPosition(doc, {
      symbol,
      side,
      rawPrice,
      stopLoss,
      takeProfit: null,
      originStrategy,
      entryRegime,
      sizeMultiplier,
    });
    assert.equal(res.error, null, `Should open ${symbol}, got ${res.error}`);
    assert.ok(res.position);
    if (entryRegime === 'EXTREME_SENTIMENT') {
      assert.ok(res.position.isolated_margin <= 1000.01, 'Extreme sentiment margin must be <= 10%');
    } else {
      assert.ok(res.position.isolated_margin <= 2000.01, 'Normal margin must be <= 20%');
    }
    doc = res.doc;
  }

  // 6th position must be hard blocked at 5/5
  const blocked = openPaperPosition(doc, {
    symbol: 'XRPUSDT',
    side: 'LONG',
    rawPrice: 0.77,
    stopLoss: 0.75,
    takeProfit: null,
    originStrategy: 'BREAKOUT_MOMENTUM',
    entryRegime: 'TRENDING',
  });
  assert.equal(blocked.position, null);
  assert.ok((blocked.error ?? '').includes('5/5'));
  doc = blocked.doc;

  // 40% partial close on BTCUSDT -> remaining 60% + exact conservation
  const btcPos = doc.positions.find((p) => p.symbol === 'BTCUSDT')!;
  const pClose = closePaperPosition(doc, {
    positionId: btcPos.id,
    rawExitPrice: btcPos.entry_price + 1.5 * btcPos.initial_risk_r,
    exitRegime: 'TRENDING',
    closeReason: '1.5R 减仓 (40%) + 止损移至保本',
    closeRatio: 0.4,
  });
  assert.ok(pClose.trade && pClose.trade.is_partial);
  doc = pClose.doc;

  const state = buildPaperStateResponse(doc);
  const btcAfter = state.positions.find((p) => p.symbol === 'BTCUSDT')!;
  assert.ok(Math.abs(btcAfter.remaining_ratio_pct - 60) < 0.01);

  const sumMargin = state.positions.reduce((s, p) => s + p.isolated_margin, 0);
  const diff = Math.abs(sumMargin + state.account.available_balance - state.account.wallet_balance);
  assert.ok(diff < 1e-6, `Exact margin conservation violated: diff=${diff}`);
});

test('Supabase Sync Protection: Rule 1 Hydration Lock, Rule 2 Anti-Overwrite Guard, Rule 3 Confirmed Reset', async () => {
  // Build a realistic cloud doc with scan_count=42 and 1 historical trade
  let cloudDoc = createDefaultPaperDoc(1000, DEFAULT_ENGINE_CONFIG, 'cloud-runner', 1_765_000_000_000);
  const opened = openPaperPosition(cloudDoc, {
    symbol: 'BTCUSDT',
    side: 'LONG',
    rawPrice: 90000,
    stopLoss: 88500,
    takeProfit: null,
    originStrategy: 'BREAKOUT_MOMENTUM',
    entryRegime: 'TRENDING',
    sizeMultiplier: 1.0,
    timestampMs: 1_765_000_000_000,
  });
  assert.ok(opened.position);
  const closed = closePaperPosition(opened.doc, {
    positionId: opened.position.id,
    rawExitPrice: 91200,
    exitRegime: 'TRENDING',
    closeReason: 'ATR 移动止盈',
    closeRatio: 1.0,
    timestampMs: 1_765_000_060_000,
  });
  cloudDoc = closed.doc;
  cloudDoc.scan_count = 42;
  cloudDoc.account.scan_count = 42;
  cloudDoc.account.total_scans = 42;
  cloudDoc.updated_at = 1_765_000_060_000;
  assert.equal(cloudDoc.trades.length, 1);

  let readCalls = 0;
  let writeCalls = 0;
  const mockFetchCloud = async () => {
    readCalls++;
    return {
      ok: true,
      cloudDoc: structuredClone(cloudDoc),
      status: {
        kind: 'SYNCED' as const,
        label: '云端只读同步中',
        detail: null,
        lastSyncedAt: Date.now(),
        lastDirection: 'PULL' as const,
      },
    };
  };
  const mockWriteCloud = async (_col: 'state' | 'data' | 'payload', record: Record<string, unknown>) => {
    writeCalls++;
    const payload = record[_col] as typeof cloudDoc;
    cloudDoc = structuredClone(payload);
    return { error: null };
  };

  // --- Rule 1: Hydration Lock (isCloudLoaded = false) must block immediately with 0 reads & 0 writes ---
  const freshBlank = createDefaultPaperDoc(10000, DEFAULT_ENGINE_CONFIG, 'new-browser', 0);
  const r1 = await pushPaperStateToCloud(freshBlank, {
    isCloudLoaded: false,
    fetchCloudBeforeWrite: mockFetchCloud,
    writeCloudRecord: mockWriteCloud,
  });
  assert.equal(r1.ok, false);
  assert.equal(r1.blocked, true);
  assert.equal(r1.blockReason, 'HYDRATION_LOCK');
  assert.equal(readCalls, 0, 'Hydration lock must reject before touching network');
  assert.equal(writeCalls, 0, 'Hydration lock must perform 0 writes');

  // --- Rule 2a: scan_count regression (local 10 < cloud 42) must block & return latestCloudDoc ---
  const staleScanDoc = structuredClone(cloudDoc);
  staleScanDoc.scan_count = 10;
  staleScanDoc.account.scan_count = 10;
  staleScanDoc.account.total_scans = 10;
  staleScanDoc.updated_at = cloudDoc.updated_at + 5000;
  const r2a = await pushPaperStateToCloud(staleScanDoc, {
    isCloudLoaded: true,
    baseUpdatedAt: cloudDoc.updated_at,
    fetchCloudBeforeWrite: mockFetchCloud,
    writeCloudRecord: mockWriteCloud,
  });
  assert.equal(r2a.ok, false);
  assert.equal(r2a.blocked, true);
  assert.equal(r2a.blockReason, 'SCAN_COUNT_REGRESSION');
  assert.equal(r2a.latestCloudDoc?.scan_count, 42);
  assert.equal(writeCalls, 0, 'scan_count regression must perform 0 writes');

  // --- Rule 2b: Empty local trades wiping non-empty cloud trades must block without confirmed reset ---
  const wipedTradesDoc = structuredClone(cloudDoc);
  wipedTradesDoc.trades = [];
  wipedTradesDoc.updated_at = cloudDoc.updated_at + 5000;
  const r2b = await pushPaperStateToCloud(wipedTradesDoc, {
    isCloudLoaded: true,
    baseUpdatedAt: cloudDoc.updated_at,
    allowConfirmedReset: false,
    fetchCloudBeforeWrite: mockFetchCloud,
    writeCloudRecord: mockWriteCloud,
  });
  assert.equal(r2b.ok, false);
  assert.equal(r2b.blocked, true);
  assert.equal(r2b.blockReason, 'TRADES_WIPED');
  assert.equal(r2b.latestCloudDoc?.trades.length, 1);
  assert.equal(writeCalls, 0, 'Unconfirmed empty trades must perform 0 writes');

  // --- Rule 2c: Stale baseUpdatedAt (cloud updated behind frontend's back) must block ---
  const staleTimeDoc = structuredClone(cloudDoc);
  staleTimeDoc.account.leverage = 8;
  staleTimeDoc.updated_at = cloudDoc.updated_at + 5000;
  const r2c = await pushPaperStateToCloud(staleTimeDoc, {
    isCloudLoaded: true,
    baseUpdatedAt: cloudDoc.updated_at - 10_000,
    fetchCloudBeforeWrite: mockFetchCloud,
    writeCloudRecord: mockWriteCloud,
  });
  assert.equal(r2c.ok, false);
  assert.equal(r2c.blocked, true);
  assert.equal(r2c.blockReason, 'STALE_UPDATED_AT');
  assert.equal(r2c.latestCloudDoc?.account.leverage, cloudDoc.account.leverage);
  assert.equal(writeCalls, 0, 'Stale baseUpdatedAt must perform 0 writes');

  // --- Rule 2d: Fail-closed when pre-write cloud SELECT fails ---
  const rFailClosed = await pushPaperStateToCloud(staleTimeDoc, {
    isCloudLoaded: true,
    baseUpdatedAt: cloudDoc.updated_at,
    fetchCloudBeforeWrite: async () => ({
      ok: false,
      cloudDoc: null,
      status: {
        kind: 'OFFLINE',
        label: '离线只读模式',
        detail: 'network error',
        lastSyncedAt: null,
        lastDirection: 'NONE',
      },
    }),
    writeCloudRecord: mockWriteCloud,
  });
  assert.equal(rFailClosed.ok, false);
  assert.equal(rFailClosed.blocked, true);
  assert.equal(rFailClosed.blockReason, 'PRECHECK_FAILED');
  assert.equal(writeCalls, 0);

  // --- Rule 3a: Valid targeted user update (leverage 5 -> 8 on fresh base) succeeds ---
  const targetedUpdateDoc = structuredClone(cloudDoc);
  targetedUpdateDoc.account.leverage = 8;
  targetedUpdateDoc.updated_at = cloudDoc.updated_at + 2000;
  const rOk = await pushPaperStateToCloud(targetedUpdateDoc, {
    isCloudLoaded: true,
    baseUpdatedAt: cloudDoc.updated_at,
    fetchCloudBeforeWrite: mockFetchCloud,
    writeCloudRecord: mockWriteCloud,
  });
  assert.equal(rOk.ok, true);
  assert.equal(rOk.blocked, false);
  assert.equal(writeCalls, 1);
  assert.equal(cloudDoc.account.leverage, 8);
  assert.equal(cloudDoc.trades.length, 1, 'Targeted config update must preserve trades');
  assert.equal(cloudDoc.scan_count, 42, 'Targeted config update must preserve scan_count');

  // --- Rule 3b: Explicit secondary-confirmed reset clears trades & bumps reset_epoch ---
  const guardBeforeConfirm = evaluateAntiOverwriteGuard(freshBlank, cloudDoc, {
    isCloudLoaded: true,
    allowConfirmedReset: false,
  });
  assert.equal(guardBeforeConfirm.allowed, false);

  const prevResetEpoch = cloudDoc.reset_epoch || 0;
  const resetDoc = createDefaultPaperDoc(5000, DEFAULT_ENGINE_CONFIG, 'user-reset', cloudDoc.updated_at + 5000);
  const rReset = await pushPaperStateToCloud(resetDoc, {
    isCloudLoaded: true,
    baseUpdatedAt: cloudDoc.updated_at,
    allowConfirmedReset: true,
    fetchCloudBeforeWrite: mockFetchCloud,
    writeCloudRecord: mockWriteCloud,
  });
  assert.equal(rReset.ok, true);
  assert.equal(rReset.blocked, false);
  assert.equal(writeCalls, 2);
  assert.equal(cloudDoc.account.initial_balance, 5000);
  assert.equal(cloudDoc.trades.length, 0);
  assert.equal(cloudDoc.scan_count, 0);
  assert.ok((cloudDoc.reset_epoch ?? 0) > prevResetEpoch, 'Confirmed reset must strictly advance reset_epoch');
});
