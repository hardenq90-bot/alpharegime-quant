import {
  aggregateCandles,
  computeMicroIndicatorsSeries,
  getSignalBarDurationMs,
  getSignalGroupSize,
} from './indicators.ts';
import { evaluateRegimeSeries } from './regimeDetector.ts';
import {
  evaluateBreakoutMomentumSignal,
  evaluateExtremeFundingReversalSignal,
} from './strategies.ts';
import { DEFAULT_ENGINE_CONFIG } from './types.ts';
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
} from '../services/paperApi.ts';

export interface StoredPaperPosition extends PaperPosition {
  highest_price: number;
  lowest_price: number;
  entry_fee_remaining: number;
  entry_slippage_remaining: number;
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

function utcDateStr(tsMs: number): string {
  return new Date(tsMs).toISOString().slice(0, 10);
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
    taker_fee_rate: 0.0005, // 0.05%
    slippage_rate: 0.0005, // 0.05%
    maintenance_margin_rate: 0.005,
    max_daily_loss_pct: 5.0,
    max_concurrent_positions: 5,
    scan_interval_sec: 10,
    auto_enabled: true,
    daily_date_utc: utcDateStr(now),
    daily_start_equity: bal,
    daily_loss_locked: false,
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
      return '放量突破动量 (EMA20/50)';
    case 'EXTREME_FUNDING_REVERSAL':
      return '极端费率反转 (可选50%仓)';
    case 'RISK_LOCKDOWN':
      return '高危波动风控熔断';
    case 'STOP_LOSS_COOLDOWN':
      return '止损冷却期防打损';
    case 'CASH_FLAT':
      return '震荡空仓观望';
    case 'BOLLINGER_RSI_MEAN_REVERSION':
      return '布林带+RSI回归 (历史)';
    case 'SYSTEM_CONTROL':
      return '系统控制';
    default:
      return strategy ? strategy : '动态风控趋势路由';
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

export function recomputeAccountDerived(doc: PersistedPaperDoc): PaperAccount {
  const used_margin = doc.positions.reduce((s, p) => s + p.isolated_margin, 0);
  const unrealized_pnl = doc.positions.reduce(
    (s, p) => s + calcUnrealized(p.side, p.entry_price, p.mark_price, p.remaining_qty),
    0
  );
  const wallet_balance = doc.account.wallet_balance;
  const available_balance = Math.max(0, wallet_balance - used_margin);
  const total_equity = wallet_balance + unrealized_pnl;
  const initial = Math.max(1, doc.account.initial_balance);
  const total_return_pct = ((total_equity - initial) / initial) * 100;
  const dailyStart = doc.account.daily_start_equity || initial;
  const daily_pnl_usd = total_equity - dailyStart;
  const daily_pnl_pct = dailyStart > 0 ? (daily_pnl_usd / dailyStart) * 100 : 0;

  // Refresh enriched fields on each open position
  for (const p of doc.positions) {
    const upnl = calcUnrealized(p.side, p.entry_price, p.mark_price, p.remaining_qty);
    p.notional = p.remaining_qty * p.mark_price;
    p.unrealized_pnl = upnl;
    p.unrealized_roe_pct = p.isolated_margin > 0 ? (upnl / p.isolated_margin) * 100 : 0;
    p.remaining_ratio_pct = p.initial_qty > 0 ? (p.remaining_qty / p.initial_qty) * 100 : 100;
    p.margin_share_pct = total_equity > 0 ? (p.isolated_margin / total_equity) * 100 : 0;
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
    trades: copy.trades.slice(0, 100),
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

  // 1. No duplicate symbol
  if (doc.positions.some((p) => p.symbol === params.symbol)) {
    return { doc, position: null, error: '该币种已有持仓' };
  }

  // 2. Hard max concurrent positions limit (default <= 5)
  const stratLabel = formatPaperStrategyLabel(params.originStrategy);
  const maxPos = Math.min(5, Math.max(1, doc.account.max_concurrent_positions));
  if (doc.positions.length >= maxPos) {
    const msg = `触发策略: ${stratLabel} | 当前同时持仓数已达上限 (${doc.positions.length}/${maxPos})，已拦截 ${params.symbol} 新开仓请求`;
    pushAlert(
      doc,
      'RISK_ENTRY_BLOCKED',
      'WARNING',
      params.symbol,
      `开仓风控拦截：${params.symbol} (持仓数上限)`,
      msg,
      ts,
      params.originStrategy
    );
    doc.updated_at = ts;
    return { doc, position: null, error: msg };
  }

  // 3. High volatility lockdown
  if (params.entryRegime === 'HIGH_VOLATILITY') {
    const msg = `${params.symbol} 处于高危波动状态，全局锁仓禁止开新单（已拦截 ${stratLabel} 信号）`;
    pushAlert(
      doc,
      'RISK_ENTRY_BLOCKED',
      'WARNING',
      params.symbol,
      `开仓风控拦截：${params.symbol} (高危熔断)`,
      msg,
      ts,
      'RISK_LOCKDOWN'
    );
    doc.updated_at = ts;
    return { doc, position: null, error: msg };
  }

  // 4. Daily max loss guard
  const acct = recomputeAccountDerived(doc);
  if (acct.daily_loss_locked || acct.daily_pnl_pct <= -acct.max_daily_loss_pct) {
    if (!acct.daily_loss_locked) {
      doc.account.daily_loss_locked = true;
      pushAlert(
        doc,
        'RISK_DAILY_LOSS_LOCK',
        'CRITICAL',
        'ACCOUNT',
        '触发单日最大亏损风控熔断',
        `当日浮盈亏 ${acct.daily_pnl_pct.toFixed(2)}% 达到 -${acct.max_daily_loss_pct.toFixed(1)}% 上限，已自动停止今日新开仓。`,
        ts,
        'RISK_LOCKDOWN'
      );
      doc.updated_at = ts;
    }
    return { doc, position: null, error: '触发单日最大亏损上限' };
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

  // Hard single-order isolated margin cap: <= 20% normal, <= 10% for EXTREME_SENTIMENT
  const configuredCap = Math.min(20.0, acct.max_position_margin_pct || 20.0);
  const effectiveCap =
    params.entryRegime === 'EXTREME_SENTIMENT'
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
    trailing_atr_mult: null,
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

  const closeQty = isPartial ? pos.remaining_qty * ratio : pos.remaining_qty;
  const marginReleased = isPartial ? pos.isolated_margin * ratio : pos.isolated_margin;
  const entryFeeShare = isPartial ? pos.entry_fee_remaining * ratio : pos.entry_fee_remaining;
  const entrySlipShare = isPartial ? pos.entry_slippage_remaining * ratio : pos.entry_slippage_remaining;

  const feeRate = doc.account.taker_fee_rate;
  const slipRate = doc.account.slippage_rate;

  let fillPrice: number;
  let totalFee: number;
  let totalSlip: number;
  let grossPnl: number;
  let netPnl: number;
  let pnlToWallet: number;

  if (isLiq) {
    fillPrice = pos.liq_price;
    const exitFee = closeQty * fillPrice * feeRate;
    totalFee = entryFeeShare + exitFee;
    totalSlip = entrySlipShare;
    grossPnl = -marginReleased;
    pnlToWallet = -marginReleased;
    netPnl = -marginReleased - entryFeeShare;
  } else {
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
  if (doc.trades.length > 300) doc.trades.length = 300;

  if (isPartial) {
    pos.remaining_qty = Math.max(0, pos.remaining_qty - closeQty);
    pos.isolated_margin = Math.max(0, pos.isolated_margin - marginReleased);
    pos.entry_fee_remaining = Math.max(0, pos.entry_fee_remaining - entryFeeShare);
    pos.entry_slippage_remaining = Math.max(0, pos.entry_slippage_remaining - entrySlipShare);
    pos.updated_at = ts;
  } else {
    doc.positions.splice(idx, 1);
  }

  recomputeAccountDerived(doc);
  appendEquitySnapshot(doc, true, ts);

  const severity = isLiq ? 'CRITICAL' : netPnl >= 0 ? 'SUCCESS' : 'WARNING';
  const evType = isLiq ? 'LIQUIDATION' : isPartial ? 'PARTIAL_CLOSE_1_5R' : 'AUTO_CLOSE';
  const closeStratLabel = formatPaperStrategyLabel(pos.origin_strategy);
  pushAlert(
    doc,
    evType,
    severity,
    pos.symbol,
    `${isPartial ? '部分减仓' : isLiq ? '模拟强平' : '平仓成交'} ${pos.symbol} (${params.closeReason})`,
    `触发策略: ${closeStratLabel} | 平仓价 ${fillPrice.toFixed(4)} | 净盈亏 ${netPnl >= 0 ? '+' : '-'}$${Math.abs(netPnl).toFixed(2)} (${roePct >= 0 ? '+' : ''}${roePct.toFixed(2)}% ROE) | 费 $${totalFee.toFixed(2)}`,
    ts,
    pos.origin_strategy
  );
  doc.updated_at = ts;
  return { doc, trade };
}

export interface MarketFeedInput {
  symbol: string;
  markPrice: number;
  candles15m: Candle[];
  activeRegime?: RegimeSnapshot;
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
  highVolBlocked: number;
  cooldownBlocked: number;
} {
  let doc = cloneDoc(inputDoc);
  const ts = overrideTsMs ?? Date.now();
  let mutated = false;
  let opened = 0;
  let partialClosed = 0;
  let closed = 0;
  let highVolBlocked = 0;
  let cooldownBlocked = 0;

  // Roll UTC daily tracker
  const todayUtc = utcDateStr(ts);
  if (doc.account.daily_date_utc !== todayUtc) {
    const cur = recomputeAccountDerived(doc);
    doc.account.daily_date_utc = todayUtc;
    doc.account.daily_start_equity = cur.total_equity;
    doc.account.daily_loss_locked = false;
    mutated = true;
  }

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
      const macro = aggregateCandles(f.candles15m, groupSize);
      const { snapshots } = evaluateRegimeSeries(f.symbol, cfg.macroTimeframe, macro, cfg);
      const lastSnap = snapshots[snapshots.length - 1];
      if (lastSnap) regimeMap.set(f.symbol, lastSnap);
    }

    const tail15m = f.candles15m.slice(-Math.max(90, 90 * sigGroupSize));
    const sigCandles = aggregateCandles(tail15m, sigGroupSize);
    const micros = computeMicroIndicatorsSeries(sigCandles, cfg.breakoutLookbackBars);
    const cur = micros[micros.length - 1];
    const prev = micros[micros.length - 2] ?? null;
    if (cur) microMap.set(f.symbol, { cur, prev });
  }

  const autoEnabled = doc.account.auto_enabled;

  // Step 1: Monitor existing positions
  const openIds = doc.positions.map((p) => p.id);
  for (const posId of openIds) {
    const pos = doc.positions.find((p) => p.id === posId);
    if (!pos) continue;
    const feed = feedMap.get(pos.symbol);
    if (!feed) continue;

    const markPrice = feed.markPrice;
    const latestBar = feed.candles15m[feed.candles15m.length - 1];
    const regSnap = regimeMap.get(pos.symbol);
    const curRegime = regSnap?.regime ?? (pos.last_observed_regime as MarketRegime);
    const microEntry = microMap.get(pos.symbol);
    const atr15m = microEntry?.cur.atr14 ?? markPrice * 0.005;

    pos.mark_price = markPrice;
    pos.highest_price = Math.max(pos.highest_price, markPrice, latestBar.high);
    pos.lowest_price = Math.min(pos.lowest_price, markPrice, latestBar.low);
    pos.updated_at = ts;

    if (!autoEnabled) continue;

    // Old position protection across regime switch
    if (pos.last_observed_regime !== curRegime) {
      pos.regime_switch_protected_count += 1;
      pos.last_observed_regime = curRegime;
      mutated = true;
    }

    // High volatility: tighten trailing stop to 1.0x ATR without market liquidation
    if (curRegime === 'HIGH_VOLATILITY') {
      const tightMult = cfg.highVolTightenAtr;
      const dist = tightMult * atr15m;
      const tightStop =
        pos.side === 'LONG'
          ? Math.max(pos.current_stop_loss, pos.highest_price - dist)
          : Math.min(pos.current_stop_loss, pos.lowest_price + dist);

      const firstTight = !pos.tightened_by_high_vol;
      pos.trailing_atr_mult = tightMult;
      if (firstTight || Math.abs(tightStop - pos.current_stop_loss) > 1e-8) {
        pos.tightened_by_high_vol = true;
        pos.current_stop_loss = tightStop;
        mutated = true;
        if (firstTight) {
          pushAlert(
            doc,
            'RISK_HIGH_VOL_TIGHTEN',
            'WARNING',
            pos.symbol,
            `高危波动熔断：${pos.symbol} 止损收紧至 ${tightMult.toFixed(1)}×ATR`,
            `原持仓策略: ${formatPaperStrategyLabel(pos.origin_strategy)} | 旧持仓不强平，移动止损自动收紧至 ${tightStop.toFixed(4)}，同时全局锁定新开仓。`,
            ts,
            'RISK_LOCKDOWN'
          );
        }
      }
    }

    // Check Simulated Liquidation FIRST
    const liqHit =
      (pos.side === 'LONG' && markPrice <= pos.liq_price) ||
      (pos.side === 'SHORT' && markPrice >= pos.liq_price);
    if (liqHit) {
      const res = closePaperPosition(doc, {
        positionId: pos.id,
        rawExitPrice: pos.liq_price,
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
          doc.symbol_cooldown_until[pos.symbol] = ts + cooldownDurationMs;
        }
        closed++;
        mutated = true;
      }
      continue;
    }

    // Check Stop-Loss / Trailing Stop
    const slHit =
      (pos.side === 'LONG' && markPrice <= pos.current_stop_loss) ||
      (pos.side === 'SHORT' && markPrice >= pos.current_stop_loss);
    if (slHit) {
      let reason = '触发初始止损';
      if (pos.tightened_by_high_vol) {
        reason = `高危波动收紧止损 (${cfg.highVolTightenAtr}×ATR)`;
      } else if (pos.partial_tp_done) {
        reason =
          Math.abs(pos.current_stop_loss - pos.entry_price) <= pos.entry_price * 0.0008
            ? '保本止损触发'
            : `ATR 移动止盈 (${pos.trailing_atr_mult ?? cfg.breakoutTrailingAtr}×ATR)`;
      }
      const res = closePaperPosition(doc, {
        positionId: pos.id,
        rawExitPrice: markPrice,
        exitRegime: curRegime,
        closeReason: reason,
        closeRatio: 1.0,
        timestampMs: ts,
      });
      doc = res.doc;
      if (res.trade) {
        // Record stop-loss cooldown on losing / initial stop-outs (prevents repeated whipsaw entries)
        if ((!pos.partial_tp_done || res.trade.net_pnl < 0) && cooldownDurationMs > 0) {
          if (!doc.symbol_cooldown_until) doc.symbol_cooldown_until = {};
          doc.symbol_cooldown_until[pos.symbol] = ts + cooldownDurationMs;
        }
        closed++;
        mutated = true;
      }
      continue;
    }

    // Check 1.5R Partial Take-Profit (40% close + breakeven + 2.0x ATR trailing)
    if (pos.origin_strategy === 'BREAKOUT_MOMENTUM' && !pos.partial_tp_done) {
      const rMult = cfg.breakoutPartialTpR;
      const closeRatio = cfg.breakoutPartialCloseRatio;
      const triggerP =
        pos.side === 'LONG'
          ? pos.entry_price + rMult * pos.initial_risk_r
          : pos.entry_price - rMult * pos.initial_risk_r;
      const reached =
        (pos.side === 'LONG' && markPrice >= triggerP) ||
        (pos.side === 'SHORT' && markPrice <= triggerP);
      if (reached) {
        const res = closePaperPosition(doc, {
          positionId: pos.id,
          rawExitPrice: markPrice,
          exitRegime: curRegime,
          closeReason: `${rMult.toFixed(1)}R 减仓 (${Math.round(closeRatio * 100)}%) + 止损移至保本`,
          closeRatio,
          timestampMs: ts,
        });
        doc = res.doc;
        const updatedPos = doc.positions.find((p) => p.id === pos.id);
        if (updatedPos) {
          updatedPos.partial_tp_done = true;
          updatedPos.partial_tp_price = markPrice;
          updatedPos.current_stop_loss =
            updatedPos.side === 'LONG'
              ? Math.max(updatedPos.current_stop_loss, updatedPos.entry_price)
              : Math.min(updatedPos.current_stop_loss, updatedPos.entry_price);
          updatedPos.trailing_atr_mult = updatedPos.tightened_by_high_vol
            ? cfg.highVolTightenAtr
            : cfg.breakoutTrailingAtr;
          updatedPos.updated_at = ts;
        }
        partialClosed++;
        mutated = true;
      }
    } else if (pos.take_profit !== null) {
      // Fixed Target Take-Profit (Bollinger+RSI / Extreme Reversal)
      const tpHit =
        (pos.side === 'LONG' && markPrice >= pos.take_profit) ||
        (pos.side === 'SHORT' && markPrice <= pos.take_profit);
      if (tpHit) {
        const reason =
          pos.origin_strategy === 'BOLLINGER_RSI_MEAN_REVERSION'
            ? `布林带${cfg.rangeTakeProfitMode === 'OPPOSITE_BAND' ? '对侧轨' : '中轨'}固定止盈`
            : '极端费率均线回归止盈';
        const res = closePaperPosition(doc, {
          positionId: pos.id,
          rawExitPrice: markPrice,
          exitRegime: curRegime,
          closeReason: reason,
          closeRatio: 1.0,
          timestampMs: ts,
        });
        doc = res.doc;
        if (res.trade) {
          closed++;
          mutated = true;
        }
        continue;
      }
    }

    // Ratchet trailing stop if active
    const livePos = doc.positions.find((p) => p.id === pos.id);
    if (livePos && livePos.trailing_atr_mult !== null && atr15m > 0) {
      const trailDist = livePos.trailing_atr_mult * atr15m;
      if (livePos.side === 'LONG') {
        const cand = livePos.highest_price - trailDist;
        if (cand > livePos.current_stop_loss) {
          livePos.current_stop_loss = cand;
          mutated = true;
        }
      } else {
        const cand = livePos.lowest_price + trailDist;
        if (cand < livePos.current_stop_loss) {
          livePos.current_stop_loss = cand;
          mutated = true;
        }
      }
    }
  }

  // Step 2: Auto-Entry scan across symbols when enabled
  // Rule: HIGH_VOLATILITY locked; Stop-Loss Cooldown enforced; RANGING stays CASH/FLAT unless
  //       zero-lag Volume Breakout Momentum fires aligned with macro EMA20/EMA50;
  //       Bollinger+RSI removed; Extreme Funding Reversal optional (default OFF).
  const sigBarMs = getSignalBarDurationMs(cfg.signalTimeframe);
  if (autoEnabled) {
    for (const [sym, regSnap] of regimeMap.entries()) {
      if (doc.positions.some((p) => p.symbol === sym)) continue;

      const microEntry = microMap.get(sym);
      const feed = feedMap.get(sym);
      if (!microEntry || !feed) continue;

      // Priority 1: HIGH_VOLATILITY zero-delay lockdown (audit if a candidate signal was intercepted)
      if (regSnap.regime === 'HIGH_VOLATILITY' || regSnap.entryLocked) {
        const blockedByHv = evaluateBreakoutMomentumSignal(
          microEntry.cur,
          microEntry.prev,
          regSnap.indicators,
          'NONE',
          cfg
        );
        if (blockedByHv) {
          highVolBlocked++;
          if (!hasRecentAlert(doc, 'RISK_HIGH_VOL_BLOCKED', sym, ts, sigBarMs)) {
            pushAlert(
              doc,
              'RISK_HIGH_VOL_BLOCKED',
              'WARNING',
              sym,
              `高危波动锁仓拦截：${sym} ${blockedByHv.side === 'LONG' ? '做多' : '做空'}`,
              `触发策略: 高危波动风控熔断 | 已拦截 ${formatPaperStrategyLabel(blockedByHv.strategy)} 信号（${regSnap.triggerReason}）`,
              ts,
              'RISK_LOCKDOWN'
            );
            mutated = true;
          }
        }
        continue;
      }

      // Compute candidate signal: optional Extreme Reversal (if toggled ON) else zero-lag Breakout Momentum
      let sig: SignalCandidate | null = null;
      if (regSnap.regime === 'EXTREME_SENTIMENT' && cfg.enableExtremeReversal) {
        sig = evaluateExtremeFundingReversalSignal(
          microEntry.cur,
          microEntry.prev,
          regSnap,
          cfg,
          false
        );
      } else {
        sig = evaluateBreakoutMomentumSignal(
          microEntry.cur,
          microEntry.prev,
          regSnap.indicators,
          regSnap.trendDirection,
          cfg
        );
      }

      if (!sig) continue;

      // Single-symbol Stop-Loss Cooldown guard (default 3 signal bars)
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
            `触发策略: 止损冷却期防打损 | 已拦截 ${formatPaperStrategyLabel(sig.strategy)} ${sig.side === 'LONG' ? '做多' : '做空'} 信号（止损后冷却 ${cfg.stopLossCooldownBars ?? 3} 根 ${cfg.signalTimeframe || '15m'} K线，防假突破反复打损）`,
            ts,
            'STOP_LOSS_COOLDOWN'
          );
          mutated = true;
        }
        continue;
      }

      const openRes = openPaperPosition(doc, {
        symbol: sym,
        side: sig.side,
        rawPrice: feed.markPrice,
        stopLoss: sig.stopLoss,
        takeProfit: sig.takeProfit,
        originStrategy: sig.strategy,
        entryRegime: regSnap.regime,
        sizeMultiplier: sig.sizeMultiplier,
        reason: sig.reason,
        timestampMs: ts,
      });
      doc = openRes.doc;
      if (openRes.position) {
        opened++;
        mutated = true;
      } else if (openRes.error && (openRes.error.includes('上限') || openRes.error.includes('保证金不足'))) {
        mutated = true; // Blocked alert persisted
      }
    }
  }

  const nextScanCount = Math.max(doc.scan_count || 0, doc.account.total_scans || 0, doc.account.scan_count || 0) + 1;
  doc.scan_count = nextScanCount;
  doc.account.last_scan_at = ts;
  doc.account.total_scans = nextScanCount;
  doc.account.scan_count = nextScanCount;
  recomputeAccountDerived(doc);
  appendEquitySnapshot(doc, mutated, ts);
  const tfLabel = cfg.signalTimeframe || '15m';
  const guardTags: string[] = [];
  if (highVolBlocked > 0) guardTags.push(`高危拦截 ${highVolBlocked}`);
  if (cooldownBlocked > 0) guardTags.push(`冷却拦截 ${cooldownBlocked}`);
  doc.last_scan_summary = `动态风控趋势路由(${tfLabel}·震荡空仓) | 扫描 ${regimeMap.size} 标的 | 新开 ${opened} | 1.5R减仓 ${partialClosed} | 平仓 ${closed}${guardTags.length > 0 ? ` | ${guardTags.join(' · ')}` : ''}`;
  if (mutated) {
    doc.updated_at = ts;
  }

  return { doc, mutated, opened, partialClosed, closed, highVolBlocked, cooldownBlocked };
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
      return {
        symbol: f.symbol,
        markPrice: sliced[sliced.length - 1].close,
        candles15m: sliced,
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
