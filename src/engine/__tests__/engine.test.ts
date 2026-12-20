import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BINANCE_MAKER_FEE_RATE,
  BINANCE_MARKET_SLIPPAGE_RATE,
  BINANCE_TAKER_FEE_RATE,
  DEFAULT_ENGINE_CONFIG,
} from '../types.ts';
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
  computeMacroIndicatorsSeries,
  computeWilderADX,
  computeWilderATR,
  computeWilderRSI,
  trimClosedExchangeCandles,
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
  calcBreakevenProtectedPrice,
  calcHalfCloseFloorPrice,
  closePaperPosition,
  createDefaultPaperDoc,
  openPaperPosition,
  PAPER_TIME_PROFIT_EXIT_MS,
  PAPER_TIME_STOP_MS,
  runLocalPaperScanCycle,
} from '../localPaperEngine.ts';
import {
  evaluateAntiOverwriteGuard,
  normalizePaperDoc,
  pullPaperStateFromCloud,
  pushPaperStateToCloud,
} from '../../services/paperCloudSync.ts';
import { buildDailyPnlSummary, toBeijingDateKey } from '../dailyPnl.ts';
import type { PaperTrade } from '../../services/paperApi.ts';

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
  const cfgDefault: EngineConfig = { ...DEFAULT_ENGINE_CONFIG };
  const cfgReversalOn: EngineConfig = { ...DEFAULT_ENGINE_CONFIG, enableExtremeReversal: true };
  const state = createInitialRegimeState();

  // Funding extreme alone with neutral RSI and no divergence -> NOT extreme sentiment
  const noRsiExtreme = makeMacroIndicator({
    fundingRate: 0.0008,
    rsi14: 55,
    rsiDivergence: 'NONE',
    adx14: 15,
  });
  const snapNeutral = evaluateRegimeBar('BTCUSDT', '1H', noRsiExtreme, state, cfgReversalOn);
  assert.equal(snapNeutral.regime, 'RANGING');
  assert.equal(snapNeutral.activeStrategy, 'CASH_FLAT');

  // Funding extreme + RSI > 75 -> EXTREME_SENTIMENT (overrides strong ADX trend!)
  const overheated = makeMacroIndicator({
    fundingRate: 0.0008,
    rsi14: 78,
    adx14: 34,
    ema20: 105,
    ema50: 101,
    ema60: 100,
    emaSpreadPct: 0.05,
    close: 106,
  });
  // Default: enableExtremeReversal is OFF -> stays CASH_FLAT (no automatic reversal)
  const snapExtremeOff = evaluateRegimeBar('BTCUSDT', '1H', overheated, state, cfgDefault);
  assert.equal(snapExtremeOff.regime, 'EXTREME_SENTIMENT');
  assert.equal(snapExtremeOff.activeStrategy, 'CASH_FLAT');
  assert.equal(snapExtremeOff.positionSizeMultiplier, 1.0);

  // When manually enabled: routes to EXTREME_FUNDING_REVERSAL with 50% size cap
  const snapExtreme = evaluateRegimeBar('BTCUSDT', '1H', overheated, state, cfgReversalOn);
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
  const snapDiv = evaluateRegimeBar('BTCUSDT', '1H', divBottom, state, cfgReversalOn);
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
  assert.equal(s4.activeStrategy, 'CASH_FLAT');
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
    makeMacroIndicator({ barRangeAtrMult: 3.6, ema20: 104, ema50: 101, ema60: 100 }),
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

test('Strategy Router: Extreme Sentiment optional switch (OFF by default; 50% size cap & 8H Funding when ON)', () => {
  const cfgDefault: EngineConfig = { ...DEFAULT_ENGINE_CONFIG, slippageRate: 0, takerFeeRate: 0.0004 };
  const cfg: EngineConfig = { ...cfgDefault, enableExtremeReversal: true };
  const extSnap = evaluateRegimeBar(
    'DOGEUSDT',
    '1H',
    makeMacroIndicator({
      fundingRate: 0.001, // +0.10%
      rsi14: 80,
      ema20: 95,
      ema50: 96,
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
    volumeRatio: 1.0, // Not a volume breakout
  });

  // With default config (enableExtremeReversal = false), no reversal trade opens
  const stepOff = processRouterBar({
    symbol: 'DOGEUSDT',
    bar,
    micro,
    prevMicro,
    regimeSnap: extSnap,
    position: null,
    equity: 100_000,
    config: cfgDefault,
    mode: 'DYNAMIC_ROUTER',
    tradeSeq: 1,
  });
  assert.equal(stepOff.position, null, 'Extreme reversal must stay OFF by default');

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
      `${m.mode.padEnd(24)} | Ret: ${m.totalReturnPct.toFixed(2).padStart(7)}% | Win: ${m.winRatePct.toFixed(1).padStart(5)}% | P/L: ${m.profitLossRatio.toFixed(2).padStart(5)} | Sharpe: ${m.sharpeRatio.toFixed(2).padStart(6)} | MaxDD: ${m.maxDrawdownPct.toFixed(2).padStart(5)}% | Trades: ${String(m.totalTrades).padStart(3)} | Fees: $${m.totalFees.toFixed(0)} | Slip: $${m.totalSlippage.toFixed(0)} | Fund: $${m.totalFundingPnl.toFixed(0)} | PartialTP: ${m.partialTpTriggerCount} | HVBlk: ${m.highVolBlockedSignals} | CoolBlk: ${m.cooldownBlockedSignals} | Protect: ${m.oldPositionProtectedCount}`
    );
  }
  assert.ok(
    bundle.results.DYNAMIC_ROUTER.trades.every(
      (t) => t.originStrategy !== 'BOLLINGER_RSI_MEAN_REVERSION'
    ),
    'DYNAMIC_ROUTER must never execute stripped Bollinger+RSI trades'
  );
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

test('Pure-Frontend Paper Engine: shared 10,000 USDT pool, 20%/10% cap, 3-per-side correlation cap (unlimited total), 1.5R partial & exact conservation', () => {
  let doc = createDefaultPaperDoc(10000, DEFAULT_ENGINE_CONFIG, 'test-client');
  assert.equal(doc.account.max_concurrent_positions, 0, 'Default max_concurrent_positions must be 0 (unlimited total)');
  assert.equal(doc.account.max_same_side_positions, 3, 'Default max_same_side_positions must be 3');
  assert.equal(doc.account.max_daily_loss_pct, 4.0, 'Default max_daily_loss_pct must be 4.0% (UTC+8 realized)');
  // Use slightly smaller risk_per_trade_pct so 6 symbols (3 LONG + 3 SHORT) fit cleanly inside 10,000 USDT margin pool
  doc.account.risk_per_trade_pct = 0.8;

  const specs: Array<[string, 'LONG' | 'SHORT', number, number, string, 'TRENDING' | 'RANGING' | 'EXTREME_SENTIMENT', number]> = [
    ['BTCUSDT', 'LONG', 46000, 45300, 'BREAKOUT_MOMENTUM', 'TRENDING', 1.0],
    ['ETHUSDT', 'SHORT', 1420, 1445, 'BOLLINGER_RSI_MEAN_REVERSION', 'RANGING', 1.0],
    ['SOLUSDT', 'LONG', 60, 58.8, 'BREAKOUT_MOMENTUM', 'TRENDING', 1.0],
    ['BNBUSDT', 'SHORT', 450, 458, 'BOLLINGER_RSI_MEAN_REVERSION', 'RANGING', 1.0],
    ['DOGEUSDT', 'SHORT', 0.048, 0.049, 'EXTREME_FUNDING_REVERSAL', 'EXTREME_SENTIMENT', 0.5],
    // 6th distinct symbol (3rd LONG) MUST open freely (3 LONG + 3 SHORT = 6 total, no <=5 total cap!)
    ['XRPUSDT', 'LONG', 0.77, 0.75, 'BREAKOUT_MOMENTUM', 'TRENDING', 1.0],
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
  assert.equal(doc.positions.length, 6, 'Should hold 6 concurrent positions (3 LONG + 3 SHORT) with unlimited total cap');
  assert.equal(doc.account.long_positions_count, 3);
  assert.equal(doc.account.short_positions_count, 3);

  // Guardrail 0: 4th same-direction (LONG) position MUST be blocked at 3/3
  const sameSideBlocked = openPaperPosition(doc, {
    symbol: 'AVAXUSDT',
    side: 'LONG',
    rawPrice: 30,
    stopLoss: 29.1,
    takeProfit: null,
    originStrategy: 'BREAKOUT_MOMENTUM',
    entryRegime: 'TRENDING',
  });
  assert.equal(sameSideBlocked.position, null, '4th LONG must be blocked by 3-per-side correlation cap');
  assert.ok((sameSideBlocked.error ?? '').includes('3/3'));

  // Guardrail 1: Duplicate same symbol MUST still be strictly blocked (max 1 open position per symbol)
  const dupBlocked = openPaperPosition(doc, {
    symbol: 'BTCUSDT',
    side: 'LONG',
    rawPrice: 46200,
    stopLoss: 45500,
    takeProfit: null,
    originStrategy: 'BREAKOUT_MOMENTUM',
    entryRegime: 'TRENDING',
  });
  assert.equal(dupBlocked.position, null);
  assert.ok((dupBlocked.error ?? '').includes('已有持仓'), 'Duplicate same symbol must be blocked');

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

  // Guardrail 2: Strict available-margin anti-overdraft check MUST reject when margin is exhausted
  let tightDoc = createDefaultPaperDoc(10000, DEFAULT_ENGINE_CONFIG, 'overdraft-test');
  tightDoc.account.risk_per_trade_pct = 5.0; // Hits 20% single-position margin cap (~$2,000 each)
  for (const [sym, side, px, sl] of [
    ['BTCUSDT', 'LONG', 46000, 45540],
    ['ETHUSDT', 'SHORT', 1420, 1435],
    ['SOLUSDT', 'LONG', 60, 59.4],
    ['BNBUSDT', 'SHORT', 450, 454.5],
  ] as const) {
    const r = openPaperPosition(tightDoc, {
      symbol: sym,
      side,
      rawPrice: px,
      stopLoss: sl,
      takeProfit: null,
      originStrategy: 'BREAKOUT_MOMENTUM',
      entryRegime: 'TRENDING',
    });
    assert.equal(r.error, null);
    tightDoc = r.doc;
  }
  // 2 LONG + 2 SHORT currently open ($8,000 used), 3rd LONG needs ~$2,000 + fee > remaining available -> rejected by margin!
  const overdraftBlocked = openPaperPosition(tightDoc, {
    symbol: 'AVAXUSDT',
    side: 'LONG',
    rawPrice: 30,
    stopLoss: 29.7,
    takeProfit: null,
    originStrategy: 'BREAKOUT_MOMENTUM',
    entryRegime: 'TRENDING',
  });
  assert.equal(overdraftBlocked.position, null, 'Insufficient available margin must block entry');
  assert.ok((overdraftBlocked.error ?? '').includes('可用保证金不足'));
  const tightState = buildPaperStateResponse(overdraftBlocked.doc);
  assert.ok(tightState.account.available_balance >= 0, 'Available balance must never go negative');
  const tightDiff = Math.abs(
    tightState.positions.reduce((s, p) => s + p.isolated_margin, 0) +
      tightState.account.available_balance -
      tightState.account.wallet_balance
  );
  assert.ok(tightDiff < 1e-6);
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

test('Upgraded Strategy Router: Ranging CASH/FLAT, Zero-Lag EMA20/50 Breakout, 3-Bar Cooldown & 30m/1h Timeframes', () => {
  const cfg: EngineConfig = { ...DEFAULT_ENGINE_CONFIG, stopLossCooldownBars: 3 };

  // 1. RANGING regime with classic Bollinger lower-band + RSI oversold (no volume breakout) -> MUST stay CASH/FLAT!
  const rangingSnap = evaluateRegimeBar(
    'BTCUSDT',
    '1H',
    makeMacroIndicator({ adx14: 15, ema20: 102, ema50: 100, ema60: 99.5, close: 101 }),
    createInitialRegimeState(),
    cfg
  );
  assert.equal(rangingSnap.regime, 'RANGING');
  assert.equal(rangingSnap.activeStrategy, 'CASH_FLAT');

  const bbOversoldPrev = makeMicroIndicator({
    low: 97.8,
    close: 98.1,
    rsi14: 26,
    bollinger: { upper: 102, middle: 100, lower: 98, stdDev: 1, bandwidth: 0.04, percentB: 0.02 },
  });
  const bbOversoldBar: Candle = {
    timestamp: Date.UTC(2026, 11, 2, 1, 0, 0),
    open: 98.0,
    high: 98.8,
    low: 97.9,
    close: 98.6,
    volume: 550,
    fundingRate: 0.0001,
    openInterest: 1e9,
  };
  const bbOversoldMicro = makeMicroIndicator({
    timestamp: bbOversoldBar.timestamp,
    open: bbOversoldBar.open,
    high: bbOversoldBar.high,
    low: bbOversoldBar.low,
    close: bbOversoldBar.close,
    rsi14: 29,
    volumeRatio: 1.1,
    prevHigh20: 101.5,
    bollinger: { upper: 102, middle: 100, lower: 98, stdDev: 1, bandwidth: 0.04, percentB: 0.15 },
  });

  const cashStep = processRouterBar({
    symbol: 'BTCUSDT',
    bar: bbOversoldBar,
    micro: bbOversoldMicro,
    prevMicro: bbOversoldPrev,
    regimeSnap: rangingSnap,
    position: null,
    equity: 100_000,
    config: cfg,
    mode: 'DYNAMIC_ROUTER',
    tradeSeq: 1,
  });
  assert.equal(cashStep.position, null, 'RANGING without volume breakout must stay CASH/FLAT (no Bollinger+RSI entry)');

  // 2. Zero-Lag Breakout Ignition: STILL in RANGING (before ADX/debounce switches to TRENDING),
  //    strong volume breakout + macro EMA20 > EMA50 MUST allow immediate LONG entry!
  const breakoutBar: Candle = {
    timestamp: Date.UTC(2026, 11, 2, 1, 15, 0),
    open: 100.4,
    high: 102.0,
    low: 100.3,
    close: 101.8,
    volume: 1400,
    fundingRate: 0.0001,
    openInterest: 1e9,
  };
  const breakoutMicro = makeMicroIndicator({
    timestamp: breakoutBar.timestamp,
    open: breakoutBar.open,
    high: breakoutBar.high,
    low: breakoutBar.low,
    close: breakoutBar.close,
    atr14: 1.0,
    ema20: 100.2,
    prevHigh20: 101.0,
    volumeRatio: 2.2,
  });

  const zeroLagStep = processRouterBar({
    symbol: 'BTCUSDT',
    bar: breakoutBar,
    micro: breakoutMicro,
    prevMicro: bbOversoldMicro,
    regimeSnap: rangingSnap, // Still RANGING, NOT TRENDING yet!
    position: null,
    equity: 100_000,
    config: cfg,
    mode: 'DYNAMIC_ROUTER',
    tradeSeq: 1,
  });
  assert.ok(zeroLagStep.position, 'Zero-lag breakout must open directly when non-HighVol and EMA20 > EMA50');
  assert.equal(zeroLagStep.position.side, 'LONG');
  assert.equal(zeroLagStep.position.originStrategy, 'BREAKOUT_MOMENTUM');

  // 3. Stop-Loss triggers cooldown, and next breakout during cooldown is strictly blocked!
  const stopBar: Candle = {
    timestamp: Date.UTC(2026, 11, 2, 1, 30, 0),
    open: 101.5,
    high: 101.6,
    low: zeroLagStep.position.currentStopLoss - 0.5,
    close: zeroLagStep.position.currentStopLoss - 0.3,
    volume: 1200,
    fundingRate: 0.0001,
    openInterest: 1e9,
  };
  const stopStep = processRouterBar({
    symbol: 'BTCUSDT',
    bar: stopBar,
    micro: makeMicroIndicator({ timestamp: stopBar.timestamp, close: stopBar.close, atr14: 1.0 }),
    prevMicro: breakoutMicro,
    regimeSnap: rangingSnap,
    position: zeroLagStep.position,
    equity: zeroLagStep.equity,
    config: cfg,
    mode: 'DYNAMIC_ROUTER',
    tradeSeq: 1,
  });
  assert.equal(stopStep.position, null);
  assert.ok(stopStep.closedTrade);
  assert.equal(stopStep.triggeredStopLossCooldown, true, 'Initial stop-loss must trigger 3-bar cooldown');

  const blockedCooldownStep = processRouterBar({
    symbol: 'BTCUSDT',
    bar: breakoutBar,
    micro: breakoutMicro,
    prevMicro: bbOversoldMicro,
    regimeSnap: rangingSnap,
    position: null,
    equity: stopStep.equity,
    config: cfg,
    mode: 'DYNAMIC_ROUTER',
    tradeSeq: 2,
    cooldownBarsRemaining: 3,
  });
  assert.equal(blockedCooldownStep.position, null, 'Re-entry during 3-bar stop-loss cooldown must be blocked');
  assert.equal(blockedCooldownStep.countersDelta.cooldownBlockedSignals, 1);

  // 4. Signal timeframe switching (15m vs 30m vs 1h) produces aggregated bars & valid backtest metrics
  const sampleDs = SYMBOL_POOL.slice(0, 2).map((p) => ({
    symbol: p.symbol,
    candles15m: generateMultiRegimeSeries(p, 2400),
  }));
  const res15m = runBacktestComparison(sampleDs, { ...cfg, signalTimeframe: '15m' });
  const res30m = runBacktestComparison(sampleDs, { ...cfg, signalTimeframe: '30m' });
  const res1h = runBacktestComparison(sampleDs, { ...cfg, signalTimeframe: '1h' });

  assert.equal(res15m.signalTimeframe, '15m');
  assert.equal(res30m.signalTimeframe, '30m');
  assert.equal(res1h.signalTimeframe, '1h');
  assert.ok(res30m.signalBarsCount < res15m.signalBarsCount, '30m should aggregate ~half as many signal bars as 15m');
  assert.ok(res1h.signalBarsCount < res30m.signalBarsCount, '1h should aggregate ~half as many signal bars as 30m');
  assert.equal(res15m.results.SINGLE_BREAKOUT.label, '纯放量突破动量（当前主策略）');

  // 5. Verify Cloud Runner / Paper Scanner (runLocalPaperScanCycle) runs PURE Volume Breakout Momentum 24/7:
  //    - Opens breakout even during HIGH_VOLATILITY (no High-Vol lockdown) & never tightens SL to 1.0xATR
  //    - Audit alerts clearly record strategy_label === '放量突破动量'
  //    - Stop-loss triggers 3-bar symbol_cooldown_until & emits RISK_COOLDOWN_BLOCKED audit alert
  const baseTs = Date.UTC(2026, 11, 3, 0, 0, 0);
  const flatCandles: Candle[] = [];
  for (let i = 0; i < 80; i++) {
    const p = 100 + (i % 2 === 0 ? 0.1 : -0.1);
    flatCandles.push({
      timestamp: baseTs + i * 15 * 60 * 1000,
      open: p,
      high: p + 0.3,
      low: p - 0.3,
      close: p,
      volume: 500,
      fundingRate: 0.0001,
      openInterest: 1e9,
    });
  }
  const breakoutCandle: Candle = {
    timestamp: baseTs + 80 * 15 * 60 * 1000,
    open: 100.2,
    high: 103.5,
    low: 100.1,
    close: 103.0,
    volume: 1800,
    fundingRate: 0.0001,
    openInterest: 1e9,
  };
  const breakoutFeedCandles = [...flatCandles, breakoutCandle];

  // Even under HIGH_VOLATILITY, Pure Breakout Momentum must NOT block the breakout surge!
  const hvBreakoutSnap = evaluateRegimeBar(
    'BTCUSDT',
    '1H',
    makeMacroIndicator({ barRangeAtrMult: 3.6, ema20: 104, ema50: 101, ema60: 100 }),
    createInitialRegimeState(),
    cfg
  );
  assert.equal(hvBreakoutSnap.regime, 'HIGH_VOLATILITY');

  const paperDoc0 = createDefaultPaperDoc(10000, cfg, 'cloud-test', baseTs);
  const scanOpen = runLocalPaperScanCycle(
    paperDoc0,
    [
      {
        symbol: 'BTCUSDT',
        markPrice: 103.0,
        candles15m: breakoutFeedCandles,
        activeRegime: hvBreakoutSnap,
      },
    ],
    cfg,
    breakoutCandle.timestamp
  );
  assert.equal(scanOpen.opened, 1, 'Pure Breakout paper scanner must open during HIGH_VOLATILITY without lockdown');
  assert.equal(scanOpen.highVolBlocked, 0);
  assert.equal(scanOpen.doc.positions[0].tightened_by_high_vol, false, 'Must NOT tighten SL to 1.0xATR under High-Vol');
  const openAlert = scanOpen.doc.alerts.find((a) => a.event_type === 'AUTO_OPEN');
  assert.ok(openAlert, 'Auto-open must emit audit alert');
  assert.equal(openAlert.strategy, 'BREAKOUT_MOMENTUM');
  assert.equal(openAlert.strategy_label, '放量突破动量');

  // Next scan while still in HIGH_VOLATILITY must NOT tighten existing position stop-loss to 1.0xATR!
  const origStop = scanOpen.doc.positions[0].current_stop_loss;
  const scanHoldHv = runLocalPaperScanCycle(
    scanOpen.doc,
    [
      {
        symbol: 'BTCUSDT',
        markPrice: 103.2,
        candles15m: breakoutFeedCandles,
        activeRegime: hvBreakoutSnap,
      },
    ],
    cfg,
    breakoutCandle.timestamp + 5 * 60 * 1000
  );
  assert.equal(scanHoldHv.doc.positions[0].tightened_by_high_vol, false);
  assert.equal(scanHoldHv.doc.positions[0].current_stop_loss, origStop);

  // Trigger initial stop-loss -> sets 3-bar cooldown (45m on 15m) & emits strategy-labeled close alert
  const posSl = scanHoldHv.doc.positions[0].current_stop_loss;
  const slTs = breakoutCandle.timestamp + 15 * 60 * 1000;
  const slFeedCandles = [
    ...breakoutFeedCandles,
    {
      timestamp: slTs,
      open: 102.5,
      high: 102.6,
      low: posSl - 0.5,
      close: posSl - 0.4,
      volume: 600,
      fundingRate: 0.0001,
      openInterest: 1e9,
    },
  ];
  const scanStop = runLocalPaperScanCycle(
    scanHoldHv.doc,
    [
      {
        symbol: 'BTCUSDT',
        markPrice: posSl - 0.4,
        candles15m: slFeedCandles,
        activeRegime: rangingSnap,
      },
    ],
    cfg,
    slTs
  );
  assert.equal(scanStop.closed, 1);
  assert.ok(
    (scanStop.doc.symbol_cooldown_until?.BTCUSDT ?? 0) === slTs + 3 * 15 * 60 * 1000,
    'Stop-loss must record exact 3-bar cooldown timestamp'
  );
  const closeAlert = scanStop.doc.alerts.find((a) => a.event_type === 'AUTO_CLOSE');
  assert.equal(closeAlert?.strategy, 'BREAKOUT_MOMENTUM');
  assert.equal(closeAlert?.strategy_label, '放量突破动量');

  // Re-test breakout 1 bar later (still inside 3-bar cooldown) -> MUST be blocked with audit alert!
  const retryTs = slTs + 15 * 60 * 1000;
  const scanBlocked = runLocalPaperScanCycle(
    scanStop.doc,
    [
      {
        symbol: 'BTCUSDT',
        markPrice: 103.0,
        candles15m: breakoutFeedCandles,
        activeRegime: rangingSnap,
      },
    ],
    cfg,
    retryTs
  );
  assert.equal(scanBlocked.opened, 0, 'Breakout during 3-bar stop-loss cooldown must be blocked');
  assert.equal(scanBlocked.cooldownBlocked, 1);
  const coolAlert = scanBlocked.doc.alerts.find((a) => a.event_type === 'RISK_COOLDOWN_BLOCKED');
  assert.equal(coolAlert?.strategy, 'STOP_LOSS_COOLDOWN');
  assert.ok((coolAlert?.strategy_label ?? '').includes('止损冷却'));
});

test('Binance Real Fee Model: Taker 0.05% + 0.03% Slippage on Market Orders & Maker 0.02% + 0 Slippage on 1.5R Limit TP', () => {
  // 1. Default constants check
  assert.equal(BINANCE_TAKER_FEE_RATE, 0.0005);
  assert.equal(BINANCE_MAKER_FEE_RATE, 0.0002);
  assert.equal(BINANCE_MARKET_SLIPPAGE_RATE, 0.0003);
  assert.equal(DEFAULT_ENGINE_CONFIG.takerFeeRate, 0.0005);
  assert.equal(DEFAULT_ENGINE_CONFIG.makerFeeRate, 0.0002);
  assert.equal(DEFAULT_ENGINE_CONFIG.slippageRate, 0.0003);

  // 2. Backtest Router (strategyRouter.ts): verify Market Entry (Taker 0.05% + 0.03% slip) vs 1.5R Partial TP (Maker 0.02% + 0 slip)
  const cfg: EngineConfig = { ...DEFAULT_ENGINE_CONFIG };
  const bullMacro = makeMacroIndicator({ adx14: 30, ema20: 104, ema50: 101, ema60: 100, emaSpreadPct: 0.04, close: 105 });
  const snap = evaluateRegimeBar('BTCUSDT', '1H', bullMacro, createInitialRegimeState(), cfg);
  const entryBar: Candle = {
    timestamp: Date.UTC(2026, 11, 4, 1, 0, 0),
    open: 100.2,
    high: 101.2,
    low: 100.0,
    close: 101.0,
    volume: 1200,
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
    volumeRatio: 2.2,
    prevHigh20: 100.5,
    ema20: 100.0,
  });
  const sOpen = processRouterBar({
    symbol: 'BTCUSDT',
    bar: entryBar,
    micro: entryMicro,
    prevMicro: makeMicroIndicator({ close: 100.0, atr14: 1.0 }),
    regimeSnap: snap,
    position: null,
    equity: 100_000,
    config: cfg,
    mode: 'SINGLE_BREAKOUT',
    tradeSeq: 1,
  });
  assert.ok(sOpen.position);
  const expectedEntryFill = 101.0 * (1 + 0.0003);
  assert.ok(Math.abs(sOpen.position.entryPrice - expectedEntryFill) < 1e-9, 'Market LONG entry must apply 0.03% slippage');
  const expectedEntryFee = sOpen.position.initialNotional * 0.0005;
  assert.ok(Math.abs(sOpen.position.accumulatedFees - expectedEntryFee) < 1e-6, 'Market entry must charge exact 0.05% Taker fee');
  const slipBeforePartial = sOpen.position.accumulatedSlippage;

  // Trigger 1.5R partial TP (40%): must fill at EXACT trigger price with 0 additional slippage and 0.02% Maker fee!
  const trigger15R = sOpen.position.entryPrice + 1.5 * sOpen.position.initialRiskR;
  const tpBar: Candle = {
    timestamp: Date.UTC(2026, 11, 4, 1, 15, 0),
    open: 101.5,
    high: trigger15R + 0.5,
    low: 101.2,
    close: trigger15R + 0.2,
    volume: 900,
    fundingRate: 0.0001,
    openInterest: 1e9,
  };
  const sPartial = processRouterBar({
    symbol: 'BTCUSDT',
    bar: tpBar,
    micro: makeMicroIndicator({ timestamp: tpBar.timestamp, close: tpBar.close, atr14: 1.0 }),
    prevMicro: entryMicro,
    regimeSnap: snap,
    position: sOpen.position,
    equity: sOpen.equity,
    config: cfg,
    mode: 'SINGLE_BREAKOUT',
    tradeSeq: 1,
  });
  assert.ok(sPartial.position?.partialTpDone);
  assert.ok(
    Math.abs((sPartial.position.partialTpPrice ?? 0) - trigger15R) < 1e-9,
    '1.5R limit partial TP must fill at exact trigger price with ZERO slippage'
  );
  assert.ok(
    Math.abs(sPartial.position.accumulatedSlippage - slipBeforePartial) < 1e-9,
    '1.5R limit partial TP must add 0 slippage'
  );
  const partialCloseQty = sOpen.position.initialQty * 0.4;
  const expectedMakerFee = partialCloseQty * trigger15R * 0.0002;
  assert.ok(
    Math.abs(sPartial.position.accumulatedFees - (expectedEntryFee + expectedMakerFee)) < 1e-6,
    '1.5R limit partial TP must charge exact 0.02% Maker fee'
  );

  // 3. Paper Engine (localPaperEngine.ts): verify exact Maker 0.02%/0-slip on 1.5R partial TP & Taker 0.05%/0.03%-slip on stop/manual close
  let pDoc = createDefaultPaperDoc(10000, cfg, 'fee-test', Date.UTC(2026, 11, 4, 2, 0, 0));
  assert.equal(pDoc.account.maker_fee_rate, 0.0002);
  assert.equal(pDoc.account.taker_fee_rate, 0.0005);
  assert.equal(pDoc.account.slippage_rate, 0.0003);

  const pOpen = openPaperPosition(pDoc, {
    symbol: 'BTCUSDT',
    side: 'LONG',
    rawPrice: 50000,
    stopLoss: 49000,
    takeProfit: null,
    originStrategy: 'BREAKOUT_MOMENTUM',
    entryRegime: 'TRENDING',
  });
  assert.ok(pOpen.position);
  assert.ok(Math.abs(pOpen.position.entry_price - 50000 * 1.0003) < 1e-6);
  const entrySlip40 = pOpen.position.entry_slippage_remaining * 0.4;
  const entryFee40 = pOpen.position.entry_fee_remaining * 0.4;

  // 1.5R partial close via Maker limit order -> 0 exit slippage, 0.02% exit fee
  const limitTarget = pOpen.position.entry_price + 1.5 * pOpen.position.initial_risk_r;
  const pMaker = closePaperPosition(pOpen.doc, {
    positionId: pOpen.position.id,
    rawExitPrice: limitTarget,
    exitRegime: 'TRENDING',
    closeReason: '1.5R 限价减仓 (40% · Maker)',
    closeRatio: 0.4,
    orderType: 'MAKER',
  });
  assert.ok(pMaker.trade);
  assert.ok(Math.abs(pMaker.trade.exit_price - limitTarget) < 1e-9, 'Paper Maker partial TP must have 0 exit slippage');
  assert.ok(Math.abs(pMaker.trade.slippage - entrySlip40) < 1e-6, 'Paper Maker partial TP total slippage must equal only entry share (0 exit slip)');
  const expectedPaperMakerExitFee = pMaker.trade.qty * limitTarget * 0.0002;
  assert.ok(Math.abs(pMaker.trade.fee - (entryFee40 + expectedPaperMakerExitFee)) < 1e-6, 'Paper Maker partial TP must charge exact 0.02% Maker exit fee');

  // Remaining 60% closed via market Taker order -> 0.03% exit slippage + 0.05% Taker exit fee
  const remPos = pMaker.doc.positions[0];
  const pTaker = closePaperPosition(pMaker.doc, {
    positionId: remPos.id,
    rawExitPrice: 52000,
    exitRegime: 'TRENDING',
    closeReason: '手动市价平仓',
    closeRatio: 1.0,
    orderType: 'TAKER',
  });
  assert.ok(pTaker.trade);
  const expectedTakerExitFill = 52000 * (1 - 0.0003);
  assert.ok(Math.abs(pTaker.trade.exit_price - expectedTakerExitFill) < 1e-6, 'Market Taker exit must apply 0.03% slippage');
  const expectedPaperTakerExitFee = remPos.remaining_qty * expectedTakerExitFill * 0.0005;
  assert.ok(
    Math.abs(pTaker.trade.fee - (remPos.entry_fee_remaining + expectedPaperTakerExitFee)) < 1e-6,
    'Market Taker exit must charge exact 0.05% Taker fee'
  );

  // 4. Non-destructive legacy Supabase row migration preserves balances/scan_count while upgrading fees
  const legacyRaw = structuredClone(pTaker.doc) as unknown as Record<string, unknown>;
  const legacyAcct = legacyRaw.account as Record<string, unknown>;
  delete legacyAcct.maker_fee_rate;
  legacyAcct.slippage_rate = 0.0005;
  legacyRaw.scan_count = 330;
  const migrated = normalizePaperDoc(legacyRaw, 'test-migrate');
  assert.ok(migrated);
  assert.equal(migrated.scan_count, 330);
  assert.equal(migrated.trades.length, 2, 'Migration must preserve all existing trades');
  assert.equal(migrated.account.maker_fee_rate, 0.0002);
  assert.equal(migrated.account.taker_fee_rate, 0.0005);
  assert.equal(migrated.account.slippage_rate, 0.0003);
});

test('5m Candle High/Low Wick Matching: TP (Maker 0.02% at TP), SL (Taker 0.05% at SL), Dual-Hit SL Priority & Pre-Entry Guard', () => {
  const cfg: EngineConfig = { ...DEFAULT_ENGINE_CONFIG };
  const baseTs = Date.UTC(2026, 11, 5, 10, 0, 0);
  const flat15m: Candle[] = [];
  for (let i = 0; i < 80; i++) {
    flat15m.push({
      timestamp: baseTs + i * 15 * 60 * 1000,
      open: 100,
      high: 100.4,
      low: 99.6,
      close: 100,
      volume: 500,
      fundingRate: 0.0001,
      openInterest: 1e9,
    });
  }
  const latest15mTs = flat15m[flat15m.length - 1].timestamp;
  const openTs = latest15mTs + 15 * 60 * 1000; // 15m after flat15m
  const bar5mTs = openTs + 5 * 60 * 1000; // Strictly post-entry 5m bar
  const bar5mNextTs = bar5mTs + 5 * 60 * 1000;
  const neutralRegime = evaluateRegimeBar(
    'BTCUSDT',
    '1H',
    makeMacroIndicator({ adx14: 16, ema20: 100, ema50: 100, ema60: 100, close: 100 }),
    createInitialRegimeState(),
    cfg
  );

  // --- 1. SHORT 5m Wick 1.5R TP: 5m low <= tp while markPrice bounced back above tp ---
  // Also tests catching a wick in the just-closed 5m bar across a 5-minute scan gap!
  let shortDoc = createDefaultPaperDoc(10000, cfg, 'wick-test', openTs);
  const shortOpen = openPaperPosition(shortDoc, {
    symbol: 'BTCUSDT',
    side: 'SHORT',
    rawPrice: 100,
    stopLoss: 102,
    takeProfit: null,
    originStrategy: 'BREAKOUT_MOMENTUM',
    entryRegime: 'TRENDING',
    timestampMs: openTs,
  });
  assert.ok(shortOpen.position);
  shortDoc = shortOpen.doc;
  shortDoc.account.last_scan_at = bar5mTs + 60_000; // Previous scan happened 1m into bar5mTs

  const shortPos = shortOpen.position;
  const shortTrigger10R = shortPos.entry_price - 1.0 * shortPos.initial_risk_r; // ~97.94
  const shortFloor03R = calcHalfCloseFloorPrice('SHORT', shortPos.entry_price, shortPos.initial_risk_r); // ~99.36
  const shortEntryFee50 = shortPos.entry_fee_remaining * 0.5;
  const shortEntrySlip50 = shortPos.entry_slippage_remaining * 0.5;

  // Bar 1 (just closed) spiked down below 1.0R TP (~97.94, staying above 1.2R ~97.53), then Bar 2 bounced back to 98.8 (above 1.0R TP, below +0.3R floor ~99.36)!
  const shortScan = runLocalPaperScanCycle(
    shortDoc,
    [
      {
        symbol: 'BTCUSDT',
        markPrice: 98.8, // Rebounded above shortTrigger10R (~97.94)!
        candles15m: flat15m,
        candles5m: [
          {
            timestamp: bar5mTs,
            open: 99.0,
            high: 99.5,
            low: shortTrigger10R - 0.15, // Wicked through 1.0R TP (~97.79, < 1.2R)!
            close: 98.7,
            volume: 800,
            fundingRate: 0.0001,
            openInterest: 1e9,
          },
          {
            timestamp: bar5mNextTs,
            open: 98.7,
            high: 98.9, // Bounced above 1.0R TP, stays below +0.3R floor (~99.36)
            low: 98.5,
            close: 98.8,
            volume: 600,
            fundingRate: 0.0001,
            openInterest: 1e9,
          },
        ],
        activeRegime: neutralRegime,
      },
    ],
    cfg,
    bar5mNextTs + 90_000
  );
  assert.equal(shortScan.partialClosed, 1, 'SHORT 5m wick low <= 1.0R TP must trigger 50% half-close even after bounce');
  assert.equal(shortScan.closed, 0, 'Remaining 50% runner must stay open while below +0.3R floor SL');
  const shortPartialTrade = shortScan.doc.trades[0];
  assert.ok(shortPartialTrade && shortPartialTrade.is_partial);
  assert.ok(
    Math.abs(shortPartialTrade.exit_price - shortTrigger10R) < 1e-9,
    `SHORT 1.0R wick TP must settle at exact trigger price ${shortTrigger10R}, not bounced 98.8 (got ${shortPartialTrade.exit_price})`
  );
  assert.ok(
    Math.abs(shortPartialTrade.slippage - shortEntrySlip50) < 1e-6,
    'SHORT 1.0R Maker half-close must have ZERO exit slippage'
  );
  const expectedShortMakerFee = shortEntryFee50 + shortPartialTrade.qty * shortTrigger10R * 0.0002;
  assert.ok(
    Math.abs(shortPartialTrade.fee - expectedShortMakerFee) < 1e-6,
    'SHORT 1.0R half-close must charge exact 0.02% Maker exit fee'
  );
  assert.ok(shortPartialTrade.close_reason.includes('5m插针触发'));
  const runnerPos = shortScan.doc.positions[0];
  assert.ok(
    runnerPos.partial_tp_done && Math.abs(runnerPos.current_stop_loss - shortFloor03R) < 1e-9,
    'Remaining 50% SHORT SL must be raised to exact +0.3R floor'
  );
  assert.equal(runnerPos.profit_protection_stage, 'HALF_CLOSED_1R');

  // Follow-up Bar 3 spikes above the +0.3R floor SL then drops back -> locks in remaining 50% at exact +0.3R SL (Taker 0.05%)!
  const floorSlPrice = runnerPos.current_stop_loss;
  const bar5mThirdTs = bar5mNextTs + 5 * 60 * 1000;
  const shortTrailClose = runLocalPaperScanCycle(
    shortScan.doc,
    [
      {
        symbol: 'BTCUSDT',
        markPrice: floorSlPrice - 0.5, // Dropped back below +0.3R SL by scan time
        candles15m: flat15m,
        candles5m: [
          {
            timestamp: bar5mThirdTs,
            open: floorSlPrice - 0.4,
            high: floorSlPrice + 0.3, // Wicked above +0.3R floor SL!
            low: floorSlPrice - 0.6,
            close: floorSlPrice - 0.5,
            volume: 700,
            fundingRate: 0.0001,
            openInterest: 1e9,
          },
        ],
        activeRegime: neutralRegime,
      },
    ],
    cfg,
    bar5mThirdTs + 90_000
  );
  assert.equal(shortTrailClose.closed, 1, '5m wick above +0.3R floor SL must close remaining 50% runner');
  const trailTrade = shortTrailClose.doc.trades[0];
  assert.ok(Math.abs(trailTrade.exit_price - floorSlPrice * (1 + 0.0003)) < 1e-6);
  assert.ok(trailTrade.close_reason.includes('+0.3R'));
  assert.ok(trailTrade.net_pnl > 0);

  // --- 2. LONG 5m Wick 1.0R TP: 5m high >= 1.0R tp while markPrice pulled back below tp ---
  let longDoc = createDefaultPaperDoc(10000, cfg, 'wick-long', openTs);
  const longOpen = openPaperPosition(longDoc, {
    symbol: 'ETHUSDT',
    side: 'LONG',
    rawPrice: 2000,
    stopLoss: 1960,
    takeProfit: null,
    originStrategy: 'BREAKOUT_MOMENTUM',
    entryRegime: 'TRENDING',
    timestampMs: openTs,
  });
  assert.ok(longOpen.position);
  longDoc = longOpen.doc;
  const longPos = longOpen.position;
  const longTrigger10R = longPos.entry_price + 1.0 * longPos.initial_risk_r;
  const longEntryFee50 = longPos.entry_fee_remaining * 0.5;
  const longEntrySlip50 = longPos.entry_slippage_remaining * 0.5;

  const longScan = runLocalPaperScanCycle(
    longDoc,
    [
      {
        symbol: 'ETHUSDT',
        markPrice: 2010, // Pulled back well below longTrigger10R (~2041.2)
        candles15m: flat15m,
        candles5m: [
          {
            timestamp: bar5mTs,
            open: 2008,
            high: longTrigger10R + 5, // Wicked above 1.0R TP!
            low: 2002, // Stayed safely above SL (1960)
            close: 2010,
            volume: 900,
            fundingRate: 0.0001,
            openInterest: 1e9,
          },
        ],
        activeRegime: neutralRegime,
      },
    ],
    cfg,
    bar5mTs + 120_000
  );
  assert.equal(longScan.partialClosed, 1, 'LONG 5m wick high >= 1.0R TP must trigger 50% half-close even after pullback');
  const longPartialTrade = longScan.doc.trades[0];
  assert.ok(Math.abs(longPartialTrade.exit_price - longTrigger10R) < 1e-9);
  assert.ok(Math.abs(longPartialTrade.slippage - longEntrySlip50) < 1e-6);
  const expectedLongMakerFee = longEntryFee50 + longPartialTrade.qty * longTrigger10R * 0.0002;
  assert.ok(Math.abs(longPartialTrade.fee - expectedLongMakerFee) < 1e-6);

  // --- 3. SHORT 5m Wick SL: 5m high >= sl while markPrice dropped back below sl ---
  let slDoc = createDefaultPaperDoc(10000, cfg, 'wick-sl', openTs);
  const slOpen = openPaperPosition(slDoc, {
    symbol: 'SOLUSDT',
    side: 'SHORT',
    rawPrice: 100,
    stopLoss: 102,
    takeProfit: null,
    originStrategy: 'BREAKOUT_MOMENTUM',
    entryRegime: 'TRENDING',
    timestampMs: openTs,
  });
  assert.ok(slOpen.position);
  slDoc = slOpen.doc;
  const slPos = slOpen.position;

  const slScan = runLocalPaperScanCycle(
    slDoc,
    [
      {
        symbol: 'SOLUSDT',
        markPrice: 100.3, // Dropped back safely below SL (102) by scan time!
        candles15m: flat15m,
        candles5m: [
          {
            timestamp: bar5mTs,
            open: 100.5,
            high: 102.45, // Wicked above SL (102)!
            low: 99.8,
            close: 100.3,
            volume: 950,
            fundingRate: 0.0001,
            openInterest: 1e9,
          },
        ],
        activeRegime: neutralRegime,
      },
    ],
    cfg,
    bar5mTs + 120_000
  );
  assert.equal(slScan.closed, 1, 'SHORT 5m wick high >= SL must trigger Stop-Loss even after pullback');
  assert.equal(slScan.doc.positions.length, 0);
  const slTrade = slScan.doc.trades[0];
  const expectedSlFill = 102 * (1 + 0.0003); // Settled at configured SL (102) + 0.03% Taker market slippage, NOT markPrice 100.3!
  assert.ok(
    Math.abs(slTrade.exit_price - expectedSlFill) < 1e-6,
    `SL must settle from configured SL 102 (fill=${expectedSlFill}), got ${slTrade.exit_price}`
  );
  const expectedSlTakerFee = slPos.entry_fee_remaining + slPos.remaining_qty * expectedSlFill * 0.0005;
  assert.ok(
    Math.abs(slTrade.fee - expectedSlTakerFee) < 1e-6,
    'SL must charge exact 0.05% Taker fee'
  );
  assert.ok(slTrade.close_reason.includes('5m插针触发'));

  // --- 4. Conservative Same-Candle Dual-Hit Priority: BOTH TP & SL touched on SAME 5m bar -> SL ALWAYS wins! ---
  let dualDoc = createDefaultPaperDoc(10000, cfg, 'wick-dual', openTs);
  const dualShortOpen = openPaperPosition(dualDoc, {
    symbol: 'BNBUSDT',
    side: 'SHORT',
    rawPrice: 100,
    stopLoss: 102,
    takeProfit: null,
    originStrategy: 'BREAKOUT_MOMENTUM',
    entryRegime: 'TRENDING',
    timestampMs: openTs,
  });
  assert.ok(dualShortOpen.position);
  dualDoc = dualShortOpen.doc;
  const dualShortPos = dualShortOpen.position;
  const dualShortTp = dualShortPos.entry_price - 1.5 * dualShortPos.initial_risk_r;

  const dualLongOpen = openPaperPosition(dualDoc, {
    symbol: 'XRPUSDT',
    side: 'LONG',
    rawPrice: 100,
    stopLoss: 98,
    takeProfit: null,
    originStrategy: 'BREAKOUT_MOMENTUM',
    entryRegime: 'TRENDING',
    timestampMs: openTs,
  });
  assert.ok(dualLongOpen.position);
  dualDoc = dualLongOpen.doc;
  const dualLongPos = dualLongOpen.position;
  const dualLongTp = dualLongPos.entry_price + 1.5 * dualLongPos.initial_risk_r;

  const dualScan = runLocalPaperScanCycle(
    dualDoc,
    [
      {
        symbol: 'BNBUSDT',
        markPrice: 96.5, // Even though close is below TP, same 5m bar hit BOTH high >= 102 AND low <= dualShortTp!
        candles15m: flat15m,
        candles5m: [
          {
            timestamp: bar5mTs,
            open: 100,
            high: 102.5, // Hits SL (102)
            low: dualShortTp - 0.5, // Also hits 1.5R TP
            close: 96.5,
            volume: 2000,
            fundingRate: 0.0001,
            openInterest: 1e9,
          },
        ],
        activeRegime: neutralRegime,
      },
      {
        symbol: 'XRPUSDT',
        markPrice: 103.5, // Even though close is above TP, same 5m bar hit BOTH low <= 98 AND high >= dualLongTp!
        candles15m: flat15m,
        candles5m: [
          {
            timestamp: bar5mTs,
            open: 100,
            high: dualLongTp + 0.5, // Hits 1.5R TP
            low: 97.5, // Also hits SL (98)
            close: 103.5,
            volume: 2000,
            fundingRate: 0.0001,
            openInterest: 1e9,
          },
        ],
        activeRegime: neutralRegime,
      },
    ],
    cfg,
    bar5mTs + 120_000
  );
  assert.equal(dualScan.partialClosed, 0, 'Same-bar dual hit must NEVER execute TP');
  assert.equal(dualScan.closed, 2, 'Both LONG and SHORT same-bar dual hits must conservatively close via Stop-Loss');
  assert.equal(dualScan.doc.positions.length, 0);
  const bnbDualTrade = dualScan.doc.trades.find((t) => t.symbol === 'BNBUSDT')!;
  const xrpDualTrade = dualScan.doc.trades.find((t) => t.symbol === 'XRPUSDT')!;
  assert.ok(bnbDualTrade.close_reason.includes('保守优先止损'));
  assert.ok(xrpDualTrade.close_reason.includes('保守优先止损'));
  assert.ok(Math.abs(bnbDualTrade.exit_price - 102 * (1 + 0.0003)) < 1e-6);
  assert.ok(Math.abs(xrpDualTrade.exit_price - 98 * (1 - 0.0003)) < 1e-6);

  // --- 5. Fixed Take-Profit 5m Wick -> settles at exact take_profit with Maker 0.02% & 0 exit slip ---
  let fixedDoc = createDefaultPaperDoc(10000, cfg, 'wick-fixed-tp', openTs);
  const fixedOpen = openPaperPosition(fixedDoc, {
    symbol: 'DOGEUSDT',
    side: 'SHORT',
    rawPrice: 100,
    stopLoss: 104,
    takeProfit: 95,
    originStrategy: 'EXTREME_FUNDING_REVERSAL',
    entryRegime: 'EXTREME_SENTIMENT',
    sizeMultiplier: 0.5,
    timestampMs: openTs,
  });
  assert.ok(fixedOpen.position);
  fixedDoc = fixedOpen.doc;
  const fixedPos = fixedOpen.position;

  const fixedScan = runLocalPaperScanCycle(
    fixedDoc,
    [
      {
        symbol: 'DOGEUSDT',
        markPrice: 98.5, // Bounced back above fixed TP 95
        candles15m: flat15m,
        candles5m: [
          {
            timestamp: bar5mTs,
            open: 98.0,
            high: 99.0,
            low: 94.6, // Touched fixed TP 95
            close: 98.5,
            volume: 700,
            fundingRate: 0.0001,
            openInterest: 1e9,
          },
        ],
        activeRegime: neutralRegime,
      },
    ],
    cfg,
    bar5mTs + 120_000
  );
  assert.equal(fixedScan.closed, 1);
  const fixedTrade = fixedScan.doc.trades[0];
  assert.ok(Math.abs(fixedTrade.exit_price - 95) < 1e-9, 'Fixed TP must settle at exact 95 with 0 exit slippage');
  const expectedFixedMakerFee = fixedPos.entry_fee_remaining + fixedPos.remaining_qty * 95 * 0.0002;
  assert.ok(Math.abs(fixedTrade.fee - expectedFixedMakerFee) < 1e-6, 'Fixed TP must charge exact 0.02% Maker fee');

  // --- 6. Pre-Entry 5m Candle Guard: bar opened BEFORE pos.opened_at must NOT falsely trigger SL ---
  let preDoc = createDefaultPaperDoc(10000, cfg, 'wick-pre-entry', openTs);
  const preOpen = openPaperPosition(preDoc, {
    symbol: 'AVAXUSDT',
    side: 'LONG',
    rawPrice: 100,
    stopLoss: 98,
    takeProfit: null,
    originStrategy: 'BREAKOUT_MOMENTUM',
    entryRegime: 'TRENDING',
    timestampMs: openTs + 90_000, // Opened 90s AFTER openTs (inside the openTs 5m bar!)
  });
  assert.ok(preOpen.position);
  preDoc = preOpen.doc;

  const preScan = runLocalPaperScanCycle(
    preDoc,
    [
      {
        symbol: 'AVAXUSDT',
        markPrice: 100.8,
        candles15m: flat15m,
        candles5m: [
          {
            timestamp: openTs, // Started BEFORE pos.opened_at (openTs + 90s)!
            open: 96.5,
            high: 101.0,
            low: 96.0, // Pre-entry breakout origin below SL 98!
            close: 100.8,
            volume: 1500,
            fundingRate: 0.0001,
            openInterest: 1e9,
          },
        ],
        activeRegime: neutralRegime,
      },
    ],
    cfg,
    openTs + 180_000
  );
  assert.equal(preScan.closed, 0, 'Pre-entry 5m bar low must NOT falsely stop out a newly opened position');
  assert.equal(preScan.doc.positions.length, 1);
});

test('Tightened Tiered Profit-Locking: 0.6R BE (+0.15%), 1.0R 50% Half-Close (+0.3R Floor), 1.2R (0.35R) & >2.0R (0.25R) Trailing, 6h TIME_PROFIT_EXIT & 12h TIME_STOP', () => {
  const cfg: EngineConfig = { ...DEFAULT_ENGINE_CONFIG };
  const baseTs = Date.UTC(2026, 11, 8, 0, 0, 0);
  const base15m: Candle[] = [];
  for (let i = 0; i < 80; i++) {
    base15m.push({
      timestamp: baseTs + i * 15 * 60 * 1000,
      open: 100,
      high: 100.8,
      low: 99.2,
      close: 100,
      volume: 500,
      fundingRate: 0.0001,
      openInterest: 1e9,
    });
  }

  const openTs = base15m[base15m.length - 1].timestamp + 15 * 60 * 1000;
  const bar1Ts = openTs + 5 * 60 * 1000;
  const bar2Ts = bar1Ts + 5 * 60 * 1000;
  const bar3Ts = bar2Ts + 5 * 60 * 1000;
  const bar4Ts = bar3Ts + 5 * 60 * 1000;
  const neutralRegime = evaluateRegimeBar(
    'BTCUSDT',
    '1H',
    makeMacroIndicator({ adx14: 15, ema20: 100, ema50: 100, ema60: 100, close: 100 }),
    createInitialRegimeState(),
    cfg
  );

  // --- Tier 1 (LONG & SHORT): 0.6R Early Auto-Breakeven (+0.15% Fee Buffer) via 5m Wick ---
  let beDoc = createDefaultPaperDoc(10000, cfg, 'tier-06r-be', openTs);
  const openLong = openPaperPosition(beDoc, {
    symbol: 'BTCUSDT',
    side: 'LONG',
    rawPrice: 100,
    stopLoss: 98,
    takeProfit: null,
    originStrategy: 'BREAKOUT_MOMENTUM',
    entryRegime: 'TRENDING',
    timestampMs: openTs,
  });
  assert.ok(openLong.position);
  beDoc = openLong.doc;
  const lp = openLong.position;
  const expectedBeLong = calcBreakevenProtectedPrice('LONG', lp.entry_price); // entry * 1.0015

  // 5m high touches +0.65R (above 0.6R, below 1.0R) while markPrice pulls back to +0.3R -> MUST arm 0.6R breakeven!
  const scanBeArm = runLocalPaperScanCycle(
    beDoc,
    [
      {
        symbol: 'BTCUSDT',
        markPrice: lp.entry_price + 0.3 * lp.initial_risk_r,
        candles15m: base15m,
        candles5m: [
          {
            timestamp: bar1Ts,
            open: lp.entry_price,
            high: lp.entry_price + 0.65 * lp.initial_risk_r,
            low: lp.entry_price - 0.1,
            close: lp.entry_price + 0.3 * lp.initial_risk_r,
            volume: 800,
            fundingRate: 0.0001,
            openInterest: 1e9,
          },
        ],
        activeRegime: neutralRegime,
      },
    ],
    cfg,
    bar1Ts + 60_000
  );
  assert.equal(scanBeArm.breakevenMoved, 1, '0.6R 5m high must arm early auto-breakeven');
  assert.equal(scanBeArm.partialClosed, 0);
  const armedPos = scanBeArm.doc.positions[0];
  assert.equal(armedPos.breakeven_armed, true);
  assert.equal(armedPos.profit_protection_stage, 'BREAKEVEN_0_6R');
  assert.ok(Math.abs(armedPos.current_stop_loss - expectedBeLong) < 1e-9);

  // Supabase round-trip preserves 0.6R stage, peak price & dynamic SL
  const rtBe = normalizePaperDoc(JSON.parse(JSON.stringify(scanBeArm.doc)), 'rt-06r');
  assert.ok(rtBe);
  assert.equal(rtBe.positions[0].profit_protection_stage, 'BREAKEVEN_0_6R');
  assert.ok(Math.abs(rtBe.positions[0].current_stop_loss - expectedBeLong) < 1e-9);

  // Next bar reverses below entry -> closes at entry * 1.0015 with NET PROFIT > 0!
  const scanBeExit = runLocalPaperScanCycle(
    rtBe,
    [
      {
        symbol: 'BTCUSDT',
        markPrice: 99.0,
        candles15m: base15m,
        candles5m: [
          {
            timestamp: bar2Ts,
            open: 100.5,
            high: 100.6,
            low: 98.9,
            close: 99.0,
            volume: 900,
            fundingRate: 0.0001,
            openInterest: 1e9,
          },
        ],
        activeRegime: neutralRegime,
      },
    ],
    cfg,
    bar2Ts + 60_000
  );
  assert.equal(scanBeExit.closed, 1);
  assert.ok(scanBeExit.doc.trades[0].close_reason.includes('0.6R保本保护止损'));
  assert.ok(scanBeExit.doc.trades[0].net_pnl > 0, '0.6R breakeven +0.15% buffer must protect positive net PnL');

  // --- Tier 2 + Tier 3a + Tier 3b: Full Progression 1.0R Half-Close (+0.3R Floor) -> 1.2R Trail (0.35R) -> >2.0R Tight Trail (0.25R) ---
  let progDoc = createDefaultPaperDoc(10000, cfg, 'tier-progression', openTs);
  const openProg = openPaperPosition(progDoc, {
    symbol: 'SOLUSDT',
    side: 'LONG',
    rawPrice: 100,
    stopLoss: 98,
    takeProfit: null,
    originStrategy: 'BREAKOUT_MOMENTUM',
    entryRegime: 'TRENDING',
    timestampMs: openTs,
  });
  assert.ok(openProg.position);
  progDoc = openProg.doc;
  const pp = openProg.position;
  const R = pp.initial_risk_r; // ~2.03
  const expectedFloor03R = calcHalfCloseFloorPrice('LONG', pp.entry_price, R);

  // Bar 1 reaches +1.05R (hits 1.0R half-close, stays below 1.2R trailing activation)
  const scan10R = runLocalPaperScanCycle(
    progDoc,
    [
      {
        symbol: 'SOLUSDT',
        markPrice: pp.entry_price + 1.02 * R,
        candles15m: base15m,
        candles5m: [
          {
            timestamp: bar1Ts,
            open: pp.entry_price,
            high: pp.entry_price + 1.05 * R,
            low: pp.entry_price,
            close: pp.entry_price + 1.02 * R,
            volume: 1000,
            fundingRate: 0.0001,
            openInterest: 1e9,
          },
        ],
        activeRegime: neutralRegime,
      },
    ],
    cfg,
    bar1Ts + 60_000
  );
  assert.equal(scan10R.partialClosed, 1, '1.0R must force 50% half-close');
  assert.equal(scan10R.doc.trades.length, 1, 'Half-close must record realized trade immediately');
  assert.ok(scan10R.doc.trades[0].net_pnl > 0);
  const halfPos = scan10R.doc.positions[0];
  assert.ok(Math.abs(halfPos.remaining_ratio_pct - 50) < 0.01, 'Exactly 50% must remain after 1.0R half-close');
  assert.equal(halfPos.partial_tp_done, true);
  assert.equal(halfPos.profit_protection_stage, 'HALF_CLOSED_1R');
  assert.ok(
    Math.abs(halfPos.current_stop_loss - expectedFloor03R) < 1e-9,
    `Remaining 50% SL must jump to +0.3R floor (${expectedFloor03R}), got ${halfPos.current_stop_loss}`
  );

  // Supabase round-trip preserves HALF_CLOSED_1R (must NOT prematurely flip to trailing!)
  const rtHalf = normalizePaperDoc(JSON.parse(JSON.stringify(scan10R.doc)), 'rt-half');
  assert.ok(rtHalf);
  assert.equal(rtHalf.positions[0].partial_tp_done, true);
  assert.equal(rtHalf.positions[0].profit_protection_stage, 'HALF_CLOSED_1R');
  assert.ok(Math.abs(rtHalf.positions[0].current_stop_loss - expectedFloor03R) < 1e-9);

  // Bar 2 pushes peak to +1.60R (1.2R <= 1.60R <= 2.0R) -> activates TRAILING_1_2R with 0.35R pullback!
  const peak16R = pp.entry_price + 1.6 * R;
  const expectedTrail035R = peak16R - 0.35 * R; // +1.25R locked!
  const scan12R = runLocalPaperScanCycle(
    rtHalf,
    [
      {
        symbol: 'SOLUSDT',
        markPrice: pp.entry_price + 1.5 * R,
        candles15m: base15m,
        candles5m: [
          {
            timestamp: bar2Ts,
            open: pp.entry_price + 1.05 * R,
            high: peak16R,
            low: pp.entry_price + 1.0 * R,
            close: pp.entry_price + 1.5 * R,
            volume: 1200,
            fundingRate: 0.0001,
            openInterest: 1e9,
          },
        ],
        activeRegime: neutralRegime,
      },
    ],
    cfg,
    bar2Ts + 60_000
  );
  const trailPos12 = scan12R.doc.positions[0];
  assert.equal(trailPos12.trailing_active, true);
  assert.equal(trailPos12.trailing_r_mult, 0.35);
  assert.equal(trailPos12.profit_protection_stage, 'TRAILING_1_2R');
  assert.ok(
    Math.abs(trailPos12.current_stop_loss - expectedTrail035R) < 1e-6,
    `Expected 0.35R trailing SL ${expectedTrail035R}, got ${trailPos12.current_stop_loss}`
  );

  // Bar 3 pushes peak to +2.40R (> 2.0R) -> tightens pullback to 0.25R (TRAILING_2R)!
  const peak24R = pp.entry_price + 2.4 * R;
  const expectedTrail025R = peak24R - 0.25 * R; // +2.15R locked!
  const scan20R = runLocalPaperScanCycle(
    scan12R.doc,
    [
      {
        symbol: 'SOLUSDT',
        markPrice: pp.entry_price + 2.3 * R,
        candles15m: base15m,
        candles5m: [
          {
            timestamp: bar3Ts,
            open: pp.entry_price + 1.5 * R,
            high: peak24R,
            low: pp.entry_price + 1.45 * R, // Safely above expectedTrail035R (+1.25R)
            close: pp.entry_price + 2.3 * R,
            volume: 1500,
            fundingRate: 0.0001,
            openInterest: 1e9,
          },
        ],
        activeRegime: neutralRegime,
      },
    ],
    cfg,
    bar3Ts + 60_000
  );
  const trailPos20 = scan20R.doc.positions[0];
  assert.equal(trailPos20.trailing_r_mult, 0.25, '> 2.0R must tighten trailing pullback to 0.25R');
  assert.equal(trailPos20.profit_protection_stage, 'TRAILING_2R');
  assert.ok(
    Math.abs(trailPos20.current_stop_loss - expectedTrail025R) < 1e-6,
    `Expected 0.25R tight trailing SL ${expectedTrail025R}, got ${trailPos20.current_stop_loss}`
  );

  // Bar 4 pulls back by 0.25R -> triggers full close of remaining 50% locking +2.15R profit!
  const scanTrailExit = runLocalPaperScanCycle(
    scan20R.doc,
    [
      {
        symbol: 'SOLUSDT',
        markPrice: expectedTrail025R - 0.2,
        candles15m: base15m,
        candles5m: [
          {
            timestamp: bar4Ts,
            open: pp.entry_price + 2.25 * R,
            high: pp.entry_price + 2.28 * R,
            low: expectedTrail025R - 0.3,
            close: expectedTrail025R - 0.2,
            volume: 1100,
            fundingRate: 0.0001,
            openInterest: 1e9,
          },
        ],
        activeRegime: neutralRegime,
      },
    ],
    cfg,
    bar4Ts + 60_000
  );
  assert.equal(scanTrailExit.closed, 1);
  assert.equal(scanTrailExit.doc.positions.length, 0);
  assert.ok(scanTrailExit.doc.trades[0].close_reason.includes('追踪锁利平仓'));
  assert.ok(scanTrailExit.doc.trades[0].close_reason.includes('0.25R'));
  assert.ok(scanTrailExit.doc.trades[0].net_pnl > 0);

  // --- Tier 4: Dual Time-Exit (6h Positive PnL -> TIME_PROFIT_EXIT; 6h Negative stays open -> 12h TIME_STOP) ---
  let timePosDoc = createDefaultPaperDoc(10000, cfg, 'tier-time-profit', openTs);
  const openPosTime = openPaperPosition(timePosDoc, {
    symbol: 'AVAXUSDT',
    side: 'LONG',
    rawPrice: 100,
    stopLoss: 97,
    takeProfit: null,
    originStrategy: 'BREAKOUT_MOMENTUM',
    entryRegime: 'TRENDING',
    timestampMs: openTs,
  });
  assert.ok(openPosTime.position);
  timePosDoc = openPosTime.doc;

  // At 6h 05m with POSITIVE unrealized PnL (100.8 > entry ~100.03) -> MUST trigger TIME_PROFIT_EXIT!
  const ts6h05m = openTs + PAPER_TIME_PROFIT_EXIT_MS + 5 * 60 * 1000;
  const scanProfit6h = runLocalPaperScanCycle(
    timePosDoc,
    [
      {
        symbol: 'AVAXUSDT',
        markPrice: 100.8,
        candles15m: base15m,
        candles5m: [
          {
            timestamp: ts6h05m - 60_000,
            open: 100.6,
            high: 100.9,
            low: 100.5,
            close: 100.8,
            volume: 400,
            fundingRate: 0.0001,
            openInterest: 1e9,
          },
        ],
        activeRegime: neutralRegime,
      },
    ],
    cfg,
    ts6h05m
  );
  assert.equal(scanProfit6h.timeProfitExited, 1, 'Held > 6h with positive unrealized PnL must trigger TIME_PROFIT_EXIT');
  assert.equal(scanProfit6h.timeStopped, 0);
  assert.equal(scanProfit6h.doc.positions.length, 0);
  assert.ok(scanProfit6h.doc.trades[0].close_reason.includes('TIME_PROFIT_EXIT'));
  assert.equal(scanProfit6h.doc.alerts[0].event_type, 'TIME_PROFIT_EXIT');

  // Now open a losing/underwater position: at 6h 05m (NEGATIVE PnL) it MUST stay open; at 12h 05m it MUST trigger TIME_STOP!
  let timeNegDoc = createDefaultPaperDoc(10000, cfg, 'tier-time-stop', openTs);
  const openNegTime = openPaperPosition(timeNegDoc, {
    symbol: 'BNBUSDT',
    side: 'LONG',
    rawPrice: 100,
    stopLoss: 97,
    takeProfit: null,
    originStrategy: 'BREAKOUT_MOMENTUM',
    entryRegime: 'TRENDING',
    timestampMs: openTs,
  });
  assert.ok(openNegTime.position);
  timeNegDoc = openNegTime.doc;

  const scanNeg6h = runLocalPaperScanCycle(
    timeNegDoc,
    [
      {
        symbol: 'BNBUSDT',
        markPrice: 99.2, // Underwater (negative unrealized PnL), still above SL 97
        candles15m: base15m,
        candles5m: [
          {
            timestamp: ts6h05m - 60_000,
            open: 99.3,
            high: 99.5,
            low: 99.1,
            close: 99.2,
            volume: 400,
            fundingRate: 0.0001,
            openInterest: 1e9,
          },
        ],
        activeRegime: neutralRegime,
      },
    ],
    cfg,
    ts6h05m
  );
  assert.equal(scanNeg6h.timeProfitExited, 0, 'Negative unrealized PnL at 6h must NOT trigger TIME_PROFIT_EXIT');
  assert.equal(scanNeg6h.timeStopped, 0);
  assert.equal(scanNeg6h.doc.positions.length, 1);

  const ts12h05m = openTs + PAPER_TIME_STOP_MS + 5 * 60 * 1000;
  const scanNeg12h = runLocalPaperScanCycle(
    scanNeg6h.doc,
    [
      {
        symbol: 'BNBUSDT',
        markPrice: 99.1,
        candles15m: base15m,
        candles5m: [
          {
            timestamp: ts12h05m - 60_000,
            open: 99.2,
            high: 99.4,
            low: 99.0,
            close: 99.1,
            volume: 420,
            fundingRate: 0.0001,
            openInterest: 1e9,
          },
        ],
        activeRegime: neutralRegime,
      },
    ],
    cfg,
    ts12h05m
  );
  assert.equal(scanNeg12h.timeStopped, 1, 'Underwater position held > 12h must trigger TIME_STOP');
  assert.equal(scanNeg12h.doc.positions.length, 0);
  assert.ok(scanNeg12h.doc.trades[0].close_reason.includes('TIME_STOP'));
  assert.equal(scanNeg12h.doc.alerts[0].event_type, 'TIME_STOP');
});

test('Daily PnL Aggregator: Beijing Time (UTC+8) natural day grouping, net PnL after fees/slippage, 14d/30d windows & full cloud trade passthrough', () => {
  // 1. Exact UTC+8 midnight boundary check (15:59:59Z = 23:59:59 UTC+8; 16:00:00Z = next day 00:00:00 UTC+8)
  const bjDec14Late = Date.UTC(2026, 11, 14, 15, 59, 59); // 2026-12-14 23:59:59 UTC+8
  const bjDec15Zero = Date.UTC(2026, 11, 14, 16, 0, 0); // 2026-12-15 00:00:00 UTC+8
  const bjDec15Noon = Date.UTC(2026, 11, 15, 4, 0, 0); // 2026-12-15 12:00:00 UTC+8
  const bjNov25 = Date.UTC(2026, 10, 25, 6, 0, 0); // 2026-11-25 14:00:00 UTC+8 (20 days prior -> only in 30d window!)

  assert.equal(toBeijingDateKey(bjDec14Late), '2026-12-14');
  assert.equal(toBeijingDateKey(bjDec15Zero), '2026-12-15');
  assert.equal(toBeijingDateKey(bjDec15Noon), '2026-12-15');

  const mkTrade = (id: string, closed_at: number, net_pnl: number, fee: number, slippage = 0.05): PaperTrade => ({
    id,
    position_id: `POS-${id}`,
    symbol: 'BTCUSDT',
    side: 'LONG',
    leverage: 5,
    strategy: 'BREAKOUT_MOMENTUM',
    entry_regime: 'TRENDING',
    exit_regime: 'TRENDING',
    opened_at: closed_at - 3600_000,
    closed_at,
    entry_price: 100,
    exit_price: 101,
    qty: 1,
    notional: 101,
    margin_released: 20,
    fee,
    slippage,
    gross_pnl: net_pnl + fee + slippage, // Intentionally distinct from net_pnl to confirm net_pnl is used!
    net_pnl,
    roe_pct: (net_pnl / 20) * 100,
    r_multiple: 1,
    close_reason: '追踪止盈触发',
    is_partial: false,
  });

  const sampleTrades: PaperTrade[] = [
    mkTrade('T1', bjDec15Zero, 3.2, 0.12), // 2026-12-15 (win)
    mkTrade('T2', bjDec15Noon, -1.1, 0.18), // 2026-12-15 (loss)
    mkTrade('T3', bjDec15Noon + 60_000, 0.9, 0.1), // 2026-12-15 (win) -> Dec15 net=+3.0, 3 trades, 2/3=66.67%, fee=0.40
    mkTrade('T4', bjDec14Late, -2.5, 0.25), // 2026-12-14 (loss) -> Dec14 net=-2.5, 1 trade, 0%, fee=0.25
    mkTrade('T5', bjNov25, 4.5, 0.3), // 2026-11-25 (win) -> outside 14d, inside 30d!
  ];

  // 2. 14-day window anchored at 2026-12-15 12:00 UTC+8
  const sum14 = buildDailyPnlSummary(sampleTrades, 14, bjDec15Noon);
  assert.equal(sum14.todayKey, '2026-12-15');
  assert.equal(sum14.series.length, 14);
  assert.equal(sum14.series[0].dateKey, '2026-12-02');
  assert.equal(sum14.series[13].dateKey, '2026-12-15');

  // Verify Today (2026-12-15) exact net PnL, count, win rate, and cumulative fees
  assert.ok(Math.abs(sum14.today.netPnl - 3.0) < 1e-9, `Expected today netPnl 3.0, got ${sum14.today.netPnl}`);
  assert.equal(sum14.today.tradeCount, 3);
  assert.equal(sum14.today.winCount, 2);
  assert.equal(sum14.today.lossCount, 1);
  assert.ok(Math.abs(sum14.today.winRatePct - (2 / 3) * 100) < 1e-6);
  assert.ok(Math.abs(sum14.today.totalFees - 0.4) < 1e-9);

  // Verify 2026-12-14 bucket captured the 23:59:59 UTC+8 trade (not leaked to Dec 15!)
  const dec14 = sum14.series.find((b) => b.dateKey === '2026-12-14')!;
  assert.ok(Math.abs(dec14.netPnl - -2.5) < 1e-9);
  assert.equal(dec14.tradeCount, 1);
  assert.equal(dec14.winRatePct, 0);
  assert.ok(Math.abs(dec14.totalFees - 0.25) < 1e-9);

  // Verify 14-day window excludes Nov 25 trade, and tableRows only lists active days newest-first
  assert.ok(Math.abs(sum14.windowNetPnl - 0.5) < 1e-9);
  assert.equal(sum14.windowTradeCount, 4);
  assert.equal(sum14.tableRows.length, 2);
  assert.equal(sum14.tableRows[0].dateKey, '2026-12-15');
  assert.equal(sum14.tableRows[1].dateKey, '2026-12-14');

  // 3. 30-day window includes Nov 25 trade!
  const sum30 = buildDailyPnlSummary(sampleTrades, 30, bjDec15Noon);
  assert.equal(sum30.series.length, 30);
  assert.ok(Math.abs(sum30.windowNetPnl - 5.0) < 1e-9);
  assert.equal(sum30.windowTradeCount, 5);
  assert.equal(sum30.tableRows.length, 3);
  assert.equal(sum30.tableRows[2].dateKey, '2026-11-25');

  // 4. Empty trades still includes Today row cleanly
  const emptySum = buildDailyPnlSummary([], 14, bjDec15Noon);
  assert.equal(emptySum.tableRows.length, 1);
  assert.equal(emptySum.tableRows[0].dateKey, '2026-12-15');
  assert.equal(emptySum.tableRows[0].isToday, true);
  assert.equal(emptySum.tableRows[0].tradeCount, 0);

  // 5. buildPaperStateResponse passes through > 100 cloud trades without truncating Daily PnL history
  const bigDoc = createDefaultPaperDoc(10000, DEFAULT_ENGINE_CONFIG, 'daily-pnl-full');
  for (let i = 0; i < 150; i++) {
    bigDoc.trades.push(mkTrade(`B${i}`, bjDec15Noon - i * 3600_000, 0.5, 0.05));
  }
  const resp = buildPaperStateResponse(bigDoc);
  assert.equal(resp.trades.length, 150, 'buildPaperStateResponse must preserve all synced cloud trades for 30-day Daily PnL');
});

test('Correlation Risk Controls: Same-Side Cap (3/3), Signal Ranking Priority & Beijing Time (UTC+8) -4% Daily Circuit Breaker', () => {
  const cfg: EngineConfig = { ...DEFAULT_ENGINE_CONFIG };
  // Anchor on 2026-12-20 14:00:00 UTC+8 (= 2026-12-20 06:00:00 UTC)
  const scanTs = Date.UTC(2026, 11, 20, 6, 0, 0);
  const baseTs = scanTs - 80 * 15 * 60 * 1000;

  const makeBreakoutFeed = (symbol: string, side: 'LONG' | 'SHORT', volMult: number) => {
    const candles15m: Candle[] = [];
    for (let i = 0; i < 80; i++) {
      const p = 100 + (i % 2 === 0 ? 0.1 : -0.1);
      candles15m.push({
        timestamp: baseTs + i * 15 * 60 * 1000,
        open: p,
        high: p + 0.3,
        low: p - 0.3,
        close: p,
        volume: 500,
        fundingRate: 0.0001,
        openInterest: 1e9,
      });
    }
    const lastCandle: Candle =
      side === 'LONG'
        ? {
            timestamp: scanTs,
            open: 100.2,
            high: 103.5,
            low: 100.1,
            close: 103.0,
            volume: 500 * volMult,
            fundingRate: 0.0001,
            openInterest: 1e9,
          }
        : {
            timestamp: scanTs,
            open: 99.8,
            high: 99.9,
            low: 96.5,
            close: 97.0,
            volume: 500 * volMult,
            fundingRate: 0.0001,
            openInterest: 1e9,
          };
    candles15m.push(lastCandle);

    const macro =
      side === 'LONG'
        ? makeMacroIndicator({ adx14: 28, ema20: 104, ema50: 101, ema60: 100, emaSpreadPct: 0.03, close: 103 })
        : makeMacroIndicator({ adx14: 28, ema20: 96, ema50: 99, ema60: 100, emaSpreadPct: -0.03, close: 97 });
    const regSnap = evaluateRegimeBar(symbol, '1H', macro, createInitialRegimeState(), cfg);
    return {
      symbol,
      markPrice: lastCandle.close,
      candles15m,
      activeRegime: regSnap,
    };
  };

  // --- 1. Signal Priority Ranking + Same-Side Cap (3 LONG / 3 SHORT) ---
  // Pre-hold 1 LONG (BTCUSDT), leaving strictly 2 LONG slots (1/3 -> 3/3) and 3 SHORT slots (0/3).
  let rankDoc = createDefaultPaperDoc(10000, cfg, 'rank-test', scanTs - 3600_000);
  rankDoc.account.risk_per_trade_pct = 0.8;
  const preBtc = openPaperPosition(rankDoc, {
    symbol: 'BTCUSDT',
    side: 'LONG',
    rawPrice: 100,
    stopLoss: 98,
    takeProfit: null,
    originStrategy: 'BREAKOUT_MOMENTUM',
    entryRegime: 'TRENDING',
    timestampMs: scanTs - 3600_000,
  });
  assert.ok(preBtc.position);
  rankDoc = preBtc.doc;

  // Trigger 5 LONG signals simultaneously with unsorted volume ratios + 1 SHORT signal (DOGEUSDT)
  const multiFeeds = [
    makeBreakoutFeed('ETHUSDT', 'LONG', 2.1),
    makeBreakoutFeed('SOLUSDT', 'LONG', 4.8), // #1 strongest LONG
    makeBreakoutFeed('BNBUSDT', 'LONG', 2.6),
    makeBreakoutFeed('AVAXUSDT', 'LONG', 3.9), // #2 strongest LONG
    makeBreakoutFeed('LINKUSDT', 'LONG', 1.95),
    makeBreakoutFeed('DOGEUSDT', 'SHORT', 2.4), // Opposite direction -> must open freely!
  ];

  const rankScan = runLocalPaperScanCycle(rankDoc, multiFeeds, cfg, scanTs);
  assert.equal(rankScan.opened, 3, 'Should open ONLY top 2 LONGs + 1 SHORT (3 total)');
  assert.equal(rankScan.sameSideBlocked, 3, 'Should skip the 3 weaker LONG follower signals');
  const openLongSyms = rankScan.doc.positions.filter((p) => p.side === 'LONG').map((p) => p.symbol).sort();
  const openShortSyms = rankScan.doc.positions.filter((p) => p.side === 'SHORT').map((p) => p.symbol);
  assert.deepEqual(
    openLongSyms,
    ['AVAXUSDT', 'BTCUSDT', 'SOLUSDT'],
    `Must pick ONLY strongest SOLUSDT(4.8x) & AVAXUSDT(3.9x) alongside existing BTCUSDT, got ${openLongSyms.join(',')}`
  );
  assert.deepEqual(openShortSyms, ['DOGEUSDT'], 'Opposite SHORT direction must not be blocked by LONG 3/3 cap');
  assert.equal(rankScan.doc.account.long_positions_count, 3);
  assert.equal(rankScan.doc.account.short_positions_count, 1);
  assert.ok(rankScan.doc.alerts.some((a) => a.event_type === 'RISK_SAME_SIDE_RANK_SKIP'));

  // --- 2. Beijing Time (UTC+8) -4% Daily Realized Loss Circuit Breaker + Next-Day 00:00 UTC+8 Auto-Unlock ---
  let cbDoc = createDefaultPaperDoc(10000, cfg, 'cb-test', scanTs);
  assert.equal(cbDoc.account.daily_date_utc, '2026-12-20');
  assert.equal(cbDoc.account.max_daily_loss_pct, 4.0);

  // Seed one open LONG position (ETHUSDT) to confirm circuit breaker NEVER blocks managing open positions!
  const keepOpen = openPaperPosition(cbDoc, {
    symbol: 'ETHUSDT',
    side: 'LONG',
    rawPrice: 100,
    stopLoss: 98,
    takeProfit: null,
    originStrategy: 'BREAKOUT_MOMENTUM',
    entryRegime: 'TRENDING',
    timestampMs: scanTs,
  });
  assert.ok(keepOpen.position);
  cbDoc = keepOpen.doc;

  // Inject realized net losses on 2026-12-20 UTC+8 totaling -$420 (-4.2% of $10,000 00:00 equity)
  const bjDec20Noon = Date.UTC(2026, 11, 20, 4, 0, 0); // 2026-12-20 12:00 UTC+8
  cbDoc.trades.unshift({
    id: 'TRD-LOSS-CB',
    position_id: 'POS-OLD',
    symbol: 'XRPUSDT',
    side: 'LONG',
    leverage: 5,
    strategy: 'BREAKOUT_MOMENTUM',
    entry_regime: 'TRENDING',
    exit_regime: 'TRENDING',
    opened_at: bjDec20Noon - 1800_000,
    closed_at: bjDec20Noon,
    entry_price: 100,
    exit_price: 96,
    qty: 100,
    notional: 9600,
    margin_released: 2000,
    fee: 10,
    slippage: 10,
    gross_pnl: -400,
    net_pnl: -420, // -4.2% realized net loss!
    roe_pct: -21,
    r_multiple: -2.1,
    close_reason: '触发初始止损',
    is_partial: false,
  });

  // Scan at 2026-12-20 23:55 UTC+8 (= 2026-12-20 15:55 UTC):
  // - Must trip daily_loss_locked === true
  // - Must BLOCK new SOLUSDT LONG breakout entry
  // - Must STILL execute 1.5R partial TP on existing open ETHUSDT position!
  const bjDec20Late = Date.UTC(2026, 11, 20, 15, 55, 0); // 2026-12-20 23:55 UTC+8
  const ethPos = cbDoc.positions[0];
  const ethTp15R = ethPos.entry_price + 1.5 * ethPos.initial_risk_r;
  const ethFlat15m = makeBreakoutFeed('ETHUSDT', 'LONG', 1.0).candles15m;
  const solBreakoutFeed = makeBreakoutFeed('SOLUSDT', 'LONG', 4.5);

  const scanLocked = runLocalPaperScanCycle(
    cbDoc,
    [
      {
        symbol: 'ETHUSDT',
        markPrice: ethTp15R + 0.2,
        candles15m: ethFlat15m,
        candles5m: [
          {
            timestamp: bjDec20Late - 60_000,
            open: ethPos.entry_price,
            high: ethTp15R + 0.5,
            low: ethPos.entry_price,
            close: ethTp15R + 0.2,
            volume: 800,
            fundingRate: 0.0001,
            openInterest: 1e9,
          },
        ],
        activeRegime: solBreakoutFeed.activeRegime,
      },
      solBreakoutFeed,
    ],
    cfg,
    bjDec20Late
  );
  assert.equal(scanLocked.doc.account.daily_loss_locked, true, 'Realized -4.2% loss on UTC+8 day must trigger circuit breaker');
  assert.equal(scanLocked.opened, 0, 'Circuit breaker must block all new entries for the rest of the UTC+8 day');
  assert.equal(scanLocked.partialClosed, 1, 'Circuit breaker must NOT block TP/trailing/SL on existing open positions');
  assert.ok(scanLocked.doc.alerts.some((a) => a.event_type === 'RISK_DAILY_LOSS_LOCK'));

  // Scan 10 minutes later at 2026-12-21 00:05 UTC+8 (= 2026-12-20 16:05 UTC):
  // - Crossing Beijing midnight MUST auto-unlock circuit breaker & allow SOLUSDT breakout to open!
  const bjDec21Early = Date.UTC(2026, 11, 20, 16, 5, 0); // 2026-12-21 00:05 UTC+8
  const scanUnlocked = runLocalPaperScanCycle(
    scanLocked.doc,
    [solBreakoutFeed],
    cfg,
    bjDec21Early
  );
  assert.equal(scanUnlocked.doc.account.daily_date_utc, '2026-12-21');
  assert.equal(scanUnlocked.doc.account.daily_loss_locked, false, 'Circuit breaker must auto-unlock at 00:00 UTC+8 next day');
  assert.equal(scanUnlocked.opened, 1, 'New entry must resume immediately after 00:00 UTC+8 unlock');
  assert.ok(scanUnlocked.doc.alerts.some((a) => a.event_type === 'RISK_DAILY_LOSS_UNLOCK'));

  // --- 3. Non-destructive Supabase legacy migration upgrades max_same_side_positions=3 & 5% -> 4% ---
  const legacyCloud = structuredClone(scanUnlocked.doc) as unknown as Record<string, unknown>;
  const legacyAcct = legacyCloud.account as Record<string, unknown>;
  delete legacyAcct.max_same_side_positions;
  legacyAcct.max_daily_loss_pct = 5;
  const migrated = normalizePaperDoc(legacyCloud, 'migrate-corr');
  assert.ok(migrated);
  assert.equal(migrated.account.max_same_side_positions, 3);
  assert.equal(migrated.account.max_daily_loss_pct, 4.0);
  assert.equal(migrated.account.long_positions_count, migrated.positions.filter((p) => p.side === 'LONG').length);
});

test('Macro 4H/1H Warmup Guard, Incomplete/Unclosed Bar Trimming, and 10s Cloud Hydration Timeout', async () => {
  const cfg: EngineConfig = { ...DEFAULT_ENGINE_CONFIG, macroTimeframe: '4H', trendDebounceBars: 2 };
  const FOUR_H_MS = 4 * 60 * 60 * 1000;
  const FIFTEEN_M_MS = 15 * 60 * 1000;

  // 1. Fewer than 60 closed 4H bars -> EMA60/ATR60 MUST remain NaN (no close-price substitution) & regime MUST be INSUFFICIENT_DATA
  const short4h: Candle[] = [];
  const start4h = Date.UTC(2026, 9, 1, 0, 0, 0);
  for (let i = 0; i < 59; i++) {
    const px = 100 + i * 1.2;
    short4h.push({
      timestamp: start4h + i * FOUR_H_MS,
      open: px - 0.3,
      high: px + 0.8,
      low: px - 0.6,
      close: px + 0.4,
      volume: 1000,
      fundingRate: 0.0001,
      openInterest: 500_000_000,
    });
  }
  const shortInds = computeMacroIndicatorsSeries(short4h, cfg.minEmaSpreadPct);
  assert.ok(Number.isNaN(shortInds[58].ema60), 'EMA60 must stay NaN when fewer than 60 bars');
  assert.ok(Number.isNaN(shortInds[58].atr60), 'ATR60 must stay NaN when fewer than 60 bars');
  assert.equal(shortInds[58].warmupComplete, false);
  const shortReg = evaluateRegimeSeries('BTCUSDT', '4H', short4h, cfg);
  assert.equal(
    shortReg.snapshots[58].regime,
    'INSUFFICIENT_DATA',
    'Insufficient warmup must report INSUFFICIENT_DATA rather than RANGING'
  );

  // 2. With 300 closed 4H trend bars -> EMA60/ATR60 fully warmed and 2-bar debounce enters TRENDING BULL cleanly
  const long4h: Candle[] = [...short4h];
  for (let i = 59; i < 300; i++) {
    const px = 100 + i * 1.2;
    long4h.push({
      timestamp: start4h + i * FOUR_H_MS,
      open: px - 0.3,
      high: px + 0.8,
      low: px - 0.6,
      close: px + 0.4,
      volume: 1000,
      fundingRate: 0.0001,
      openInterest: 500_000_000,
    });
  }
  const longReg = evaluateRegimeSeries('BTCUSDT', '4H', long4h, cfg);
  const lastLong = longReg.snapshots[longReg.snapshots.length - 1];
  assert.equal(lastLong.regime, 'TRENDING');
  assert.equal(lastLong.trendDirection, 'BULL');
  assert.ok(Number.isFinite(lastLong.indicators.ema60) && Number.isFinite(lastLong.indicators.atr60));

  // 3. Drop incomplete first bucket (< 16 bars) AND unclosed last bucket (< 16 bars or bucketEnd > nowMs)
  const partial15m: Candle[] = [];
  // Start 2 bars late (14 bars in first 4H bucket = incomplete!), then 3 full 4H buckets (48 bars), then 5 bars into forming last 4H bucket
  const base4h = Date.UTC(2026, 10, 1, 0, 0, 0);
  const startOffset = base4h + 2 * FIFTEEN_M_MS;
  for (let i = 0; i < 14 + 48 + 5; i++) {
    partial15m.push({
      timestamp: startOffset + i * FIFTEEN_M_MS,
      open: 100,
      high: 101,
      low: 99,
      close: 100.5,
      volume: 100,
      fundingRate: 0.0001,
      openInterest: 1e8,
    });
  }
  const rawAgg = aggregateCandles(partial15m, 16);
  assert.equal(rawAgg.length, 5, 'Raw aggregation produces 5 buckets (1 incomplete first + 3 full + 1 unclosed last)');
  const cleanAgg = aggregateCandles(partial15m, 16, { dropIncomplete: true });
  assert.equal(cleanAgg.length, 3, 'dropIncomplete must drop both incomplete first bucket and unclosed last bucket');
  assert.equal(cleanAgg[0].timestamp, base4h + FOUR_H_MS);
  assert.equal(cleanAgg[2].timestamp, base4h + 3 * FOUR_H_MS);

  // 4. trimClosedExchangeCandles drops trailing unclosed candle (openTime + 4h > nowMs) & leading boundary bar
  const nowInsideLast = long4h[long4h.length - 1].timestamp + FOUR_H_MS / 2;
  const trimmedExchange = trimClosedExchangeCandles(long4h, FOUR_H_MS, nowInsideLast, true);
  assert.equal(trimmedExchange.length, long4h.length - 2, 'Must drop 1 leading boundary bar and 1 unclosed trailing bar');
  assert.equal(trimmedExchange[0].timestamp, long4h[1].timestamp);
  assert.equal(trimmedExchange[trimmedExchange.length - 1].timestamp, long4h[long4h.length - 2].timestamp);

  // 5. pullPaperStateFromCloud enforces strict timeout instead of hanging indefinitely
  const stalledPull = await pullPaperStateFromCloud('timeout-test', {
    timeoutMs: 80,
    fetchRow: () => new Promise(() => {}), // never resolves
  });
  assert.equal(stalledPull.ok, false);
  assert.equal(stalledPull.cloudDoc, null);
  assert.equal(stalledPull.status.kind, 'TIMEOUT');
  assert.ok(stalledPull.status.label.includes('超时'));
});
