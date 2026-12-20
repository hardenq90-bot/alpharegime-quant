import React, { useMemo, useState } from 'react';
import {
  AlertOctagon,
  CheckCircle2,
  CircleDashed,
  Flame,
  Layers,
  ShieldCheck,
  TrendingUp,
  Zap,
} from 'lucide-react';
import { computeMicroIndicatorsSeries } from '../engine/indicators.ts';
import { evaluateRegimeSeries } from '../engine/regimeDetector.ts';
import type {
  EngineConfig,
  MarketRegime,
  RegimeSnapshot,
  SymbolLiveState,
} from '../engine/types.ts';
import type { PaperPosition } from '../services/paperApi.ts';
import {
  formatPrice,
  formatUsd,
  REGIME_COLORS,
  RegimeBadge,
  StrategyPill,
} from './RegimeBadge.tsx';

interface SymbolInspectorProps {
  symbolState: SymbolLiveState;
  config: EngineConfig;
  sharedPaperPosition?: PaperPosition | null;
  sharedAccountEquity?: number;
  onInjectShock: (
    symbol: string,
    kind: MarketRegime | 'BULL_BREAKOUT' | 'BEAR_BREAKDOWN'
  ) => void;
}

export const SymbolInspector: React.FC<SymbolInspectorProps> = ({
  symbolState,
  config,
  sharedPaperPosition,
  sharedAccountEquity = 10000,
  onInjectShock,
}) => {
  const [chartMode, setChartMode] = useState<'MACRO' | 'EXEC_15M'>('MACRO');
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const macroCandles =
    config.macroTimeframe === '4H' ? symbolState.candles4h : symbolState.candles1h;

  const { snapshots } = useMemo(
    () =>
      evaluateRegimeSeries(
        symbolState.profile.symbol,
        config.macroTimeframe,
        macroCandles,
        config
      ),
    [symbolState.profile.symbol, config, macroCandles]
  );

  const microAll = useMemo(
    () => computeMicroIndicatorsSeries(symbolState.candles15m, config.breakoutLookbackBars),
    [symbolState.candles15m, config.breakoutLookbackBars]
  );

  // Macro chart slice (64 bars)
  const visMacroCount = Math.min(64, snapshots.length);
  const macroOffset = Math.max(0, snapshots.length - visMacroCount);
  const visSnaps: RegimeSnapshot[] = snapshots.slice(macroOffset);
  const visMacroCandles = macroCandles.slice(macroOffset);

  // 15m execution chart slice (72 bars = 18 hours)
  const visMicroCount = Math.min(72, microAll.length);
  const microOffset = Math.max(0, microAll.length - visMicroCount);
  const visMicro = microAll.slice(microOffset);
  const visMicroCandles = symbolState.candles15m.slice(microOffset);

  const latestSnap = symbolState.activeRegime;
  const pos = useMemo(() => {
    if (sharedPaperPosition !== undefined) {
      if (!sharedPaperPosition) return null;
      return {
        side: sharedPaperPosition.side,
        entryPrice: sharedPaperPosition.entry_price,
        currentStopLoss: sharedPaperPosition.current_stop_loss,
        takeProfit: sharedPaperPosition.take_profit,
        partialTpDone: sharedPaperPosition.partial_tp_done,
        tightenedByHighVol: sharedPaperPosition.tightened_by_high_vol,
        trailingAtrMult: sharedPaperPosition.trailing_atr_mult,
        marginUsd: sharedPaperPosition.isolated_margin,
        marginPct:
          sharedAccountEquity > 0
            ? (sharedPaperPosition.isolated_margin / sharedAccountEquity) * 100
            : sharedPaperPosition.margin_share_pct ?? 0,
        remainingPct:
          sharedPaperPosition.initial_qty > 0
            ? Math.round((sharedPaperPosition.remaining_qty / sharedPaperPosition.initial_qty) * 100)
            : 100,
      };
    }
    if (!symbolState.position) return null;
    const p = symbolState.position;
    const remRatio = p.initialQty > 0 ? p.remainingQty / p.initialQty : 1;
    const marginUsd = (p.initialNotional / Math.max(1, config.leverage || 5)) * remRatio;
    return {
      side: p.side,
      entryPrice: p.entryPrice,
      currentStopLoss: p.currentStopLoss,
      takeProfit: p.takeProfit,
      partialTpDone: p.partialTpDone,
      tightenedByHighVol: p.tightenedByHighVol,
      trailingAtrMult: p.trailingAtrMult,
      marginUsd,
      marginPct: sharedAccountEquity > 0 ? (marginUsd / sharedAccountEquity) * 100 : 0,
      remainingPct: Math.round(remRatio * 100),
    };
  }, [sharedPaperPosition, sharedAccountEquity, symbolState.position, config.leverage]);
  const latestPrice = symbolState.candles15m[symbolState.candles15m.length - 1]?.close ?? 0;

  const width = 820;
  const height = 276;
  const padL = 12;
  const padR = 68;
  const padT = 14;
  const padB = chartMode === 'EXEC_15M' ? 54 : 26;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  // Price bounds for active chart mode (strictly finite-safe so warmup NaNs never poison scale)
  const { minP, maxP, maxVol } = useMemo(() => {
    let mn = Infinity;
    let mx = -Infinity;
    let mv = 1;
    const includeVal = (v: number | undefined) => {
      if (v !== undefined && Number.isFinite(v)) {
        if (v < mn) mn = v;
        if (v > mx) mx = v;
      }
    };
    if (chartMode === 'MACRO') {
      for (let i = 0; i < visMacroCandles.length; i++) {
        const c = visMacroCandles[i];
        const ind = visSnaps[i]?.indicators;
        includeVal(c.low);
        includeVal(c.high);
        if (ind) {
          includeVal(ind.bollinger.lower);
          includeVal(ind.bollinger.upper);
          includeVal(ind.ema20);
          includeVal(ind.ema60);
        }
      }
    } else {
      for (let i = 0; i < visMicroCandles.length; i++) {
        const c = visMicroCandles[i];
        const m = visMicro[i];
        includeVal(c.low);
        includeVal(c.high);
        includeVal(m.bollinger.lower);
        includeVal(m.bollinger.upper);
        includeVal(m.prevLow20);
        includeVal(m.prevHigh20);
        if (c.volume > mv) mv = c.volume;
      }
    }
    if (pos) {
      includeVal(pos.currentStopLoss);
      includeVal(pos.entryPrice);
      if (pos.takeProfit !== null) includeVal(pos.takeProfit);
    }
    if (!Number.isFinite(mn) || !Number.isFinite(mx) || mx <= mn) {
      return { minP: 0, maxP: 100, maxVol: 1 };
    }
    const pad = (mx - mn) * 0.08;
    return { minP: mn - pad, maxP: mx + pad, maxVol: mv };
  }, [chartMode, visMacroCandles, visSnaps, visMicroCandles, visMicro, pos]);

  const activeLen = chartMode === 'MACRO' ? visMacroCandles.length : visMicroCandles.length;
  const xOf = (i: number) =>
    padL + (activeLen > 1 ? (i / (activeLen - 1)) * plotW : plotW / 2);
  const yOf = (p: number) => padT + ((maxP - p) / Math.max(1e-9, maxP - minP)) * plotH;
  const stepW = activeLen > 1 ? plotW / (activeLen - 1) : 12;
  const candleW = Math.max(3, Math.min(9, stepW * 0.6));

  const buildMacroPath = (getter: (s: RegimeSnapshot) => number) => {
    let segStarted = false;
    const parts: string[] = [];
    for (let i = 0; i < visSnaps.length; i++) {
      const val = getter(visSnaps[i]);
      if (!Number.isFinite(val)) {
        segStarted = false;
        continue;
      }
      parts.push(`${segStarted ? 'L' : 'M'}${xOf(i).toFixed(1)},${yOf(val).toFixed(1)}`);
      segStarted = true;
    }
    return parts.join(' ');
  };

  const buildMicroPath = (getter: (m: (typeof visMicro)[number]) => number) => {
    let segStarted = false;
    const parts: string[] = [];
    for (let i = 0; i < visMicro.length; i++) {
      const val = getter(visMicro[i]);
      if (!Number.isFinite(val)) {
        segStarted = false;
        continue;
      }
      parts.push(`${segStarted ? 'L' : 'M'}${xOf(i).toFixed(1)},${yOf(val).toFixed(1)}`);
      segStarted = true;
    }
    return parts.join(' ');
  };

  const activeMacroHover =
    chartMode === 'MACRO' && hoverIdx !== null && visSnaps[hoverIdx]
      ? visSnaps[hoverIdx]
      : latestSnap;
  const activeMicroHover =
    chartMode === 'EXEC_15M' && hoverIdx !== null && visMicro[hoverIdx]
      ? visMicro[hoverIdx]
      : visMicro[visMicro.length - 1];

  const sym = symbolState.profile.symbol;
  const anyInsufficient =
    symbolState.regime1h.regime === 'INSUFFICIENT_DATA' ||
    symbolState.regime4h.regime === 'INSUFFICIENT_DATA';
  const isDualResonant =
    !anyInsufficient && symbolState.regime1h.regime === symbolState.regime4h.regime;

  return (
    <div className="bg-[#0d121c] border border-slate-800/90 rounded-xl overflow-hidden">
      {/* Inspector Header + Shock Test Controls */}
      <div className="px-4 py-3 border-b border-slate-800 bg-[#101624] flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <span className="text-base font-bold font-mono-num text-slate-100">
              {symbolState.profile.symbol}
            </span>
            <span className="text-xs font-mono-num text-cyan-300 font-semibold">
              ${formatPrice(latestPrice, sym)}
            </span>
          </div>
          <RegimeBadge
            regime={latestSnap.regime}
            trendDirection={latestSnap.trendDirection}
            sentimentBias={latestSnap.sentimentBias}
            hysteresisActive={latestSnap.hysteresisActive}
            debounceCurrent={latestSnap.debounceProgress.current}
            debounceRequired={latestSnap.debounceProgress.required}
          />
          <span className="text-xs text-slate-400 hidden lg:inline">
            {latestSnap.triggerReason}
          </span>
        </div>

        {/* Interactive Shock Injection Toolbar */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-slate-500 mr-1">风控冲击压测:</span>
          <button
            type="button"
            onClick={() => onInjectShock(symbolState.profile.symbol, 'HIGH_VOLATILITY')}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-medium bg-rose-500/15 text-rose-300 border border-rose-500/35 hover:bg-rose-500/25 transition-colors cursor-pointer"
          >
            <AlertOctagon className="w-3 h-3" />
            <span>高危波动冲击</span>
          </button>
          <button
            type="button"
            onClick={() => onInjectShock(symbolState.profile.symbol, 'EXTREME_SENTIMENT')}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-medium bg-purple-500/15 text-purple-300 border border-purple-500/35 hover:bg-purple-500/25 transition-colors cursor-pointer"
          >
            <Flame className="w-3 h-3" />
            <span>极端情绪过热</span>
          </button>
          <button
            type="button"
            onClick={() => onInjectShock(symbolState.profile.symbol, 'BULL_BREAKOUT')}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-medium bg-emerald-500/15 text-emerald-300 border border-emerald-500/35 hover:bg-emerald-500/25 transition-colors cursor-pointer"
          >
            <TrendingUp className="w-3 h-3" />
            <span>放量多头突破</span>
          </button>
        </div>
      </div>

      {/* 1H / 4H Dual-Timeframe Resonance Bar */}
      <div className="px-4 py-2 bg-[#0b1019] border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-300">
            <Layers className="w-3.5 h-3.5 text-cyan-400" />
            1H / 4H 双周期共振诊断:
          </span>
          <div className="flex items-center gap-1.5">
            <span className="text-[11px] font-mono-num text-slate-400">1H:</span>
            <RegimeBadge
              regime={symbolState.regime1h.regime}
              trendDirection={symbolState.regime1h.trendDirection}
              compact
            />
            <span className="text-[11px] font-mono-num text-slate-400">
              (ADX {Number.isFinite(symbolState.regime1h.indicators.adx14) ? symbolState.regime1h.indicators.adx14.toFixed(1) : '--'} · {symbolState.candles1h.length}根)
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="text-[11px] font-mono-num text-slate-400">4H:</span>
            <RegimeBadge
              regime={symbolState.regime4h.regime}
              trendDirection={symbolState.regime4h.trendDirection}
              compact
            />
            <span className="text-[11px] font-mono-num text-slate-400">
              (ADX {Number.isFinite(symbolState.regime4h.indicators.adx14) ? symbolState.regime4h.indicators.adx14.toFixed(1) : '--'} · {symbolState.candles4h.length}根)
            </span>
          </div>
          <span
            className={`text-[11px] px-2 py-0.5 rounded font-medium ${
              anyInsufficient
                ? 'bg-slate-800 text-slate-300 border border-slate-700'
                : isDualResonant
                  ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                  : 'bg-amber-500/12 text-amber-300 border border-amber-500/30'
            }`}
          >
            {anyInsufficient
              ? '部分周期数据不足（需至少60根已收盘K线）'
              : isDualResonant
                ? '双周期同态共振'
                : '大小周期分歧（以选定主周期展示）'}
          </span>
        </div>

        {/* Chart Mode Switcher: Macro Regime vs 15m Execution */}
        <div className="flex items-center bg-slate-900 p-0.5 rounded-md border border-slate-800">
          <button
            type="button"
            onClick={() => {
              setChartMode('MACRO');
              setHoverIdx(null);
            }}
            className={`px-2.5 py-1 rounded text-[11px] font-medium cursor-pointer transition-colors ${
              chartMode === 'MACRO'
                ? 'bg-cyan-500/20 text-cyan-300'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            大周期 ({config.macroTimeframe} 状态色带)
          </button>
          <button
            type="button"
            onClick={() => {
              setChartMode('EXEC_15M');
              setHoverIdx(null);
            }}
            className={`px-2.5 py-1 rounded text-[11px] font-medium cursor-pointer transition-colors ${
              chartMode === 'EXEC_15M'
                ? 'bg-cyan-500/20 text-cyan-300'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            执行周期 (15m + 放量柱)
          </button>
        </div>
      </div>

      {/* Main Content Grid */}
      <div className="grid grid-cols-1 xl:grid-cols-12 divide-y xl:divide-y-0 xl:divide-x divide-slate-800/80">
        {/* Left: Interactive K-Line Chart (7 cols) */}
        <div className="xl:col-span-7 p-4 space-y-3">
          {/* Chart Legend & Hover Readout */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono-num">
            {chartMode === 'MACRO' ? (
              <>
                <div className="flex flex-wrap items-center gap-3">
                  <span className="text-cyan-400">
                    ― EMA20: {formatPrice(activeMacroHover.indicators.ema20, sym)}
                  </span>
                  <span className="text-emerald-400" title="放量突破开仓方向过滤使用大周期 EMA20/50">
                    EMA50(突破过滤): {formatPrice(activeMacroHover.indicators.ema50 ?? NaN, sym)}
                  </span>
                  <span className="text-amber-400" title="大周期市场状态 P3 单边趋势判定使用 EMA20/60">
                    ― EMA60(状态判定): {formatPrice(activeMacroHover.indicators.ema60, sym)}
                  </span>
                  <span className="text-slate-400">
                    BB(20,2): {formatPrice(activeMacroHover.indicators.bollinger.lower, sym)} ~{' '}
                    {formatPrice(activeMacroHover.indicators.bollinger.upper, sym)}
                  </span>
                </div>
                <div className="flex items-center gap-2 text-slate-400">
                  <span>
                    ADX:{' '}
                    <strong className="text-slate-200">
                      {Number.isFinite(activeMacroHover.indicators.adx14)
                        ? activeMacroHover.indicators.adx14.toFixed(1)
                        : '--'}
                    </strong>
                  </span>
                  <span>
                    RSI:{' '}
                    <strong className="text-slate-200">
                      {Number.isFinite(activeMacroHover.indicators.rsi14)
                        ? activeMacroHover.indicators.rsi14.toFixed(1)
                        : '--'}
                    </strong>
                  </span>
                  <span>
                    FR:{' '}
                    <strong className="text-slate-200">
                      {(activeMacroHover.indicators.fundingRate * 100).toFixed(4)}%
                    </strong>
                  </span>
                </div>
              </>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-3">
                  <span className="text-emerald-400">
                    ┈ 20根高点: {formatPrice(activeMicroHover?.prevHigh20 ?? 0, sym)}
                  </span>
                  <span className="text-rose-400">
                    ┈ 20根低点: {formatPrice(activeMicroHover?.prevLow20 ?? 0, sym)}
                  </span>
                  <span className="text-cyan-400">
                    ― EMA20: {formatPrice(activeMicroHover?.ema20 ?? 0, sym)}
                  </span>
                </div>
                <div className="flex items-center gap-2 text-slate-400">
                  <span>
                    量比:{' '}
                    <strong
                      className={
                        (activeMicroHover?.volumeRatio ?? 0) >= config.breakoutVolumeMult
                          ? 'text-emerald-300'
                          : 'text-slate-200'
                      }
                    >
                      {(activeMicroHover?.volumeRatio ?? 0).toFixed(2)}×
                    </strong>
                  </span>
                  <span>
                    15m RSI:{' '}
                    <strong className="text-slate-200">
                      {(activeMicroHover?.rsi14 ?? 50).toFixed(1)}
                    </strong>
                  </span>
                  <span>
                    15m ATR:{' '}
                    <strong className="text-slate-200">
                      {formatPrice(activeMicroHover?.atr14 ?? 0, sym)}
                    </strong>
                  </span>
                </div>
              </>
            )}
          </div>

          {/* SVG Chart */}
          <div className="relative bg-[#090d14] border border-slate-800/80 rounded-lg overflow-hidden">
            <svg
              viewBox={`0 0 ${width} ${height}`}
              className="w-full h-[276px] select-none"
              onMouseLeave={() => setHoverIdx(null)}
            >
              {/* Regime Background Bands (Macro Mode) */}
              {chartMode === 'MACRO' &&
                visSnaps.map((snap, i) => {
                  const bx = xOf(i) - stepW / 2;
                  const fill =
                    snap.regime === 'TRENDING' && snap.trendDirection === 'BEAR'
                      ? 'rgba(56, 189, 248, 0.14)'
                      : REGIME_COLORS[snap.regime].ribbon;
                  return (
                    <rect
                      key={`bg-${i}`}
                      x={Math.max(padL, bx)}
                      y={padT}
                      width={stepW + 0.5}
                      height={plotH}
                      fill={fill}
                    />
                  );
                })}

              {/* Horizontal Grid + Right Price Axis */}
              {[0, 0.25, 0.5, 0.75, 1].map((t, idx) => {
                const y = padT + t * plotH;
                const p = maxP - t * (maxP - minP);
                return (
                  <g key={`grid-${idx}`}>
                    <line
                      x1={padL}
                      x2={width - padR}
                      y1={y}
                      y2={y}
                      stroke="rgba(148,163,184,0.1)"
                      strokeDasharray="3 3"
                    />
                    <text
                      x={width - padR + 6}
                      y={y + 3}
                      fill="#94a3b8"
                      fontSize="10"
                      fontFamily="JetBrains Mono, monospace"
                    >
                      {formatPrice(p, sym)}
                    </text>
                  </g>
                );
              })}

              {/* Overlay Indicators */}
              {chartMode === 'MACRO' ? (
                <>
                  <path
                    d={buildMacroPath((s) => s.indicators.bollinger.upper)}
                    fill="none"
                    stroke="rgba(148, 163, 184, 0.35)"
                    strokeWidth="1"
                    strokeDasharray="3 3"
                  />
                  <path
                    d={buildMacroPath((s) => s.indicators.bollinger.lower)}
                    fill="none"
                    stroke="rgba(148, 163, 184, 0.35)"
                    strokeWidth="1"
                    strokeDasharray="3 3"
                  />
                  <path
                    d={buildMacroPath((s) => s.indicators.ema20)}
                    fill="none"
                    stroke="#22d3ee"
                    strokeWidth="1.5"
                  />
                  <path
                    d={buildMacroPath((s) => s.indicators.ema60)}
                    fill="none"
                    stroke="#f59e0b"
                    strokeWidth="1.5"
                  />
                </>
              ) : (
                <>
                  {/* Donchian 20-bar Breakout Channel */}
                  <path
                    d={buildMicroPath((m) => m.prevHigh20)}
                    fill="none"
                    stroke="rgba(16, 185, 129, 0.5)"
                    strokeWidth="1.1"
                    strokeDasharray="4 3"
                  />
                  <path
                    d={buildMicroPath((m) => m.prevLow20)}
                    fill="none"
                    stroke="rgba(244, 63, 94, 0.5)"
                    strokeWidth="1.1"
                    strokeDasharray="4 3"
                  />
                  {/* Bollinger Bands (15m) */}
                  <path
                    d={buildMicroPath((m) => m.bollinger.upper)}
                    fill="none"
                    stroke="rgba(148, 163, 184, 0.25)"
                    strokeWidth="1"
                  />
                  <path
                    d={buildMicroPath((m) => m.bollinger.lower)}
                    fill="none"
                    stroke="rgba(148, 163, 184, 0.25)"
                    strokeWidth="1"
                  />
                  <path
                    d={buildMicroPath((m) => m.ema20)}
                    fill="none"
                    stroke="#22d3ee"
                    strokeWidth="1.4"
                  />
                </>
              )}

              {/* Candlesticks */}
              {(chartMode === 'MACRO' ? visMacroCandles : visMicroCandles).map((c, i) => {
                const cx = xOf(i);
                const isUp = c.close >= c.open;
                const col = isUp ? '#10b981' : '#f43f5e';
                const top = yOf(Math.max(c.open, c.close));
                const bot = yOf(Math.min(c.open, c.close));
                const bodyH = Math.max(1.5, bot - top);
                return (
                  <g key={`c-${i}`}>
                    <line
                      x1={cx}
                      x2={cx}
                      y1={yOf(c.high)}
                      y2={yOf(c.low)}
                      stroke={col}
                      strokeWidth="1.2"
                    />
                    <rect
                      x={cx - candleW / 2}
                      y={top}
                      width={candleW}
                      height={bodyH}
                      fill={col}
                      rx="0.8"
                    />
                  </g>
                );
              })}

              {/* Active Position Price Lines */}
              {pos && (
                <g>
                  <line
                    x1={padL}
                    x2={width - padR}
                    y1={yOf(pos.entryPrice)}
                    y2={yOf(pos.entryPrice)}
                    stroke="#38bdf8"
                    strokeWidth="1.2"
                    strokeDasharray="5 3"
                  />
                  <line
                    x1={padL}
                    x2={width - padR}
                    y1={yOf(pos.currentStopLoss)}
                    y2={yOf(pos.currentStopLoss)}
                    stroke="#fb7185"
                    strokeWidth="1.4"
                    strokeDasharray="4 2"
                  />
                  {pos.takeProfit !== null && (
                    <line
                      x1={padL}
                      x2={width - padR}
                      y1={yOf(pos.takeProfit)}
                      y2={yOf(pos.takeProfit)}
                      stroke="#34d399"
                      strokeWidth="1.2"
                      strokeDasharray="4 2"
                    />
                  )}
                </g>
              )}

              {/* Bottom Strip: Macro Regime Ribbon OR 15m Volume Surge Histogram */}
              {chartMode === 'MACRO'
                ? visSnaps.map((snap, i) => {
                    const bx = xOf(i) - stepW / 2;
                    const solidCol =
                      snap.regime === 'TRENDING' && snap.trendDirection === 'BEAR'
                        ? '#38bdf8'
                        : REGIME_COLORS[snap.regime].hex;
                    return (
                      <rect
                        key={`rib-${i}`}
                        x={Math.max(padL, bx)}
                        y={height - padB + 6}
                        width={stepW + 0.5}
                        height={7}
                        fill={solidCol}
                        opacity={0.85}
                      />
                    );
                  })
                : visMicro.map((m, i) => {
                    const h = Math.max(2, (m.volume / maxVol) * 34);
                    const isSurge = m.volumeRatio >= config.breakoutVolumeMult;
                    const cx = xOf(i);
                    return (
                      <rect
                        key={`vol-${i}`}
                        x={cx - candleW / 2}
                        y={height - 10 - h}
                        width={candleW}
                        height={h}
                        fill={isSurge ? '#22d3ee' : 'rgba(100,116,139,0.45)'}
                        rx="0.8"
                      />
                    );
                  })}

              {/* Hover Line */}
              {hoverIdx !== null && (
                <line
                  x1={xOf(hoverIdx)}
                  x2={xOf(hoverIdx)}
                  y1={padT}
                  y2={height - 8}
                  stroke="rgba(226,232,240,0.45)"
                  strokeWidth="1"
                  strokeDasharray="2 2"
                />
              )}

              {/* Mouse Hit Targets */}
              {Array.from({ length: activeLen }).map((_, i) => (
                <rect
                  key={`hit-${i}`}
                  x={xOf(i) - stepW / 2}
                  y={padT}
                  width={stepW}
                  height={height - padT}
                  fill="transparent"
                  onMouseEnter={() => setHoverIdx(i)}
                />
              ))}
            </svg>

            {/* Bottom Legend */}
            <div className="px-3 py-1.5 bg-[#0c111b] border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-400">
              {chartMode === 'MACRO' ? (
                <div className="flex flex-wrap items-center gap-3">
                  <span className="inline-flex items-center gap-1">
                    <span className="w-2.5 h-1.5 rounded-sm bg-rose-500" /> 高危波动
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="w-2.5 h-1.5 rounded-sm bg-purple-500" /> 极端情绪
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="w-2.5 h-1.5 rounded-sm bg-emerald-500" /> 多头趋势
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="w-2.5 h-1.5 rounded-sm bg-sky-400" /> 空头趋势
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="w-2.5 h-1.5 rounded-sm bg-amber-400" /> 宽幅震荡
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="w-2.5 h-1.5 rounded-sm bg-slate-500" /> 数据不足
                  </span>
                </div>
              ) : (
                <div className="flex items-center gap-3">
                  <span className="inline-flex items-center gap-1 text-cyan-300">
                    <span className="w-2.5 h-2 rounded-sm bg-cyan-400" />
                    放量柱 (≥ {config.breakoutVolumeMult.toFixed(1)}× 20均量)
                  </span>
                  <span>虚线通道：前 {config.breakoutLookbackBars} 根 15m 突破区间</span>
                </div>
              )}
              <span className="font-mono-num">
                OI: {formatUsd(activeMacroHover.indicators.openInterest)} (
                {activeMacroHover.indicators.oiChangeRate >= 0 ? '+' : ''}
                {(activeMacroHover.indicators.oiChangeRate * 100).toFixed(2)}%)
              </span>
            </div>
          </div>

          {/* Active Position Panel */}
          <div className="p-3.5 rounded-lg bg-[#0b1019] border border-slate-800/90">
            <div className="flex items-center justify-between mb-2">
              <div className="flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-cyan-400" />
                <span className="text-xs font-semibold text-slate-200">
                  当前持仓与动态出场状态 (旧仓位保护机制)
                </span>
              </div>
              <StrategyPill
                strategy={latestSnap.activeStrategy}
                regime={latestSnap.regime}
                enableExtremeReversal={config.enableExtremeReversal}
                signalTimeframe={config.signalTimeframe || '15m'}
                compact
              />
            </div>

            {pos ? (
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs font-mono-num">
                <div className="bg-slate-900/80 rounded p-2 border border-slate-800">
                  <div className="text-[10px] text-slate-400">方向 / 占用保证金 / 减仓进度</div>
                  <div
                    className={`font-bold mt-0.5 ${
                      pos.side === 'LONG' ? 'text-emerald-400' : 'text-rose-400'
                    }`}
                  >
                    {pos.side === 'LONG' ? '多' : '空'} · $
                    {pos.marginUsd.toLocaleString('en-US', { maximumFractionDigits: 0 })} (
                    {pos.marginPct.toFixed(1)}%) · 剩{pos.remainingPct}%
                  </div>
                </div>
                <div className="bg-slate-900/80 rounded p-2 border border-slate-800">
                  <div className="text-[10px] text-slate-400">开仓均价 / 现价</div>
                  <div className="text-slate-100 font-semibold mt-0.5">
                    {formatPrice(pos.entryPrice, sym)} → {formatPrice(latestPrice, sym)}
                  </div>
                </div>
                <div className="bg-slate-900/80 rounded p-2 border border-slate-800">
                  <div className="text-[10px] text-slate-400">当前止损 / 追踪规则</div>
                  <div className="text-rose-300 font-semibold mt-0.5">
                    {formatPrice(pos.currentStopLoss, sym)}{' '}
                    <span className="text-[10px] text-slate-400">
                      {pos.tightenedByHighVol
                        ? '(1.0×ATR收紧)'
                        : pos.trailingAtrMult
                          ? `(${pos.trailingAtrMult}×ATR)`
                          : '(阶梯保护SL)'}
                    </span>
                  </div>
                </div>
                <div className="bg-slate-900/80 rounded p-2 border border-slate-800">
                  <div className="text-[10px] text-slate-400">止盈 / 分批状态</div>
                  <div className="text-cyan-300 font-semibold mt-0.5">
                    {pos.takeProfit !== null
                      ? `固定 ${formatPrice(pos.takeProfit, sym)}`
                      : pos.partialTpDone
                        ? '已1.0R平半仓·底线+0.3R'
                        : '待0.6R保本/1.0R平半'}
                  </div>
                </div>
              </div>
            ) : (
              <div className="text-xs text-slate-400">
                {latestSnap.regime === 'INSUFFICIENT_DATA'
                  ? '当前大周期已收盘 K 线不足 60 根（数据不足），EMA60 / ATR60 预热未完成，暂不产生状态判定与开仓信号。'
                  : latestSnap.regime === 'HIGH_VOLATILITY'
                    ? `当前处于【高危波动】观测预警态（主引擎已关闭高危锁仓与 1.0×ATR 止损收紧，仍按纯放量突破动量 ${config.signalTimeframe || '15m'} + 大周期 EMA20/50 过滤监听信号，请注意波动风险）。`
                    : latestSnap.regime === 'EXTREME_SENTIMENT'
                      ? config.enableExtremeReversal
                        ? '当前处于【极端情绪】状态，可选极端费率反转模块已开启（50%轻仓）。'
                        : `当前处于【极端情绪】情绪预警态（极端费率反转模块已关闭，主引擎不逆势开单，仅顺大周期 EMA20/50 监听 ${config.signalTimeframe || '15m'} 放量突破信号）。`
                      : `当前空仓，主引擎正监听 ${config.signalTimeframe || '15m'} 放量突破信号（大周期 EMA20/50 顺势过滤）。`}
              </div>
            )}
          </div>
        </div>

        {/* Right: Priority 1->4 State Machine Diagnostics + Event Audit Trail (5 cols) */}
        <div className="xl:col-span-5 p-4 flex flex-col gap-4">
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
                <Zap className="w-3.5 h-3.5 text-cyan-400" />
                优先级状态机判定明细 (P1 → P4)
              </h3>
              <span className="text-[11px] font-mono-num text-slate-400">
                防抖: {latestSnap.debounceProgress.current}/{latestSnap.debounceProgress.required}
              </span>
            </div>

            <div className="space-y-1.5">
              {latestSnap.ruleChecks.map((rule) => (
                <div
                  key={rule.priority}
                  className={`p-2.5 rounded-lg border transition-colors ${
                    rule.triggered
                      ? 'bg-slate-800/75 border-cyan-500/45'
                      : 'bg-[#0b1019] border-slate-800/70 opacity-75'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      {rule.triggered ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                      ) : (
                        <CircleDashed className="w-3.5 h-3.5 text-slate-600 shrink-0" />
                      )}
                      <span
                        className={`text-xs font-semibold ${
                          rule.triggered ? 'text-slate-100' : 'text-slate-400'
                        }`}
                      >
                        {rule.label}
                      </span>
                    </div>
                    <span
                      className={`text-[10px] font-mono-num px-1.5 py-0.5 rounded whitespace-nowrap ${
                        rule.triggered
                          ? 'bg-cyan-500/20 text-cyan-300 font-semibold'
                          : 'bg-slate-900 text-slate-500'
                      }`}
                    >
                      {rule.triggered ? '命中激活' : '未触发'}
                    </span>
                  </div>
                  <div className="mt-1 pl-5.5 text-[11px] font-mono-num text-slate-400">
                    {rule.detail}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="flex-1 flex flex-col min-h-[160px]">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-300 mb-2">
              策略路由与风控执行日志 (最近 {Math.min(12, symbolState.events.length)} 条)
            </h3>
            <div className="flex-1 bg-[#090d14] border border-slate-800/80 rounded-lg p-2.5 overflow-y-auto max-h-[215px] space-y-1.5">
              {symbolState.events.length === 0 ? (
                <div className="text-xs text-slate-500 text-center py-8">
                  暂无成交或风控事件，点击上方“高危波动冲击”测试零延迟熔断，或切换至“模拟压测盘”步进推演
                </div>
              ) : (
                [...symbolState.events]
                  .reverse()
                  .slice(0, 12)
                  .map((ev, idx) => {
                    const badgeCol =
                      ev.type === 'HIGH_VOL_LOCKDOWN' || ev.type === 'HIGH_VOL_STOP_TIGHTEN'
                        ? 'text-rose-300 bg-rose-500/15 border-rose-500/30'
                        : ev.type === 'OLD_POSITION_PROTECTED'
                          ? 'text-emerald-300 bg-emerald-500/15 border-emerald-500/30'
                          : ev.type === 'PARTIAL_TP_1_5R' || ev.type === 'STOP_MOVED_BREAKEVEN'
                            ? 'text-cyan-300 bg-cyan-500/15 border-cyan-500/30'
                            : 'text-slate-300 bg-slate-800 border-slate-700';
                    const timeStr = new Date(ev.timestamp)
                      .toISOString()
                      .slice(5, 16)
                      .replace('T', ' ');
                    return (
                      <div
                        key={`${ev.timestamp}-${idx}`}
                        className="text-[11px] p-2 rounded bg-slate-900/60 border border-slate-800/60 space-y-1"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span
                            className={`px-1.5 py-0.5 rounded border text-[10px] font-mono-num font-semibold ${badgeCol}`}
                          >
                            {ev.type}
                          </span>
                          <span className="font-mono-num text-[10px] text-slate-500">
                            {timeStr}
                          </span>
                        </div>
                        <p className="text-slate-300 leading-snug">{ev.detail}</p>
                      </div>
                    );
                  })
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
