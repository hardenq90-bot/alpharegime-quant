import {
  aggregateCandles,
  computeMicroIndicatorsSeries,
  getSignalBarDurationMs,
  getSignalGroupSize,
} from './indicators.ts';
import { createInsufficientDataSnapshot, evaluateRegimeSeries } from './regimeDetector.ts';
import { evaluateBreakoutMomentumSignal } from './strategies.ts';
import { toBeijingDateKey } from './dailyPnl.ts';
import {
  BINANCE_MAKER_FEE_RATE,
  BINANCE_MARKET_SLIPPAGE_RATE,
  BINANCE_TAKER_FEE_RATE,
  DEFAULT_ENGINE_CONFIG,
} from './types.ts';
import type {
  Candle,
  EngineConfig,
  MarketRegime,
  RegimeSnapshot,
  SignalCandidate,
} from './types.ts';
import type {
  PaperAccount,
  PaperAlert,
  PaperEquitySnapshot,
  PaperPosition,
  PaperStateResponse,
  PaperStats,
  PaperTrade,
  ProfitProtectionStage,
} from '../services/paperApi.ts';

/** Tightened Tiered Profit-Locking Constants (shared between scripts/cloud-runner.ts and frontend paper engine) */
export const PAPER_BREAKEVEN_TRIGGER_R = 0.6; // Tier 1: move SL to entry + 0.15% buffer at +0.6R
export const PAPER_BREAKEVEN_FEE_BUFFER_PCT = 0.0015; // +0.15% buffer covering Maker/Taker fees & slippage
export const PAPER_HALF_CLOSE_TRIGGER_R = 1.0; // Tier 2: force close 50% at +1.0R
export const PAPER_HALF_CLOSE_RATIO = 0.5; // Close 50% of position at +1.0R
export const PAPER_HALF_CLOSE_FLOOR_R = 0.3; // Raise remaining 50% SL floor to +0.3R (never exits at breakeven!)
export const PAPER_TRAILING_TRIGGER_R = 1.2; // Tier 3a: enable trailing stop at +1.2R
export const PAPER_TRAILING_PULLBACK_R = 0.35; // Pullback 0.35R from 5m peak/trough (1.2R..2.0R)
export const PAPER_TRAILING_TIGHT_TRIGGER_R = 2.0; // Tier 3b: tighten trailing pullback above +2.0R
export const PAPER_TRAILING_TIGHT_PULLBACK_R = 0.25; // Pullback 0.25R from 5m peak/trough (> 2.0R)
export const PAPER_TIME_PROFIT_EXIT_HOURS = 6; // Tier 4a: auto profit-lock exit after > 6h if still unrealized positive
export const PAPER_TIME_PROFIT_EXIT_MS = PAPER_TIME_PROFIT_EXIT_HOURS * 60 * 60 * 1000;
export const PAPER_TIME_STOP_HOURS = 12; // Tier 4b: auto time-stop exit after > 12h if negative/flat
export const PAPER_TIME_STOP_MS = PAPER_TIME_STOP_HOURS * 60 * 60 * 1000;

/** Correlation & Daily Circuit Breaker Constants (shared between cloud-runner and frontend paper engine) */
export const PAPER_MAX_SAME_SIDE_POSITIONS = 3; // Max 3 LONG and max 3 SHORT concurrently (total remains unlimited)
export const PAPER_DAILY_REALIZED_LOSS_LIMIT_PCT = 4.0; // -4.0% daily realized net loss circuit breaker (Beijing Time UTC+8)

export function calcBeijingDailyRealizedPnl(
  trades: readonly PaperTrade[],
  bjDateKey: string
): number {
  let sum = 0;
  for (const t of trades) {
    if (!Number.isFinite(t.closed_at)) continue;
    if (toBeijingDateKey(t.closed_at) === bjDateKey) {
      sum += Number.isFinite(t.net_pnl) ? t.net_pnl : 0;
    }
  }
  return sum;
}

export function calcBreakevenProtectedPrice(side: 'LONG' | 'SHORT', entryPrice: number): number {
  return side === 'LONG'
    ? entryPrice * (1 + PAPER_BREAKEVEN_FEE_BUFFER_PCT)
    : entryPrice * (1 - PAPER_BREAKEVEN_FEE_BUFFER_PCT);
}

export function calcHalfCloseFloorPrice(
  side: 'LONG' | 'SHORT',
  entryPrice: number,
  initialRiskR: number
): number {
  const be = calcBreakevenProtectedPrice(side, entryPrice);
  const floorR =
    side === 'LONG'
      ? entryPrice + PAPER_HALF_CLOSE_FLOOR_R * initialRiskR
      : entryPrice - PAPER_HALF_CLOSE_FLOOR_R * initialRiskR;
  return side === 'LONG' ? Math.max(be, floorR) : Math.min(be, floorR);
}

export function resolveProfitProtectionStage(
  pos: Pick<
    PaperPosition,
    | 'side'
    | 'entry_price'
    | 'current_stop_loss'
    | 'partial_tp_done'
    | 'trailing_atr_mult'
    | 'breakeven_armed'
    | 'trailing_active'
    | 'trailing_r_mult'
    | 'trailing_peak_r'
    | 'profit_protection_stage'
  >
): ProfitProtectionStage {
  const rawStage = pos.profit_protection_stage as string | undefined;
  const peakR = pos.trailing_peak_r ?? 0;
  if (
    pos.trailing_active ||
    rawStage === 'TRAILING_2R' ||
    rawStage === 'TRAILING_1_2R' ||
    rawStage === 'TRAILING_1_5R'
  ) {
    if (
      peakR > PAPER_TRAILING_TIGHT_TRIGGER_R ||
      pos.trailing_r_mult === PAPER_TRAILING_TIGHT_PULLBACK_R ||
      rawStage === 'TRAILING_2R'
    ) {
      return 'TRAILING_2R';
    }
    return 'TRAILING_1_2R';
  }
  if (pos.partial_tp_done || rawStage === 'HALF_CLOSED_1R') {
    return 'HALF_CLOSED_1R';
  }
  if (
    pos.breakeven_armed ||
    rawStage === 'BREAKEVEN_0_6R' ||
    rawStage === 'BREAKEVEN_1R' ||
    (pos.side === 'LONG' && pos.current_stop_loss >= pos.entry_price) ||
    (pos.side === 'SHORT' && pos.current_stop_loss <= pos.entry_price)
  ) {
    return 'BREAKEVEN_0_6R';
  }
  return 'NONE';
}

export function formatProtectionStageLabel(stage: ProfitProtectionStage): string {
  switch (stage) {
    case 'TRAILING_2R':
      return '追踪锁利中 (0.25R)';
    case 'TRAILING_1_2R':
      return '追踪锁利中 (0.35R)';
    case 'HALF_CLOSED_1R':
      return '1.0R已平半仓';
    case 'BREAKEVEN_0_6R':
      return '0.6R保本';
    default:
      return '初始止损';
  }
}

export interface StoredPaperPosition extends PaperPosition {
  highest_price: number;
  lowest_price: number;
  entry_fee_remaining: number;
  entry_slippage_remaining: number;
  /** Bar open timestamp (or execution ts) when 1.5R partial TP fired; guards against re-checking the same 5m bar against the newly moved breakeven stop */
  partial_tp_at?: number | null;
}

export interface PersistedPaperDoc {
  version: number;
  updated_at: number; // Unix ms (0 = uninitialized placeholder, never overwrites cloud!)
  reset_epoch?: number; // Incremented only on explicit user account reset
  scan_count: number; // Canonical persisted cumulative scan counter (synced to Supabase)
  client_id: string;
  account: PaperAccount;
  positions: StoredPaperPosition[];
  trades: PaperTrade[];
  equity_snapshots: PaperEquitySnapshot[];
  alerts: PaperAlert[];
  engine_config: EngineConfig;
  last_scan_summary: string;
  next_alert_id: number;
  /** Per-symbol stop-loss cooldown expiration timestamp (Unix ms) to prevent whipsaw re-entry */
  symbol_cooldown_until?: Record<string, number>;
}

function beijingDateStr(tsMs: number): string {
  return toBeijingDateKey(tsMs);
}

export function calcIsolatedLiquidationPrice(
  side: 'LONG' | 'SHORT',
  entryPrice: number,
  leverage: number,
  mmr = 0.005
): number {
  const lev = Math.max(1, Math.round(leverage));
  if (side === 'LONG') {
    return Math.max(entryPrice * 0.01, entryPrice * (1 - 1 / lev + mmr));
  }
  return entryPrice * (1 + 1 / lev - mmr);
}

function applyPaperSlippage(
  price: number,
  side: 'LONG' | 'SHORT',
  isEntry: boolean,
  slippageRate: number
): { fillPrice: number; slipPerUnit: number } {
  const isBuy = (side === 'LONG' && isEntry) || (side === 'SHORT' && !isEntry);
  const slipPerUnit = price * slippageRate;
  const fillPrice = isBuy ? price + slipPerUnit : Math.max(price * 0.0001, price - slipPerUnit);
  return { fillPrice, slipPerUnit };
}

function calcUnrealized(
  side: 'LONG' | 'SHORT',
  entryPrice: number,
  markPrice: number,
  qty: number
): number {
  return side === 'LONG' ? (markPrice - entryPrice) * qty : (entryPrice - markPrice) * qty;
}

function genId(prefix: string, sym: string): string {
  const rand = Math.random().toString(36).slice(2, 8).toUpperCase();
  const tail = Date.now().toString(36).slice(-4).toUpperCase();
  return `${prefix}-${sym}-${rand}${tail}`;
}

export function createDefaultPaperDoc(
  initialBalance = 10000,
  engineConfig: EngineConfig = { ...DEFAULT_ENGINE_CONFIG },
  clientId = 'client-init',
  initialUpdatedAt?: number
): PersistedPaperDoc {
  const now = Date.now();
  const ts = initialUpdatedAt !== undefined ? initialUpdatedAt : now;
  const bal = Math.max(100, Number(initialBalance) || 10000);
  const account: PaperAccount = {
    initial_balance: bal,
    wallet_balance: bal,
    available_balance: bal,
    used_margin: 0,
    unrealized_pnl: 0,
    total_equity: bal,
    total_return_pct: 0,
    daily_pnl_usd: 0,
    daily_pnl_pct: 0,
    leverage: 5,
    risk_per_trade_pct: 1.5,
    max_position_margin_pct: 20.0,
    taker_fee_rate: engineConfig.takerFeeRate ?? BINANCE_TAKER_FEE_RATE, // 0.0500% market order fee
    maker_fee_rate: engineConfig.makerFeeRate ?? BINANCE_MAKER_FEE_RATE, // 0.0200% limit order fee (1.5R TP)
    slippage_rate: engineConfig.slippageRate ?? BINANCE_MARKET_SLIPPAGE_RATE, // 0.0300% market order slippage (Maker = 0)
    maintenance_margin_rate: 0.005,
    max_daily_loss_pct: PAPER_DAILY_REALIZED_LOSS_LIMIT_PCT, // -4.0% daily realized net loss circuit breaker (UTC+8)
    max_concurrent_positions: 0, // 0 = 不限总持仓数量（仅受同向≤3、同标的≤1仓与可用保证金防透支约束）
    max_same_side_positions: PAPER_MAX_SAME_SIDE_POSITIONS, // 同方向最大并发持仓上限（多≤3 / 空≤3）
    long_positions_count: 0,
    short_positions_count: 0,
    scan_interval_sec: 10,
    auto_enabled: true,
    daily_date_utc: beijingDateStr(ts || now),
    daily_start_equity: bal,
    daily_realized_pnl_usd: 0,
    daily_realized_pnl_pct: 0,
    daily_loss_locked: false,
    daily_loss_locked_at: null,
    last_scan_at: null,
    total_scans: 0,
    scan_count: 0,
    webhook_enabled: false,
    webhook_url: '',
    sound_enabled: true,
    desktop_notify_enabled: true,
  };

  return {
    version: 1,
    updated_at: ts,
    reset_epoch: now,
    scan_count: 0,
    client_id: clientId,
    account,
    positions: [],
    trades: [],
    equity_snapshots: [
      {
        id: 1,
        timestamp: now,
        total_equity: bal,
        wallet_balance: bal,
        unrealized_pnl: 0,
        used_margin: 0,
        open_positions_count: 0,
      },
    ],
    alerts: [],
    engine_config: { ...DEFAULT_ENGINE_CONFIG, ...engineConfig },
    last_scan_summary: '纯前端模拟引擎已就绪 · 等待行情扫描',
    next_alert_id: 1,
    symbol_cooldown_until: {},
  };
}

export function formatPaperStrategyLabel(strategy?: string): string {
  switch (strategy) {
    case 'BREAKOUT_MOMENTUM':
      return '放量突破动量';
    case 'EXTREME_FUNDING_REVERSAL':
      return '极端费率反转 (已关闭)';
    case 'RISK_LOCKDOWN':
      return '账户风控保护';
    case 'STOP_LOSS_COOLDOWN':
      return '止损冷却期防打损';
    case 'CASH_FLAT':
      return '观望';
    case 'BOLLINGER_RSI_MEAN_REVERSION':
      return '布林带+RSI回归 (历史)';
    case 'SYSTEM_CONTROL':
      return '系统控制';
    default:
      return strategy ? strategy : '放量突破动量';
  }
}

function cloneDoc(doc: PersistedPaperDoc): PersistedPaperDoc {
  return {
    ...doc,
    account: { ...doc.account },
    positions: doc.positions.map((p) => ({ ...p })),
    trades: [...doc.trades],
    equity_snapshots: [...doc.equity_snapshots],
    alerts: [...doc.alerts],
    engine_config: { ...doc.engine_config },
    symbol_cooldown_until: { ...(doc.symbol_cooldown_until ?? {}) },
  };
}

function pushAlert(
  doc: PersistedPaperDoc,
  event_type: string,
  severity: 'INFO' | 'SUCCESS' | 'WARNING' | 'CRITICAL',
  symbol: string,
  title: string,
  message: string,
  ts: number,
  strategy?: string
): PaperAlert {
  const id = Math.max(doc.next_alert_id || 1, (doc.alerts[0]?.id ?? 0) + 1);
  doc.next_alert_id = id + 1;
  const resolvedStrategy = strategy ?? 'SYSTEM_CONTROL';
  const alert: PaperAlert = {
    id,
    created_at: ts,
    event_type,
    severity,
    symbol,
    strategy: resolvedStrategy,
    strategy_label: formatPaperStrategyLabel(resolvedStrategy),
    title,
    message,
    webhook_status: doc.account.webhook_enabled && doc.account.webhook_url ? 'PENDING' : 'LOCAL_ONLY',
  };
  doc.alerts.unshift(alert);
  if (doc.alerts.length > 100) doc.alerts.length = 100;
  return alert;
}

function hasRecentAlert(
  doc: PersistedPaperDoc,
  eventType: string,
  symbol: string,
  ts: number,
  dedupWindowMs: number
): boolean {
  return doc.alerts.some(
    (a) =>
      a.event_type === eventType &&
      a.symbol === symbol &&
      Math.abs(ts - a.created_at) < dedupWindowMs
  );
}

function appendEquitySnapshot(doc: PersistedPaperDoc, force: boolean, ts: number): void {
  const summary = recomputeAccountDerived(doc);
  const last = doc.equity_snapshots[doc.equity_snapshots.length - 1];
  if (
    !force &&
    last &&
    ts - last.timestamp < 20_000 &&
    Math.abs(last.total_equity - summary.total_equity) < 0.5
  ) {
    return;
  }
  const nextId = (last?.id ?? 0) + 1;
  doc.equity_snapshots.push({
    id: nextId,
    timestamp: ts,
    total_equity: summary.total_equity,
    wallet_balance: summary.wallet_balance,
    unrealized_pnl: summary.unrealized_pnl,
    used_margin: summary.used_margin,
    open_positions_count: doc.positions.length,
  });
  if (doc.equity_snapshots.length > 500) {
    doc.equity_snapshots = doc.equity_snapshots.slice(-500);
  }
}

export function recomputeAccountDerived(
  doc: PersistedPaperDoc,
  refTsMs?: number
): PaperAccount {
  const used_margin = doc.positions.reduce((s, p) => s + p.isolated_margin, 0);
  const unrealized_pnl = doc.positions.reduce(
    (s, p) => s + calcUnrealized(p.side, p.entry_price, p.mark_price, p.remaining_qty),
    0
  );
  const long_positions_count = doc.positions.filter((p) => p.side === 'LONG').length;
  const short_positions_count = doc.positions.filter((p) => p.side === 'SHORT').length;
  const wallet_balance = doc.account.wallet_balance;
  const available_balance = Math.max(0, wallet_balance - used_margin);
  const total_equity = wallet_balance + unrealized_pnl;
  const initial = Math.max(1, doc.account.initial_balance);
  const total_return_pct = ((total_equity - initial) / initial) * 100;
  const dailyStart = doc.account.daily_start_equity || initial;
  const activeBjDate =
    refTsMs !== undefined
      ? beijingDateStr(refTsMs)
      : doc.account.daily_date_utc || beijingDateStr(Date.now());
  const daily_realized_pnl_usd = calcBeijingDailyRealizedPnl(doc.trades, activeBjDate);
  const daily_realized_pnl_pct =
    dailyStart > 0 ? (daily_realized_pnl_usd / dailyStart) * 100 : 0;
  const daily_pnl_usd = total_equity - dailyStart;
  const daily_pnl_pct = dailyStart > 0 ? (daily_pnl_usd / dailyStart) * 100 : 0;
  const max_same_side_positions = Math.max(
    1,
    Math.round(doc.account.max_same_side_positions ?? PAPER_MAX_SAME_SIDE_POSITIONS)
  );

  // Refresh enriched fields on each open position
  for (const p of doc.positions) {
    const upnl = calcUnrealized(p.side, p.entry_price, p.mark_price, p.remaining_qty);
    p.notional = p.remaining_qty * p.mark_price;
    p.unrealized_pnl = upnl;
    p.unrealized_roe_pct = p.isolated_margin > 0 ? (upnl / p.isolated_margin) * 100 : 0;
    p.remaining_ratio_pct = p.initial_qty > 0 ? (p.remaining_qty / p.initial_qty) * 100 : 100;
    p.margin_share_pct = total_equity > 0 ? (p.isolated_margin / total_equity) * 100 : 0;
    const peakPrice = p.side === 'LONG' ? p.highest_price : p.lowest_price;
    const riskR = Math.max(p.initial_risk_r, 1e-9);
    const peakFav = p.side === 'LONG' ? peakPrice - p.entry_price : p.entry_price - peakPrice;
    p.trailing_peak_price = peakPrice;
    p.trailing_peak_r = Math.max(0, Number((peakFav / riskR).toFixed(3)));
    p.profit_protection_stage = resolveProfitProtectionStage(p);
  }

  doc.account = {
    ...doc.account,
    used_margin,
    unrealized_pnl,
    available_balance,
    total_equity,
    total_return_pct,
    daily_pnl_usd,
    daily_pnl_pct,
    daily_realized_pnl_usd,
    daily_realized_pnl_pct,
    long_positions_count,
    short_positions_count,
    max_same_side_positions,
  };
  return doc.account;
}

export function buildPaperStateResponse(doc: PersistedPaperDoc): PaperStateResponse {
  const copy = cloneDoc(doc);
  const account = recomputeAccountDerived(copy);
  const trades = copy.trades;
  const wins = trades.filter((t) => t.net_pnl > 0);
  const losses = trades.filter((t) => t.net_pnl <= 0);
  const total_trades = trades.length;
  const win_rate_pct = total_trades > 0 ? (wins.length / total_trades) * 100 : 0;
  const avg_win =
    wins.length > 0 ? wins.reduce((s, t) => s + t.net_pnl, 0) / wins.length : 0;
  const avg_loss =
    losses.length > 0
      ? Math.abs(losses.reduce((s, t) => s + t.net_pnl, 0) / losses.length)
      : 0;
  const profit_loss_ratio = avg_loss > 0 ? avg_win / avg_loss : avg_win > 0 ? 9.99 : 0;

  let peak = account.initial_balance;
  let max_drawdown_pct = 0;
  for (const snap of copy.equity_snapshots) {
    if (snap.total_equity > peak) peak = snap.total_equity;
    const dd = peak > 0 ? ((peak - snap.total_equity) / peak) * 100 : 0;
    if (dd > max_drawdown_pct) max_drawdown_pct = dd;
  }
  if (account.total_equity > peak) peak = account.total_equity;
  const curDd = peak > 0 ? ((peak - account.total_equity) / peak) * 100 : 0;
  max_drawdown_pct = Math.max(max_drawdown_pct, curDd);

  const total_fees =
    trades.reduce((s, t) => s + t.fee, 0) +
    copy.positions.reduce((s, p) => s + (p.entry_fee_remaining || 0), 0);
  const total_slippage =
    trades.reduce((s, t) => s + t.slippage, 0) +
    copy.positions.reduce((s, p) => s + (p.entry_slippage_remaining || 0), 0);
  const realized_net_pnl = trades.reduce((s, t) => s + t.net_pnl, 0);

  const stats: PaperStats = {
    total_trades,
    winning_trades: wins.length,
    losing_trades: losses.length,
    win_rate_pct,
    avg_win,
    avg_loss,
    profit_loss_ratio,
    max_drawdown_pct,
    total_fees,
    total_slippage,
    realized_net_pnl,
  };

  return {
    account,
    stats,
    positions: copy.positions,
    trades: copy.trades,
    equity_snapshots: copy.equity_snapshots,
    alerts: copy.alerts.slice(0, 50),
    last_scan_summary: copy.last_scan_summary,
    server_time_ms: Date.now(),
  };
}

export function openPaperPosition(
  inputDoc: PersistedPaperDoc,
  params: {
    symbol: string;
    side: 'LONG' | 'SHORT';
    rawPrice: number;
    stopLoss: number;
    takeProfit: number | null;
    originStrategy: string;
    entryRegime: MarketRegime;
    sizeMultiplier?: number;
    reason?: string;
    timestampMs?: number;
  }
): { doc: PersistedPaperDoc; position: StoredPaperPosition | null; error: string | null } {
  const doc = cloneDoc(inputDoc);
  const ts = params.timestampMs ?? Date.now();
  const sizeMultiplier = params.sizeMultiplier ?? 1.0;

  // 1. No duplicate symbol (hard guardrail: at most 1 open position per symbol)
  if (doc.positions.some((p) => p.symbol === params.symbol)) {
    return { doc, position: null, error: '该币种已有持仓' };
  }

  // 2. Correlation Risk Guard: Same-direction max concurrent positions cap (default: LONG <= 3, SHORT <= 3; total remains unlimited)
  const stratLabel = formatPaperStrategyLabel(params.originStrategy);
  const maxSameSide = Math.max(
    1,
    Math.round(doc.account.max_same_side_positions ?? PAPER_MAX_SAME_SIDE_POSITIONS)
  );
  const currentSideCount = doc.positions.filter((p) => p.side === params.side).length;
  if (currentSideCount >= maxSameSide) {
    const sideCn = params.side === 'LONG' ? '做多(LONG)' : '做空(SHORT)';
    const msg = `触发策略: ${stratLabel} | ${sideCn}同方向持仓已达上限 (${currentSideCount}/${maxSameSide})，已拦截 ${params.symbol} 相关性开仓`;
    pushAlert(
      doc,
      'RISK_SAME_SIDE_CAP',
      'WARNING',
      params.symbol,
      `同向持仓上限拦截：${params.symbol} (${sideCn} ${currentSideCount}/${maxSameSide})`,
      msg,
      ts,
      'RISK_LOCKDOWN'
    );
    doc.updated_at = ts;
    return { doc, position: null, error: msg };
  }

  // 3. Daily Realized Loss Circuit Breaker (Beijing Time UTC+8, default -4.0% of Beijing 00:00 equity)
  const todayBj = beijingDateStr(ts);
  if (doc.account.daily_date_utc !== todayBj) {
    const prev = recomputeAccountDerived(doc, ts);
    doc.account.daily_date_utc = todayBj;
    doc.account.daily_start_equity = prev.total_equity;
    doc.account.daily_loss_locked = false;
    doc.account.daily_loss_locked_at = null;
  }
  const acct = recomputeAccountDerived(doc, ts);
  const dailyLimitPct = Math.max(
    0.5,
    acct.max_daily_loss_pct || PAPER_DAILY_REALIZED_LOSS_LIMIT_PCT
  );
  const dailyRealizedPct = acct.daily_realized_pnl_pct ?? 0;
  if (acct.daily_loss_locked || dailyRealizedPct <= -dailyLimitPct) {
    if (!acct.daily_loss_locked) {
      doc.account.daily_loss_locked = true;
      doc.account.daily_loss_locked_at = ts;
      pushAlert(
        doc,
        'RISK_DAILY_LOSS_LOCK',
        'CRITICAL',
        'ACCOUNT',
        `触发单日亏损熔断 (-${dailyLimitPct.toFixed(1)}% · UTC+8)`,
        `北京时间 ${todayBj} 当日已实现净盈亏 ${(acct.daily_realized_pnl_usd ?? 0).toFixed(2)} USDT (${dailyRealizedPct.toFixed(2)}%，基于 0 点净值 $${acct.daily_start_equity.toFixed(2)}) 达到 -${dailyLimitPct.toFixed(1)}% 熔断线，当日暂停开立新仓，次日 00:00 (UTC+8) 自动解除。`,
        ts,
        'RISK_LOCKDOWN'
      );
      doc.updated_at = ts;
    }
    return { doc, position: null, error: `触发单日亏损熔断 (-${dailyLimitPct.toFixed(1)}% · UTC+8)` };
  }

  if (params.rawPrice <= 0) {
    return { doc, position: null, error: '无效价格' };
  }

  const leverage = Math.max(1, Math.round(acct.leverage));
  const feeRate = acct.taker_fee_rate;
  const slipRate = acct.slippage_rate;
  const mmr = acct.maintenance_margin_rate || 0.005;

  const { fillPrice, slipPerUnit } = applyPaperSlippage(
    params.rawPrice,
    params.side,
    true,
    slipRate
  );

  let stopLoss = params.stopLoss;
  if (params.side === 'LONG' && stopLoss >= fillPrice * 0.9985) {
    stopLoss = fillPrice * 0.985;
  } else if (params.side === 'SHORT' && stopLoss <= fillPrice * 1.0015) {
    stopLoss = fillPrice * 1.015;
  }

  const initialRiskR = Math.abs(fillPrice - stopLoss);
  const stopDistPct = initialRiskR / fillPrice;

  // Risk-based sizing: Risk USD = total_equity * risk_per_trade_pct% (default 1.5%)
  const riskUsd = acct.total_equity * (acct.risk_per_trade_pct / 100) * sizeMultiplier;
  const targetNotional = riskUsd / Math.max(stopDistPct, 0.004);
  const riskBasedMargin = targetNotional / leverage;

  // Hard single-order isolated margin cap: <= 20% normal (<= 10% only if extreme-reversal strategy)
  const configuredCap = Math.min(20.0, acct.max_position_margin_pct || 20.0);
  const effectiveCap =
    params.originStrategy === 'EXTREME_FUNDING_REVERSAL'
      ? Math.min(10.0, configuredCap * 0.5)
      : configuredCap * Math.min(1.0, sizeMultiplier);
  const maxMarginByCap = acct.total_equity * (effectiveCap / 100);
  const isolatedMargin = Math.min(riskBasedMargin, maxMarginByCap);

  const minMarginUsd = Math.max(1, Math.min(15, acct.initial_balance * 0.02));
  if (isolatedMargin < minMarginUsd) {
    return { doc, position: null, error: `单笔计算保证金过低 (< $${minMarginUsd.toFixed(0)})` };
  }

  const notional = isolatedMargin * leverage;
  const entryFee = notional * feeRate;
  const requiredCash = isolatedMargin + entryFee;

  // Hard overdraft prevention against shared available margin
  const usedMargin = doc.positions.reduce((s, p) => s + p.isolated_margin, 0);
  const available = Math.max(0, acct.wallet_balance - usedMargin);
  if (available < requiredCash) {
    const msg = `触发策略: ${stratLabel} | 可用保证金不足：开仓 ${params.symbol} 需占用保证金 $${isolatedMargin.toFixed(2)} + 手续费 $${entryFee.toFixed(2)} (共 $${requiredCash.toFixed(2)})，当前可用仅 $${available.toFixed(2)}，严禁透支开仓`;
    pushAlert(
      doc,
      'RISK_ENTRY_BLOCKED',
      'WARNING',
      params.symbol,
      `开仓风控拦截：${params.symbol} (可用保证金不足)`,
      msg,
      ts,
      params.originStrategy
    );
    doc.updated_at = ts;
    return { doc, position: null, error: msg };
  }

  const qty = notional / fillPrice;
  const entrySlippage = qty * slipPerUnit;
  const liqPrice = calcIsolatedLiquidationPrice(params.side, fillPrice, leverage, mmr);

  doc.account.wallet_balance = acct.wallet_balance - entryFee;

  const pos: StoredPaperPosition = {
    id: genId('POS', params.symbol),
    symbol: params.symbol,
    side: params.side,
    origin_strategy: params.originStrategy,
    entry_regime: params.entryRegime,
    last_observed_regime: params.entryRegime,
    leverage,
    entry_price: fillPrice,
    raw_entry_price: params.rawPrice,
    mark_price: params.rawPrice,
    initial_qty: qty,
    remaining_qty: qty,
    notional: qty * params.rawPrice,
    isolated_margin: isolatedMargin,
    liq_price: liqPrice,
    initial_stop_loss: stopLoss,
    current_stop_loss: stopLoss,
    initial_risk_r: initialRiskR,
    take_profit: params.takeProfit,
    partial_tp_done: false,
    partial_tp_price: null,
    partial_tp_at: null,
    trailing_atr_mult: null,
    breakeven_armed: false,
    breakeven_price: null,
    breakeven_at: null,
    sl_updated_at: null,
    trailing_active: false,
    trailing_r_mult: null,
    trailing_peak_price: params.side === 'LONG' ? Math.max(params.rawPrice, fillPrice) : Math.min(params.rawPrice, fillPrice),
    trailing_peak_r: 0,
    profit_protection_stage: 'NONE',
    tightened_by_high_vol: false,
    regime_switch_protected_count: 0,
    unrealized_pnl: calcUnrealized(params.side, fillPrice, params.rawPrice, qty),
    unrealized_roe_pct: 0,
    remaining_ratio_pct: 100,
    margin_share_pct: acct.total_equity > 0 ? (isolatedMargin / acct.total_equity) * 100 : 0,
    size_multiplier: sizeMultiplier,
    entry_reason: params.reason ?? '',
    opened_at: ts,
    updated_at: ts,
    highest_price: Math.max(params.rawPrice, fillPrice),
    lowest_price: Math.min(params.rawPrice, fillPrice),
    entry_fee_remaining: entryFee,
    entry_slippage_remaining: entrySlippage,
  };

  doc.positions.unshift(pos);
  recomputeAccountDerived(doc);
  appendEquitySnapshot(doc, true, ts);

  const sideCn = params.side === 'LONG' ? '做多 LONG' : '做空 SHORT';
  pushAlert(
    doc,
    'AUTO_OPEN',
    'INFO',
    params.symbol,
    `自动开仓 ${params.symbol} ${sideCn} (${leverage}× 逐仓)`,
    `触发策略: ${stratLabel} | 成交价 ${fillPrice.toFixed(4)} | 保证金 $${isolatedMargin.toFixed(2)} (${pos.margin_share_pct.toFixed(1)}%) | 止损 ${stopLoss.toFixed(4)} | 强平 ${liqPrice.toFixed(4)} | 费 $${entryFee.toFixed(2)}${params.reason ? ` — ${params.reason}` : ''}`,
    ts,
    params.originStrategy
  );
  doc.updated_at = ts;
  return { doc, position: pos, error: null };
}

export function closePaperPosition(
  inputDoc: PersistedPaperDoc,
  params: {
    positionId: string;
    rawExitPrice: number;
    exitRegime: string;
    closeReason: string;
    closeRatio?: number;
    isLiquidation?: boolean;
    /** 'MAKER' for limit orders (e.g., 1.5R partial TP -> makerFeeRate + 0 slippage); 'TAKER' for market orders */
    orderType?: 'MAKER' | 'TAKER';
    /** Optional explicit audit event type (e.g. 'TIME_STOP') */
    eventType?: string;
    timestampMs?: number;
  }
): { doc: PersistedPaperDoc; trade: PaperTrade | null } {
  const doc = cloneDoc(inputDoc);
  const idx = doc.positions.findIndex((p) => p.id === params.positionId);
  if (idx < 0) return { doc, trade: null };

  const pos = doc.positions[idx];
  const ts = params.timestampMs ?? Date.now();
  const ratio = Math.max(0.05, Math.min(1.0, params.closeRatio ?? 1.0));
  const isPartial = ratio < 0.999;
  const isLiq = Boolean(params.isLiquidation);
  const isMakerOrder = !isLiq && params.orderType === 'MAKER';

  const closeQty = isPartial ? pos.remaining_qty * ratio : pos.remaining_qty;
  const marginReleased = isPartial ? pos.isolated_margin * ratio : pos.isolated_margin;
  const entryFeeShare = isPartial ? pos.entry_fee_remaining * ratio : pos.entry_fee_remaining;
  const entrySlipShare = isPartial ? pos.entry_slippage_remaining * ratio : pos.entry_slippage_remaining;

  const takerFeeRate = doc.account.taker_fee_rate ?? BINANCE_TAKER_FEE_RATE;
  const makerFeeRate = doc.account.maker_fee_rate ?? BINANCE_MAKER_FEE_RATE;
  const feeRate = isMakerOrder ? makerFeeRate : takerFeeRate;
  const slipRate = isMakerOrder ? 0 : (doc.account.slippage_rate ?? BINANCE_MARKET_SLIPPAGE_RATE);

  let fillPrice: number;
  let totalFee: number;
  let totalSlip: number;
  let grossPnl: number;
  let netPnl: number;
  let pnlToWallet: number;

  if (isLiq) {
    fillPrice = pos.liq_price;
    const exitFee = closeQty * fillPrice * takerFeeRate;
    totalFee = entryFeeShare + exitFee;
    totalSlip = entrySlipShare;
    grossPnl = -marginReleased;
    pnlToWallet = -marginReleased;
    netPnl = -marginReleased - entryFeeShare;
  } else if (isMakerOrder) {
    // Limit order (Maker): exact limit fill price, ZERO exit slippage, Maker 0.02% fee!
    fillPrice = params.rawExitPrice;
    const exitFee = closeQty * fillPrice * feeRate;
    const pnlWithSlip = calcUnrealized(pos.side, pos.entry_price, fillPrice, closeQty);
    grossPnl = calcUnrealized(pos.side, pos.raw_entry_price, params.rawExitPrice, closeQty);
    totalFee = entryFeeShare + exitFee;
    totalSlip = entrySlipShare; // 0 exit slippage on Maker limit order
    pnlToWallet = Math.max(-marginReleased, pnlWithSlip - exitFee);
    netPnl = Math.max(-marginReleased - entryFeeShare, pnlWithSlip - totalFee);
  } else {
    // Market order (Taker): directional slippage + Taker 0.05% fee
    const sl = applyPaperSlippage(params.rawExitPrice, pos.side, false, slipRate);
    fillPrice = sl.fillPrice;
    const exitFee = closeQty * fillPrice * feeRate;
    const exitSlip = closeQty * sl.slipPerUnit;
    const pnlWithSlip = calcUnrealized(pos.side, pos.entry_price, fillPrice, closeQty);
    grossPnl = calcUnrealized(pos.side, pos.raw_entry_price, params.rawExitPrice, closeQty);
    totalFee = entryFeeShare + exitFee;
    totalSlip = entrySlipShare + exitSlip;
    pnlToWallet = Math.max(-marginReleased, pnlWithSlip - exitFee);
    netPnl = Math.max(-marginReleased - entryFeeShare, pnlWithSlip - totalFee);
  }

  doc.account.wallet_balance = Math.max(0, doc.account.wallet_balance + pnlToWallet);

  const roePct = marginReleased > 0 ? (netPnl / marginReleased) * 100 : 0;
  const riskUsd = Math.max(pos.initial_risk_r * closeQty, 1e-6);
  const rMultiple = netPnl / riskUsd;

  const trade: PaperTrade = {
    id: genId('TRD', pos.symbol),
    position_id: pos.id,
    symbol: pos.symbol,
    side: pos.side,
    leverage: pos.leverage,
    strategy: pos.origin_strategy,
    entry_regime: pos.entry_regime,
    exit_regime: params.exitRegime,
    opened_at: pos.opened_at,
    closed_at: ts,
    entry_price: pos.entry_price,
    exit_price: fillPrice,
    qty: closeQty,
    notional: closeQty * fillPrice,
    margin_released: marginReleased,
    fee: totalFee,
    slippage: totalSlip,
    gross_pnl: grossPnl,
    net_pnl: netPnl,
    roe_pct: roePct,
    r_multiple: rMultiple,
    close_reason: params.closeReason,
    is_partial: isPartial,
  };

  doc.trades.unshift(trade);
  if (doc.trades.length > 500) doc.trades.length = 500;

  if (isPartial) {
    pos.remaining_qty = Math.max(0, pos.remaining_qty - closeQty);
    pos.isolated_margin = Math.max(0, pos.isolated_margin - marginReleased);
    pos.entry_fee_remaining = Math.max(0, pos.entry_fee_remaining - entryFeeShare);
    pos.entry_slippage_remaining = Math.max(0, pos.entry_slippage_remaining - entrySlipShare);
    pos.updated_at = ts;
  } else {
    doc.positions.splice(idx, 1);
  }

  const closedTodayBj = beijingDateStr(ts);
  if (doc.account.daily_date_utc !== closedTodayBj) {
    const pre = recomputeAccountDerived(doc, ts);
    doc.account.daily_date_utc = closedTodayBj;
    doc.account.daily_start_equity = pre.total_equity;
    doc.account.daily_loss_locked = false;
    doc.account.daily_loss_locked_at = null;
  }
  const afterCloseAcct = recomputeAccountDerived(doc, ts);
  appendEquitySnapshot(doc, true, ts);

  const severity = isLiq ? 'CRITICAL' : netPnl >= 0 ? 'SUCCESS' : 'WARNING';
  const evType =
    params.eventType ?? (isLiq ? 'LIQUIDATION' : isPartial ? 'PARTIAL_CLOSE_1R' : 'AUTO_CLOSE');
  const closeStratLabel = formatPaperStrategyLabel(pos.origin_strategy);
  const titlePrefix =
    evType === 'TIME_PROFIT_EXIT'
      ? 'TIME_PROFIT_EXIT 6h正浮盈落袋'
      : evType === 'TIME_STOP'
        ? 'TIME_STOP 超时平仓'
        : isPartial
          ? '1.0R 强制平半仓'
          : isLiq
            ? '模拟强平'
            : '平仓成交';
  pushAlert(
    doc,
    evType,
    severity,
    pos.symbol,
    `${titlePrefix} ${pos.symbol} (${params.closeReason})`,
    `触发策略: ${closeStratLabel} | 平仓价 ${fillPrice.toFixed(4)} | 净盈亏 ${netPnl >= 0 ? '+' : '-'}$${Math.abs(netPnl).toFixed(2)} (${roePct >= 0 ? '+' : ''}${roePct.toFixed(2)}% ROE) | 费 $${totalFee.toFixed(2)}`,
    ts,
    pos.origin_strategy
  );

  // Immediately evaluate Beijing Time (UTC+8) daily realized loss circuit breaker after any close
  const dailyLimitPct = Math.max(
    0.5,
    afterCloseAcct.max_daily_loss_pct || PAPER_DAILY_REALIZED_LOSS_LIMIT_PCT
  );
  const realizedPct = afterCloseAcct.daily_realized_pnl_pct ?? 0;
  if (!doc.account.daily_loss_locked && realizedPct <= -dailyLimitPct) {
    doc.account.daily_loss_locked = true;
    doc.account.daily_loss_locked_at = ts;
    pushAlert(
      doc,
      'RISK_DAILY_LOSS_LOCK',
      'CRITICAL',
      'ACCOUNT',
      `触发单日亏损熔断 (-${dailyLimitPct.toFixed(1)}% · UTC+8)`,
      `北京时间 ${closedTodayBj} 当日已实现净盈亏 ${(afterCloseAcct.daily_realized_pnl_usd ?? 0).toFixed(2)} USDT (${realizedPct.toFixed(2)}%，基于 0 点净值 $${afterCloseAcct.daily_start_equity.toFixed(2)}) 达到 -${dailyLimitPct.toFixed(1)}% 熔断线，今日暂停新开仓（不影响已有持仓止盈/追踪止损/平仓），次日 00:00 (UTC+8) 自动解除。`,
      ts,
      'RISK_LOCKDOWN'
    );
  }
  doc.updated_at = ts;
  return { doc, trade };
}

export interface MarketFeedInput {
  symbol: string;
  markPrice: number;
  candles15m: Candle[];
  /** Latest 5-minute K-lines (ascending by timestamp) for intra-scan wick TP/SL matching */
  candles5m?: Candle[];
  /** Direct closed 1H exchange K-lines (>= 300 bars) for macro regime & EMA20/50 evaluation */
  candles1h?: Candle[];
  /** Direct closed 4H exchange K-lines (>= 300 bars) for macro regime & EMA20/50 evaluation */
  candles4h?: Candle[];
  activeRegime?: RegimeSnapshot;
}

const FIVE_MIN_MS = 5 * 60 * 1000;

interface MonitoringBar {
  timestamp: number;
  high: number;
  low: number;
  used5m: boolean;
}

/**
 * Resolves the chronological candle high/low range(s) to evaluate for TP/SL/Liq monitoring:
 * - Uses post-entry 5m K-lines overlapping `(prevScanAt, nowTs]` so intra-5m wicks ("插针") are never missed.
 * - Guards strictly `c.timestamp > max(opened_at, partial_tp_at)` so pre-entry breakout wicks or pre-breakeven lows
 *   can never falsely trigger SL/TP on the entry/partial-TP bar itself.
 * - Falls back cleanly to eligible 15m bar (for 24H replay) or scalar `markPrice` when no post-entry bar exists yet.
 */
function resolveMonitoringBars(
  pos: StoredPaperPosition,
  feed: MarketFeedInput,
  prevScanAt: number | null,
  nowTs: number
): MonitoringBar[] {
  const markPrice = feed.markPrice;
  const minValidBarOpenMs = Math.max(
    pos.opened_at,
    pos.partial_tp_at ?? 0,
    pos.breakeven_at ?? 0,
    pos.sl_updated_at ?? 0
  );
  const candles5m = feed.candles5m;

  if (Array.isArray(candles5m) && candles5m.length > 0) {
    const postEntryBars = candles5m.filter((c) => c.timestamp > minValidBarOpenMs);
    if (postEntryBars.length > 0) {
      let selected: Candle[];
      if (prevScanAt && prevScanAt > 0) {
        const sincePrev = postEntryBars.filter((c) => c.timestamp + FIVE_MIN_MS > prevScanAt);
        selected = sincePrev.length > 0 ? sincePrev.slice(-3) : [postEntryBars[postEntryBars.length - 1]];
      } else {
        selected = [postEntryBars[postEntryBars.length - 1]];
      }

      return selected.map((c, idx) => {
        const isLast = idx === selected.length - 1;
        return {
          timestamp: c.timestamp,
          high: isLast ? Math.max(c.high, markPrice) : c.high,
          low: isLast ? Math.min(c.low, markPrice) : c.low,
          used5m: true,
        };
      });
    }
    return [{ timestamp: nowTs, high: markPrice, low: markPrice, used5m: false }];
  }

  const latest15m = feed.candles15m[feed.candles15m.length - 1];
  if (latest15m && latest15m.timestamp > minValidBarOpenMs) {
    return [
      {
        timestamp: latest15m.timestamp,
        high: Math.max(latest15m.high, markPrice),
        low: Math.min(latest15m.low, markPrice),
        used5m: false,
      },
    ];
  }

  return [{ timestamp: nowTs, high: markPrice, low: markPrice, used5m: false }];
}

/**
 * Executes one complete pure-frontend Auto Paper Trading scan tick across all symbols.
 * Returns updated document + whether any meaningful trade/state mutation occurred (triggers cloud upload!).
 */
export function runLocalPaperScanCycle(
  inputDoc: PersistedPaperDoc,
  feeds: MarketFeedInput[],
  cfg: EngineConfig,
  overrideTsMs?: number
): {
  doc: PersistedPaperDoc;
  mutated: boolean;
  opened: number;
  partialClosed: number;
  closed: number;
  breakevenMoved: number;
  trailingUpdated: number;
  timeProfitExited: number;
  timeStopped: number;
  sameSideBlocked: number;
  highVolBlocked: number;
  cooldownBlocked: number;
} {
  let doc = cloneDoc(inputDoc);
  const prevScanAt = inputDoc.account.last_scan_at ?? null;
  const ts = overrideTsMs ?? Date.now();
  let mutated = false;
  let opened = 0;
  let partialClosed = 0;
  let closed = 0;
  let breakevenMoved = 0;
  let trailingUpdated = 0;
  let timeProfitExited = 0;
  let timeStopped = 0;
  let sameSideBlocked = 0;
  let highVolBlocked = 0;
  let cooldownBlocked = 0;

  // Roll Beijing Time (UTC+8) natural day tracker & auto-unlock daily circuit breaker at 00:00 UTC+8
  const todayBj = beijingDateStr(ts);
  if (doc.account.daily_date_utc !== todayBj) {
    const wasLocked = Boolean(doc.account.daily_loss_locked);
    const cur = recomputeAccountDerived(doc, ts);
    doc.account.daily_date_utc = todayBj;
    doc.account.daily_start_equity = cur.total_equity;
    doc.account.daily_loss_locked = false;
    doc.account.daily_loss_locked_at = null;
    if (wasLocked) {
      pushAlert(
        doc,
        'RISK_DAILY_LOSS_UNLOCK',
        'INFO',
        'ACCOUNT',
        '次日 00:00 (UTC+8) 自动解除单日亏损熔断',
        `已切换至北京时间新交易日 ${todayBj}，当日 0 点基准净值 $${cur.total_equity.toFixed(2)}，自动恢复新开仓权限。`,
        ts,
        'SYSTEM_CONTROL'
      );
    }
    mutated = true;
  }

  // Helper: evaluate & latch UTC+8 daily realized loss circuit breaker (never blocks Step 1 open-position management!)
  const checkAndLatchDailyBreaker = (): void => {
    const snapAcct = recomputeAccountDerived(doc, ts);
    const limitPct = Math.max(
      0.5,
      snapAcct.max_daily_loss_pct || PAPER_DAILY_REALIZED_LOSS_LIMIT_PCT
    );
    if (
      !doc.account.daily_loss_locked &&
      (snapAcct.daily_realized_pnl_pct ?? 0) <= -limitPct
    ) {
      doc.account.daily_loss_locked = true;
      doc.account.daily_loss_locked_at = ts;
      pushAlert(
        doc,
        'RISK_DAILY_LOSS_LOCK',
        'CRITICAL',
        'ACCOUNT',
        `触发单日亏损熔断 (-${limitPct.toFixed(1)}% · UTC+8)`,
        `北京时间 ${todayBj} 当日已实现净盈亏 ${(snapAcct.daily_realized_pnl_usd ?? 0).toFixed(2)} USDT (${(snapAcct.daily_realized_pnl_pct ?? 0).toFixed(2)}%，基于 0 点净值 $${snapAcct.daily_start_equity.toFixed(2)}) 达到 -${limitPct.toFixed(1)}% 熔断线，当日暂停新开仓（不影响已有持仓管理），次日 00:00 (UTC+8) 自动解除。`,
        ts,
        'RISK_LOCKDOWN'
      );
      mutated = true;
    }
  };
  checkAndLatchDailyBreaker();

  const feedMap = new Map<string, MarketFeedInput>();
  const regimeMap = new Map<string, RegimeSnapshot>();
  const microMap = new Map<
    string,
    { cur: ReturnType<typeof computeMicroIndicatorsSeries>[number]; prev: ReturnType<typeof computeMicroIndicatorsSeries>[number] | null }
  >();

  const groupSize: 4 | 16 = cfg.macroTimeframe === '4H' ? 16 : 4;
  const sigGroupSize = getSignalGroupSize(cfg.signalTimeframe);
  const cooldownDurationMs =
    Math.max(0, Math.round(cfg.stopLossCooldownBars ?? 3)) *
    getSignalBarDurationMs(cfg.signalTimeframe);
  if (!doc.symbol_cooldown_until) {
    doc.symbol_cooldown_until = {};
  }

  for (const f of feeds) {
    if (f.candles15m.length < 60) continue;
    feedMap.set(f.symbol, f);

    if (f.activeRegime) {
      regimeMap.set(f.symbol, f.activeRegime);
    } else {
      const directMacro = cfg.macroTimeframe === '4H' ? f.candles4h : f.candles1h;
      const macro =
        directMacro && directMacro.length > 0
          ? directMacro
          : aggregateCandles(f.candles15m, groupSize, { dropIncomplete: true, nowMs: ts });
      const { snapshots } = evaluateRegimeSeries(f.symbol, cfg.macroTimeframe, macro, cfg);
      const lastSnap =
        snapshots[snapshots.length - 1] ??
        createInsufficientDataSnapshot(f.symbol, cfg.macroTimeframe, ts, cfg, undefined, macro.length);
      regimeMap.set(f.symbol, lastSnap);
    }

    const tail15m = f.candles15m.slice(-Math.max(90, 90 * sigGroupSize));
    const sigCandles = aggregateCandles(tail15m, sigGroupSize);
    const micros = computeMicroIndicatorsSeries(sigCandles, cfg.breakoutLookbackBars);
    const cur = micros[micros.length - 1];
    const prev = micros[micros.length - 2] ?? null;
    if (cur) microMap.set(f.symbol, { cur, prev });
  }

  const autoEnabled = doc.account.auto_enabled;

  // Step 1: Monitor existing positions using 5m K-line high/low wick matching
  // - LONG: high >= tp triggers Take-Profit (Maker 0.02%, 0 slip at exact TP); low <= sl triggers Stop-Loss (Taker 0.05% at exact SL)
  // - SHORT: low <= tp triggers Take-Profit (Maker 0.02%, 0 slip at exact TP); high >= sl triggers Stop-Loss (Taker 0.05% at exact SL)
  // - Dual-hit on the SAME candle conservatively prioritizes Stop-Loss over Take-Profit
  const openIds = doc.positions.map((p) => p.id);
  for (const posId of openIds) {
    const pos = doc.positions.find((p) => p.id === posId);
    if (!pos) continue;
    const feed = feedMap.get(pos.symbol);
    if (!feed) continue;

    const markPrice = feed.markPrice;
    const regSnap = regimeMap.get(pos.symbol);
    const curRegime = regSnap?.regime ?? (pos.last_observed_regime as MarketRegime);

    pos.mark_price = markPrice;
    pos.updated_at = ts;

    if (!autoEnabled) {
      pos.highest_price = Math.max(pos.highest_price, markPrice);
      pos.lowest_price = Math.min(pos.lowest_price, markPrice);
      continue;
    }

    // Old position protection across regime switch (High-Vol 1.0xATR stop tightening disabled so breakouts can run)
    if (pos.last_observed_regime !== curRegime) {
      pos.regime_switch_protected_count += 1;
      pos.last_observed_regime = curRegime;
      mutated = true;
    }

    const monitorBars = resolveMonitoringBars(pos, feed, prevScanAt, ts);
    for (const bar of monitorBars) {
      const curPos = doc.positions.find((p) => p.id === posId);
      if (!curPos) break;

      const barHigh = bar.high;
      const barLow = bar.low;

      // 1. Check Simulated Liquidation FIRST
      const liqHit =
        (curPos.side === 'LONG' && barLow <= curPos.liq_price) ||
        (curPos.side === 'SHORT' && barHigh >= curPos.liq_price);
      if (liqHit) {
        const res = closePaperPosition(doc, {
          positionId: curPos.id,
          rawExitPrice: curPos.liq_price,
          exitRegime: curRegime,
          closeReason: '触发预估强平价 (逐仓强平)',
          closeRatio: 1.0,
          isLiquidation: true,
          timestampMs: ts,
        });
        doc = res.doc;
        if (res.trade) {
          if (cooldownDurationMs > 0) {
            if (!doc.symbol_cooldown_until) doc.symbol_cooldown_until = {};
            doc.symbol_cooldown_until[curPos.symbol] = ts + cooldownDurationMs;
          }
          closed++;
          mutated = true;
        }
        break;
      }

      // Pre-evaluate TP hit on the SAME candle so we can detect & annotate conservative dual-hit resolution
      // Tier 2 (1.0R): Forced 50% half-close for dynamic positions (no rigid fixed TP)
      let halfCloseTrigger: number | null = null;
      let sameBarHalfCloseHit = false;
      if (curPos.take_profit === null && !curPos.partial_tp_done) {
        halfCloseTrigger =
          curPos.side === 'LONG'
            ? curPos.entry_price + PAPER_HALF_CLOSE_TRIGGER_R * curPos.initial_risk_r
            : curPos.entry_price - PAPER_HALF_CLOSE_TRIGGER_R * curPos.initial_risk_r;
        sameBarHalfCloseHit =
          (curPos.side === 'LONG' && barHigh >= halfCloseTrigger) ||
          (curPos.side === 'SHORT' && barLow <= halfCloseTrigger);
      }
      const sameBarFixedTpHit =
        curPos.take_profit !== null &&
        ((curPos.side === 'LONG' && barHigh >= curPos.take_profit) ||
          (curPos.side === 'SHORT' && barLow <= curPos.take_profit));
      const sameBarTpHit = sameBarHalfCloseHit || sameBarFixedTpHit;

      // 2. Check Stop-Loss / 0.6R Breakeven / +0.3R Floor / Tight Trailing Stop (ALWAYS prioritized conservatively over TP if same bar hits both!)
      const slHit =
        (curPos.side === 'LONG' && barLow <= curPos.current_stop_loss) ||
        (curPos.side === 'SHORT' && barHigh >= curPos.current_stop_loss);
      if (slHit) {
        const floor03R = calcHalfCloseFloorPrice(
          curPos.side,
          curPos.entry_price,
          curPos.initial_risk_r
        );
        const slBeyondFloor03R =
          curPos.side === 'LONG'
            ? curPos.current_stop_loss > floor03R * 1.0001
            : curPos.current_stop_loss < floor03R * 0.9999;

        let reason = '触发初始止损';
        if (curPos.tightened_by_high_vol) {
          reason = `高危波动收紧止损 (${cfg.highVolTightenAtr}×ATR)`;
        } else if (curPos.trailing_active && slBeyondFloor03R) {
          const rMultShow = curPos.trailing_r_mult ?? PAPER_TRAILING_PULLBACK_R;
          const peakRShow = curPos.trailing_peak_r ?? 0;
          reason =
            peakRShow > 0
              ? `追踪锁利平仓 (最高+${peakRShow.toFixed(2)}R回撤${rMultShow}R)`
              : `追踪锁利平仓 (回撤${rMultShow}R)`;
        } else if (curPos.partial_tp_done) {
          reason = '1.0R平半仓底线止盈 (+0.3R 锁利)';
        } else if (curPos.breakeven_armed) {
          reason = '0.6R保本保护止损 (+0.15% 费率缓冲)';
        }
        const isWickOnlySl =
          (curPos.side === 'LONG' && markPrice > curPos.current_stop_loss) ||
          (curPos.side === 'SHORT' && markPrice < curPos.current_stop_loss);
        if (sameBarTpHit) {
          reason += '（同K线同时触及止盈/止损·保守优先止损）';
        } else if (bar.used5m && isWickOnlySl) {
          reason += '（5m插针触发·按止损价结算）';
        }
        // Settle directly at configured stop-loss price (not bounced markPrice) with Taker 0.05% fee + market slippage
        const res = closePaperPosition(doc, {
          positionId: curPos.id,
          rawExitPrice: curPos.current_stop_loss,
          exitRegime: curRegime,
          closeReason: reason,
          closeRatio: 1.0,
          orderType: 'TAKER',
          timestampMs: ts,
        });
        doc = res.doc;
        if (res.trade) {
          // Record stop-loss cooldown only on net-losing stop-outs (never penalize profitable breakeven/floor/trailing lock-ins)
          if (res.trade.net_pnl < 0 && cooldownDurationMs > 0) {
            if (!doc.symbol_cooldown_until) doc.symbol_cooldown_until = {};
            doc.symbol_cooldown_until[curPos.symbol] = ts + cooldownDurationMs;
          }
          closed++;
          mutated = true;
        }
        break;
      }

      // 3. Check Tier 2 Take-Profit (1.0R Forced 50% Half-Close + Raise Remaining 50% SL Floor to +0.3R) OR Fixed TP:
      //    Settles directly at configured TP price with Maker 0.02% fee & ZERO slippage!
      if (sameBarHalfCloseHit && halfCloseTrigger !== null) {
        const isWickOnlyTp =
          (curPos.side === 'LONG' && markPrice < halfCloseTrigger) ||
          (curPos.side === 'SHORT' && markPrice > halfCloseTrigger);
        const tpTag = bar.used5m && isWickOnlyTp ? ' · 5m插针触发' : '';
        const res = closePaperPosition(doc, {
          positionId: curPos.id,
          rawExitPrice: halfCloseTrigger,
          exitRegime: curRegime,
          closeReason: `1.0R 强制平半仓 (50% · Maker${tpTag}) + 剩余止损抬至 +0.3R`,
          closeRatio: PAPER_HALF_CLOSE_RATIO,
          orderType: 'MAKER',
          timestampMs: ts,
        });
        doc = res.doc;
        const updatedPos = doc.positions.find((p) => p.id === curPos.id);
        if (updatedPos) {
          const bePrice = calcBreakevenProtectedPrice(updatedPos.side, updatedPos.entry_price);
          const floor03R = calcHalfCloseFloorPrice(
            updatedPos.side,
            updatedPos.entry_price,
            updatedPos.initial_risk_r
          );
          updatedPos.partial_tp_done = true;
          updatedPos.partial_tp_price = halfCloseTrigger;
          updatedPos.partial_tp_at = bar.timestamp;
          updatedPos.breakeven_armed = true;
          updatedPos.breakeven_price = bePrice;
          updatedPos.breakeven_at = updatedPos.breakeven_at ?? bar.timestamp;
          updatedPos.current_stop_loss =
            updatedPos.side === 'LONG'
              ? Math.max(updatedPos.current_stop_loss, floor03R)
              : Math.min(updatedPos.current_stop_loss, floor03R);
          updatedPos.sl_updated_at = bar.timestamp;
          updatedPos.profit_protection_stage = 'HALF_CLOSED_1R';
          updatedPos.updated_at = ts;
        }
        partialClosed++;
        mutated = true;
      } else if (sameBarFixedTpHit && curPos.take_profit !== null) {
        const baseReason =
          curPos.origin_strategy === 'BOLLINGER_RSI_MEAN_REVERSION'
            ? `布林带${cfg.rangeTakeProfitMode === 'OPPOSITE_BAND' ? '对侧轨' : '中轨'}固定止盈`
            : '极端费率均线回归止盈';
        const isWickOnlyFixedTp =
          (curPos.side === 'LONG' && markPrice < curPos.take_profit) ||
          (curPos.side === 'SHORT' && markPrice > curPos.take_profit);
        const reason =
          bar.used5m && isWickOnlyFixedTp
            ? `${baseReason}（Maker · 5m插针触发）`
            : `${baseReason}（Maker）`;
        const res = closePaperPosition(doc, {
          positionId: curPos.id,
          rawExitPrice: curPos.take_profit,
          exitRegime: curRegime,
          closeReason: reason,
          closeRatio: 1.0,
          orderType: 'MAKER',
          timestampMs: ts,
        });
        doc = res.doc;
        if (res.trade) {
          closed++;
          mutated = true;
        }
        break;
      }

      // 4. Update 5m Peak/Trough Extremes & Apply Tiered Profit-Locking:
      //    - Tier 1 (0.6R): Move SL to entry + 0.15% fee buffer
      //    - Tier 3a (1.2R..2.0R): Activate trailing stop with 0.35R pullback from peak/trough
      //    - Tier 3b (> 2.0R): Tighten trailing stop pullback to 0.25R from peak/trough
      //    Runs STRICTLY AFTER checking SL on this bar (zero retroactive same-bar lookahead!)
      const livePos = doc.positions.find((p) => p.id === posId);
      if (livePos) {
        const prevHigh = livePos.highest_price;
        const prevLow = livePos.lowest_price;
        livePos.highest_price = Math.max(livePos.highest_price, barHigh);
        livePos.lowest_price = Math.min(livePos.lowest_price, barLow);
        const peakPrice = livePos.side === 'LONG' ? livePos.highest_price : livePos.lowest_price;
        const riskR = Math.max(livePos.initial_risk_r, 1e-9);
        const peakFavorable =
          livePos.side === 'LONG'
            ? livePos.highest_price - livePos.entry_price
            : livePos.entry_price - livePos.lowest_price;
        const peakR = peakFavorable / riskR;
        livePos.trailing_peak_price = peakPrice;
        livePos.trailing_peak_r = Math.max(0, Number(peakR.toFixed(3)));
        if (livePos.highest_price !== prevHigh || livePos.lowest_price !== prevLow) {
          mutated = true;
        }

        const bePrice = calcBreakevenProtectedPrice(livePos.side, livePos.entry_price);
        const floor03R = calcHalfCloseFloorPrice(
          livePos.side,
          livePos.entry_price,
          livePos.initial_risk_r
        );

        // Tier 1: 0.6R Early Auto-Breakeven (+0.15% fee buffer)
        if (!livePos.breakeven_armed && peakR >= PAPER_BREAKEVEN_TRIGGER_R) {
          const improved =
            livePos.side === 'LONG'
              ? bePrice > livePos.current_stop_loss
              : bePrice < livePos.current_stop_loss;
          if (improved) {
            livePos.current_stop_loss = bePrice;
            livePos.sl_updated_at = bar.timestamp;
          }
          livePos.breakeven_armed = true;
          livePos.breakeven_price = bePrice;
          livePos.breakeven_at = bar.timestamp;
          if (!livePos.partial_tp_done && !livePos.trailing_active) {
            livePos.profit_protection_stage = 'BREAKEVEN_0_6R';
          }
          livePos.updated_at = ts;
          breakevenMoved++;
          mutated = true;
          pushAlert(
            doc,
            'PROFIT_PROTECT_BREAKEVEN',
            'SUCCESS',
            livePos.symbol,
            `0.6R 提前推保本 ${livePos.symbol} (0.6R保本)`,
            `触发策略: ${formatPaperStrategyLabel(livePos.origin_strategy)} | 5m极值浮盈已达 +${peakR.toFixed(2)}R，止损已移至保护价 ${livePos.current_stop_loss.toFixed(4)}（含 +0.15% 手续费缓冲）`,
            ts,
            livePos.origin_strategy
          );
        }

        // Tier 3: Tight Trailing Stop (1.2R -> 0.35R pullback; > 2.0R -> 0.25R pullback)
        if (livePos.trailing_active || peakR >= PAPER_TRAILING_TRIGGER_R) {
          const isSuperTight = peakR > PAPER_TRAILING_TIGHT_TRIGGER_R;
          const activePullbackR = isSuperTight
            ? PAPER_TRAILING_TIGHT_PULLBACK_R
            : PAPER_TRAILING_PULLBACK_R;
          const nextStage: ProfitProtectionStage = isSuperTight ? 'TRAILING_2R' : 'TRAILING_1_2R';
          const trailDist = activePullbackR * livePos.initial_risk_r;
          const floorBase = livePos.partial_tp_done ? floor03R : bePrice;

          if (!livePos.trailing_active || livePos.trailing_r_mult !== activePullbackR) {
            livePos.trailing_active = true;
            livePos.trailing_r_mult = activePullbackR;
            livePos.trailing_atr_mult = null;
            livePos.breakeven_armed = true;
            livePos.breakeven_price = bePrice;
            livePos.profit_protection_stage = nextStage;
            livePos.updated_at = ts;
            mutated = true;
          }

          if (livePos.side === 'LONG') {
            const cand = Math.max(floorBase, livePos.highest_price - trailDist);
            if (cand > livePos.current_stop_loss + 1e-12) {
              livePos.current_stop_loss = cand;
              livePos.sl_updated_at = bar.timestamp;
              livePos.profit_protection_stage = nextStage;
              livePos.updated_at = ts;
              trailingUpdated++;
              mutated = true;
            }
          } else {
            const cand = Math.min(floorBase, livePos.lowest_price + trailDist);
            if (cand < livePos.current_stop_loss - 1e-12) {
              livePos.current_stop_loss = cand;
              livePos.sl_updated_at = bar.timestamp;
              livePos.profit_protection_stage = nextStage;
              livePos.updated_at = ts;
              trailingUpdated++;
              mutated = true;
            }
          }
        }
      }
    }

    // 5. Tier 4: Dual Time-Exit Protection:
    //    - Held > 6h AND currently in positive unrealized profit -> market close to lock profit (TIME_PROFIT_EXIT)
    //    - Held > 12h (negative or flat unrealized PnL) -> time-stop auto-exit (TIME_STOP)
    const postBarPos = doc.positions.find((p) => p.id === posId);
    if (postBarPos) {
      const heldMs = ts - postBarPos.opened_at;
      const heldHours = heldMs / 3_600_000;
      const liveUnrealPnl = calcUnrealized(
        postBarPos.side,
        postBarPos.entry_price,
        markPrice,
        postBarPos.remaining_qty
      );
      if (heldMs > PAPER_TIME_PROFIT_EXIT_MS && liveUnrealPnl > 0) {
        const res = closePaperPosition(doc, {
          positionId: postBarPos.id,
          rawExitPrice: markPrice,
          exitRegime: curRegime,
          closeReason: `TIME_PROFIT_EXIT (持仓超 ${PAPER_TIME_PROFIT_EXIT_HOURS}h 正浮盈落袋 · 已持仓 ${heldHours.toFixed(1)}h)`,
          closeRatio: 1.0,
          orderType: 'TAKER',
          eventType: 'TIME_PROFIT_EXIT',
          timestampMs: ts,
        });
        doc = res.doc;
        if (res.trade) {
          closed++;
          timeProfitExited++;
          mutated = true;
        }
      } else if (heldMs > PAPER_TIME_STOP_MS) {
        const res = closePaperPosition(doc, {
          positionId: postBarPos.id,
          rawExitPrice: markPrice,
          exitRegime: curRegime,
          closeReason: `TIME_STOP (持仓超过 ${PAPER_TIME_STOP_HOURS}h 自动平仓 · 已持仓 ${heldHours.toFixed(1)}h)`,
          closeRatio: 1.0,
          orderType: 'TAKER',
          eventType: 'TIME_STOP',
          timestampMs: ts,
        });
        doc = res.doc;
        if (res.trade) {
          if (res.trade.net_pnl < 0 && cooldownDurationMs > 0) {
            if (!doc.symbol_cooldown_until) doc.symbol_cooldown_until = {};
            doc.symbol_cooldown_until[postBarPos.symbol] = ts + cooldownDurationMs;
          }
          closed++;
          timeStopped++;
          mutated = true;
        }
      }
    }
  }

  // Post-Step-1 Beijing Time (UTC+8) Realized Daily Loss Circuit Breaker check
  // (Step 1 above ALWAYS runs for open positions even during circuit breaker so TP/trailing/SL/TIME_STOP are never impaired!)
  checkAndLatchDailyBreaker();

  // Step 2: Pure Volume Breakout Momentum Auto-Entry with Correlation Risk Controls:
  // - Suspended completely if daily realized loss circuit breaker (`daily_loss_locked`) is active (resets at 00:00 UTC+8)
  // - Collects all signals first, then ranks per direction (LONG / SHORT) by signal strength score & volume ratio descending
  // - Caps each direction independently at `max_same_side_positions` (default 3 LONG / 3 SHORT; total unlimited, 1 per symbol)
  const sigBarMs = getSignalBarDurationMs(cfg.signalTimeframe);
  if (autoEnabled && !doc.account.daily_loss_locked) {
    const maxSameSide = Math.max(
      1,
      Math.round(doc.account.max_same_side_positions ?? PAPER_MAX_SAME_SIDE_POSITIONS)
    );

    interface RankedCandidate {
      symbol: string;
      sig: SignalCandidate;
      regSnap: RegimeSnapshot;
      feed: MarketFeedInput;
      volumeRatio: number;
      score: number;
    }

    const candidatesBySide: Record<'LONG' | 'SHORT', RankedCandidate[]> = {
      LONG: [],
      SHORT: [],
    };

    for (const [sym, regSnap] of regimeMap.entries()) {
      if (doc.positions.some((p) => p.symbol === sym)) continue;

      const microEntry = microMap.get(sym);
      const feed = feedMap.get(sym);
      if (!microEntry || !feed) continue;

      const sig: SignalCandidate | null = evaluateBreakoutMomentumSignal(
        microEntry.cur,
        microEntry.prev,
        regSnap.indicators,
        'NONE',
        cfg
      );

      if (!sig) continue;

      // Single-symbol Stop-Loss Cooldown guard (configurable; default 3 signal bars)
      const cooldownUntil = doc.symbol_cooldown_until?.[sym] ?? 0;
      if (cooldownUntil > ts) {
        cooldownBlocked++;
        const remMin = Math.max(1, Math.ceil((cooldownUntil - ts) / 60_000));
        if (!hasRecentAlert(doc, 'RISK_COOLDOWN_BLOCKED', sym, ts, sigBarMs)) {
          pushAlert(
            doc,
            'RISK_COOLDOWN_BLOCKED',
            'WARNING',
            sym,
            `止损冷却拦截：${sym} 剩余约 ${remMin} 分钟`,
            `触发策略: 止损冷却期防打损 | 已拦截 ${formatPaperStrategyLabel(sig.strategy)} ${sig.side === 'LONG' ? '做多' : '做空'} 信号（止损后冷却 ${cfg.stopLossCooldownBars ?? 3} 根 ${cfg.signalTimeframe || '15m'} K线）`,
            ts,
            'STOP_LOSS_COOLDOWN'
          );
          mutated = true;
        }
        continue;
      }

      const volumeRatio = sig.volumeRatio ?? microEntry.cur.volumeRatio ?? 0;
      const score = sig.signalScore ?? Number((volumeRatio * 10).toFixed(2));
      candidatesBySide[sig.side].push({
        symbol: sym,
        sig,
        regSnap,
        feed,
        volumeRatio,
        score,
      });
    }

    for (const side of ['LONG', 'SHORT'] as const) {
      const sideCandidates = candidatesBySide[side];
      if (sideCandidates.length === 0) continue;

      // Rank candidates from strongest to weakest (signalScore desc, then volumeRatio desc)
      sideCandidates.sort(
        (a, b) =>
          b.score - a.score ||
          b.volumeRatio - a.volumeRatio ||
          a.symbol.localeCompare(b.symbol)
      );

      const openOnSide = doc.positions.filter((p) => p.side === side).length;
      const remainingSlots = Math.max(0, maxSameSide - openOnSide);

      if (remainingSlots <= 0) {
        sameSideBlocked += sideCandidates.length;
        const sideCn = side === 'LONG' ? '做多(LONG)' : '做空(SHORT)';
        const syms = sideCandidates
          .map((c) => `${c.symbol}(${c.volumeRatio.toFixed(1)}×)`)
          .join(', ');
        if (!hasRecentAlert(doc, 'RISK_SAME_SIDE_CAP', side, ts, sigBarMs)) {
          pushAlert(
            doc,
            'RISK_SAME_SIDE_CAP',
            'WARNING',
            side,
            `同向持仓上限拦截：${sideCn} 已满 (${openOnSide}/${maxSameSide})`,
            `触发策略: 相关性风控 | 当前${sideCn}持仓已达上限 ${openOnSide}/${maxSameSide}，已拦截 ${sideCandidates.length} 个同向信号: ${syms}`,
            ts,
            'RISK_LOCKDOWN'
          );
          mutated = true;
        }
        continue;
      }

      let filledThisSide = 0;
      const chosenList: RankedCandidate[] = [];
      const skippedWeak: RankedCandidate[] = [];

      for (const cand of sideCandidates) {
        if (filledThisSide >= remainingSlots) {
          skippedWeak.push(cand);
          continue;
        }
        const openRes = openPaperPosition(doc, {
          symbol: cand.symbol,
          side: cand.sig.side,
          rawPrice: cand.feed.markPrice,
          stopLoss: cand.sig.stopLoss,
          takeProfit: cand.sig.takeProfit,
          originStrategy: cand.sig.strategy,
          entryRegime: cand.regSnap.regime,
          sizeMultiplier: cand.sig.sizeMultiplier,
          reason: `${cand.sig.reason} [择优评分 ${cand.score.toFixed(1)}]`,
          timestampMs: ts,
        });
        doc = openRes.doc;
        if (openRes.position) {
          opened++;
          filledThisSide++;
          chosenList.push(cand);
          mutated = true;
        } else if (openRes.error && (openRes.error.includes('上限') || openRes.error.includes('保证金不足') || openRes.error.includes('熔断'))) {
          mutated = true;
        }
      }

      if (skippedWeak.length > 0) {
        sameSideBlocked += skippedWeak.length;
        const sideCn = side === 'LONG' ? '做多(LONG)' : '做空(SHORT)';
        const chosenText = chosenList
          .map((c) => `${c.symbol}(${c.volumeRatio.toFixed(1)}×/分${c.score.toFixed(1)})`)
          .join(', ');
        const skippedText = skippedWeak
          .map((c) => `${c.symbol}(${c.volumeRatio.toFixed(1)}×/分${c.score.toFixed(1)})`)
          .join(', ');
        pushAlert(
          doc,
          'RISK_SAME_SIDE_RANK_SKIP',
          'INFO',
          side,
          `同向择优排序：${sideCn} 优先开仓 ${chosenList.length} 个，跳过 ${skippedWeak.length} 个弱信号`,
          `触发策略: 相关性择优风控 | ${sideCn}持仓 ${openOnSide + filledThisSide}/${maxSameSide} | 已择优开仓: ${chosenText || '无'} | 已跳过较弱跟风信号: ${skippedText}`,
          ts,
          'RISK_LOCKDOWN'
        );
        mutated = true;
      }
    }
  }

  const nextScanCount = Math.max(doc.scan_count || 0, doc.account.total_scans || 0, doc.account.scan_count || 0) + 1;
  doc.scan_count = nextScanCount;
  doc.account.last_scan_at = ts;
  doc.account.total_scans = nextScanCount;
  doc.account.scan_count = nextScanCount;
  recomputeAccountDerived(doc, ts);
  appendEquitySnapshot(doc, mutated, ts);
  const tfLabel = cfg.signalTimeframe || '15m';
  const protectParts: string[] = [];
  if (breakevenMoved > 0) protectParts.push(`0.6R保本 ${breakevenMoved}`);
  if (trailingUpdated > 0) protectParts.push(`追踪锁利 ${trailingUpdated}`);
  if (timeProfitExited > 0) protectParts.push(`TIME_PROFIT_EXIT ${timeProfitExited}`);
  if (timeStopped > 0) protectParts.push(`TIME_STOP ${timeStopped}`);
  if (sameSideBlocked > 0) protectParts.push(`同向拦截 ${sameSideBlocked}`);
  if (cooldownBlocked > 0) protectParts.push(`冷却拦截 ${cooldownBlocked}`);
  if (doc.account.daily_loss_locked) protectParts.push('单日熔断中');
  doc.last_scan_summary = `纯放量突破动量(${tfLabel}) | 扫描 ${regimeMap.size} 标的 | 新开 ${opened} | 1.0R平半 ${partialClosed} | 平仓 ${closed}${protectParts.length > 0 ? ` | ${protectParts.join(' · ')}` : ''}`;
  if (mutated) {
    doc.updated_at = ts;
  }

  return {
    doc,
    mutated,
    opened,
    partialClosed,
    closed,
    breakevenMoved,
    trailingUpdated,
    timeProfitExited,
    timeStopped,
    sameSideBlocked,
    highVolBlocked,
    cooldownBlocked,
  };
}

/**
 * Replays the last N (default 96 = 24H) real Binance 15m bars cleanly in the browser
 * through the exact pure-frontend Paper Trading Engine.
 */
export function replayRecentLocalPaperWindow(
  inputDoc: PersistedPaperDoc,
  feeds: MarketFeedInput[],
  cfg: EngineConfig,
  bars = 96
): { doc: PersistedPaperDoc; opened: number; partialClosed: number; closed: number } {
  const valid = feeds.filter((f) => f.candles15m.length >= 120);
  if (valid.length === 0) {
    return { doc: inputDoc, opened: 0, partialClosed: 0, closed: 0 };
  }
  const minLen = Math.min(...valid.map((f) => f.candles15m.length));
  const startIdx = Math.max(80, minLen - Math.min(bars, 144));

  let doc = cloneDoc(inputDoc);
  let totalOpened = 0;
  let totalPartial = 0;
  let totalClosed = 0;

  for (let i = startIdx; i < minLen; i++) {
    const stepFeeds: MarketFeedInput[] = valid.map((f) => {
      const sliced = f.candles15m.slice(0, i + 1);
      const cutoffTs = sliced[sliced.length - 1].timestamp;
      return {
        symbol: f.symbol,
        markPrice: sliced[sliced.length - 1].close,
        candles15m: sliced,
        candles1h: f.candles1h?.filter((c) => c.timestamp + 60 * 60 * 1000 <= cutoffTs),
        candles4h: f.candles4h?.filter((c) => c.timestamp + 4 * 60 * 60 * 1000 <= cutoffTs),
      };
    });
    const stepTs = Math.max(...stepFeeds.map((sf) => sf.candles15m[sf.candles15m.length - 1].timestamp));
    const step = runLocalPaperScanCycle(doc, stepFeeds, cfg, stepTs);
    doc = step.doc;
    totalOpened += step.opened;
    totalPartial += step.partialClosed;
    totalClosed += step.closed;
  }

  doc.updated_at = Date.now();
  return { doc, opened: totalOpened, partialClosed: totalPartial, closed: totalClosed };
}
