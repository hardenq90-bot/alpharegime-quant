import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  Bot,
  CheckCircle2,
  FastForward,
  Lock,
  Power,
  RefreshCw,
  RotateCcw,
  Save,
  Send,
  ShieldAlert,
  ShieldCheck,
  TrendingUp,
  Volume2,
  Wallet,
  XCircle,
} from 'lucide-react';
import type {
  PaperAccount,
  PaperStateResponse,
} from '../services/paperApi.ts';
import type { CloudSyncStatus } from '../services/paperCloudSync.ts';
import {
  PAPER_BREAKEVEN_TRIGGER_R,
  PAPER_DAILY_REALIZED_LOSS_LIMIT_PCT,
  PAPER_HALF_CLOSE_TRIGGER_R,
  PAPER_MAX_SAME_SIDE_POSITIONS,
  PAPER_TIME_PROFIT_EXIT_HOURS,
  PAPER_TIME_STOP_HOURS,
  PAPER_TRAILING_PULLBACK_R,
  PAPER_TRAILING_TIGHT_PULLBACK_R,
  PAPER_TRAILING_TRIGGER_R,
  resolveProfitProtectionStage,
} from '../engine/localPaperEngine.ts';
import type { MarketRegime, SignalTimeframe } from '../engine/types.ts';
import { formatPrice, RegimeBadge } from './RegimeBadge.tsx';
import { DailyPnlSection } from './DailyPnlSection.tsx';

interface PaperTradingViewProps {
  paperState: PaperStateResponse | null;
  backendError: string | null;
  busyAction: string | null;
  isCloudLoaded: boolean;
  cloudHydrationError: string | null;
  isNonLiveData: boolean;
  signalTimeframe: SignalTimeframe;
  cloudSyncStatus: CloudSyncStatus;
  onSyncNow: () => void;
  onToggleAuto: (enabled: boolean) => void;
  onUpdateConfig: (patch: Partial<PaperAccount>, noticeText?: string) => void;
  onResetAccount: (initialBalance: number, confirmedReset: boolean) => void;
  onScanNow: () => void;
  onManualClose: (positionId: string) => void;
  onSendTestAlert: () => void;
  onReplayRecent: () => void;
}

const STRATEGY_CN: Record<string, string> = {
  BREAKOUT_MOMENTUM: '放量突破动量',
  CASH_FLAT: '观望',
  BOLLINGER_RSI_MEAN_REVERSION: '布林带+RSI回归 (历史)',
  EXTREME_FUNDING_REVERSAL: '极端费率反转 (已关闭)',
  RISK_LOCKDOWN: '账户风控保护',
  STOP_LOSS_COOLDOWN: '止损冷却期防打损',
  SYSTEM_CONTROL: '系统控制',
};

function resolveAlertStrategyBadge(
  al: {
    strategy?: string;
    strategy_label?: string;
    event_type: string;
    symbol: string;
    created_at: number;
    title: string;
    message: string;
  },
  positions: Array<{ symbol: string; origin_strategy: string; opened_at: number }>,
  trades: Array<{ symbol: string; strategy: string; opened_at: number; closed_at: number }>
): { label: string; cls: string } {
  const matchedPos =
    !al.strategy && al.symbol
      ? positions.find((p) => p.symbol === al.symbol)
      : undefined;
  const matchedTrade =
    !al.strategy && !matchedPos && al.symbol
      ? trades.find((t) => t.symbol === al.symbol)
      : undefined;

  const code =
    al.strategy ??
    (al.event_type === 'RISK_HIGH_VOL_TIGHTEN' ||
    al.event_type === 'RISK_HIGH_VOL_BLOCKED' ||
    al.event_type === 'RISK_DAILY_LOSS_LOCK'
      ? 'RISK_LOCKDOWN'
      : al.event_type === 'RISK_COOLDOWN_BLOCKED'
        ? 'STOP_LOSS_COOLDOWN'
        : al.event_type === 'AUTO_TOGGLE' ||
            al.event_type === 'ACCOUNT_RESET' ||
            al.event_type === 'TEST_NOTIFICATION'
          ? 'SYSTEM_CONTROL'
          : matchedPos?.origin_strategy ??
            matchedTrade?.strategy ??
            (al.title.includes('放量突破') || al.message.includes('放量突破')
              ? 'BREAKOUT_MOMENTUM'
              : al.title.includes('布林') || al.message.includes('布林')
                ? 'BOLLINGER_RSI_MEAN_REVERSION'
                : al.title.includes('极端') || al.message.includes('极端费率')
                  ? 'EXTREME_FUNDING_REVERSAL'
                  : 'DYNAMIC_ROUTER'));

  const label =
    al.strategy_label ??
    STRATEGY_CN[code] ??
    (code === 'DYNAMIC_ROUTER' ? '放量突破动量' : code);

  if (code === 'BREAKOUT_MOMENTUM') {
    return {
      label,
      cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35',
    };
  }
  if (code === 'RISK_LOCKDOWN') {
    return {
      label,
      cls: 'bg-rose-500/15 text-rose-300 border-rose-500/35',
    };
  }
  if (code === 'STOP_LOSS_COOLDOWN' || code === 'BOLLINGER_RSI_MEAN_REVERSION') {
    return {
      label,
      cls: 'bg-amber-500/15 text-amber-300 border-amber-500/35',
    };
  }
  if (code === 'EXTREME_FUNDING_REVERSAL') {
    return {
      label,
      cls: 'bg-purple-500/15 text-purple-300 border-purple-500/35',
    };
  }
  return {
    label,
    cls: 'bg-slate-800 text-slate-300 border-slate-700',
  };
}

function fmtTime(ts: number): string {
  return new Date(ts).toISOString().slice(5, 19).replace('T', ' ');
}

export const PaperTradingView: React.FC<PaperTradingViewProps> = ({
  paperState,
  backendError,
  busyAction,
  isCloudLoaded,
  cloudHydrationError,
  isNonLiveData,
  signalTimeframe,
  cloudSyncStatus,
  onSyncNow,
  onToggleAuto,
  onUpdateConfig,
  onResetAccount,
  onScanNow,
  onManualClose,
  onSendTestAlert,
  onReplayRecent,
}) => {
  const acct = paperState?.account;
  const stats = paperState?.stats;
  const positions = paperState?.positions ?? [];
  const trades = paperState?.trades ?? [];
  const snapshots = paperState?.equity_snapshots ?? [];
  const alerts = paperState?.alerts ?? [];

  const [initialInput, setInitialInput] = useState<string>(
    String(acct?.initial_balance ?? 10000)
  );
  const [leverageInput, setLeverageInput] = useState<string>(String(acct?.leverage ?? 5));
  const [riskPctInput, setRiskPctInput] = useState<string>(
    String(acct?.risk_per_trade_pct ?? 1.5)
  );
  const [maxSameSideInput, setMaxSameSideInput] = useState<string>(
    String(acct?.max_same_side_positions ?? PAPER_MAX_SAME_SIDE_POSITIONS)
  );
  const [maxDailyLossInput, setMaxDailyLossInput] = useState<string>(
    String(acct?.max_daily_loss_pct ?? PAPER_DAILY_REALIZED_LOSS_LIMIT_PCT)
  );
  const [webhookUrlInput, setWebhookUrlInput] = useState<string>(acct?.webhook_url ?? '');
  const [resetModalOpen, setResetModalOpen] = useState<boolean>(false);
  const [hoverSnapIdx, setHoverSnapIdx] = useState<number | null>(null);
  const [notifyPerm, setNotifyPerm] = useState<string>(
    typeof Notification !== 'undefined' ? Notification.permission : 'unsupported'
  );

  // Keep draft form fields synced when authoritative cloud account updates
  React.useEffect(() => {
    if (acct) {
      setInitialInput(String(acct.initial_balance));
      setLeverageInput(String(acct.leverage));
      setRiskPctInput(String(acct.risk_per_trade_pct));
      setMaxSameSideInput(String(acct.max_same_side_positions ?? PAPER_MAX_SAME_SIDE_POSITIONS));
      setMaxDailyLossInput(String(acct.max_daily_loss_pct));
      setWebhookUrlInput(acct.webhook_url || '');
    }
  }, [
    acct?.initial_balance,
    acct?.leverage,
    acct?.risk_per_trade_pct,
    acct?.max_same_side_positions,
    acct?.max_daily_loss_pct,
    acct?.webhook_url,
  ]);

  const writesLocked = !isCloudLoaded || busyAction !== null;
  const pendingResetBalance = Math.max(100, Number(initialInput) || 10000);
  const currentMaxSameSide = acct?.max_same_side_positions ?? PAPER_MAX_SAME_SIDE_POSITIONS;
  const riskDraftDirty = Boolean(
    acct &&
      (Number(leverageInput) !== acct.leverage ||
        Number(riskPctInput) !== acct.risk_per_trade_pct ||
        Number(maxSameSideInput) !== currentMaxSameSide ||
        Number(maxDailyLossInput) !== acct.max_daily_loss_pct)
  );

  const handleSaveRiskSettings = () => {
    const leverage = Math.max(1, Math.min(25, Math.round(Number(leverageInput) || 5)));
    const risk_per_trade_pct = Math.max(0.2, Math.min(10, Number(riskPctInput) || 1.5));
    const max_same_side_positions = Math.max(
      1,
      Math.min(10, Math.round(Number(maxSameSideInput) || PAPER_MAX_SAME_SIDE_POSITIONS))
    );
    const max_daily_loss_pct = Math.max(
      0.5,
      Math.min(30, Number(maxDailyLossInput) || PAPER_DAILY_REALIZED_LOSS_LIMIT_PCT)
    );
    onUpdateConfig(
      {
        leverage,
        risk_per_trade_pct,
        max_concurrent_positions: 0,
        max_same_side_positions,
        max_daily_loss_pct,
      },
      `已保存风控参数：${leverage}× 杠杆 · 单笔风险 ${risk_per_trade_pct}% · 同向上限 ${max_same_side_positions} · 单日熔断 -${max_daily_loss_pct}% (UTC+8)`
    );
  };

  const requestDesktopPermission = async () => {
    if (typeof Notification === 'undefined') return;
    const perm = await Notification.requestPermission();
    setNotifyPerm(perm);
    if (perm === 'granted') {
      onUpdateConfig({ desktop_notify_enabled: true });
    }
  };

  // Equity SVG geometry
  const eqChart = useMemo(() => {
    const pts = snapshots.length > 0 ? snapshots : [];
    const base = acct?.initial_balance ?? 10000;
    let mn = base;
    let mx = base;
    for (const s of pts) {
      if (s.total_equity < mn) mn = s.total_equity;
      if (s.total_equity > mx) mx = s.total_equity;
    }
    const span = Math.max(mx - mn, base * 0.01);
    return {
      pts,
      minY: mn - span * 0.15,
      maxY: mx + span * 0.15,
      base,
    };
  }, [snapshots, acct?.initial_balance]);

  if (!paperState || !acct || !stats) {
    return (
      <div className="bg-[#0d121c] border border-slate-800 rounded-xl p-8 text-center space-y-3">
        <Bot className="w-8 h-8 text-cyan-400 mx-auto animate-pulse" />
        <h2 className="text-sm font-bold text-slate-100">
          {backendError
            ? '无法连接到全自动模拟盘后端服务 (FastAPI :8000)'
            : '正在加载全自动模拟盘账户与 SQLite 持久化数据...'}
        </h2>
        {backendError && (
          <p className="text-xs text-rose-400 font-mono-num">{backendError}</p>
        )}
        <button
          type="button"
          onClick={onScanNow}
          className="px-4 py-1.5 rounded-lg text-xs font-semibold bg-cyan-500 text-slate-950 hover:bg-cyan-400 cursor-pointer"
        >
          重试连接
        </button>
      </div>
    );
  }

  const svgW = 860;
  const svgH = 210;
  const padL = 64;
  const padR = 16;
  const padT = 16;
  const padB = 22;
  const plotW = svgW - padL - padR;
  const plotH = svgH - padT - padB;
  const xAt = (i: number) =>
    padL + (eqChart.pts.length > 1 ? (i / (eqChart.pts.length - 1)) * plotW : plotW / 2);
  const yAt = (v: number) =>
    padT + ((eqChart.maxY - v) / Math.max(1e-6, eqChart.maxY - eqChart.minY)) * plotH;

  const eqLineD = eqChart.pts
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${xAt(i).toFixed(1)},${yAt(p.total_equity).toFixed(1)}`)
    .join(' ');
  const eqAreaD =
    eqChart.pts.length > 1
      ? `${eqLineD} L${xAt(eqChart.pts.length - 1).toFixed(1)},${(padT + plotH).toFixed(1)} L${xAt(0).toFixed(1)},${(padT + plotH).toFixed(1)} Z`
      : '';

  const hoveredSnap =
    hoverSnapIdx !== null && eqChart.pts[hoverSnapIdx]
      ? eqChart.pts[hoverSnapIdx]
      : eqChart.pts[eqChart.pts.length - 1];

  const maxSameSide = acct.max_same_side_positions ?? PAPER_MAX_SAME_SIDE_POSITIONS;
  const longCount = acct.long_positions_count ?? positions.filter((p) => p.side === 'LONG').length;
  const shortCount = acct.short_positions_count ?? positions.filter((p) => p.side === 'SHORT').length;
  const dailyRealizedPct = acct.daily_realized_pnl_pct ?? 0;
  const dailyLimitPct = acct.max_daily_loss_pct || PAPER_DAILY_REALIZED_LOSS_LIMIT_PCT;

  return (
    <div className="space-y-5">
      {/* Hero Control Banner */}
      <div className="bg-[#0d121c] border border-slate-800/90 rounded-xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div
              className={`w-10 h-10 rounded-xl flex items-center justify-center border ${
                acct.auto_enabled
                  ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                  : 'bg-slate-900 border-slate-700 text-slate-400'
              }`}
            >
              <Bot className="w-5 h-5" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-bold text-slate-100">
                  全自动模拟盘引擎 · 纯放量突破动量（{signalTimeframe}）
                </h2>
                <span
                  className="text-[11px] font-semibold px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/40"
                  title="全天候执行纯放量突破动量（大周期 EMA20/50 过滤 + 0.6R保本 / 1.0R平半+0.3R / 1.2R&2.0R追踪 / 6h正盈·12h超时）；高危1.0×ATR收紧、高危锁仓、布林带回归与极端反转均已关闭"
                >
                  主引擎：纯放量突破动量（{signalTimeframe}）
                </span>
                <span
                  className={`text-[11px] font-mono-num px-2 py-0.5 rounded border ${
                    acct.auto_enabled
                      ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
                      : 'bg-slate-800 text-slate-400 border-slate-700'
                  }`}
                >
                  {acct.auto_enabled ? '云端托管运行中' : '自动托管已暂停'}
                </span>
                <span
                  className={`inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded border ${
                    isCloudLoaded
                      ? 'bg-cyan-500/10 text-cyan-300 border-cyan-500/35'
                      : 'bg-amber-500/15 text-amber-200 border-amber-500/40'
                  }`}
                >
                  {isCloudLoaded ? (
                    <>
                      <ShieldCheck className="w-3 h-3" />
                      <span>加载锁已解除 · 防倒退校验开启</span>
                    </>
                  ) : (
                    <>
                      <Lock className="w-3 h-3" />
                      <span>加载锁生效中 (禁止写入)</span>
                    </>
                  )}
                </span>
                <span
                  className="text-[11px] font-mono-num px-2 py-0.5 rounded border bg-slate-900/90 border-slate-700 text-slate-200"
                  title={`相关性风控：同方向最多 ${maxSameSide} 个仓位（多/空独立计数），总仓位不限；多币种同时触发时按信号评分与量比择优开仓`}
                >
                  <span className={longCount >= maxSameSide ? 'text-amber-300 font-bold' : 'text-emerald-300 font-semibold'}>
                    多 {longCount}/{maxSameSide}
                  </span>
                  <span className="text-slate-600 mx-1.5">|</span>
                  <span className={shortCount >= maxSameSide ? 'text-amber-300 font-bold' : 'text-rose-300 font-semibold'}>
                    空 {shortCount}/{maxSameSide}
                  </span>
                </span>
                {acct.daily_loss_locked ? (
                  <span
                    className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded bg-rose-500/20 text-rose-300 border border-rose-500/45 font-semibold"
                    title="当日北京时间 (UTC+8) 已实现净亏损触及熔断线，暂停新开仓（不影响已有持仓止盈/止损），次日 00:00 UTC+8 自动解除"
                  >
                    <ShieldAlert className="w-3 h-3" />
                    <span>单日熔断中 · 次日 00:00 UTC+8 解除</span>
                  </span>
                ) : (
                  <span
                    className="text-[11px] font-mono-num px-2 py-0.5 rounded bg-slate-900/70 text-slate-300 border border-slate-800"
                    title={`北京时间 (UTC+8) 单日已实现净亏达到 -${dailyLimitPct}% 自动暂停新开仓`}
                  >
                    熔断正常{' '}
                    <span className={dailyRealizedPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                      {dailyRealizedPct >= 0 ? '+' : ''}
                      {dailyRealizedPct.toFixed(1)}%
                    </span>
                    <span className="text-slate-500"> / -{dailyLimitPct}%</span>
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-400 mt-0.5 font-mono-num">
                {paperState.last_scan_summary} · 累计扫描{' '}
                <strong className="text-cyan-300">{acct.scan_count ?? acct.total_scans}</strong> 次
                (云端持久化) · Maker {((acct.maker_fee_rate ?? 0.0002) * 100).toFixed(2)}% / Taker{' '}
                {(acct.taker_fee_rate * 100).toFixed(2)}% · 市价滑点 {(acct.slippage_rate * 100).toFixed(2)}% · 5m插针撮合 · 阶梯锁利(0.6R保本/1R平半+0.3R/1.2R追踪0.35R·2R收紧0.25R/6h正盈·12h止损)
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => onToggleAuto(!acct.auto_enabled)}
              disabled={writesLocked}
              className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-bold transition-all cursor-pointer border disabled:opacity-45 ${
                acct.auto_enabled
                  ? 'bg-rose-500/15 text-rose-300 border-rose-500/40 hover:bg-rose-500/25'
                  : 'bg-emerald-500 text-slate-950 border-emerald-400 hover:bg-emerald-400 shadow-lg shadow-emerald-500/20'
              }`}
            >
              <Power className="w-3.5 h-3.5" />
              <span>{acct.auto_enabled ? '暂停自动托管' : '开启自动模拟交易'}</span>
            </button>

            <button
              type="button"
              onClick={onScanNow}
              disabled={writesLocked || isNonLiveData}
              title={
                isNonLiveData
                  ? '当前为模拟/回退数据（非实时行情），已禁止扫描信号并写入云端模拟盘'
                  : '主动手动触发一次实盘信号扫描并经防倒退校验后同步云端'
              }
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium bg-slate-900 text-slate-200 border border-slate-700 hover:bg-slate-800 cursor-pointer disabled:opacity-45"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${busyAction === 'scan' ? 'animate-spin' : ''}`} />
              <span>立即扫描实盘</span>
            </button>

            <button
              type="button"
              onClick={onReplayRecent}
              disabled={writesLocked || !acct.auto_enabled || isNonLiveData}
              title={
                isNonLiveData
                  ? '当前为模拟/回退数据（非实时行情），已禁止基于假数据演练并写入云端'
                  : '主动点击后使用最近 24 小时真实 15m K 线演练并经防倒退校验同步云端'
              }
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium bg-cyan-500/15 text-cyan-300 border border-cyan-500/35 hover:bg-cyan-500/25 cursor-pointer disabled:opacity-40"
            >
              <FastForward className="w-3.5 h-3.5" />
              <span>{busyAction === 'replay' ? '24H 真实行情演练中...' : '24H 真实行情托管演练'}</span>
            </button>
          </div>
        </div>

        {/* Rule 1: Hydration Lock Banner (with explicit 10s timeout / failure reason & Retry) */}
        {!isCloudLoaded && (
          <div
            className={`p-3 rounded-lg border text-xs flex flex-wrap items-center justify-between gap-2 ${
              cloudHydrationError
                ? 'bg-rose-500/12 border-rose-500/45 text-rose-100'
                : 'bg-amber-500/10 border-amber-500/35 text-amber-200'
            }`}
          >
            <div className="flex items-center gap-2">
              {cloudHydrationError ? (
                <AlertTriangle className="w-4 h-4 shrink-0 text-rose-400" />
              ) : (
                <Lock className="w-4 h-4 shrink-0 text-amber-300" />
              )}
              <span>
                {cloudHydrationError ? (
                  <>
                    <strong>云端加载失败 · 写入已锁定（isCloudLoaded = false）</strong>：{cloudHydrationError}
                  </>
                ) : (
                  <>
                    <strong>初始化加载锁生效（isCloudLoaded = false）</strong>：正在等待首次从 Supabase 读取最新云端账户（超过 10 秒将自动报错），完成前已禁止所有写入操作，彻底杜绝空白状态或旧缓存覆盖云端。
                  </>
                )}
              </span>
            </div>
            <button
              type="button"
              onClick={onSyncNow}
              disabled={cloudSyncStatus.kind === 'HYDRATING' || cloudSyncStatus.kind === 'SYNCING'}
              className={`px-3 py-1 rounded-md border cursor-pointer shrink-0 font-semibold disabled:opacity-50 ${
                cloudHydrationError
                  ? 'bg-rose-500/25 border-rose-400/50 text-rose-100 hover:bg-rose-500/35'
                  : 'bg-amber-500/20 border-amber-500/40 text-amber-100 hover:bg-amber-500/30'
              }`}
            >
              {cloudSyncStatus.kind === 'HYDRATING' ? '拉取中...' : '重试拉取云端'}
            </button>
          </div>
        )}

        {/* Rule 2: Anti-Overwrite Guard Intercept Banner */}
        {cloudSyncStatus.kind === 'GUARD_BLOCKED' && cloudSyncStatus.detail && (
          <div className="p-3 rounded-lg bg-rose-500/10 border border-rose-500/40 text-xs text-rose-200 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ShieldAlert className="w-4 h-4 shrink-0 text-rose-300" />
              <span>{cloudSyncStatus.detail}</span>
            </div>
            <button
              type="button"
              onClick={onSyncNow}
              className="px-3 py-1 rounded-md bg-rose-500/20 border border-rose-500/40 text-rose-100 hover:bg-rose-500/30 cursor-pointer shrink-0 font-medium"
            >
              立即拉取最新云端
            </button>
          </div>
        )}

        {/* Helpful Supabase Permission Hint when table needs anon GRANT/RLS */}
        {cloudSyncStatus.kind === 'PERMISSION_ERROR' && (
          <div className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/35 text-xs text-amber-200 flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-1">
              <div className="font-semibold">
                Supabase `paper_account_state` 表尚未开放 anon 读写权限（当前已使用本地 localStorage 离线兜底，不影响交易）：
              </div>
              <code className="block text-[11px] font-mono-num text-amber-100/90 bg-slate-950/80 px-2 py-1 rounded border border-amber-500/25">
                GRANT SELECT, INSERT, UPDATE ON public.paper_account_state TO anon; ALTER TABLE public.paper_account_state DISABLE ROW LEVEL SECURITY;
              </code>
            </div>
            <button
              type="button"
              onClick={onSyncNow}
              className="px-3 py-1.5 rounded-md bg-amber-500/20 border border-amber-500/40 text-amber-100 hover:bg-amber-500/30 cursor-pointer shrink-0 font-medium"
            >
              授权后点击重新同步
            </button>
          </div>
        )}
      </div>

      {/* 6 Virtual Account KPI Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-3 2xl:grid-cols-6 gap-3">
        <div className="bg-[#0e1420] border border-slate-800 rounded-xl p-3.5">
          <div className="text-[11px] text-slate-400 flex items-center justify-between">
            <span>模拟账户总权益</span>
            <Wallet className="w-3.5 h-3.5 text-cyan-400" />
          </div>
          <div className="text-lg font-bold font-mono-num text-slate-100 mt-1">
            ${acct.total_equity.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
          </div>
          <div
            className={`text-[11px] font-mono-num mt-0.5 font-semibold ${
              acct.total_return_pct >= 0 ? 'text-emerald-400' : 'text-rose-400'
            }`}
          >
            累计 {acct.total_return_pct >= 0 ? '+' : ''}
            {acct.total_return_pct.toFixed(2)}% (本金 ${acct.initial_balance.toLocaleString()})
          </div>
        </div>

        <div className="bg-[#0e1420] border border-slate-800 rounded-xl p-3.5">
          <div className="text-[11px] text-slate-400">可用保证金 / 已用逐仓保证金</div>
          <div className="text-lg font-bold font-mono-num text-emerald-300 mt-1">
            ${acct.available_balance.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
          </div>
          <div className="text-[11px] font-mono-num text-slate-400 mt-0.5">
            已用 <strong className="text-cyan-300">${acct.used_margin.toFixed(2)}</strong> · 本金 ${acct.wallet_balance.toFixed(2)} (持仓 {positions.length} / 不限)
          </div>
        </div>

        <div className="bg-[#0e1420] border border-slate-800 rounded-xl p-3.5">
          <div className="text-[11px] text-slate-400">未实现盈亏 / 当日盈亏</div>
          <div
            className={`text-lg font-bold font-mono-num mt-1 ${
              acct.unrealized_pnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
            }`}
          >
            {acct.unrealized_pnl >= 0 ? '+' : '-'}${Math.abs(acct.unrealized_pnl).toFixed(2)}
          </div>
          <div
            className={`text-[11px] font-mono-num mt-0.5 ${
              dailyRealizedPct >= 0 ? 'text-emerald-400/90' : 'text-rose-400/90'
            }`}
          >
            今日已实现 {dailyRealizedPct >= 0 ? '+' : ''}
            {dailyRealizedPct.toFixed(2)}% (熔断 -{dailyLimitPct}% UTC+8)
          </div>
        </div>

        <div className="bg-[#0e1420] border border-slate-800 rounded-xl p-3.5">
          <div className="text-[11px] text-slate-400">累计胜率 (已平/减仓)</div>
          <div className="text-lg font-bold font-mono-num text-slate-100 mt-1">
            {stats.win_rate_pct.toFixed(1)}%
          </div>
          <div className="text-[11px] font-mono-num text-slate-400 mt-0.5">
            共 {stats.total_trades} 笔 ({stats.winning_trades} 胜 / {stats.losing_trades} 负)
          </div>
        </div>

        <div className="bg-[#0e1420] border border-slate-800 rounded-xl p-3.5">
          <div className="text-[11px] text-slate-400">盈亏比 / 最大回撤</div>
          <div className="text-lg font-bold font-mono-num text-cyan-300 mt-1">
            {stats.profit_loss_ratio.toFixed(2)}
          </div>
          <div className="text-[11px] font-mono-num text-rose-400 mt-0.5">
            MaxDD -{stats.max_drawdown_pct.toFixed(2)}%
          </div>
        </div>

        <div className="bg-[#0e1420] border border-slate-800 rounded-xl p-3.5">
          <div className="text-[11px] text-slate-400">累计真实摩擦成本</div>
          <div className="text-lg font-bold font-mono-num text-amber-300 mt-1">
            -${(stats.total_fees + stats.total_slippage).toFixed(2)}
          </div>
          <div className="text-[11px] font-mono-num text-slate-400 mt-0.5">
            费 -${stats.total_fees.toFixed(2)} / 滑 -${stats.total_slippage.toFixed(2)}
          </div>
        </div>
      </div>

      {/* Current Simulated Positions Table */}
      <div className="bg-[#0d121c] border border-slate-800/90 rounded-xl overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-800 bg-[#101624] flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <TrendingUp className="w-4 h-4 text-cyan-400" />
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-100">
              当前模拟持仓表 ({positions.length} / 不限 · 多 {longCount}/{maxSameSide} | 空 {shortCount}/{maxSameSide})
            </h3>
          </div>
          <span className="text-[11px] text-slate-400">
            实时同步阶梯锁利：0.6R保本(+0.15%) · 1.0R平半(+0.3R底线) · 1.2R追踪(0.35R) / &gt;2R收紧(0.25R) · 6h正盈 / 12h超时
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-800 bg-[#0b1019] text-[11px] font-semibold text-slate-400 uppercase tracking-wider whitespace-nowrap">
                <th className="py-2.5 px-4">币种 / 方向 / 杠杆</th>
                <th className="py-2.5 px-3">触发策略 & 锁利阶段</th>
                <th className="py-2.5 px-3 text-right">开仓均价</th>
                <th className="py-2.5 px-3 text-right">{isNonLiveData ? '最近同步标记价' : '实时标记价'}</th>
                <th className="py-2.5 px-3 text-right">动态保护止损 / 极值参考</th>
                <th className="py-2.5 px-3 text-right">保证金 / 预估强平价</th>
                <th className="py-2.5 px-3 text-right">{isNonLiveData ? '参考盈亏 (USD / %)' : '实时盈亏 (USD / %)'}</th>
                <th className="py-2.5 px-4 text-right">人工干预</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60 font-mono-num">
              {positions.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-8 text-center text-slate-500 font-sans">
                    当前无模拟持仓。{acct.auto_enabled ? `云端托管正全天候执行「纯放量突破动量（${signalTimeframe}）」阶梯锁利策略（0.6R推保本 · 1.0R平半仓+0.3R底线 · 1.2R/2.0R追踪锁利 · 6h正盈落袋）。` : '请点击顶部「开启自动模拟交易」启动云端托管。'}
                  </td>
                </tr>
              ) : (
                positions.map((pos) => {
                  const sharePct =
                    acct.total_equity > 0
                      ? (pos.isolated_margin / acct.total_equity) * 100
                      : pos.margin_share_pct ?? 0;
                  const remPct =
                    pos.initial_qty > 0
                      ? Math.round((pos.remaining_qty / pos.initial_qty) * 100)
                      : Math.round(pos.remaining_ratio_pct ?? 100);
                  const stage = resolveProfitProtectionStage(pos);
                  const nowRef = paperState.server_time_ms || Date.now();
                  const heldHours = Math.max(0, (nowRef - pos.opened_at) / 3_600_000);
                  const isPosUnreal = pos.unrealized_pnl > 0;
                  const timeLimitH = isPosUnreal ? PAPER_TIME_PROFIT_EXIT_HOURS : PAPER_TIME_STOP_HOURS;
                  const tp06r =
                    pos.side === 'LONG'
                      ? pos.entry_price + PAPER_BREAKEVEN_TRIGGER_R * pos.initial_risk_r
                      : pos.entry_price - PAPER_BREAKEVEN_TRIGGER_R * pos.initial_risk_r;
                  const tp10r =
                    pos.side === 'LONG'
                      ? pos.entry_price + PAPER_HALF_CLOSE_TRIGGER_R * pos.initial_risk_r
                      : pos.entry_price - PAPER_HALF_CLOSE_TRIGGER_R * pos.initial_risk_r;
                  const tp12r =
                    pos.side === 'LONG'
                      ? pos.entry_price + PAPER_TRAILING_TRIGGER_R * pos.initial_risk_r
                      : pos.entry_price - PAPER_TRAILING_TRIGGER_R * pos.initial_risk_r;
                  const peakR = pos.trailing_peak_r ?? 0;
                  const isTrailing = stage === 'TRAILING_1_2R' || stage === 'TRAILING_2R';
                  return (
                  <tr key={pos.id} className="hover:bg-slate-800/35">
                    <td className="py-3 px-4 whitespace-nowrap">
                      <div className="flex items-center gap-1.5">
                        <span className="font-bold text-slate-100">{pos.symbol}</span>
                        <span
                          className={`text-[10px] font-bold px-1.5 py-0.5 rounded border ${
                            pos.side === 'LONG'
                              ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
                              : 'bg-rose-500/15 text-rose-300 border-rose-500/35'
                          }`}
                        >
                          {pos.side === 'LONG' ? '多' : '空'} · ${pos.isolated_margin.toLocaleString('en-US', { maximumFractionDigits: 0 })} ({sharePct.toFixed(1)}%) · 剩{remPct}%
                        </span>
                      </div>
                      <div className="text-[10px] text-slate-500 mt-0.5 flex items-center gap-1.5">
                        <span>{pos.leverage}× 逐仓 · 名义 ${pos.notional.toFixed(1)}</span>
                        <span
                          className={`px-1 rounded border ${
                            heldHours >= timeLimitH - 1.5
                              ? 'bg-amber-500/15 text-amber-300 border-amber-500/35'
                              : 'bg-slate-900 text-slate-400 border-slate-800'
                          }`}
                          title={`正浮盈超 ${PAPER_TIME_PROFIT_EXIT_HOURS}h 自动触发 TIME_PROFIT_EXIT 落袋；负浮盈维持 ${PAPER_TIME_STOP_HOURS}h TIME_STOP`}
                        >
                          已持 {heldHours.toFixed(1)}h/{timeLimitH}h{isPosUnreal ? '盈' : ''}
                        </span>
                      </div>
                    </td>
                    <td className="py-3 px-3 font-sans whitespace-nowrap">
                      <div className="text-slate-200 font-medium">
                        {STRATEGY_CN[pos.origin_strategy] ?? pos.origin_strategy}
                      </div>
                      <div className="flex flex-wrap items-center gap-1 mt-1">
                        <RegimeBadge regime={pos.entry_regime as MarketRegime} compact />
                        {stage === 'TRAILING_2R' ? (
                          <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-violet-500/20 text-violet-300 border border-violet-500/40">
                            追踪锁利中 ({PAPER_TRAILING_TIGHT_PULLBACK_R}R)
                          </span>
                        ) : stage === 'TRAILING_1_2R' ? (
                          <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-cyan-500/20 text-cyan-300 border border-cyan-500/35">
                            追踪锁利中 ({PAPER_TRAILING_PULLBACK_R}R)
                          </span>
                        ) : stage === 'HALF_CLOSED_1R' ? (
                          <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-teal-500/20 text-teal-300 border border-teal-500/35">
                            1.0R已平半仓 · 底线+0.3R
                          </span>
                        ) : stage === 'BREAKEVEN_0_6R' ? (
                          <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/35">
                            0.6R保本 (+0.15%)
                          </span>
                        ) : null}
                        {isTrailing && pos.partial_tp_done && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-teal-500/15 text-teal-300 border border-teal-500/30">
                            1.0R已平半仓
                          </span>
                        )}
                        {pos.tightened_by_high_vol && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-300">
                            1.0×ATR收紧
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="py-3 px-3 text-right text-slate-200 whitespace-nowrap">
                      ${formatPrice(pos.entry_price, pos.symbol)}
                    </td>
                    <td className="py-3 px-3 text-right font-semibold text-cyan-300 whitespace-nowrap">
                      ${formatPrice(pos.mark_price, pos.symbol)}
                    </td>
                    <td className="py-3 px-3 text-right whitespace-nowrap">
                      <div className="flex items-center justify-end gap-1.5">
                        <span
                          className={`font-semibold ${
                            stage === 'TRAILING_2R'
                              ? 'text-violet-300'
                              : stage === 'TRAILING_1_2R'
                                ? 'text-cyan-300'
                                : stage === 'HALF_CLOSED_1R'
                                  ? 'text-teal-300'
                                  : stage === 'BREAKEVEN_0_6R'
                                    ? 'text-emerald-300'
                                    : 'text-rose-300'
                          }`}
                        >
                          SL ${formatPrice(pos.current_stop_loss, pos.symbol)}
                        </span>
                        {stage === 'TRAILING_2R' && (
                          <span className="font-sans text-[10px] px-1.5 py-0.5 rounded bg-violet-500/15 text-violet-300 border border-violet-500/35">
                            追踪锁利中
                          </span>
                        )}
                        {stage === 'TRAILING_1_2R' && (
                          <span className="font-sans text-[10px] px-1.5 py-0.5 rounded bg-cyan-500/15 text-cyan-300 border border-cyan-500/35">
                            追踪锁利中
                          </span>
                        )}
                        {stage === 'HALF_CLOSED_1R' && (
                          <span className="font-sans text-[10px] px-1.5 py-0.5 rounded bg-teal-500/15 text-teal-300 border border-teal-500/35">
                            1.0R已平半仓
                          </span>
                        )}
                        {stage === 'BREAKEVEN_0_6R' && (
                          <span className="font-sans text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/35">
                            0.6R保本
                          </span>
                        )}
                      </div>
                      <div className="text-[10px] text-slate-400 mt-0.5">
                        {pos.take_profit !== null
                          ? `固定TP $${formatPrice(pos.take_profit, pos.symbol)}`
                          : isTrailing
                            ? `极值 $${formatPrice(pos.trailing_peak_price ?? pos.mark_price, pos.symbol)} (+${peakR.toFixed(2)}R) · 回撤${pos.trailing_r_mult ?? PAPER_TRAILING_PULLBACK_R}R`
                            : stage === 'HALF_CLOSED_1R'
                              ? `已抬至+0.3R · 1.2R追踪 $${formatPrice(tp12r, pos.symbol)}`
                              : stage === 'BREAKEVEN_0_6R'
                                ? `已锁+0.15% · 1.0R平半 $${formatPrice(tp10r, pos.symbol)}`
                                : `0.6R保本 $${formatPrice(tp06r, pos.symbol)} · 1.0R平半 $${formatPrice(tp10r, pos.symbol)}`}
                      </div>
                    </td>
                    <td className="py-3 px-3 text-right whitespace-nowrap">
                      <div className="text-slate-200">${pos.isolated_margin.toFixed(2)}</div>
                      <div className="text-[10px] text-amber-400 mt-0.5">
                        强平 ${formatPrice(pos.liq_price, pos.symbol)}
                      </div>
                    </td>
                    <td className="py-3 px-3 text-right whitespace-nowrap">
                      <div
                        className={`font-bold text-sm ${
                          pos.unrealized_pnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
                        }`}
                      >
                        {pos.unrealized_pnl >= 0 ? '+' : '-'}$
                        {Math.abs(pos.unrealized_pnl).toFixed(2)}
                      </div>
                      <div
                        className={`text-[11px] ${
                          pos.unrealized_roe_pct >= 0 ? 'text-emerald-400/90' : 'text-rose-400/90'
                        }`}
                      >
                        {pos.unrealized_roe_pct >= 0 ? '+' : ''}
                        {pos.unrealized_roe_pct.toFixed(2)}% ROE
                      </div>
                    </td>
                    <td className="py-3 px-4 text-right whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => onManualClose(pos.id)}
                        disabled={writesLocked || isNonLiveData}
                        title={
                          isNonLiveData
                            ? '当前为模拟/回退数据（非实时价格），已禁止手动平仓写入云端'
                            : '按当前实时市价手动平仓并同步云端'
                        }
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-semibold bg-rose-500/15 text-rose-300 border border-rose-500/40 hover:bg-rose-500/30 transition-colors cursor-pointer disabled:opacity-40"
                      >
                        <XCircle className="w-3.5 h-3.5" />
                        <span>手动市价平仓</span>
                      </button>
                    </td>
                  </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Daily PnL Statistics Module (UTC+8 Beijing Time, aggregated directly from Supabase trades) */}
      <DailyPnlSection
        trades={trades}
        unrealizedPnl={acct.unrealized_pnl}
        openPositionsCount={positions.length}
        nowMs={paperState.server_time_ms}
      />

      {/* Equity Curve + Settings & Alerts 2-Column Grid */}
      <div className="grid grid-cols-1 2xl:grid-cols-12 gap-4">
        {/* Equity Curve Card */}
        <div className="2xl:col-span-7 bg-[#0d121c] border border-slate-800/90 rounded-xl p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-200">
              模拟盘账户净值曲线 (云端实时同步 · {eqChart.pts.length} 个快照点)
            </h3>
            {hoveredSnap && (
              <span className="text-[11px] font-mono-num text-cyan-300">
                {fmtTime(hoveredSnap.timestamp)} UTC · 权益 ${hoveredSnap.total_equity.toFixed(2)} (浮盈亏{' '}
                {hoveredSnap.unrealized_pnl >= 0 ? '+' : ''}
                {hoveredSnap.unrealized_pnl.toFixed(2)})
              </span>
            )}
          </div>

          <div className="bg-[#090d14] border border-slate-800/80 rounded-lg overflow-hidden">
            <svg
              viewBox={`0 0 ${svgW} ${svgH}`}
              className="w-full h-[210px] select-none"
              onMouseLeave={() => setHoverSnapIdx(null)}
            >
              <defs>
                <linearGradient id="paperEqGrad" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#22d3ee" stopOpacity="0.28" />
                  <stop offset="100%" stopColor="#22d3ee" stopOpacity="0.01" />
                </linearGradient>
              </defs>

              {[0, 0.25, 0.5, 0.75, 1].map((t, i) => {
                const y = padT + t * plotH;
                const val = eqChart.maxY - t * (eqChart.maxY - eqChart.minY);
                return (
                  <g key={`pg-${i}`}>
                    <line
                      x1={padL}
                      x2={svgW - padR}
                      y1={y}
                      y2={y}
                      stroke="rgba(148,163,184,0.1)"
                      strokeDasharray="3 3"
                    />
                    <text
                      x={padL - 8}
                      y={y + 3}
                      textAnchor="end"
                      fill="#94a3b8"
                      fontSize="10"
                      fontFamily="JetBrains Mono, monospace"
                    >
                      ${val.toFixed(0)}
                    </text>
                  </g>
                );
              })}

              {/* Initial Capital Baseline */}
              <line
                x1={padL}
                x2={svgW - padR}
                y1={yAt(eqChart.base)}
                y2={yAt(eqChart.base)}
                stroke="rgba(245, 158, 11, 0.45)"
                strokeDasharray="5 4"
              />

              {eqAreaD && <path d={eqAreaD} fill="url(#paperEqGrad)" />}
              {eqLineD && (
                <path
                  d={eqLineD}
                  fill="none"
                  stroke="#22d3ee"
                  strokeWidth="2.2"
                  strokeLinejoin="round"
                />
              )}

              {eqChart.pts.length === 1 && (
                <circle
                  cx={xAt(0)}
                  cy={yAt(eqChart.pts[0].total_equity)}
                  r={4.5}
                  fill="#22d3ee"
                />
              )}

              {hoverSnapIdx !== null && eqChart.pts[hoverSnapIdx] && (
                <g>
                  <line
                    x1={xAt(hoverSnapIdx)}
                    x2={xAt(hoverSnapIdx)}
                    y1={padT}
                    y2={padT + plotH}
                    stroke="rgba(226,232,240,0.4)"
                    strokeDasharray="2 2"
                  />
                  <circle
                    cx={xAt(hoverSnapIdx)}
                    cy={yAt(eqChart.pts[hoverSnapIdx].total_equity)}
                    r={4}
                    fill="#22d3ee"
                    stroke="#090d14"
                    strokeWidth="1.5"
                  />
                </g>
              )}

              {eqChart.pts.map((_, i) => {
                const segW =
                  eqChart.pts.length > 1 ? plotW / (eqChart.pts.length - 1) : plotW;
                return (
                  <rect
                    key={`ph-${i}`}
                    x={xAt(i) - segW / 2}
                    y={padT}
                    width={segW}
                    height={plotH}
                    fill="transparent"
                    onMouseEnter={() => setHoverSnapIdx(i)}
                  />
                );
              })}
            </svg>
          </div>
        </div>

        {/* Account Risk & Alert Settings */}
        <div className="2xl:col-span-5 bg-[#0d121c] border border-slate-800/90 rounded-xl p-4 space-y-3.5">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-200 flex items-center gap-1.5">
              <ShieldAlert className="w-4 h-4 text-amber-400" />
              账户资金、逐仓风控与提醒联动设置
            </h3>
          </div>

          {/* Initial Balance + Reset with Mandatory Secondary Confirmation */}
          <div className="flex flex-wrap items-end gap-2 p-2.5 rounded-lg bg-[#090d14] border border-slate-800">
            <div className="flex-1 min-w-[140px]">
              <label className="text-[10px] text-slate-400 block mb-1">
                自定义初始资金 (USDT)
              </label>
              <input
                type="number"
                min={100}
                step={500}
                value={initialInput}
                onChange={(e) => setInitialInput(e.target.value)}
                className="w-full bg-slate-950 border border-slate-700 rounded px-2.5 py-1.5 text-xs font-mono-num text-slate-100"
              />
            </div>
            <button
              type="button"
              disabled={writesLocked}
              onClick={() =>
                onUpdateConfig(
                  { initial_balance: pendingResetBalance },
                  `初始资金目标已更新为 $${pendingResetBalance.toLocaleString()} USDT（不清空历史成交）。`
                )
              }
              className="px-3 py-1.5 rounded text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer disabled:opacity-45"
            >
              保存本金
            </button>
            <button
              type="button"
              onClick={() => setResetModalOpen(true)}
              disabled={writesLocked}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded text-xs font-semibold bg-rose-500/15 text-rose-300 border border-rose-500/40 hover:bg-rose-500/25 cursor-pointer disabled:opacity-45"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>重置模拟盘</span>
            </button>
          </div>

          {/* Core Risk Numeric Inputs (Draft locally, explicit button triggers targeted cloud update) */}
          <div className="space-y-2">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
              <div className="bg-[#090d14] border border-slate-800 rounded-lg p-2">
                <div className="text-[10px] text-slate-400">逐仓杠杆 (×)</div>
                <input
                  type="number"
                  min={1}
                  max={25}
                  value={leverageInput}
                  onChange={(e) => setLeverageInput(e.target.value)}
                  className="w-full mt-1 bg-slate-950 border border-slate-700 rounded px-2 py-1 font-mono-num text-slate-100"
                />
              </div>
              <div className="bg-[#090d14] border border-slate-800 rounded-lg p-2">
                <div className="text-[10px] text-slate-400">单笔风险 (%)</div>
                <input
                  type="number"
                  min={0.2}
                  max={10}
                  step={0.1}
                  value={riskPctInput}
                  onChange={(e) => setRiskPctInput(e.target.value)}
                  className="w-full mt-1 bg-slate-950 border border-slate-700 rounded px-2 py-1 font-mono-num text-slate-100"
                />
              </div>
              <div
                className="bg-[#090d14] border border-slate-800 rounded-lg p-2"
                title="同方向并发上限（多/空独立计数，总仓位不限；多币种同向触发时按信号评分与量比择优开仓）"
              >
                <div className="text-[10px] text-slate-400">同向持仓上限</div>
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={maxSameSideInput}
                  onChange={(e) => setMaxSameSideInput(e.target.value)}
                  className="w-full mt-1 bg-slate-950 border border-slate-700 rounded px-2 py-1 font-mono-num text-slate-100"
                />
              </div>
              <div
                className="bg-[#090d14] border border-slate-800 rounded-lg p-2"
                title="按北京时间 (UTC+8) 统计当日已实现净亏损，触及阈值后暂停新开仓，次日 00:00 自动解除"
              >
                <div className="text-[10px] text-slate-400">单日熔断% (UTC+8)</div>
                <input
                  type="number"
                  min={0.5}
                  max={30}
                  step={0.5}
                  value={maxDailyLossInput}
                  onChange={(e) => setMaxDailyLossInput(e.target.value)}
                  className="w-full mt-1 bg-slate-950 border border-slate-700 rounded px-2 py-1 font-mono-num text-slate-100"
                />
              </div>
            </div>
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="text-slate-500">
                {riskDraftDirty ? '风控参数有未保存改动（点击按钮后定向更新云端）' : '修改杠杆/风控参数后点击保存按钮定向写入 Supabase'}
              </span>
              <button
                type="button"
                disabled={writesLocked || !riskDraftDirty}
                onClick={handleSaveRiskSettings}
                className={`inline-flex items-center gap-1 px-3 py-1 rounded text-xs font-semibold border cursor-pointer disabled:opacity-45 shrink-0 ${
                  riskDraftDirty
                    ? 'bg-cyan-500 text-slate-950 border-cyan-400 hover:bg-cyan-400'
                    : 'bg-slate-800 text-slate-300 border-slate-700 hover:bg-slate-700'
                }`}
              >
                <Save className="w-3.5 h-3.5" />
                <span>保存风控参数</span>
              </button>
            </div>
          </div>

          {/* Notification Linkage Strip */}
          <div className="p-2.5 rounded-lg bg-[#090d14] border border-slate-800 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-slate-200 flex items-center gap-1.5">
                <Bell className="w-3.5 h-3.5 text-cyan-400" />
                提醒联动 (桌面弹窗 / 提示音 / Webhook)
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={writesLocked}
                  onClick={() =>
                    onUpdateConfig(
                      { sound_enabled: !acct.sound_enabled },
                      !acct.sound_enabled ? '已开启提醒提示音并同步云端' : '已关闭提醒提示音并同步云端'
                    )
                  }
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] border cursor-pointer disabled:opacity-45 ${
                    acct.sound_enabled
                      ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
                      : 'bg-slate-900 text-slate-500 border-slate-700'
                  }`}
                >
                  <Volume2 className="w-3 h-3" />
                  <span>提示音</span>
                </button>
                <button
                  type="button"
                  disabled={writesLocked}
                  onClick={
                    notifyPerm === 'granted'
                      ? () =>
                          onUpdateConfig({
                            desktop_notify_enabled: !acct.desktop_notify_enabled,
                          })
                      : requestDesktopPermission
                  }
                  className={`px-2 py-0.5 rounded text-[11px] border cursor-pointer disabled:opacity-45 ${
                    acct.desktop_notify_enabled && notifyPerm === 'granted'
                      ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
                      : 'bg-slate-900 text-slate-300 border-slate-700'
                  }`}
                >
                  {notifyPerm === 'granted'
                    ? acct.desktop_notify_enabled
                      ? '桌面弹窗开'
                      : '桌面弹窗关'
                    : '授权桌面弹窗'}
                </button>
              </div>
            </div>

            <div className="flex items-center gap-1.5">
              <input
                type="url"
                value={webhookUrlInput}
                onChange={(e) => setWebhookUrlInput(e.target.value)}
                placeholder="远程推送 Webhook (钉钉/飞书/Slack/Discord URL)"
                className="flex-1 bg-slate-950 border border-slate-700 rounded px-2.5 py-1 text-xs text-slate-200 placeholder:text-slate-600"
              />
              <button
                type="button"
                disabled={writesLocked}
                onClick={() =>
                  onUpdateConfig(
                    {
                      webhook_url: webhookUrlInput.trim(),
                      webhook_enabled: webhookUrlInput.trim().length > 0,
                    },
                    'Webhook 地址已定向保存至 Supabase 云端。'
                  )
                }
                className="px-2.5 py-1 rounded text-xs bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer whitespace-nowrap disabled:opacity-45"
              >
                保存 Webhook
              </button>
              <button
                type="button"
                disabled={writesLocked}
                onClick={onSendTestAlert}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded text-xs bg-cyan-500/15 text-cyan-300 border border-cyan-500/35 hover:bg-cyan-500/25 cursor-pointer whitespace-nowrap disabled:opacity-45"
              >
                <Send className="w-3 h-3" />
                <span>测试提醒</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Auto Trade History Table */}
      <div className="bg-[#0d121c] border border-slate-800/90 rounded-xl overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-800 bg-[#101624] flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-bold uppercase tracking-wider text-slate-100">
            自动成交历史表 (云端同步 + 本地兜底 · 共 {stats.total_trades} 笔)
          </h3>
          <span className="text-[11px] font-mono-num text-slate-400">
            已实现净盈亏:{' '}
            <strong
              className={stats.realized_net_pnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}
            >
              {stats.realized_net_pnl >= 0 ? '+' : '-'}$
              {Math.abs(stats.realized_net_pnl).toFixed(2)} USDT
            </strong>
          </span>
        </div>

        <div className="overflow-x-auto max-h-[380px]">
          <table className="w-full text-left border-collapse text-xs">
            <thead className="sticky top-0 bg-[#0b1019] z-10">
              <tr className="border-b border-slate-800 text-[11px] font-semibold text-slate-400 uppercase tracking-wider whitespace-nowrap">
                <th className="py-2.5 px-4">币种 / 方向</th>
                <th className="py-2.5 px-3">触发策略</th>
                <th className="py-2.5 px-3">开仓 → 平仓时间 (UTC)</th>
                <th className="py-2.5 px-3 text-right">开仓 → 平仓价</th>
                <th className="py-2.5 px-3 text-right">手续费 / 滑点</th>
                <th className="py-2.5 px-3 text-right">净盈亏 (USD / ROE)</th>
                <th className="py-2.5 px-4">平仓原因</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/50 font-mono-num">
              {trades.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-slate-500 font-sans">
                    暂无已平仓或 1.5R 减仓成交记录。开启自动模拟交易后，系统将自动记录每笔成交与成本明细。
                  </td>
                </tr>
              ) : (
                trades.slice(0, 100).map((t) => (
                  <tr key={t.id} className="hover:bg-slate-800/30">
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      <div className="flex items-center gap-1.5">
                        <span className="font-bold text-slate-100">{t.symbol}</span>
                        <span
                          className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${
                            t.side === 'LONG'
                              ? 'bg-emerald-500/20 text-emerald-300'
                              : 'bg-rose-500/20 text-rose-300'
                          }`}
                        >
                          {t.side === 'LONG' ? '多' : '空'} {t.leverage}×
                        </span>
                      </div>
                    </td>
                    <td className="py-2.5 px-3 font-sans whitespace-nowrap">
                      <div className="text-slate-200">
                        {STRATEGY_CN[t.strategy] ?? t.strategy}
                      </div>
                    </td>
                    <td className="py-2.5 px-3 text-[11px] text-slate-400 whitespace-nowrap">
                      {fmtTime(t.opened_at)} → {fmtTime(t.closed_at)}
                    </td>
                    <td className="py-2.5 px-3 text-right text-slate-200 whitespace-nowrap">
                      ${formatPrice(t.entry_price, t.symbol)} → ${formatPrice(t.exit_price, t.symbol)}
                    </td>
                    <td className="py-2.5 px-3 text-right text-slate-400 whitespace-nowrap">
                      <div>-${t.fee.toFixed(2)}</div>
                      <div className="text-[10px] text-slate-500">滑点 -${t.slippage.toFixed(2)}</div>
                    </td>
                    <td className="py-2.5 px-3 text-right whitespace-nowrap">
                      <div
                        className={`font-bold ${
                          t.net_pnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
                        }`}
                      >
                        {t.net_pnl >= 0 ? '+' : '-'}${Math.abs(t.net_pnl).toFixed(2)}
                      </div>
                      <div className="text-[10px] text-slate-400">
                        {t.roe_pct >= 0 ? '+' : ''}
                        {t.roe_pct.toFixed(2)}% ({t.r_multiple >= 0 ? '+' : ''}
                        {t.r_multiple.toFixed(2)}R)
                      </div>
                    </td>
                    <td className="py-2.5 px-4 font-sans whitespace-nowrap">
                      <span
                        className={`inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded border ${
                          t.is_partial
                            ? 'bg-cyan-500/15 text-cyan-300 border-cyan-500/35'
                            : t.close_reason.includes('TIME_PROFIT_EXIT')
                              ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
                              : t.close_reason.includes('TIME_STOP')
                                ? 'bg-amber-500/15 text-amber-300 border-amber-500/35'
                                : t.close_reason.includes('追踪锁利') ||
                                    t.close_reason.includes('追踪止盈') ||
                                    t.close_reason.includes('底线止盈') ||
                                    t.close_reason.includes('止盈')
                                  ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
                                  : t.close_reason.includes('保本保护')
                                    ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30'
                                    : t.close_reason.includes('强平') || t.close_reason.includes('止损')
                                      ? 'bg-rose-500/15 text-rose-300 border-rose-500/35'
                                      : 'bg-slate-800 text-slate-300 border-slate-700'
                        }`}
                      >
                        {t.close_reason}
                      </span>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Linked Alert & Push Audit Feed */}
      <div className="bg-[#0d121c] border border-slate-800/90 rounded-xl p-4 space-y-2.5">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-bold uppercase tracking-wider text-slate-200 flex items-center gap-1.5">
            <Bell className="w-3.5 h-3.5 text-cyan-400" />
            自动交易与风控提醒审计流 (最近 {Math.min(15, alerts.length)} 条)
          </h3>
          <span className="text-[11px] text-slate-400">
            每次自动开仓、减仓、平仓与熔断自动联动桌面通知、提示音与 Webhook
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2 max-h-[260px] overflow-y-auto">
          {alerts.length === 0 ? (
            <div className="col-span-full text-xs text-slate-500 py-4 text-center">
              暂无提醒记录
            </div>
          ) : (
            alerts.slice(0, 15).map((al) => {
              const stratBadge = resolveAlertStrategyBadge(al, positions, trades);
              const icon =
                al.severity === 'CRITICAL' ? (
                  <AlertTriangle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
                ) : al.severity === 'SUCCESS' ? (
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                ) : (
                  <Bell className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                );
              return (
                <div
                  key={al.id}
                  className="p-2.5 rounded-lg bg-[#090d14] border border-slate-800/90 space-y-1.5 text-[11px]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 font-semibold text-slate-200 truncate">
                      {icon}
                      <span className="truncate">{al.title}</span>
                    </div>
                    <span className="font-mono-num text-[10px] text-slate-500 shrink-0">
                      {fmtTime(al.created_at).slice(6)}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold border ${stratBadge.cls}`}
                    >
                      触发策略：{stratBadge.label}
                    </span>
                    {al.symbol && al.symbol !== 'SYSTEM' && al.symbol !== 'ACCOUNT' && (
                      <span className="text-[10px] font-mono-num px-1.5 py-0.5 rounded bg-slate-900 text-cyan-300 border border-slate-800">
                        {al.symbol}
                      </span>
                    )}
                  </div>
                  <p className="text-slate-400 leading-snug line-clamp-3">{al.message}</p>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Rule 3: Mandatory Secondary Confirmation Modal for Account Reset */}
      {resetModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="reset-confirm-title"
        >
          <div className="w-full max-w-md bg-[#0e1420] border border-rose-500/45 rounded-xl shadow-2xl p-5 space-y-4">
            <div className="flex items-start gap-3">
              <div className="w-9 h-9 rounded-lg bg-rose-500/15 border border-rose-500/40 flex items-center justify-center shrink-0">
                <AlertTriangle className="w-5 h-5 text-rose-400" />
              </div>
              <div>
                <h3 id="reset-confirm-title" className="text-sm font-bold text-rose-200">
                  二次确认：重置模拟盘账户并清空云端数据？
                </h3>
                <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                  此操作受防误触保护，仅在您确认后才会执行。重置将清空 Supabase 云端历史成交记录（<code className="text-rose-300">trades</code>）、平掉当前持仓，并将余额与扫描计数归零重建：
                </p>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2 p-3 rounded-lg bg-[#090d14] border border-slate-800 text-xs font-mono-num">
              <div>
                <div className="text-[10px] text-slate-500">当前云端总权益</div>
                <div className="text-slate-100 font-bold">${acct.total_equity.toFixed(2)}</div>
              </div>
              <div>
                <div className="text-[10px] text-slate-500">重置后新本金</div>
                <div className="text-cyan-300 font-bold">${pendingResetBalance.toLocaleString()} USDT</div>
              </div>
              <div>
                <div className="text-[10px] text-slate-500">将清空的历史成交</div>
                <div className="text-rose-300 font-bold">{trades.length} 笔 trades</div>
              </div>
              <div>
                <div className="text-[10px] text-slate-500">将清空的持仓 / 扫描</div>
                <div className="text-rose-300 font-bold">
                  {positions.length} 持仓 · {acct.scan_count ?? acct.total_scans} 次扫描
                </div>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setResetModalOpen(false)}
                className="px-3.5 py-2 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => {
                  setResetModalOpen(false);
                  onResetAccount(pendingResetBalance, true);
                }}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-bold bg-rose-500 text-white hover:bg-rose-400 cursor-pointer shadow-lg shadow-rose-500/20"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>确认清空并重置模拟盘</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
