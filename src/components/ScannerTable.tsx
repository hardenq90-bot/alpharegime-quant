import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  Bot,
  Search,
  ShieldCheck,
  Wallet,
} from 'lucide-react';
import type { LiveFeedStatus } from '../engine/binanceFeed.ts';
import type { EngineConfig, MarketRegime, SymbolLiveState } from '../engine/types.ts';
import type { PaperPosition, PaperStateResponse, ProfitProtectionStage } from '../services/paperApi.ts';
import { PAPER_MAX_SAME_SIDE_POSITIONS, resolveProfitProtectionStage } from '../engine/localPaperEngine.ts';
import { formatPrice, RegimeBadge, StrategyPill } from './RegimeBadge.tsx';

interface ScannerTableProps {
  symbols: SymbolLiveState[];
  selectedSymbol: string;
  onSelectSymbol: (symbol: string) => void;
  config: EngineConfig;
  feedStatus: LiveFeedStatus;
  isNonLiveData: boolean;
  onRefreshLive: () => void;
  paperState: PaperStateResponse | null;
  onOpenPaperTab: () => void;
}

export const ScannerTable: React.FC<ScannerTableProps> = ({
  symbols,
  selectedSymbol,
  onSelectSymbol,
  config,
  feedStatus,
  isNonLiveData,
  onRefreshLive,
  paperState,
  onOpenPaperTab,
}) => {
  const [query, setQuery] = useState('');
  const [regimeFilter, setRegimeFilter] = useState<MarketRegime | 'ALL'>('ALL');

  // Map real shared-pool simulated positions by symbol
  const paperPosMap = useMemo(() => {
    const map = new Map<string, PaperPosition>();
    if (paperState?.positions) {
      for (const p of paperState.positions) {
        map.set(p.symbol, p);
      }
    }
    return map;
  }, [paperState]);

  // Unified Shared Account Capital Pool metrics (strictly obeys Used + Available === Wallet Balance)
  const poolSummary = useMemo(() => {
    if (paperState?.account) {
      const a = paperState.account;
      return {
        source: 'LIVE_PAPER_POOL' as const,
        totalEquity: a.total_equity,
        walletBalance: a.wallet_balance,
        initialBalance: a.initial_balance,
        usedMargin: a.used_margin,
        availableMargin: a.available_balance,
        unrealizedPnl: a.unrealized_pnl,
        openCount: paperState.positions.length,
        longCount: a.long_positions_count ?? paperState.positions.filter((p) => p.side === 'LONG').length,
        shortCount: a.short_positions_count ?? paperState.positions.filter((p) => p.side === 'SHORT').length,
        maxSameSide: a.max_same_side_positions ?? PAPER_MAX_SAME_SIDE_POSITIONS,
        leverage: a.leverage,
        dailyLossLocked: a.daily_loss_locked,
      };
    }

    // Fallback when backend offline: compute strictly from shared 10,000 USDT pool across symbols
    const initial = 10000;
    const lev = Math.max(1, config.leverage || 5);
    let used = 0;
    let unreal = 0;
    let openCnt = 0;
    for (const s of symbols) {
      if (s.position) {
        openCnt++;
        const remRatio =
          s.position.initialQty > 0 ? s.position.remainingQty / s.position.initialQty : 1;
        used += (s.position.initialNotional / lev) * remRatio;
        const px = s.candles15m[s.candles15m.length - 1]?.close ?? s.position.entryPrice;
        unreal +=
          s.position.side === 'LONG'
            ? (px - s.position.entryPrice) * s.position.remainingQty
            : (s.position.entryPrice - px) * s.position.remainingQty;
      }
    }
    const clampedUsed = Math.min(initial, used);
    const avail = Math.max(0, initial - clampedUsed);
    return {
      source: 'LOCAL_POOL' as const,
      totalEquity: initial + unreal,
      walletBalance: initial,
      initialBalance: initial,
      usedMargin: clampedUsed,
      availableMargin: avail,
      unrealizedPnl: unreal,
      openCount: openCnt,
      longCount: symbols.filter((s) => s.position?.side === 'LONG').length,
      shortCount: symbols.filter((s) => s.position?.side === 'SHORT').length,
      maxSameSide: PAPER_MAX_SAME_SIDE_POSITIONS,
      leverage: lev,
      dailyLossLocked: false,
    };
  }, [paperState, symbols, config.leverage]);

  const counts = useMemo(() => {
    const c: Record<MarketRegime, number> = {
      HIGH_VOLATILITY: 0,
      EXTREME_SENTIMENT: 0,
      TRENDING: 0,
      RANGING: 0,
      INSUFFICIENT_DATA: 0,
    };
    for (const s of symbols) {
      c[s.activeRegime.regime]++;
    }
    return c;
  }, [symbols]);

  const filtered = useMemo(() => {
    const q = query.trim().toUpperCase();
    return symbols.filter((s) => {
      if (regimeFilter !== 'ALL' && s.activeRegime.regime !== regimeFilter) return false;
      if (q && !s.profile.symbol.includes(q) && !s.profile.name.toUpperCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [symbols, query, regimeFilter]);

  const summaryCards: Array<{
    key: MarketRegime;
    title: string;
    subtitle: string;
    count: number;
    border: string;
    text: string;
    dot: string;
  }> = [
    {
      key: 'HIGH_VOLATILITY',
      title: '高危波动 · 波动预警',
      subtitle: `振幅>${config.highVolBarAtrMult}×ATR 或 比值>${config.highVolAtrRatio} · 主引擎不锁仓`,
      count: counts.HIGH_VOLATILITY,
      border: 'border-rose-500/35 hover:border-rose-500/60',
      text: 'text-rose-400',
      dot: 'bg-rose-500',
    },
    {
      key: 'EXTREME_SENTIMENT',
      title: config.enableExtremeReversal
        ? '极端情绪 · 反转≤10%保证金'
        : '极端情绪 · 情绪预警(反转关)',
      subtitle: `|费率|>${(config.fundingRateThreshold * 100).toFixed(2)}% + RSI极值/背离`,
      count: counts.EXTREME_SENTIMENT,
      border: 'border-purple-500/35 hover:border-purple-500/60',
      text: 'text-purple-300',
      dot: 'bg-purple-500',
    },
    {
      key: 'TRENDING',
      title: '单边趋势 · 放量突破',
      subtitle: `ADX>${config.adxTrendThreshold} (退<${config.adxRangeThreshold}) · EMA20/60排列 · 防抖${config.trendDebounceBars}根`,
      count: counts.TRENDING,
      border: 'border-emerald-500/35 hover:border-emerald-500/60',
      text: 'text-emerald-300',
      dot: 'bg-emerald-500',
    },
    {
      key: 'RANGING',
      title: '宽幅震荡 · 仅顺势突破',
      subtitle: `ADX<${config.adxRangeThreshold} · 不做回归 / 顺 EMA20/50 突破直通`,
      count: counts.RANGING,
      border: 'border-amber-500/30 hover:border-amber-500/55',
      text: 'text-amber-300',
      dot: 'bg-amber-400',
    },
  ];

  const usedPctOfWallet =
    poolSummary.walletBalance > 0
      ? (poolSummary.usedMargin / poolSummary.walletBalance) * 100
      : 0;

  return (
    <div className="space-y-4">
      {/* Shared Account Capital Strip (总权益 | 已用保证金 | 可用保证金 | 当前持仓数) */}
      <div
        data-testid="scanner-capital-bar"
        className="bg-[#0e1420] border border-cyan-500/30 rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-3"
      >
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs font-mono-num">
          <div className="flex items-center gap-2 font-sans">
            <Wallet className="w-4 h-4 text-cyan-400 shrink-0" />
            <span className="font-bold text-slate-200 whitespace-nowrap">共享逐仓资金池</span>
          </div>

          <div className="flex items-center gap-1.5 whitespace-nowrap">
            <span className="text-slate-400 font-sans">总权益</span>
            <span className="text-sm font-bold text-slate-100">
              ${poolSummary.totalEquity.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </span>
            <span
              className={`text-[11px] ${
                poolSummary.unrealizedPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
              }`}
            >
              (浮盈 {poolSummary.unrealizedPnl >= 0 ? '+' : '-'}$
              {Math.abs(poolSummary.unrealizedPnl).toFixed(2)})
            </span>
          </div>

          <span className="text-slate-700 hidden sm:inline">|</span>

          <div className="flex items-center gap-1.5 whitespace-nowrap">
            <span className="text-slate-400 font-sans">已用保证金</span>
            <span className="text-sm font-bold text-cyan-300">
              ${poolSummary.usedMargin.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </span>
            <span className="text-[11px] text-slate-400">({usedPctOfWallet.toFixed(1)}%)</span>
          </div>

          <span className="text-slate-700 hidden sm:inline">|</span>

          <div className="flex items-center gap-1.5 whitespace-nowrap">
            <span className="text-slate-400 font-sans">可用保证金</span>
            <span className="text-sm font-bold text-emerald-300">
              ${poolSummary.availableMargin.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </span>
          </div>

          <span className="text-slate-700 hidden sm:inline">|</span>

          <div className="flex items-center gap-1.5 whitespace-nowrap">
            <span className="text-slate-400 font-sans">当前持仓</span>
            <span
              className="px-2 py-0.5 rounded font-bold border bg-slate-800 text-slate-100 border-slate-700"
              title={`总持仓不限；同方向上限 ${poolSummary.maxSameSide} 个（单标的最多 1 仓，受可用保证金防透支约束）`}
            >
              <span className={poolSummary.longCount >= poolSummary.maxSameSide ? 'text-amber-300' : 'text-emerald-300'}>
                多 {poolSummary.longCount}/{poolSummary.maxSameSide}
              </span>
              <span className="text-slate-500 mx-1">|</span>
              <span className={poolSummary.shortCount >= poolSummary.maxSameSide ? 'text-amber-300' : 'text-rose-300'}>
                空 {poolSummary.shortCount}/{poolSummary.maxSameSide}
              </span>
            </span>
            {poolSummary.dailyLossLocked && (
              <span className="font-sans text-[10px] px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-300 border border-rose-500/40 font-semibold">
                单日熔断中
              </span>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 text-[11px]">
          <span
            className="hidden 2xl:inline font-mono-num text-slate-400"
            title="已用保证金 + 可用保证金 = 账户净本金（已扣除实际成交手续费）"
          >
            本金 ${poolSummary.walletBalance.toFixed(2)} · 单笔≤20%
          </span>
          <button
            type="button"
            onClick={onOpenPaperTab}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-emerald-500/15 text-emerald-300 border border-emerald-500/35 hover:bg-emerald-500/25 cursor-pointer whitespace-nowrap font-medium"
          >
            <Bot className="w-3.5 h-3.5" />
            <span>管理模拟盘</span>
          </button>
        </div>
      </div>

      {/* Live Data Feed Status Strip */}
      <div
        className={`px-3.5 py-2 rounded-lg border text-xs flex flex-wrap items-center justify-between gap-2 ${
          feedStatus.error
            ? 'bg-rose-500/10 border-rose-500/35 text-rose-200'
            : feedStatus.mode === 'BINANCE_LIVE'
              ? 'bg-emerald-500/8 border-emerald-500/30 text-emerald-200'
              : 'bg-amber-500/8 border-amber-500/30 text-amber-200'
        }`}
      >
        <div className="flex items-center gap-2">
          <span
            className={`w-2 h-2 rounded-full ${
              feedStatus.error
                ? 'bg-rose-500'
                : feedStatus.mode === 'BINANCE_LIVE'
                  ? 'bg-emerald-400 animate-pulse'
                  : 'bg-amber-400'
            }`}
          />
          {feedStatus.error ? (
            <span>
              <strong>当前为模拟数据，非实时行情</strong>：实盘同步失败（{feedStatus.error}），已回退至本地基准行情且禁止信号与云端写入，可点击重试。
            </span>
          ) : feedStatus.mode === 'BINANCE_LIVE' && feedStatus.syncedSymbols > 0 ? (
            <span>
              <strong>
                {feedStatus.exchangeSource === 'OKX_FALLBACK'
                  ? 'OKX USDT-M 永续实盘行情已接入（备用源）'
                  : 'Binance USDT-M 永续实盘行情已接入'}
              </strong>
              （{feedStatus.syncedSymbols}/{symbols.length} 标的 15m/1H/4H K线 / 资金费率 / OI
              {feedStatus.transport === 'SERVER_PROXY' ? ' · 服务端代理' : ' · 直连'}
              {feedStatus.lastSyncedAt
                ? ` · 同步于 ${new Date(feedStatus.lastSyncedAt).toLocaleTimeString('zh-CN', { hour12: false })}`
                : ' · 正在同步...'}
              ）
            </span>
          ) : feedStatus.mode === 'BINANCE_LIVE' ? (
            <span>
              <strong>正在连接实盘行情...</strong> 当前暂以本地基准占位数据预渲染（非实时行情，已禁止写入）。
            </span>
          ) : (
            <span>
              <strong>当前为模拟数据，非实时行情（多态压力测试模式）</strong>：覆盖红/紫/绿蓝/黄 4 种市场状态以方便压测状态机与冲击注入，可随时切回「实盘」。
            </span>
          )}
        </div>
        {feedStatus.error && (
          <button
            type="button"
            onClick={onRefreshLive}
            className="px-2.5 py-0.5 rounded bg-rose-500/20 border border-rose-500/40 text-rose-200 hover:bg-rose-500/30 cursor-pointer"
          >
            重新连接实盘行情
          </button>
        )}
      </div>

      {/* 4 Regime KPI Filter Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {summaryCards.map((card) => {
          const active = regimeFilter === card.key;
          return (
            <button
              type="button"
              key={card.key}
              onClick={() => setRegimeFilter(active ? 'ALL' : card.key)}
              className={`text-left p-3.5 rounded-xl bg-[#0e1420] border transition-all cursor-pointer ${
                active ? 'ring-1 ring-cyan-400/70 border-cyan-500/60 bg-[#121a2a]' : card.border
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <span className={`w-2 h-2 rounded-full shrink-0 ${card.dot}`} />
                  <span className={`text-xs font-semibold truncate ${card.text}`}>
                    {card.title}
                  </span>
                </div>
                <span className="text-xl font-bold font-mono-num text-slate-100">
                  {card.count}
                </span>
              </div>
              <div className="mt-1.5 text-[11px] text-slate-400 truncate">{card.subtitle}</div>
            </button>
          );
        })}
      </div>

      {/* Scanner Table Card */}
      <div className="bg-[#0d121c] border border-slate-800/90 rounded-xl overflow-hidden">
        {/* Table Toolbar */}
        <div className="px-4 py-3 border-b border-slate-800 flex flex-wrap items-center justify-between gap-3 bg-[#101624]">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-sm font-bold text-slate-100">
              {isNonLiveData
                ? 'USDT 永续合约标的池 · 模拟基准状态扫描台（非实时）'
                : 'USDT 永续合约标的池 · 实时状态扫描台'}
            </h2>
            <span
              className="text-[11px] font-mono-num px-2 py-0.5 rounded bg-slate-800 text-slate-300 border border-slate-700"
              title="大周期状态判定使用 EMA20/60 多空排列；执行周期放量突破方向过滤使用大周期 EMA20/50"
            >
              状态判定 {config.macroTimeframe} (EMA20/60) → 突破执行 {config.signalTimeframe || '15m'} (EMA20/50)
            </span>
            {counts.INSUFFICIENT_DATA > 0 && (
              <button
                type="button"
                onClick={() =>
                  setRegimeFilter(regimeFilter === 'INSUFFICIENT_DATA' ? 'ALL' : 'INSUFFICIENT_DATA')
                }
                className="text-[11px] font-mono-num px-2 py-0.5 rounded bg-slate-800 text-slate-300 border border-slate-600 hover:bg-slate-700 cursor-pointer"
              >
                数据不足: {counts.INSUFFICIENT_DATA}
              </button>
            )}
            {poolSummary.openCount > 0 && (
              <span className="text-[11px] font-mono-num px-2 py-0.5 rounded bg-cyan-500/15 text-cyan-300 border border-cyan-500/30">
                共享资金池持仓: {poolSummary.openCount} / 不限
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {regimeFilter !== 'ALL' && (
              <button
                type="button"
                onClick={() => setRegimeFilter('ALL')}
                className="text-xs px-2.5 py-1 rounded-md bg-slate-800 text-slate-300 hover:bg-slate-700 cursor-pointer"
              >
                显示全部 ({symbols.length})
              </button>
            )}
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="筛选标的 (如 BTC)..."
                className="pl-8 pr-3 py-1.5 text-xs rounded-lg bg-slate-950 border border-slate-800 text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-cyan-500/50 w-44"
              />
            </div>
          </div>
        </div>

        {/* Responsive Table */}
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800/90 text-[11px] font-semibold text-slate-400 uppercase tracking-wider bg-[#0b1019] whitespace-nowrap">
                <th className="py-2.5 px-4">永续合约 / {isNonLiveData ? '基准价 (24h涨跌)' : '最新价 (24h涨跌)'}</th>
                <th className="py-2.5 px-3">当前行情状态</th>
                <th className="py-2.5 px-3">当前主引擎动作</th>
                <th
                  className="py-2.5 px-3 text-right"
                  title="大周期状态判定使用 ADX(14) + EMA20/60 排列；放量突破方向过滤使用大周期 EMA20/50"
                >
                  ADX(14) &amp; EMA20/60排列
                </th>
                <th className="py-2.5 px-3 text-right">ATR 波动 / 振幅</th>
                <th className="py-2.5 px-3 text-right">RSI(14) / %B</th>
                <th className="py-2.5 px-3 text-right">资金费率 &amp; OI变化</th>
                <th className="py-2.5 px-4 text-right">逐仓占用保证金与持仓状态</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60 text-xs">
              {filtered.map((item) => {
                const snap = item.activeRegime;
                const ind = snap.indicators;
                const lastBar = item.candles15m[item.candles15m.length - 1];
                const isSelected = item.profile.symbol === selectedSymbol;

                // Prioritize real backend shared-pool position whenever connected
                const backendPos = paperPosMap.get(item.profile.symbol) ?? null;
                const useBackendPool = Boolean(paperState?.account);

                // Normalize display fields for unambiguous label: "空 · $1,500 (15.0%) · 剩100%"
                let displayPos: {
                  side: 'LONG' | 'SHORT';
                  marginUsd: number;
                  marginPct: number;
                  remainingPct: number;
                  unrealPnl: number;
                  currentStopLoss: number;
                  protectionStage: ProfitProtectionStage;
                  partialTpDone: boolean;
                  tightenedByHighVol: boolean;
                  protectedCount: number;
                } | null = null;

                if (useBackendPool) {
                  if (backendPos) {
                    const sharePct =
                      poolSummary.totalEquity > 0
                        ? (backendPos.isolated_margin / poolSummary.totalEquity) * 100
                        : backendPos.margin_share_pct ?? 0;
                    const remPct =
                      backendPos.initial_qty > 0
                        ? Math.round((backendPos.remaining_qty / backendPos.initial_qty) * 100)
                        : Math.round(backendPos.remaining_ratio_pct ?? 100);
                    displayPos = {
                      side: backendPos.side,
                      marginUsd: backendPos.isolated_margin,
                      marginPct: sharePct,
                      remainingPct: remPct,
                      unrealPnl: backendPos.unrealized_pnl,
                      currentStopLoss: backendPos.current_stop_loss,
                      protectionStage: resolveProfitProtectionStage(backendPos),
                      partialTpDone: backendPos.partial_tp_done,
                      tightenedByHighVol: backendPos.tightened_by_high_vol,
                      protectedCount: backendPos.regime_switch_protected_count,
                    };
                  }
                } else if (item.position) {
                  const p = item.position;
                  const remRatio = p.initialQty > 0 ? p.remainingQty / p.initialQty : 1;
                  const marginUsd = (p.initialNotional / Math.max(1, poolSummary.leverage)) * remRatio;
                  const marginPct =
                    poolSummary.totalEquity > 0
                      ? (marginUsd / poolSummary.totalEquity) * 100
                      : 0;
                  const unrealPnl =
                    p.side === 'LONG'
                      ? (lastBar.close - p.entryPrice) * p.remainingQty
                      : (p.entryPrice - lastBar.close) * p.remainingQty;
                  const localStage: ProfitProtectionStage = p.partialTpDone
                    ? 'HALF_CLOSED_1R'
                    : (p.side === 'LONG' && p.currentStopLoss >= p.entryPrice) ||
                        (p.side === 'SHORT' && p.currentStopLoss <= p.entryPrice)
                      ? 'BREAKEVEN_0_6R'
                      : 'NONE';
                  displayPos = {
                    side: p.side,
                    marginUsd,
                    marginPct,
                    remainingPct: Math.round(remRatio * 100),
                    unrealPnl,
                    currentStopLoss: p.currentStopLoss,
                    protectionStage: localStage,
                    partialTpDone: p.partialTpDone,
                    tightenedByHighVol: p.tightenedByHighVol,
                    protectedCount: p.regimeSwitchProtectedCount,
                  };
                }

                const isFundingHigh = Math.abs(ind.fundingRate) > config.fundingRateThreshold;
                const isBarSpike =
                  Number.isFinite(ind.barRangeAtrMult) &&
                  ind.barRangeAtrMult > config.highVolBarAtrMult;
                const isAtrRatioHigh =
                  Number.isFinite(ind.atrRatio) && ind.atrRatio > config.highVolAtrRatio;
                const isInsufficient = snap.regime === 'INSUFFICIENT_DATA';
                const otherRegimeSnap =
                  config.macroTimeframe === '1H' ? item.regime4h : item.regime1h;
                const otherRegimeShort =
                  otherRegimeSnap.regime === 'INSUFFICIENT_DATA'
                    ? '数据不足'
                    : otherRegimeSnap.regime === 'HIGH_VOLATILITY'
                      ? '高危'
                      : otherRegimeSnap.regime === 'EXTREME_SENTIMENT'
                        ? '极端情绪'
                        : otherRegimeSnap.regime === 'TRENDING'
                          ? otherRegimeSnap.trendDirection === 'BEAR'
                            ? '空头趋势'
                            : '多头趋势'
                          : '震荡';

                return (
                  <tr
                    key={item.profile.symbol}
                    onClick={() => onSelectSymbol(item.profile.symbol)}
                    className={`transition-colors cursor-pointer ${
                      isSelected
                        ? 'bg-cyan-500/10 hover:bg-cyan-500/12'
                        : 'hover:bg-slate-800/40'
                    }`}
                  >
                    {/* Symbol & Price */}
                    <td className="py-3 px-4">
                      <div className="flex items-center gap-2.5">
                        <div
                          className={`w-1 h-8 rounded-full shrink-0 ${
                            isSelected ? 'bg-cyan-400' : 'bg-slate-800'
                          }`}
                        />
                        <div>
                          <div className="flex items-center gap-1.5">
                            <span className="font-bold text-slate-100 font-mono-num">
                              {item.profile.symbol}
                            </span>
                          </div>
                          <div className="flex items-center gap-1.5 mt-0.5 font-mono-num">
                            <span className="text-slate-200 font-medium">
                              ${formatPrice(lastBar.close, item.profile.symbol)}
                            </span>
                            <span
                              title="24小时涨跌幅"
                              className={`text-[11px] inline-flex items-center gap-0.5 whitespace-nowrap ${
                                item.priceChange24hPct >= 0
                                  ? 'text-emerald-400'
                                  : 'text-rose-400'
                              }`}
                            >
                              <span className="text-[10px] text-slate-500 font-sans">24h</span>
                              {item.priceChange24hPct >= 0 ? (
                                <ArrowUpRight className="w-3 h-3" />
                              ) : (
                                <ArrowDownRight className="w-3 h-3" />
                              )}
                              {item.priceChange24hPct >= 0 ? '+' : '-'}
                              {Math.abs(item.priceChange24hPct).toFixed(2)}%
                            </span>
                          </div>
                        </div>
                      </div>
                    </td>

                    {/* Colored Regime Tag + 1H/4H Resonance */}
                    <td className="py-3 px-3">
                      <div className="flex flex-col items-start gap-1">
                        <RegimeBadge
                          regime={snap.regime}
                          trendDirection={snap.trendDirection}
                          sentimentBias={snap.sentimentBias}
                          hysteresisActive={snap.hysteresisActive}
                          debounceCurrent={snap.debounceProgress.current}
                          debounceRequired={snap.debounceProgress.required}
                        />
                        <span className="text-[10px] font-mono-num text-slate-400 whitespace-nowrap">
                          {item.regime1h.regime === 'INSUFFICIENT_DATA' &&
                          item.regime4h.regime === 'INSUFFICIENT_DATA'
                            ? '1H/4H 数据不足'
                            : item.regime1h.regime === item.regime4h.regime &&
                                item.regime1h.regime !== 'INSUFFICIENT_DATA'
                              ? '1H/4H 同态共振'
                              : `另一周期(${config.macroTimeframe === '1H' ? '4H' : '1H'}): ${otherRegimeShort}`}
                        </span>
                      </div>
                    </td>

                    {/* Active Primary Engine Action */}
                    <td className="py-3 px-3">
                      <StrategyPill
                        strategy={snap.activeStrategy}
                        regime={snap.regime}
                        enableExtremeReversal={config.enableExtremeReversal}
                        signalTimeframe={config.signalTimeframe || '15m'}
                      />
                    </td>

                    {/* ADX & EMA20/60 */}
                    <td className="py-3 px-3 text-right font-mono-num whitespace-nowrap">
                      <div
                        className={`font-semibold ${
                          isInsufficient || !Number.isFinite(ind.adx14)
                            ? 'text-slate-500'
                            : ind.adx14 > config.adxTrendThreshold
                              ? 'text-emerald-300'
                              : ind.adx14 < config.adxRangeThreshold
                                ? 'text-amber-300'
                                : 'text-slate-300'
                        }`}
                      >
                        ADX {Number.isFinite(ind.adx14) ? ind.adx14.toFixed(1) : '--'}
                      </div>
                      <div className="text-[11px] mt-0.5 text-slate-400">
                        {isInsufficient || !Number.isFinite(ind.emaSpreadPct) ? (
                          <span className="text-slate-500">EMA20/60 预热不足</span>
                        ) : ind.emaAlignment === 'BULL' ? (
                          <span className="text-emerald-400">
                            多头 +{(ind.emaSpreadPct * 100).toFixed(2)}%
                          </span>
                        ) : ind.emaAlignment === 'BEAR' ? (
                          <span className="text-sky-400">
                            空头 {(ind.emaSpreadPct * 100).toFixed(2)}%
                          </span>
                        ) : (
                          <span>EMA20/60 纠缠</span>
                        )}
                      </div>
                    </td>

                    {/* ATR Ratio & Single Bar Range Multiple */}
                    <td className="py-3 px-3 text-right font-mono-num whitespace-nowrap">
                      <div
                        className={`font-semibold ${
                          isAtrRatioHigh
                            ? 'text-rose-400'
                            : Number.isFinite(ind.atrRatio)
                              ? 'text-slate-200'
                              : 'text-slate-500'
                        }`}
                      >
                        比值 {Number.isFinite(ind.atrRatio) ? `${ind.atrRatio.toFixed(2)}×` : '--'}
                      </div>
                      <div
                        className={`text-[11px] mt-0.5 ${
                          isBarSpike ? 'text-rose-400 font-semibold' : 'text-slate-400'
                        }`}
                      >
                        振幅{' '}
                        {Number.isFinite(ind.barRangeAtrMult)
                          ? `${ind.barRangeAtrMult.toFixed(2)}×ATR`
                          : '--'}
                      </div>
                    </td>

                    {/* RSI(14) & Bollinger %B */}
                    <td className="py-3 px-3 text-right font-mono-num whitespace-nowrap">
                      <div className="flex items-center justify-end gap-1">
                        <span
                          className={`font-semibold ${
                            !Number.isFinite(ind.rsi14)
                              ? 'text-slate-500'
                              : ind.rsi14 > config.rsiOverbought || ind.rsi14 < config.rsiOversold
                                ? 'text-purple-300'
                                : 'text-slate-200'
                          }`}
                        >
                          {Number.isFinite(ind.rsi14) ? ind.rsi14.toFixed(1) : '--'}
                        </span>
                        {ind.rsiDivergence !== 'NONE' && (
                          <span className="text-[10px] px-1 rounded bg-purple-500/25 text-purple-200 whitespace-nowrap">
                            {ind.rsiDivergence === 'BEARISH' ? '顶背离' : '底背离'}
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] mt-0.5 text-slate-400">
                        %B{' '}
                        {Number.isFinite(ind.bollinger.percentB)
                          ? `${(ind.bollinger.percentB * 100).toFixed(0)}%`
                          : '--'}
                      </div>
                    </td>

                    {/* Funding Rate & OI Change */}
                    <td className="py-3 px-3 text-right font-mono-num whitespace-nowrap">
                      <div
                        className={`font-semibold ${
                          isFundingHigh
                            ? 'text-purple-300'
                            : ind.fundingRate >= 0
                              ? 'text-emerald-400/90'
                              : 'text-rose-400/90'
                        }`}
                      >
                        {ind.fundingRate >= 0 ? '+' : ''}
                        {(ind.fundingRate * 100).toFixed(4)}%
                      </div>
                      <div
                        className={`text-[11px] mt-0.5 ${
                          ind.oiChangeRate >= 0 ? 'text-cyan-300/80' : 'text-slate-400'
                        }`}
                      >
                        OI {ind.oiChangeRate >= 0 ? '+' : ''}
                        {(ind.oiChangeRate * 100).toFixed(2)}%
                      </div>
                    </td>

                    {/* Unambiguous Shared-Pool Position & Margin Display */}
                    <td className="py-3 px-4 text-right whitespace-nowrap">
                      {displayPos ? (
                        <div className="inline-flex flex-col items-end gap-1">
                          <div className="flex items-center gap-1.5 whitespace-nowrap">
                            <span
                              className={`text-[11px] font-mono-num font-bold px-2 py-0.5 rounded border whitespace-nowrap ${
                                displayPos.side === 'LONG'
                                  ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
                                  : 'bg-rose-500/15 text-rose-300 border-rose-500/35'
                              }`}
                            >
                              {displayPos.side === 'LONG' ? '多' : '空'} · $
                              {displayPos.marginUsd.toLocaleString('en-US', {
                                maximumFractionDigits: 0,
                              })}{' '}
                              ({displayPos.marginPct.toFixed(1)}%) · 剩{displayPos.remainingPct}%
                            </span>
                          </div>
                          <div className="flex items-center gap-1.5 text-[10px] font-mono-num whitespace-nowrap">
                            <span
                              className={`font-semibold ${
                                displayPos.unrealPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
                              }`}
                            >
                              浮盈 {displayPos.unrealPnl >= 0 ? '+' : '-'}$
                              {Math.abs(displayPos.unrealPnl).toFixed(1)}
                            </span>
                            <span
                              className={`${
                                displayPos.protectionStage === 'TRAILING_2R'
                                  ? 'text-violet-300'
                                  : displayPos.protectionStage === 'TRAILING_1_2R'
                                    ? 'text-cyan-300'
                                    : displayPos.protectionStage === 'HALF_CLOSED_1R'
                                      ? 'text-teal-300'
                                      : displayPos.protectionStage === 'BREAKEVEN_0_6R'
                                        ? 'text-emerald-300'
                                        : 'text-slate-400'
                              }`}
                            >
                              SL ${formatPrice(displayPos.currentStopLoss, item.profile.symbol)}
                            </span>
                            {displayPos.protectionStage === 'TRAILING_2R' ? (
                              <span className="font-sans px-1 rounded bg-violet-500/20 text-violet-300">
                                追踪锁利中(0.25R)
                              </span>
                            ) : displayPos.protectionStage === 'TRAILING_1_2R' ? (
                              <span className="font-sans px-1 rounded bg-cyan-500/20 text-cyan-300">
                                追踪锁利中(0.35R)
                              </span>
                            ) : displayPos.protectionStage === 'HALF_CLOSED_1R' ? (
                              <span className="font-sans px-1 rounded bg-teal-500/20 text-teal-300">
                                1.0R已平半仓
                              </span>
                            ) : displayPos.protectionStage === 'BREAKEVEN_0_6R' ? (
                              <span className="font-sans px-1 rounded bg-emerald-500/20 text-emerald-300">
                                0.6R保本
                              </span>
                            ) : null}
                            {displayPos.tightenedByHighVol && (
                              <span className="inline-flex items-center gap-0.5 px-1 rounded bg-rose-500/20 text-rose-300">
                                <AlertTriangle className="w-2.5 h-2.5" />
                                1.0×ATR收紧
                              </span>
                            )}
                            {displayPos.protectedCount > 0 && (
                              <span className="inline-flex items-center gap-0.5 px-1 rounded bg-emerald-500/15 text-emerald-300">
                                <ShieldCheck className="w-2.5 h-2.5" />
                                旧仓保护×{displayPos.protectedCount}
                              </span>
                            )}
                          </div>
                        </div>
                      ) : isInsufficient ? (
                        <span className="text-[11px] text-slate-500 whitespace-nowrap">
                          数据不足 · 暂不开仓
                        </span>
                      ) : (
                        <span className="text-[11px] text-slate-500 whitespace-nowrap">
                          空仓等待 {config.signalTimeframe || '15m'} 信号
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
