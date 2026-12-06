import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  Lock,
  Search,
  ShieldCheck,
} from 'lucide-react';
import type { LiveFeedStatus } from '../engine/binanceFeed.ts';
import type { EngineConfig, MarketRegime, SymbolLiveState } from '../engine/types.ts';
import { formatPrice, RegimeBadge, StrategyPill } from './RegimeBadge.tsx';

interface ScannerTableProps {
  symbols: SymbolLiveState[];
  selectedSymbol: string;
  onSelectSymbol: (symbol: string) => void;
  config: EngineConfig;
  feedStatus: LiveFeedStatus;
  onRefreshLive: () => void;
}

export const ScannerTable: React.FC<ScannerTableProps> = ({
  symbols,
  selectedSymbol,
  onSelectSymbol,
  config,
  feedStatus,
  onRefreshLive,
}) => {
  const [query, setQuery] = useState('');
  const [regimeFilter, setRegimeFilter] = useState<MarketRegime | 'ALL'>('ALL');

  const counts = useMemo(() => {
    const c: Record<MarketRegime, number> = {
      HIGH_VOLATILITY: 0,
      EXTREME_SENTIMENT: 0,
      TRENDING: 0,
      RANGING: 0,
    };
    let openPositions = 0;
    for (const s of symbols) {
      c[s.activeRegime.regime]++;
      if (s.position) openPositions++;
    }
    return { ...c, openPositions };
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
      title: '高危波动 · 熔断锁仓',
      subtitle: `振幅>${config.highVolBarAtrMult}×ATR 或 比值>${config.highVolAtrRatio}`,
      count: counts.HIGH_VOLATILITY,
      border: 'border-rose-500/35 hover:border-rose-500/60',
      text: 'text-rose-400',
      dot: 'bg-rose-500',
    },
    {
      key: 'EXTREME_SENTIMENT',
      title: '极端情绪 · 反转50%仓',
      subtitle: `|费率|>${(config.fundingRateThreshold * 100).toFixed(2)}% + RSI极值/背离`,
      count: counts.EXTREME_SENTIMENT,
      border: 'border-purple-500/35 hover:border-purple-500/60',
      text: 'text-purple-300',
      dot: 'bg-purple-500',
    },
    {
      key: 'TRENDING',
      title: '单边趋势 · 放量突破',
      subtitle: `ADX>${config.adxTrendThreshold} (退<${config.adxRangeThreshold}) · 防抖${config.trendDebounceBars}根`,
      count: counts.TRENDING,
      border: 'border-emerald-500/35 hover:border-emerald-500/60',
      text: 'text-emerald-300',
      dot: 'bg-emerald-500',
    },
    {
      key: 'RANGING',
      title: '宽幅震荡 · 布林回归',
      subtitle: `ADX<${config.adxRangeThreshold} · 上下轨+RSI固定止盈`,
      count: counts.RANGING,
      border: 'border-amber-500/30 hover:border-amber-500/55',
      text: 'text-amber-300',
      dot: 'bg-amber-400',
    },
  ];

  return (
    <div className="space-y-4">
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
              Binance 实盘同步失败（{feedStatus.error}），已自动回退至基准行情，可点击重试。
            </span>
          ) : feedStatus.mode === 'BINANCE_LIVE' ? (
            <span>
              <strong>Binance USDT-M 永续实盘行情已接入</strong>（{feedStatus.syncedSymbols}/
              {symbols.length} 标的实时 K线 / 资金费率 / OI
              {feedStatus.lastSyncedAt
                ? ` · 同步于 ${new Date(feedStatus.lastSyncedAt).toLocaleTimeString('zh-CN', { hour12: false })}`
                : ' · 正在同步...'}
              ）
            </span>
          ) : (
            <span>
              <strong>多态压力测试模拟盘</strong>：覆盖红/紫/绿蓝/黄 4 种市场状态以方便压测状态机与冲击注入，可随时在右上角切回「Binance 实盘」。
            </span>
          )}
        </div>
        {feedStatus.error && (
          <button
            type="button"
            onClick={onRefreshLive}
            className="px-2.5 py-0.5 rounded bg-rose-500/20 border border-rose-500/40 text-rose-200 hover:bg-rose-500/30 cursor-pointer"
          >
            重新连接 Binance
          </button>
        )}
      </div>

      {/* 4 Regime KPI Filter Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {summaryCards.map((card) => {
          const active = regimeFilter === card.key;
          return (
            <button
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
          <div className="flex items-center gap-2.5">
            <h2 className="text-sm font-bold text-slate-100">
              USDT 永续合约标的池 · 实时状态扫描台
            </h2>
            <span className="text-[11px] font-mono-num px-2 py-0.5 rounded bg-slate-800 text-slate-300 border border-slate-700">
              大周期 {config.macroTimeframe} → 执行 15m
            </span>
            {counts.openPositions > 0 && (
              <span className="text-[11px] font-mono-num px-2 py-0.5 rounded bg-cyan-500/15 text-cyan-300 border border-cyan-500/30">
                持仓中: {counts.openPositions}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {regimeFilter !== 'ALL' && (
              <button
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
                <th className="py-2.5 px-4">永续合约 / 最新价</th>
                <th className="py-2.5 px-3">当前行情状态</th>
                <th className="py-2.5 px-3">当前激活策略</th>
                <th className="py-2.5 px-3 text-right">ADX(14) & EMA排列</th>
                <th className="py-2.5 px-3 text-right">ATR 波动 / 振幅</th>
                <th className="py-2.5 px-3 text-right">RSI(14) / %B</th>
                <th className="py-2.5 px-3 text-right">资金费率 & OI变化</th>
                <th className="py-2.5 px-4 text-right">持仓与风控保护</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60 text-xs">
              {filtered.map((item) => {
                const snap = item.activeRegime;
                const ind = snap.indicators;
                const lastBar = item.candles15m[item.candles15m.length - 1];
                const isSelected = item.profile.symbol === selectedSymbol;
                const pos = item.position;

                const unrealPnl = pos
                  ? pos.side === 'LONG'
                    ? (lastBar.close - pos.entryPrice) * pos.remainingQty
                    : (pos.entryPrice - lastBar.close) * pos.remainingQty
                  : 0;

                const isFundingHigh = Math.abs(ind.fundingRate) > config.fundingRateThreshold;
                const isBarSpike = ind.barRangeAtrMult > config.highVolBarAtrMult;
                const isAtrRatioHigh = ind.atrRatio > config.highVolAtrRatio;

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
                            {snap.entryLocked && (
                              <Lock
                                className="w-3 h-3 text-rose-400"
                                aria-label="高危锁仓禁止开新单"
                              />
                            )}
                          </div>
                          <div className="flex items-center gap-1.5 mt-0.5 font-mono-num">
                            <span className="text-slate-200 font-medium">
                              ${formatPrice(lastBar.close)}
                            </span>
                            <span
                              className={`text-[11px] flex items-center ${
                                item.priceChange24hPct >= 0
                                  ? 'text-emerald-400'
                                  : 'text-rose-400'
                              }`}
                            >
                              {item.priceChange24hPct >= 0 ? (
                                <ArrowUpRight className="w-3 h-3" />
                              ) : (
                                <ArrowDownRight className="w-3 h-3" />
                              )}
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
                          {item.regime1h.regime === item.regime4h.regime
                            ? '1H/4H 同态共振'
                            : `另一周期(${config.macroTimeframe === '1H' ? '4H' : '1H'}): ${
                                (config.macroTimeframe === '1H'
                                  ? item.regime4h
                                  : item.regime1h
                                ).regime === 'HIGH_VOLATILITY'
                                  ? '高危'
                                  : (config.macroTimeframe === '1H'
                                        ? item.regime4h
                                        : item.regime1h
                                      ).regime === 'EXTREME_SENTIMENT'
                                    ? '极端情绪'
                                    : (config.macroTimeframe === '1H'
                                          ? item.regime4h
                                          : item.regime1h
                                        ).regime === 'TRENDING'
                                      ? '趋势'
                                      : '震荡'
                              }`}
                        </span>
                      </div>
                    </td>

                    {/* Active Routed Strategy */}
                    <td className="py-3 px-3">
                      <StrategyPill strategy={snap.activeStrategy} />
                    </td>

                    {/* ADX & EMA20/60 */}
                    <td className="py-3 px-3 text-right font-mono-num">
                      <div
                        className={`font-semibold ${
                          ind.adx14 > config.adxTrendThreshold
                            ? 'text-emerald-300'
                            : ind.adx14 < config.adxRangeThreshold
                              ? 'text-amber-300'
                              : 'text-slate-300'
                        }`}
                      >
                        ADX {ind.adx14.toFixed(1)}
                      </div>
                      <div className="text-[11px] mt-0.5 text-slate-400">
                        {ind.emaAlignment === 'BULL' ? (
                          <span className="text-emerald-400">
                            多头 +{(ind.emaSpreadPct * 100).toFixed(2)}%
                          </span>
                        ) : ind.emaAlignment === 'BEAR' ? (
                          <span className="text-sky-400">
                            空头 {(ind.emaSpreadPct * 100).toFixed(2)}%
                          </span>
                        ) : (
                          <span>EMA 纠缠</span>
                        )}
                      </div>
                    </td>

                    {/* ATR Ratio & Single Bar Range Multiple */}
                    <td className="py-3 px-3 text-right font-mono-num">
                      <div
                        className={`font-semibold ${
                          isAtrRatioHigh ? 'text-rose-400' : 'text-slate-200'
                        }`}
                      >
                        比值 {ind.atrRatio.toFixed(2)}×
                      </div>
                      <div
                        className={`text-[11px] mt-0.5 ${
                          isBarSpike ? 'text-rose-400 font-semibold' : 'text-slate-400'
                        }`}
                      >
                        振幅 {ind.barRangeAtrMult.toFixed(2)}×ATR
                      </div>
                    </td>

                    {/* RSI(14) & Bollinger %B */}
                    <td className="py-3 px-3 text-right font-mono-num whitespace-nowrap">
                      <div className="flex items-center justify-end gap-1">
                        <span
                          className={`font-semibold ${
                            ind.rsi14 > config.rsiOverbought
                              ? 'text-purple-300'
                              : ind.rsi14 < config.rsiOversold
                                ? 'text-purple-300'
                                : 'text-slate-200'
                          }`}
                        >
                          {ind.rsi14.toFixed(1)}
                        </span>
                        {ind.rsiDivergence !== 'NONE' && (
                          <span className="text-[10px] px-1 rounded bg-purple-500/25 text-purple-200 whitespace-nowrap">
                            {ind.rsiDivergence === 'BEARISH' ? '顶背离' : '底背离'}
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] mt-0.5 text-slate-400">
                        %B {(ind.bollinger.percentB * 100).toFixed(0)}%
                      </div>
                    </td>

                    {/* Funding Rate & OI Change */}
                    <td className="py-3 px-3 text-right font-mono-num">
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

                    {/* Position & Protection */}
                    <td className="py-3 px-4 text-right whitespace-nowrap">
                      {pos ? (
                        <div className="inline-flex flex-col items-end gap-0.5">
                          <div className="flex items-center gap-1.5 whitespace-nowrap">
                            <span
                              className={`text-[10px] font-bold px-1.5 py-0.5 rounded whitespace-nowrap ${
                                pos.side === 'LONG'
                                  ? 'bg-emerald-500/20 text-emerald-300'
                                  : 'bg-rose-500/20 text-rose-300'
                              }`}
                            >
                              {pos.side === 'LONG' ? '多' : '空'} {(pos.sizeMultiplier * 100).toFixed(0)}%
                            </span>
                            <span
                              className={`font-mono-num font-semibold whitespace-nowrap ${
                                unrealPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
                              }`}
                            >
                              {unrealPnl >= 0 ? '+' : ''}
                              {unrealPnl.toFixed(0)} U
                            </span>
                          </div>
                          <div className="flex items-center gap-1 text-[10px] whitespace-nowrap">
                            {pos.tightenedByHighVol && (
                              <span className="inline-flex items-center gap-0.5 px-1 rounded bg-rose-500/20 text-rose-300 whitespace-nowrap">
                                <AlertTriangle className="w-2.5 h-2.5" />
                                1.0×ATR收紧
                              </span>
                            )}
                            {pos.partialTpDone && (
                              <span className="px-1 rounded bg-cyan-500/20 text-cyan-300 whitespace-nowrap">
                                已平40%·保本
                              </span>
                            )}
                            {pos.regimeSwitchProtectedCount > 0 && (
                              <span className="inline-flex items-center gap-0.5 px-1 rounded bg-emerald-500/15 text-emerald-300 whitespace-nowrap">
                                <ShieldCheck className="w-2.5 h-2.5" />
                                旧仓保护×{pos.regimeSwitchProtectedCount}
                              </span>
                            )}
                          </div>
                        </div>
                      ) : snap.entryLocked ? (
                        <span className="inline-flex items-center gap-1 text-[11px] text-rose-400/90 font-medium whitespace-nowrap">
                          <Lock className="w-3 h-3" />
                          已锁定禁开单
                        </span>
                      ) : (
                        <span className="text-[11px] text-slate-500 whitespace-nowrap">空仓等待 15m 信号</span>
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
