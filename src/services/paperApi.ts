import type { EngineConfig } from '../engine/types.ts';

export interface PaperAccount {
  initial_balance: number;
  wallet_balance: number;
  available_balance: number;
  used_margin: number;
  unrealized_pnl: number;
  total_equity: number;
  total_return_pct: number;
  daily_pnl_usd: number;
  daily_pnl_pct: number;
  leverage: number;
  risk_per_trade_pct: number;
  max_position_margin_pct: number;
  taker_fee_rate: number;
  maker_fee_rate: number;
  slippage_rate: number;
  maintenance_margin_rate: number;
  max_daily_loss_pct: number;
  max_concurrent_positions: number;
  /** Correlation risk cap: max concurrent positions allowed in the SAME direction (LONG <= 3, SHORT <= 3) */
  max_same_side_positions?: number;
  /** Persisted live count of open LONG positions */
  long_positions_count?: number;
  /** Persisted live count of open SHORT positions */
  short_positions_count?: number;
  scan_interval_sec: number;
  auto_enabled: boolean;
  /** Active trading calendar date in Beijing Time (UTC+8, 'YYYY-MM-DD') */
  daily_date_utc: string;
  daily_start_equity: number;
  /** Realized net PnL (after fees & slippage) closed on active Beijing Time day (USDT) */
  daily_realized_pnl_usd?: number;
  /** Realized net PnL % relative to Beijing 00:00 daily_start_equity */
  daily_realized_pnl_pct?: number;
  daily_loss_locked: boolean;
  /** Timestamp (Unix ms) when daily realized loss circuit breaker tripped */
  daily_loss_locked_at?: number | null;
  last_scan_at: number | null;
  total_scans: number;
  scan_count: number;
  webhook_enabled: boolean;
  webhook_url: string;
  sound_enabled: boolean;
  desktop_notify_enabled: boolean;
}

export interface PaperStats {
  total_trades: number;
  winning_trades: number;
  losing_trades: number;
  win_rate_pct: number;
  avg_win: number;
  avg_loss: number;
  profit_loss_ratio: number;
  max_drawdown_pct: number;
  total_fees: number;
  total_slippage: number;
  realized_net_pnl: number;
}

export type ProfitProtectionStage =
  | 'NONE'
  | 'BREAKEVEN_0_6R'
  | 'HALF_CLOSED_1R'
  | 'TRAILING_1_2R'
  | 'TRAILING_2R';

export interface PaperPosition {
  id: string;
  symbol: string;
  side: 'LONG' | 'SHORT';
  origin_strategy: string;
  entry_regime: string;
  last_observed_regime: string;
  leverage: number;
  entry_price: number;
  raw_entry_price: number;
  mark_price: number;
  initial_qty: number;
  remaining_qty: number;
  notional: number;
  isolated_margin: number;
  liq_price: number;
  initial_stop_loss: number;
  current_stop_loss: number;
  initial_risk_r: number;
  take_profit: number | null;
  partial_tp_done: boolean;
  partial_tp_price: number | null;
  trailing_atr_mult: number | null;
  /** Tier 1 (0.6R): true once stop-loss has moved to entry +/- 0.15% fee buffer */
  breakeven_armed?: boolean;
  /** Exact breakeven protected price (entry * (1 +/- 0.0015)) */
  breakeven_price?: number | null;
  /** Bar open timestamp when 0.6R auto-breakeven fired */
  breakeven_at?: number | null;
  /** Bar open timestamp when dynamic SL last moved favorably (prevents same-bar pre-pump false SL triggers) */
  sl_updated_at?: number | null;
  /** Tier 3 (1.2R / >2.0R): true once tight R-pullback trailing stop (0.35R -> 0.25R) is active */
  trailing_active?: boolean;
  /** Active trailing pullback R multiplier (0.35R at 1.2R..2.0R; tightened to 0.25R above 2.0R) */
  trailing_r_mult?: number | null;
  /** Highest (LONG) or Lowest (SHORT) favorable extreme recorded since entry */
  trailing_peak_price?: number | null;
  /** Peak favorable unrealized R multiple reached since entry */
  trailing_peak_r?: number | null;
  /** Live profit protection stage persisted to Supabase for UI display */
  profit_protection_stage?: ProfitProtectionStage;
  tightened_by_high_vol: boolean;
  regime_switch_protected_count: number;
  unrealized_pnl: number;
  unrealized_roe_pct: number;
  remaining_ratio_pct: number;
  margin_share_pct: number;
  size_multiplier: number;
  entry_reason: string;
  opened_at: number;
  updated_at: number;
}

export interface PaperTrade {
  id: string;
  position_id: string;
  symbol: string;
  side: 'LONG' | 'SHORT';
  leverage: number;
  strategy: string;
  entry_regime: string;
  exit_regime: string;
  opened_at: number;
  closed_at: number;
  entry_price: number;
  exit_price: number;
  qty: number;
  notional: number;
  margin_released: number;
  fee: number;
  slippage: number;
  gross_pnl: number;
  net_pnl: number;
  roe_pct: number;
  r_multiple: number;
  close_reason: string;
  is_partial: boolean;
}

export interface PaperEquitySnapshot {
  id: number;
  timestamp: number;
  total_equity: number;
  wallet_balance: number;
  unrealized_pnl: number;
  used_margin: number;
  open_positions_count: number;
}

export interface PaperAlert {
  id: number;
  created_at: number;
  event_type: string;
  severity: 'INFO' | 'SUCCESS' | 'WARNING' | 'CRITICAL' | string;
  symbol: string;
  strategy?: string;
  strategy_label?: string;
  title: string;
  message: string;
  webhook_status: string;
}

export interface PaperStateResponse {
  account: PaperAccount;
  stats: PaperStats;
  positions: PaperPosition[];
  trades: PaperTrade[];
  equity_snapshots: PaperEquitySnapshot[];
  alerts: PaperAlert[];
  last_scan_summary: string;
  server_time_ms: number;
  replay_summary?: {
    bars_replayed: number;
    opened: number;
    partial_closed: number;
    closed: number;
  };
}

async function apiJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const errBody = await res.json();
      if (errBody?.detail) detail = String(errBody.detail);
    } catch {
      // ignore
    }
    throw new Error(detail);
  }
  return (await res.json()) as T;
}

export function fetchPaperState(): Promise<PaperStateResponse> {
  return apiJson<PaperStateResponse>('/api/paper/state');
}

export function toggleAutoPaper(enabled: boolean): Promise<PaperStateResponse> {
  return apiJson<PaperStateResponse>('/api/paper/toggle', {
    method: 'POST',
    body: JSON.stringify({ enabled }),
  });
}

export function updatePaperConfig(
  patch: Partial<
    Pick<
      PaperAccount,
      | 'initial_balance'
      | 'leverage'
      | 'risk_per_trade_pct'
      | 'max_position_margin_pct'
      | 'taker_fee_rate'
      | 'maker_fee_rate'
      | 'slippage_rate'
      | 'max_daily_loss_pct'
      | 'max_concurrent_positions'
      | 'max_same_side_positions'
      | 'scan_interval_sec'
      | 'webhook_enabled'
      | 'webhook_url'
      | 'sound_enabled'
      | 'desktop_notify_enabled'
    >
  >
): Promise<PaperStateResponse> {
  return apiJson<PaperStateResponse>('/api/paper/config', {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export function syncEngineConfigToBackend(engineConfig: EngineConfig): Promise<unknown> {
  return apiJson('/api/paper/engine-config', {
    method: 'PATCH',
    body: JSON.stringify({ engine_config: engineConfig }),
  });
}

export function resetPaperAccount(initialBalance?: number): Promise<PaperStateResponse> {
  return apiJson<PaperStateResponse>('/api/paper/reset', {
    method: 'POST',
    body: JSON.stringify(
      initialBalance !== undefined ? { initial_balance: initialBalance } : {}
    ),
  });
}

export function triggerScanNow(): Promise<PaperStateResponse> {
  return apiJson<PaperStateResponse>('/api/paper/scan-now', {
    method: 'POST',
  });
}

export function manualClosePaperPosition(positionId: string): Promise<PaperStateResponse> {
  return apiJson<PaperStateResponse>(`/api/paper/positions/${encodeURIComponent(positionId)}/close`, {
    method: 'POST',
  });
}

export function sendTestAlert(): Promise<{ status: string; alert: PaperAlert }> {
  return apiJson('/api/paper/alerts/test', {
    method: 'POST',
  });
}

export function replayRecentWindow(bars = 96): Promise<PaperStateResponse> {
  return apiJson<PaperStateResponse>(`/api/paper/replay-recent?bars=${bars}`, {
    method: 'POST',
  });
}

/** Synthesizes clean institutional notification tones via Web Audio API (no external mp3 required). */
export function playAlertSound(severity: string): void {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;

    const notes =
      severity === 'CRITICAL'
        ? [880, 622, 880]
        : severity === 'SUCCESS'
          ? [523.25, 659.25, 783.99]
          : severity === 'WARNING'
            ? [440, 392]
            : [587.33, 783.99];

    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = severity === 'CRITICAL' ? 'sawtooth' : 'sine';
      osc.frequency.setValueAtTime(freq, now + idx * 0.11);
      gain.gain.setValueAtTime(0.001, now + idx * 0.11);
      gain.gain.exponentialRampToValueAtTime(0.08, now + idx * 0.11 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.11 + 0.18);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.11);
      osc.stop(now + idx * 0.11 + 0.2);
    });
  } catch {
    // Ignore autoplay restriction before user interaction
  }
}

export function sendDesktopNotification(title: string, body: string): void {
  try {
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      new Notification(title, { body });
    }
  } catch {
    // Ignore in unsupported browser environments
  }
}
