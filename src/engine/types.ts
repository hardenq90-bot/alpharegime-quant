export type MarketRegime =
  | 'HIGH_VOLATILITY'
  | 'EXTREME_SENTIMENT'
  | 'TRENDING'
  | 'RANGING'
  | 'INSUFFICIENT_DATA';

export type StrategyId =
  | 'RISK_LOCKDOWN'
  | 'EXTREME_FUNDING_REVERSAL'
  | 'BREAKOUT_MOMENTUM'
  | 'CASH_FLAT'
  | 'BOLLINGER_RSI_MEAN_REVERSION';

export type MacroTimeframe = '1H' | '4H';
export type SignalTimeframe = '15m' | '30m' | '1h';
export type TrendDirection = 'BULL' | 'BEAR' | 'NONE';
export type SentimentBias = 'OVERHEATED_LONG' | 'PANIC_SHORT' | 'NEUTRAL';
export type RsiDivergence = 'BULLISH' | 'BEARISH' | 'NONE';
export type PositionSide = 'LONG' | 'SHORT';
export type RangeTakeProfitMode = 'MID_BAND' | 'OPPOSITE_BAND';

export interface Candle {
  timestamp: number; // Unix ms
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number; // Base/quote volume
  fundingRate: number; // Decimal, e.g. 0.0005 = 0.05% per 8h
  openInterest: number; // USDT notional open interest
}

export interface BollingerBands {
  upper: number;
  middle: number;
  lower: number;
  stdDev: number;
  bandwidth: number;
  percentB: number;
}

export interface MacroIndicators {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  adx14: number;
  plusDI14: number;
  minusDI14: number;
  ema20: number;
  ema50?: number;
  ema60: number;
  emaSpreadPct: number; // (EMA20 - EMA60) / EMA60
  emaAlignment: TrendDirection;
  atr14: number;
  atr20: number;
  atr60: number;
  atrRatio: number; // ATR(20) / ATR(60)
  barRange: number; // High - Low
  barRangeAtrMult: number; // (High - Low) / ATR(14)
  bollinger: BollingerBands;
  rsi14: number;
  rsiDivergence: RsiDivergence;
  fundingRate: number;
  openInterest: number;
  oiChangeRate: number; // % change vs lookback window
  /** False when EMA60 / ATR60 / ADX14 warmup is incomplete (must report INSUFFICIENT_DATA, never substitute close price) */
  warmupComplete?: boolean;
}

export interface MicroIndicators {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  ema9: number;
  ema20: number;
  ema50?: number;
  ema60: number;
  atr14: number;
  rsi14: number;
  bollinger: BollingerBands;
  volSma20: number;
  volumeRatio: number;
  prevHigh20: number;
  prevLow20: number;
}

export interface RegimeRuleCheck {
  priority: 1 | 2 | 3 | 4;
  regime: MarketRegime;
  label: string;
  triggered: boolean;
  detail: string;
}

export interface RegimeMachineState {
  currentRegime: MarketRegime;
  trendDirection: TrendDirection;
  sentimentBias: SentimentBias;
  trendConfirmCount: number;
  pendingTrendDirection: TrendDirection;
  barsInCurrentRegime: number;
  lastRegimeChangeTs: number;
}

export interface RegimeSnapshot {
  symbol: string;
  timeframe: MacroTimeframe;
  timestamp: number;
  regime: MarketRegime;
  activeStrategy: StrategyId;
  entryLocked: boolean;
  positionSizeMultiplier: number; // 1.0 normal, 0.5 extreme sentiment, 0 high vol
  trendDirection: TrendDirection;
  sentimentBias: SentimentBias;
  hysteresisActive: boolean;
  debounceProgress: {
    current: number;
    required: number;
    pendingDirection: TrendDirection;
  };
  triggerReason: string;
  ruleChecks: RegimeRuleCheck[];
  indicators: MacroIndicators;
  state: RegimeMachineState;
}

export const BINANCE_TAKER_FEE_RATE = 0.0005; // 0.0500% 市价吃单费率
export const BINANCE_MAKER_FEE_RATE = 0.0002; // 0.0200% 限价挂单费率
export const BINANCE_MARKET_SLIPPAGE_RATE = 0.0003; // 0.0300% 市价单滑点
export const BINANCE_LIMIT_SLIPPAGE_RATE = 0; // 0% 限价挂单无滑点

export interface EngineConfig {
  // Macro detection & signal execution timeframe
  macroTimeframe: MacroTimeframe;
  signalTimeframe: SignalTimeframe; // default '15m' (supports '15m' | '30m' | '1h')
  adxTrendThreshold: number; // default 25
  adxRangeThreshold: number; // default 20 (hysteresis exit threshold)
  minEmaSpreadPct: number; // default 0.0015 (0.15%)
  fundingRateThreshold: number; // default 0.0005 (0.05%)
  rsiOverbought: number; // default 75
  rsiOversold: number; // default 25
  highVolBarAtrMult: number; // default 3.0
  highVolAtrRatio: number; // default 1.5
  trendDebounceBars: number; // default 2

  // Strategy execution parameters
  enableExtremeReversal: boolean; // default false (optional manual toggle)
  stopLossCooldownBars: number; // default 3 bars cooldown per symbol after a stop-loss
  breakoutLookbackBars: number; // default 20
  breakoutVolumeMult: number; // default 1.8
  breakoutInitialStopAtr: number; // default 1.5
  breakoutPartialTpR: number; // default 1.5
  breakoutPartialCloseRatio: number; // default 0.40
  breakoutTrailingAtr: number; // default 2.0
  highVolTightenAtr: number; // default 1.0
  extremeSentimentSizeRatio: number; // default 0.50
  extremeReversalTightStopAtr: number; // default 1.1
  rangeRsiOverbought: number; // default 68
  rangeRsiOversold: number; // default 32
  rangeStopAtr: number; // default 1.5
  rangeTakeProfitMode: RangeTakeProfitMode; // default 'MID_BAND'

  // Portfolio & realistic execution costs (Binance USDT-M real fee model)
  initialCapital: number; // default 100000 USDT
  baseNotionalPct: number; // default 0.30
  leverage: number; // default 3
  takerFeeRate: number; // default 0.0005 (0.0500% market orders: entry/SL/trailing/manual close)
  makerFeeRate: number; // default 0.0002 (0.0200% limit orders: 1.5R partial TP, zero slippage)
  slippageRate: number; // default 0.0003 (0.0300% market orders only; Maker orders = 0)
  includeFundingCost: boolean; // default true
}

export const DEFAULT_ENGINE_CONFIG: EngineConfig = {
  macroTimeframe: '1H',
  signalTimeframe: '15m',
  adxTrendThreshold: 25,
  adxRangeThreshold: 20,
  minEmaSpreadPct: 0.0015,
  fundingRateThreshold: 0.0005,
  rsiOverbought: 75,
  rsiOversold: 25,
  highVolBarAtrMult: 3.0,
  highVolAtrRatio: 1.5,
  trendDebounceBars: 2,

  enableExtremeReversal: false,
  stopLossCooldownBars: 3,
  breakoutLookbackBars: 20,
  breakoutVolumeMult: 1.8,
  breakoutInitialStopAtr: 1.5,
  breakoutPartialTpR: 1.5,
  breakoutPartialCloseRatio: 0.4,
  breakoutTrailingAtr: 2.0,
  highVolTightenAtr: 1.0,
  extremeSentimentSizeRatio: 0.5,
  extremeReversalTightStopAtr: 1.1,
  rangeRsiOverbought: 68,
  rangeRsiOversold: 32,
  rangeStopAtr: 1.5,
  rangeTakeProfitMode: 'MID_BAND',

  initialCapital: 100000,
  baseNotionalPct: 0.3,
  leverage: 3,
  takerFeeRate: BINANCE_TAKER_FEE_RATE,
  makerFeeRate: BINANCE_MAKER_FEE_RATE,
  slippageRate: BINANCE_MARKET_SLIPPAGE_RATE,
  includeFundingCost: true,
};

export interface SignalCandidate {
  side: PositionSide;
  strategy: Exclude<StrategyId, 'RISK_LOCKDOWN' | 'CASH_FLAT'>;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number | null; // null for Breakout Momentum (no rigid fixed TP)
  sizeMultiplier: number;
  /** Breakout volume ratio vs 20-bar average (used for same-side signal ranking) */
  volumeRatio?: number;
  /** Composite signal strength score (higher = stronger breakout leader) */
  signalScore?: number;
  reason: string;
}

export interface ActivePosition {
  id: string;
  symbol: string;
  side: PositionSide;
  originStrategy: Exclude<StrategyId, 'RISK_LOCKDOWN' | 'CASH_FLAT'>;
  entryRegime: MarketRegime;
  entryTime: number;
  entryPrice: number; // Effective fill price including slippage
  rawEntryPrice: number;
  initialQty: number;
  remainingQty: number;
  initialNotional: number;
  sizeMultiplier: number;
  initialStopLoss: number;
  currentStopLoss: number;
  initialRiskR: number; // |entryPrice - initialStopLoss|
  takeProfit: number | null; // null = pure dynamic trailing runner
  partialTpDone: boolean;
  partialTpPrice: number | null;
  partialTpTime: number | null;
  partialRealizedGrossPnl: number;
  highestPrice: number;
  lowestPrice: number;
  trailingAtrMult: number | null; // 2.0 for trend runner, tightened to 1.0 on high vol
  tightenedByHighVol: boolean;
  regimeSwitchProtectedCount: number;
  lastObservedRegime: MarketRegime;
  accumulatedFees: number;
  accumulatedSlippage: number;
  accumulatedFundingPnl: number; // Positive = received, negative = paid
  fundingEventsCount: number;
  entryReason: string;
}

export type ExecutionEventType =
  | 'ENTRY'
  | 'PARTIAL_TP_1_5R'
  | 'STOP_MOVED_BREAKEVEN'
  | 'TRAILING_STOP_UPDATE'
  | 'HIGH_VOL_LOCKDOWN'
  | 'HIGH_VOL_STOP_TIGHTEN'
  | 'COOLDOWN_BLOCKED'
  | 'OLD_POSITION_PROTECTED'
  | 'FUNDING_SETTLEMENT'
  | 'EXIT_STOP'
  | 'EXIT_TRAILING_STOP'
  | 'EXIT_TARGET_TP'
  | 'EXIT_END_OF_TEST';

export interface ExecutionEvent {
  timestamp: number;
  symbol: string;
  type: ExecutionEventType;
  regime: MarketRegime;
  strategy: StrategyId;
  price: number;
  detail: string;
}

export interface ClosedTrade {
  id: string;
  symbol: string;
  side: PositionSide;
  originStrategy: Exclude<StrategyId, 'RISK_LOCKDOWN' | 'CASH_FLAT'>;
  entryRegime: MarketRegime;
  exitRegime: MarketRegime;
  entryTime: number;
  exitTime: number;
  holdingBars15m: number;
  entryPrice: number;
  exitPrice: number;
  initialNotional: number;
  sizeMultiplier: number;
  partialTpDone: boolean;
  partialTpPrice: number | null;
  tightenedByHighVol: boolean;
  regimeSwitchProtectedCount: number;
  exitReason: string;
  grossPnl: number;
  fees: number;
  slippageCost: number;
  fundingPnl: number;
  netPnl: number;
  returnOnNotionalPct: number;
  rMultiple: number;
}

export type BacktestMode =
  | 'DYNAMIC_ROUTER'
  | 'SINGLE_BREAKOUT'
  | 'SINGLE_BOLLINGER_RSI'
  | 'SINGLE_FUNDING_REVERSAL';

export interface EquityPoint {
  timestamp: number;
  equity: number;
  drawdownPct: number;
  regime: MarketRegime;
  price: number;
}

export interface RegimeAttribution {
  regime: MarketRegime;
  tradeCount: number;
  winRatePct: number;
  netPnl: number;
  avgRMultiple: number;
}

export interface BacktestMetrics {
  mode: BacktestMode;
  label: string;
  initialCapital: number;
  finalEquity: number;
  totalReturnPct: number;
  annualizedReturnPct: number;
  totalTrades: number;
  winningTrades: number;
  losingTrades: number;
  winRatePct: number;
  avgWin: number;
  avgLoss: number;
  profitLossRatio: number; // Avg Win / Avg Loss
  profitFactor: number; // Gross Wins / Gross Losses
  sharpeRatio: number;
  maxDrawdownPct: number;
  grossPnl: number;
  totalFees: number;
  totalSlippage: number;
  totalFundingPnl: number;
  netPnl: number;
  partialTpTriggerCount: number;
  highVolBlockedSignals: number;
  highVolTightenCount: number;
  oldPositionProtectedCount: number;
  cooldownBlockedSignals: number;
}

export interface BacktestResult {
  mode: BacktestMode;
  label: string;
  symbolLabel: string;
  metrics: BacktestMetrics;
  equityCurve: EquityPoint[];
  trades: ClosedTrade[];
  events: ExecutionEvent[];
  attribution: RegimeAttribution[];
}

export interface BacktestComparisonBundle {
  symbolLabel: string;
  macroTimeframe: MacroTimeframe;
  signalTimeframe: SignalTimeframe;
  barsCount15m: number;
  signalBarsCount: number;
  startTime: number;
  endTime: number;
  regimeDistribution: Record<MarketRegime, number>; // percentage of bars
  results: Record<BacktestMode, BacktestResult>;
}

export interface SymbolProfile {
  symbol: string;
  name: string;
  basePrice: number;
  baseVolatility: number; // 15m bar volatility scale
  baseOiUsd: number;
  seed: number;
  initialScenario: 'BULL_TREND' | 'BEAR_TREND' | 'RANGING' | 'HIGH_VOL' | 'EXTREME_LONG' | 'EXTREME_SHORT';
}

export interface SymbolLiveState {
  profile: SymbolProfile;
  candles15m: Candle[];
  candles1h: Candle[];
  candles4h: Candle[];
  macroIndicators1h: MacroIndicators[];
  macroIndicators4h: MacroIndicators[];
  regime1h: RegimeSnapshot;
  regime4h: RegimeSnapshot;
  activeRegime: RegimeSnapshot; // Mirrors selected macroTimeframe
  position: ActivePosition | null;
  closedTrades: ClosedTrade[];
  events: ExecutionEvent[];
  priceChange24hPct: number;
  lastSignalNote: string;
}
