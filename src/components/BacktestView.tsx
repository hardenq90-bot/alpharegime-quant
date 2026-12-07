import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Award,
  BarChart3,
  CheckCircle2,
  Coins,
  Download,
  Grid3X3,
  Layers,
  Play,
  Radio,
  Shield,
  Sparkles,
  TrendingUp,
  Upload,
} from 'lucide-react';
import { runBacktestComparison } from '../engine/backtester.ts';
import {
  exportTradesToCsv,
  fetchBinancePerpBundle,
  parseCustomCandlesData,
} from '../engine/binanceFeed.ts';
import { generateMultiRegimeSeries, SYMBOL_POOL } from '../engine/marketSimulator.ts';
import { runParameterGridOptimization } from '../engine/optimizer.ts';
import type { GridPreset } from '../engine/optimizer.ts';
import type {
  BacktestMode,
  Candle,
  EngineConfig,
  MarketRegime,
  SignalTimeframe,
} from '../engine/types.ts';
import { formatPrice, REGIME_COLORS, RegimeBadge } from './RegimeBadge.tsx';

interface BacktestViewProps {
  config: EngineConfig;
  onApplyConfig: (next: EngineConfig) => void;
}

type BacktestDataSource = 'BINANCE_REAL' | 'SIMULATED_STRESS' | 'CUSTOM_IMPORT';

const MODE_ORDER: BacktestMode[] = [
  'DYNAMIC_ROUTER',
  'SINGLE_BREAKOUT',
  'SINGLE_BOLLINGER_RSI',
  'SINGLE_FUNDING_REVERSAL',
];

const MODE_META: Record<
  BacktestMode,
  { short: string; color: string; strokeWidth: number; desc: string }
> = {
  DYNAMIC_ROUTER: {
    short: '动态风控趋势路由（震荡空仓版）',
    color: '#22d3ee',
    strokeWidth: 2.6,
    desc: '放量突破主引擎 (EMA20/50 零滞后直通) + 震荡空仓观望 + 高危熔断/1.0×ATR收紧 + 止损冷却期 + 旧仓保护',
  },
  SINGLE_BREAKOUT: {
    short: '纯放量突破动量',
    color: '#10b981',
    strokeWidth: 1.8,
    desc: '基准对照：无高危拦截、无止损冷却期，全天候执行放量突破 (1.5R平40%+2.0×ATR)',
  },
  SINGLE_BOLLINGER_RSI: {
    short: '纯布林带+RSI回归 (已剥离)',
    color: '#f59e0b',
    strokeWidth: 1.4,
    desc: '已从动态路由剥离的旧逆势策略参考（易在单边与假震荡中高频磨损）',
  },
  SINGLE_FUNDING_REVERSAL: {
    short: '纯极端费率反转 (可选)',
    color: '#a855f7',
    strokeWidth: 1.4,
    desc: '仅在极端费率+RSI极值/背离时反向交易（主路由默认关闭，可手动开启）',
  },
};

function triggerDownload(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export const BacktestView: React.FC<BacktestViewProps> = ({ config, onApplyConfig }) => {
  const [dataSource, setDataSource] = useState<BacktestDataSource>('BINANCE_REAL');
  const [targetScope, setTargetScope] = useState<string>('PORTFOLIO_4');
  const [barCount, setBarCount] = useState<number>(1500); // 15.6 days = 1500 x 15m (single fast Binance call!)
  const [runNonce, setRunNonce] = useState<number>(1);
  const [selectedLedgerMode, setSelectedLedgerMode] =
    useState<BacktestMode>('DYNAMIC_ROUTER');
  const [visibleModes, setVisibleModes] = useState<Record<BacktestMode, boolean>>({
    DYNAMIC_ROUTER: true,
    SINGLE_BREAKOUT: true,
    SINGLE_BOLLINGER_RSI: false,
    SINGLE_FUNDING_REVERSAL: false,
  });
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  // Real Binance historical dataset state + in-memory cache
  const [binanceLoading, setBinanceLoading] = useState<boolean>(false);
  const [binanceError, setBinanceError] = useState<string | null>(null);
  const [binanceDatasets, setBinanceDatasets] = useState<
    Array<{ symbol: string; candles15m: Candle[] }> | null
  >(null);
  const cacheRef = useRef<Map<string, Array<{ symbol: string; candles15m: Candle[] }>>>(
    new Map()
  );

  // Custom CSV/JSON import state
  const [importOpen, setImportOpen] = useState<boolean>(false);
  const [customSymbolInput, setCustomSymbolInput] = useState<string>('CUSTOMUSDT');
  const [customRawText, setCustomRawText] = useState<string>('');
  const [customError, setCustomError] = useState<string | null>(null);
  const [customDataset, setCustomDataset] = useState<{
    symbol: string;
    candles15m: Candle[];
  } | null>(null);

  // Grid optimizer state
  const [optimizerOpen, setOptimizerOpen] = useState<boolean>(false);
  const [gridPreset, setGridPreset] = useState<GridPreset>('ADX_X_DEBOUNCE');
  const [appliedToast, setAppliedToast] = useState<string | null>(null);

  // Load real Binance history when BINANCE_REAL is active
  useEffect(() => {
    if (dataSource !== 'BINANCE_REAL') return;
    let cancelled = false;
    const cacheKey = `${targetScope}:${barCount}`;
    const cached = cacheRef.current.get(cacheKey);
    if (cached) {
      setBinanceDatasets(cached);
      setBinanceError(null);
      return;
    }

    const profiles =
      targetScope === 'PORTFOLIO_10'
        ? SYMBOL_POOL
        : targetScope === 'PORTFOLIO_4'
          ? SYMBOL_POOL.slice(0, 4)
          : SYMBOL_POOL.filter((p) => p.symbol === targetScope);

    setBinanceLoading(true);
    setBinanceError(null);

    fetchBinancePerpBundle(profiles.length > 0 ? profiles : [SYMBOL_POOL[0]], barCount)
      .then((res) => {
        if (cancelled) return;
        const list = Object.entries(res.candlesBySymbol).map(([symbol, candles15m]) => ({
          symbol,
          candles15m,
        }));
        if (list.length === 0) {
          throw new Error('未能从 Binance 拉取到有效 K 线');
        }
        cacheRef.current.set(cacheKey, list);
        setBinanceDatasets(list);
      })
      .catch((err) => {
        if (cancelled) return;
        setBinanceError(err instanceof Error ? err.message : '网络请求失败');
      })
      .finally(() => {
        if (!cancelled) setBinanceLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [dataSource, targetScope, barCount, runNonce]);

  const activeDatasets = useMemo(() => {
    if (dataSource === 'CUSTOM_IMPORT' && customDataset) {
      return [customDataset];
    }
    if (dataSource === 'BINANCE_REAL' && binanceDatasets && binanceDatasets.length > 0) {
      return binanceDatasets;
    }
    const profiles =
      targetScope === 'PORTFOLIO_10'
        ? SYMBOL_POOL
        : targetScope === 'PORTFOLIO_4'
          ? SYMBOL_POOL.slice(0, 4)
          : SYMBOL_POOL.filter((p) => p.symbol === targetScope);
    return (profiles.length > 0 ? profiles : [SYMBOL_POOL[0]]).map((p) => ({
      symbol: p.symbol,
      candles15m: generateMultiRegimeSeries(p, Math.max(barCount, 1500)),
    }));
  }, [dataSource, customDataset, binanceDatasets, targetScope, barCount]);

  const bundle = useMemo(() => {
    void runNonce;
    return runBacktestComparison(activeDatasets, config);
  }, [activeDatasets, config, runNonce]);

  const gridResult = useMemo(() => {
    if (!optimizerOpen) return null;
    return runParameterGridOptimization(activeDatasets, config, gridPreset);
  }, [optimizerOpen, activeDatasets, config, gridPreset]);

  const dynResult = bundle.results.DYNAMIC_ROUTER;
  const dynMetrics = dynResult.metrics;
  const brkMetrics = bundle.results.SINGLE_BREAKOUT.metrics;
  const deltaReturnPct = dynMetrics.totalReturnPct - brkMetrics.totalReturnPct;
  const deltaMaxDdPct = brkMetrics.maxDrawdownPct - dynMetrics.maxDrawdownPct;
  const deltaFrictionSaved =
    brkMetrics.totalFees +
    brkMetrics.totalSlippage -
    (dynMetrics.totalFees + dynMetrics.totalSlippage);
  const deltaSharpe = dynMetrics.sharpeRatio - brkMetrics.sharpeRatio;

  const chartData = useMemo(() => {
    const refCurve = dynResult.equityCurve;
    const total = refCurve.length;
    const step = Math.max(1, Math.floor(total / 240));
    const indices: number[] = [];
    for (let i = 0; i < total; i += step) indices.push(i);
    if (total > 0 && indices[indices.length - 1] !== total - 1) {
      indices.push(total - 1);
    }

    let minEq = Infinity;
    let maxEq = -Infinity;
    let maxDD = 1;

    for (const mode of MODE_ORDER) {
      if (!visibleModes[mode]) continue;
      const curve = bundle.results[mode].equityCurve;
      for (const idx of indices) {
        const pt = curve[idx];
        if (!pt) continue;
        if (pt.equity < minEq) minEq = pt.equity;
        if (pt.equity > maxEq) maxEq = pt.equity;
        if (pt.drawdownPct > maxDD) maxDD = pt.drawdownPct;
      }
    }

    if (!Number.isFinite(minEq) || maxEq <= minEq) {
      minEq = config.initialCapital * 0.9;
      maxEq = config.initialCapital * 1.1;
    }
    const pad = (maxEq - minEq) * 0.08;
    return {
      indices,
      minEq: minEq - pad,
      maxEq: maxEq + pad,
      maxDD: Math.max(5, Math.ceil(maxDD * 1.15)),
    };
  }, [bundle, dynResult.equityCurve, visibleModes, config.initialCapital]);

  const svgW = 920;
  const eqH = 260;
  const ddH = 96;
  const padL = 62;
  const padR = 16;
  const padT = 14;
  const padB = 24;
  const plotW = svgW - padL - padR;
  const plotEqH = eqH - padT - padB;
  const plotDdH = ddH - 22;

  const xAt = (pos: number) =>
    padL +
    (chartData.indices.length > 1
      ? (pos / (chartData.indices.length - 1)) * plotW
      : plotW / 2);

  const yEq = (eq: number) =>
    padT + ((chartData.maxEq - eq) / Math.max(1, chartData.maxEq - chartData.minEq)) * plotEqH;

  const yDd = (dd: number) => 12 + (dd / chartData.maxDD) * plotDdH;

  const hoverRealIdx =
    hoverIdx !== null && chartData.indices[hoverIdx] !== undefined
      ? chartData.indices[hoverIdx]
      : null;

  const ledgerTrades = bundle.results[selectedLedgerMode].trades;

  const handleParseCustom = () => {
    try {
      setCustomError(null);
      const parsed = parseCustomCandlesData(customRawText, customSymbolInput || 'CUSTOMUSDT');
      setCustomDataset({ symbol: parsed.symbol, candles15m: parsed.candles15m });
      setDataSource('CUSTOM_IMPORT');
      setImportOpen(false);
    } catch (e) {
      setCustomError(e instanceof Error ? e.message : '解析失败');
    }
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const baseName = file.name.replace(/\.(csv|json|txt)$/i, '').toUpperCase().slice(0, 14);
    if (baseName) setCustomSymbolInput(baseName);
    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result ?? '');
      setCustomRawText(text);
    };
    reader.readAsText(file);
  };

  const handleApplyGridCell = (patch: Partial<EngineConfig>, label: string) => {
    onApplyConfig({ ...config, ...patch });
    setAppliedToast(`已应用参数：${label}`);
    window.setTimeout(() => setAppliedToast(null), 3500);
  };

  return (
    <div className="space-y-5">
      {/* Control Banner */}
      <div className="bg-[#0d121c] border border-slate-800/90 rounded-xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <BarChart3 className="w-4 h-4 text-cyan-400" />
              <h2 className="text-sm font-bold text-slate-100">
                动态风控趋势路由（震荡空仓版） vs 纯放量突破动量 · 对比回测与参数寻优
              </h2>
              <span className="text-[11px] font-mono-num px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                信号 {config.signalTimeframe || '15m'} · 冷却 {config.stopLossCooldownBars ?? 3} 根 · 费率 {(config.takerFeeRate * 100).toFixed(2)}% + 滑点{' '}
                {(config.slippageRate * 100).toFixed(2)}%
              </span>
            </div>
            <p className="text-xs text-slate-400">
              {dataSource === 'BINANCE_REAL' && !binanceError
                ? `当前使用 Binance 真实历史 K 线与 8H 资金费率（${bundle.signalBarsCount} 根有效 ${bundle.signalTimeframe} 信号 K 线 / 原始 ${bundle.barsCount15m} 根 15m）`
                : dataSource === 'CUSTOM_IMPORT' && customDataset
                  ? `当前使用自定义导入数据：${customDataset.symbol}（${bundle.signalBarsCount} 根 ${bundle.signalTimeframe} 信号 K 线）`
                  : `当前使用多态压力测试数据集（${bundle.signalBarsCount} 根 ${bundle.signalTimeframe} 信号 K 线，完整覆盖 4 种行情态）`}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Data Source Pills */}
            <div className="flex items-center bg-slate-900 p-0.5 rounded-lg border border-slate-800 text-[11px]">
              <button
                type="button"
                onClick={() => setDataSource('BINANCE_REAL')}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md font-semibold cursor-pointer ${
                  dataSource === 'BINANCE_REAL'
                    ? 'bg-emerald-500/20 text-emerald-300'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Radio className="w-3 h-3" />
                <span>Binance 真实历史</span>
              </button>
              <button
                type="button"
                onClick={() => setDataSource('SIMULATED_STRESS')}
                className={`px-2.5 py-1 rounded-md font-semibold cursor-pointer ${
                  dataSource === 'SIMULATED_STRESS'
                    ? 'bg-amber-500/20 text-amber-300'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                多态压力测试
              </button>
              <button
                type="button"
                onClick={() => setImportOpen((v) => !v)}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md font-semibold cursor-pointer ${
                  dataSource === 'CUSTOM_IMPORT' || importOpen
                    ? 'bg-cyan-500/20 text-cyan-300'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Upload className="w-3 h-3" />
                <span>导入 CSV/JSON</span>
              </button>
            </div>
          </div>
        </div>

        {/* Second Row: Scope, Horizon, Optimizer, Export, Run */}
        <div className="flex flex-wrap items-center justify-between gap-2.5 pt-2 border-t border-slate-800/80">
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={targetScope}
              onChange={(e) => setTargetScope(e.target.value)}
              disabled={dataSource === 'CUSTOM_IMPORT'}
              className="bg-slate-950 border border-slate-700 rounded-lg px-3 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-cyan-500 cursor-pointer disabled:opacity-50"
            >
              <option value="PORTFOLIO_4">4 标的代表组合 (BTC/ETH/SOL/SUI)</option>
              <option value="PORTFOLIO_10">全部 10 标的等权组合</option>
              {SYMBOL_POOL.map((p) => (
                <option key={p.symbol} value={p.symbol}>
                  单标的：{p.symbol} ({p.name})
                </option>
              ))}
            </select>

            <select
              value={barCount}
              onChange={(e) => setBarCount(Number(e.target.value))}
              disabled={dataSource === 'CUSTOM_IMPORT'}
              className="bg-slate-950 border border-slate-700 rounded-lg px-3 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-cyan-500 cursor-pointer disabled:opacity-50"
            >
              <option value={1500}>近 15.6 天 (1,500 根 15m)</option>
              <option value={2880}>近 30 天 (2,880 根 15m)</option>
            </select>

            {/* Quick Signal Timeframe Switcher (15m / 30m / 1h) */}
            <div className="inline-flex items-center gap-1 bg-slate-900 p-0.5 rounded-lg border border-slate-800 text-[11px]">
              <span className="px-1.5 text-slate-400">信号周期</span>
              {(['15m', '30m', '1h'] as SignalTimeframe[]).map((tf) => (
                <button
                  key={tf}
                  type="button"
                  onClick={() => onApplyConfig({ ...config, signalTimeframe: tf })}
                  className={`px-2 py-1 rounded font-mono-num font-semibold cursor-pointer ${
                    (config.signalTimeframe || '15m') === tf
                      ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                      : 'text-slate-400 hover:text-slate-200 border border-transparent'
                  }`}
                >
                  {tf}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => setOptimizerOpen((v) => !v)}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border cursor-pointer transition-colors ${
                optimizerOpen
                  ? 'bg-purple-500/20 text-purple-200 border-purple-500/45'
                  : 'bg-slate-900 text-slate-300 border-slate-700 hover:border-slate-600'
              }`}
            >
              <Grid3X3 className="w-3.5 h-3.5" />
              <span>参数网格寻优</span>
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() =>
                triggerDownload(
                  `alpharegime-trades-${bundle.symbolLabel}.csv`,
                  exportTradesToCsv(dynResult.trades),
                  'text/csv;charset=utf-8'
                )
              }
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs text-slate-300 bg-slate-900 border border-slate-700 hover:bg-slate-800 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>导出成交 CSV</span>
            </button>
            <button
              type="button"
              onClick={() =>
                triggerDownload(
                  `alpharegime-report-${Date.now()}.json`,
                  JSON.stringify(
                    {
                      generatedAt: new Date().toISOString(),
                      dataSource,
                      config,
                      regimeDistribution: bundle.regimeDistribution,
                      metrics: Object.fromEntries(
                        MODE_ORDER.map((m) => [m, bundle.results[m].metrics])
                      ),
                    },
                    null,
                    2
                  ),
                  'application/json'
                )
              }
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs text-slate-300 bg-slate-900 border border-slate-700 hover:bg-slate-800 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>导出报告 JSON</span>
            </button>
            <button
              type="button"
              onClick={() => {
                cacheRef.current.clear();
                setRunNonce((n) => n + 1);
              }}
              disabled={binanceLoading}
              className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-xs font-semibold bg-cyan-500 hover:bg-cyan-400 text-slate-950 transition-colors cursor-pointer shadow-lg shadow-cyan-500/20 disabled:opacity-60"
            >
              <Play className="w-3.5 h-3.5 fill-current" />
              <span>{binanceLoading ? '拉取 Binance 中...' : '一键对比回测'}</span>
            </button>
          </div>
        </div>

        {binanceError && dataSource === 'BINANCE_REAL' && (
          <div className="p-2.5 rounded-lg bg-rose-500/10 border border-rose-500/35 text-xs text-rose-200">
            拉取 Binance 历史数据失败（{binanceError}），当前已临时回退至基准压测数据集展示。
          </div>
        )}

        {appliedToast && (
          <div className="p-2.5 rounded-lg bg-emerald-500/15 border border-emerald-500/40 text-xs text-emerald-200 flex items-center gap-2">
            <Sparkles className="w-3.5 h-3.5 text-emerald-300" />
            <span>{appliedToast}，全局扫描台与回测已同步更新！</span>
          </div>
        )}

        {/* Custom CSV/JSON Importer Drawer */}
        {importOpen && (
          <div className="p-3.5 rounded-lg bg-[#090d14] border border-cyan-500/35 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-cyan-300">
                导入自定义 15m 永续合约历史 K 线（CSV 或 JSON，至少 300 根）
              </span>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={customSymbolInput}
                  onChange={(e) => setCustomSymbolInput(e.target.value)}
                  placeholder="合约名 (如 BTCUSDT)"
                  className="bg-slate-950 border border-slate-700 rounded px-2 py-1 text-xs font-mono-num text-slate-100 w-32"
                />
                <label className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 cursor-pointer">
                  选择文件
                  <input
                    type="file"
                    accept=".csv,.json,.txt"
                    onChange={handleFileUpload}
                    className="hidden"
                  />
                </label>
              </div>
            </div>
            <textarea
              rows={4}
              value={customRawText}
              onChange={(e) => setCustomRawText(e.target.value)}
              placeholder="timestamp,open,high,low,close,volume,fundingRate,openInterest&#10;1764000000000,46010,46150,45980,46120,245.6,0.0001,3200000000"
              className="w-full bg-slate-950 border border-slate-800 rounded-lg p-2.5 text-xs font-mono-num text-slate-200 placeholder:text-slate-600 focus:outline-none focus:border-cyan-500"
            />
            {customError && <div className="text-xs text-rose-400">{customError}</div>}
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setImportOpen(false)}
                className="px-3 py-1 rounded text-xs text-slate-400 hover:text-slate-200 cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handleParseCustom}
                className="px-3 py-1 rounded text-xs font-semibold bg-cyan-500 text-slate-950 hover:bg-cyan-400 cursor-pointer"
              >
                解析并运行对比回测
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Optional Parameter Grid Optimizer Heatmap */}
      {optimizerOpen && gridResult && (
        <div className="bg-[#0d121c] border border-purple-500/35 rounded-xl p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Grid3X3 className="w-4 h-4 text-purple-400" />
              <h3 className="text-xs font-bold uppercase tracking-wider text-purple-200">
                参数敏感性网格寻优热力图 ({gridResult.rowAxisLabel} × {gridResult.colAxisLabel})
              </h3>
              <span className="text-[11px] font-mono-num text-slate-400">
                耗时 {gridResult.durationMs}ms · 点击任意格子即可一键应用参数
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              {(
                [
                  { id: 'ADX_X_DEBOUNCE', label: 'ADX × 防抖根数' },
                  { id: 'ADX_X_ATR_RATIO', label: 'ADX × ATR熔断比' },
                ] as Array<{ id: GridPreset; label: string }>
              ).map((p) => (
                <button
                  type="button"
                  key={p.id}
                  onClick={() => setGridPreset(p.id)}
                  className={`px-2.5 py-1 rounded text-[11px] font-medium cursor-pointer ${
                    gridPreset === p.id
                      ? 'bg-purple-500/25 text-purple-200 border border-purple-500/45'
                      : 'bg-slate-900 text-slate-400 border border-slate-800 hover:text-slate-200'
                  }`}
                >
                  {p.label}
                </button>
              ))}
              <button
                type="button"
                onClick={() =>
                  handleApplyGridCell(
                    gridResult.bestCell.configPatch,
                    `${gridResult.bestCell.rowLabel} / ${gridResult.bestCell.colLabel}`
                  )
                }
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded text-[11px] font-semibold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 hover:bg-emerald-500/30 cursor-pointer"
              >
                <Sparkles className="w-3 h-3" />
                <span>应用最优 ({gridResult.bestCell.rowLabel} / {gridResult.bestCell.colLabel})</span>
              </button>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-center border-collapse text-xs font-mono-num">
              <thead>
                <tr className="text-[11px] text-slate-400">
                  <th className="py-2 px-3 text-left">{gridResult.rowAxisLabel} \ {gridResult.colAxisLabel}</th>
                  {gridResult.colValues.map((cv) => (
                    <th key={cv} className="py-2 px-3">
                      {gridPreset === 'ADX_X_DEBOUNCE' ? `防抖 ${cv} 根` : `ATR比值 ${cv.toFixed(1)}×`}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {gridResult.rowValues.map((rv) => (
                  <tr key={rv} className="border-t border-slate-800/60">
                    <td className="py-2 px-3 text-left font-semibold text-slate-300">
                      ADX &gt; {rv}
                    </td>
                    {gridResult.colValues.map((cv) => {
                      const cell = gridResult.cells.find(
                        (c) => c.rowValue === rv && c.colValue === cv
                      );
                      if (!cell) return <td key={cv} />;
                      const isBest =
                        cell.rowValue === gridResult.bestCell.rowValue &&
                        cell.colValue === gridResult.bestCell.colValue;
                      const bg =
                        cell.totalReturnPct >= 10
                          ? 'bg-emerald-500/20 border-emerald-500/35'
                          : cell.totalReturnPct >= 0
                            ? 'bg-cyan-500/12 border-cyan-500/25'
                            : 'bg-rose-500/12 border-rose-500/25';
                      return (
                        <td key={cv} className="p-1.5">
                          <button
                            type="button"
                            onClick={() =>
                              handleApplyGridCell(
                                cell.configPatch,
                                `${cell.rowLabel} / ${cell.colLabel}`
                              )
                            }
                            className={`w-full p-2 rounded-lg border text-left transition-all hover:brightness-125 cursor-pointer ${bg} ${
                              isBest ? 'ring-1 ring-emerald-400' : ''
                            }`}
                          >
                            <div className="flex items-center justify-between">
                              <span
                                className={`font-bold ${
                                  cell.totalReturnPct >= 0 ? 'text-emerald-300' : 'text-rose-300'
                                }`}
                              >
                                {cell.totalReturnPct >= 0 ? '+' : ''}
                                {cell.totalReturnPct.toFixed(2)}%
                              </span>
                              {isBest && (
                                <span className="text-[9px] px-1 rounded bg-emerald-400/25 text-emerald-200">
                                  最优
                                </span>
                              )}
                            </div>
                            <div className="text-[10px] text-slate-400 mt-0.5 flex justify-between">
                              <span>SR {cell.sharpeRatio.toFixed(2)}</span>
                              <span>DD -{cell.maxDrawdownPct.toFixed(1)}%</span>
                            </div>
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Hero Comparison Table */}
      <div className="bg-[#0d121c] border border-slate-800/90 rounded-xl overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-800 bg-[#101624] flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Award className="w-4 h-4 text-cyan-400" />
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-200">
              核心绩效与成本对比矩阵 — {bundle.symbolLabel}
            </h3>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono-num text-slate-400">
            <span>状态分布:</span>
            {(['HIGH_VOLATILITY', 'EXTREME_SENTIMENT', 'TRENDING', 'RANGING'] as MarketRegime[]).map(
              (r) => (
                <span key={r} className="inline-flex items-center gap-1 whitespace-nowrap">
                  <span
                    className="w-2 h-2 rounded-full"
                    style={{ backgroundColor: REGIME_COLORS[r].hex }}
                  />
                  {REGIME_COLORS[r].label} {bundle.regimeDistribution[r].toFixed(1)}%
                </span>
              )
            )}
          </div>
        </div>

        {/* Direct Benchmark Delta Strip: Dynamic Risk-Controlled Router vs Pure Breakout Baseline */}
        <div className="px-4 py-2.5 bg-[#0b1320] border-b border-slate-800/80 grid grid-cols-2 lg:grid-cols-4 gap-3 text-xs font-mono-num">
          <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-slate-950/70 border border-slate-800">
            <span className="text-[11px] text-slate-400 font-sans">净收益差 (vs 纯突破)</span>
            <span className={`font-bold ${deltaReturnPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
              {deltaReturnPct >= 0 ? '+' : ''}
              {deltaReturnPct.toFixed(2)}%
            </span>
          </div>
          <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-slate-950/70 border border-slate-800">
            <span className="text-[11px] text-slate-400 font-sans">最大回撤改善</span>
            <span className={`font-bold ${deltaMaxDdPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
              {deltaMaxDdPct >= 0 ? `降低 ${deltaMaxDdPct.toFixed(2)}%` : `增加 ${Math.abs(deltaMaxDdPct).toFixed(2)}%`}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-slate-950/70 border border-slate-800">
            <span className="text-[11px] text-slate-400 font-sans">手续费+滑点节省</span>
            <span className={`font-bold ${deltaFrictionSaved >= 0 ? 'text-cyan-300' : 'text-rose-400'}`}>
              {deltaFrictionSaved >= 0 ? `省 $${deltaFrictionSaved.toFixed(0)}` : `多 $${Math.abs(deltaFrictionSaved).toFixed(0)}`}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-slate-950/70 border border-slate-800">
            <span className="text-[11px] text-slate-400 font-sans">夏普比率差 (Δ SR)</span>
            <span className={`font-bold ${deltaSharpe >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
              {deltaSharpe >= 0 ? '+' : ''}
              {deltaSharpe.toFixed(2)}
            </span>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-800 bg-[#0b1019] text-[11px] font-semibold text-slate-400 uppercase tracking-wider whitespace-nowrap">
                <th className="py-3 px-4">策略模式</th>
                <th className="py-3 px-3 text-right">净收益率</th>
                <th className="py-3 px-3 text-right">胜率</th>
                <th className="py-3 px-3 text-right">盈亏比 / PF</th>
                <th className="py-3 px-3 text-right">夏普比率</th>
                <th className="py-3 px-3 text-right">最大回撤</th>
                <th className="py-3 px-3 text-right">成交笔数</th>
                <th className="py-3 px-3 text-right">手续费 / 滑点</th>
                <th className="py-3 px-3 text-right">资金费净额</th>
                <th className="py-3 px-4 text-right">期末权益 (USDT)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60 font-mono-num">
              {MODE_ORDER.map((mode) => {
                const m = bundle.results[mode].metrics;
                const isDyn = mode === 'DYNAMIC_ROUTER';
                return (
                  <tr
                    key={mode}
                    className={
                      isDyn
                        ? 'bg-cyan-500/8 hover:bg-cyan-500/12'
                        : 'hover:bg-slate-800/35'
                    }
                  >
                    <td className="py-3.5 px-4 font-sans">
                      <div className="flex items-center gap-2">
                        <span
                          className="w-2.5 h-2.5 rounded-full shrink-0"
                          style={{ backgroundColor: MODE_META[mode].color }}
                        />
                        <div>
                          <div className="flex items-center gap-1.5">
                            <span
                              className={`font-bold whitespace-nowrap ${
                                isDyn ? 'text-cyan-300' : 'text-slate-200'
                              }`}
                            >
                              {m.label}
                            </span>
                            {isDyn && (
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-cyan-500/20 text-cyan-200 border border-cyan-500/40 whitespace-nowrap">
                                主路由
                              </span>
                            )}
                            {mode === 'SINGLE_BREAKOUT' && (
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/35 whitespace-nowrap">
                                基准对照
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-slate-400 mt-0.5">
                            {MODE_META[mode].desc}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td
                      className={`py-3.5 px-3 text-right font-bold text-sm whitespace-nowrap ${
                        m.totalReturnPct >= 0 ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      {m.totalReturnPct >= 0 ? '+' : ''}
                      {m.totalReturnPct.toFixed(2)}%
                    </td>
                    <td className="py-3.5 px-3 text-right text-slate-200 font-semibold whitespace-nowrap">
                      {m.winRatePct.toFixed(1)}%
                    </td>
                    <td className="py-3.5 px-3 text-right whitespace-nowrap">
                      <div className="text-slate-100 font-semibold">
                        {m.profitLossRatio.toFixed(2)}
                      </div>
                      <div className="text-[10px] text-slate-400">
                        PF {m.profitFactor.toFixed(2)}
                      </div>
                    </td>
                    <td
                      className={`py-3.5 px-3 text-right font-bold whitespace-nowrap ${
                        m.sharpeRatio >= 1.5
                          ? 'text-emerald-300'
                          : m.sharpeRatio >= 0
                            ? 'text-slate-200'
                            : 'text-rose-400'
                      }`}
                    >
                      {m.sharpeRatio.toFixed(2)}
                    </td>
                    <td className="py-3.5 px-3 text-right text-rose-400 font-semibold whitespace-nowrap">
                      -{m.maxDrawdownPct.toFixed(2)}%
                    </td>
                    <td className="py-3.5 px-3 text-right text-slate-200 whitespace-nowrap">
                      {m.totalTrades}
                      <div className="text-[10px] text-slate-500 whitespace-nowrap">
                        {m.winningTrades}胜/{m.losingTrades}负
                      </div>
                    </td>
                    <td className="py-3.5 px-3 text-right text-slate-300 whitespace-nowrap">
                      <div>-${m.totalFees.toFixed(0)}</div>
                      <div className="text-[10px] text-slate-500 whitespace-nowrap">
                        滑点 -${m.totalSlippage.toFixed(0)}
                      </div>
                    </td>
                    <td
                      className={`py-3.5 px-3 text-right whitespace-nowrap ${
                        m.totalFundingPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      {m.totalFundingPnl >= 0 ? '+' : '-'}$
                      {Math.abs(m.totalFundingPnl).toFixed(0)}
                    </td>
                    <td className="py-3.5 px-4 text-right font-bold text-slate-100 whitespace-nowrap">
                      ${m.finalEquity.toLocaleString('en-US', { maximumFractionDigits: 0 })}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* Dynamic Router Closed-Loop Audit Strip */}
        <div className="px-4 py-3 bg-[#0a0f18] border-t border-slate-800 grid grid-cols-2 md:grid-cols-5 gap-3 text-xs">
          <div className="flex items-center gap-2.5">
            <TrendingUp className="w-4 h-4 text-emerald-400 shrink-0" />
            <div>
              <div className="text-[11px] text-slate-400">1.5R 分批止盈 (平40%+保本)</div>
              <div className="font-mono-num font-bold text-slate-100">
                {dynMetrics.partialTpTriggerCount} 次触发
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2.5">
            <Shield className="w-4 h-4 text-rose-400 shrink-0" />
            <div>
              <div className="text-[11px] text-slate-400">高危波动锁仓拦截开单</div>
              <div className="font-mono-num font-bold text-rose-300">
                {dynMetrics.highVolBlockedSignals} 次拦截
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2.5">
            <CheckCircle2 className="w-4 h-4 text-amber-400 shrink-0" />
            <div>
              <div className="text-[11px] text-slate-400">高危旧仓 1.0×ATR 止损收紧</div>
              <div className="font-mono-num font-bold text-amber-300">
                {dynMetrics.highVolTightenCount} 次收紧
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2.5">
            <Shield className="w-4 h-4 text-purple-400 shrink-0" />
            <div>
              <div className="text-[11px] text-slate-400">止损冷却拦截 ({config.stopLossCooldownBars ?? 3}根防打损)</div>
              <div className="font-mono-num font-bold text-purple-300">
                {dynMetrics.cooldownBlockedSignals} 次拦截
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2.5">
            <Layers className="w-4 h-4 text-cyan-400 shrink-0" />
            <div>
              <div className="text-[11px] text-slate-400">状态切换旧仓位保护 (零强平)</div>
              <div className="font-mono-num font-bold text-cyan-300">
                {dynMetrics.oldPositionProtectedCount} 次保护
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Interactive Equity & Underwater Drawdown Chart */}
      <div className="bg-[#0d121c] border border-slate-800/90 rounded-xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-bold uppercase tracking-wider text-slate-200">
            资金权益曲线对比 + 同步市场状态色带 + 水下回撤曲线
          </h3>
          <div className="flex flex-wrap items-center gap-2">
            {MODE_ORDER.map((mode) => {
              const active = visibleModes[mode];
              return (
                <button
                  type="button"
                  key={mode}
                  onClick={() =>
                    setVisibleModes((prev) => ({ ...prev, [mode]: !prev[mode] }))
                  }
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] border transition-opacity cursor-pointer ${
                    active
                      ? 'bg-slate-900 border-slate-700 text-slate-200'
                      : 'bg-slate-950 border-slate-800/60 text-slate-500 opacity-50'
                  }`}
                >
                  <span
                    className="w-2.5 h-1 rounded-full"
                    style={{ backgroundColor: MODE_META[mode].color }}
                  />
                  <span>{MODE_META[mode].short}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Hover Readout */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 rounded-lg bg-[#090d14] border border-slate-800/80 text-[11px] font-mono-num">
          {hoverRealIdx !== null && dynResult.equityCurve[hoverRealIdx] ? (
            <>
              <div className="flex items-center gap-2.5">
                <span className="text-slate-400">
                  {new Date(dynResult.equityCurve[hoverRealIdx].timestamp)
                    .toISOString()
                    .slice(0, 16)
                    .replace('T', ' ')}{' '}
                  UTC
                </span>
                <RegimeBadge regime={dynResult.equityCurve[hoverRealIdx].regime} compact />
              </div>
              <div className="flex flex-wrap items-center gap-3">
                {MODE_ORDER.filter((m) => visibleModes[m]).map((m) => {
                  const pt = bundle.results[m].equityCurve[hoverRealIdx];
                  if (!pt) return null;
                  const ret = ((pt.equity - config.initialCapital) / config.initialCapital) * 100;
                  return (
                    <span key={m} style={{ color: MODE_META[m].color }}>
                      {MODE_META[m].short}: ${pt.equity.toFixed(0)} ({ret >= 0 ? '+' : ''}
                      {ret.toFixed(1)}%)
                    </span>
                  );
                })}
              </div>
            </>
          ) : (
            <span className="text-slate-500">
              将鼠标移至下方曲线上方，查看任意时间节点的市场状态与各策略实时净值对比
            </span>
          )}
        </div>

        <div className="bg-[#090d14] border border-slate-800/80 rounded-lg overflow-hidden">
          <svg
            viewBox={`0 0 ${svgW} ${eqH}`}
            className="w-full h-[260px] select-none"
            onMouseLeave={() => setHoverIdx(null)}
          >
            {[0, 0.25, 0.5, 0.75, 1].map((t, i) => {
              const y = padT + t * plotEqH;
              const val = chartData.maxEq - t * (chartData.maxEq - chartData.minEq);
              return (
                <g key={`eqg-${i}`}>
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
                    ${(val / 1000).toFixed(1)}k
                  </text>
                </g>
              );
            })}

            <line
              x1={padL}
              x2={svgW - padR}
              y1={yEq(config.initialCapital)}
              y2={yEq(config.initialCapital)}
              stroke="rgba(148,163,184,0.35)"
              strokeDasharray="5 4"
            />

            {chartData.indices.map((realIdx, pos) => {
              const pt = dynResult.equityCurve[realIdx];
              if (!pt) return null;
              const segW =
                chartData.indices.length > 1
                  ? plotW / (chartData.indices.length - 1) + 0.8
                  : plotW;
              return (
                <rect
                  key={`erib-${pos}`}
                  x={xAt(pos) - segW / 2}
                  y={eqH - 14}
                  width={segW}
                  height={7}
                  fill={REGIME_COLORS[pt.regime].hex}
                  opacity={0.78}
                />
              );
            })}

            {MODE_ORDER.slice()
              .reverse()
              .filter((m) => visibleModes[m])
              .map((mode) => {
                const curve = bundle.results[mode].equityCurve;
                const d = chartData.indices
                  .map((realIdx, pos) => {
                    const pt = curve[realIdx];
                    if (!pt) return '';
                    return `${pos === 0 ? 'M' : 'L'}${xAt(pos).toFixed(1)},${yEq(pt.equity).toFixed(1)}`;
                  })
                  .join(' ');
                return (
                  <path
                    key={`line-${mode}`}
                    d={d}
                    fill="none"
                    stroke={MODE_META[mode].color}
                    strokeWidth={MODE_META[mode].strokeWidth}
                    strokeLinejoin="round"
                  />
                );
              })}

            {hoverIdx !== null && (
              <g>
                <line
                  x1={xAt(hoverIdx)}
                  x2={xAt(hoverIdx)}
                  y1={padT}
                  y2={eqH - padB}
                  stroke="rgba(226,232,240,0.4)"
                  strokeDasharray="2 2"
                />
                {MODE_ORDER.filter((m) => visibleModes[m]).map((m) => {
                  const pt = bundle.results[m].equityCurve[chartData.indices[hoverIdx]];
                  if (!pt) return null;
                  return (
                    <circle
                      key={`dot-${m}`}
                      cx={xAt(hoverIdx)}
                      cy={yEq(pt.equity)}
                      r={m === 'DYNAMIC_ROUTER' ? 4 : 3}
                      fill={MODE_META[m].color}
                      stroke="#090d14"
                      strokeWidth="1.5"
                    />
                  );
                })}
              </g>
            )}

            {chartData.indices.map((_, pos) => {
              const segW =
                chartData.indices.length > 1 ? plotW / (chartData.indices.length - 1) : plotW;
              return (
                <rect
                  key={`ehit-${pos}`}
                  x={xAt(pos) - segW / 2}
                  y={padT}
                  width={segW}
                  height={plotEqH}
                  fill="transparent"
                  onMouseEnter={() => setHoverIdx(pos)}
                />
              );
            })}
          </svg>

          <div className="border-t border-slate-800/70">
            <div className="px-3 py-1 bg-[#0b1019] border-b border-slate-800/60 flex items-center justify-between text-[10px] font-mono-num text-slate-400">
              <span>水下回撤曲线 (Underwater Drawdown %)</span>
              <span>动态路由 MaxDD: -{dynMetrics.maxDrawdownPct.toFixed(2)}%</span>
            </div>
            <svg viewBox={`0 0 ${svgW} ${ddH}`} className="w-full h-[96px] select-none">
              {[0, 0.5, 1].map((t, i) => {
                const ddVal = t * chartData.maxDD;
                const y = yDd(ddVal);
                return (
                  <g key={`ddg-${i}`}>
                    <line
                      x1={padL}
                      x2={svgW - padR}
                      y1={y}
                      y2={y}
                      stroke="rgba(148,163,184,0.1)"
                      strokeDasharray={i === 0 ? undefined : '3 3'}
                    />
                    <text
                      x={padL - 8}
                      y={y + 3}
                      textAnchor="end"
                      fill="#64748b"
                      fontSize="9.5"
                      fontFamily="JetBrains Mono, monospace"
                    >
                      -{ddVal.toFixed(0)}%
                    </text>
                  </g>
                );
              })}

              {MODE_ORDER.slice()
                .reverse()
                .filter((m) => visibleModes[m])
                .map((mode) => {
                  const curve = bundle.results[mode].equityCurve;
                  const d = chartData.indices
                    .map((realIdx, pos) => {
                      const pt = curve[realIdx];
                      if (!pt) return '';
                      return `${pos === 0 ? 'M' : 'L'}${xAt(pos).toFixed(1)},${yDd(pt.drawdownPct).toFixed(1)}`;
                    })
                    .join(' ');
                  return (
                    <path
                      key={`dd-${mode}`}
                      d={d}
                      fill="none"
                      stroke={MODE_META[mode].color}
                      strokeWidth={mode === 'DYNAMIC_ROUTER' ? 1.8 : 1.1}
                      opacity={mode === 'DYNAMIC_ROUTER' ? 0.95 : 0.55}
                    />
                  );
                })}
            </svg>
          </div>
        </div>
      </div>

      {/* Bottom Cost Accounting + Regime Attribution (stacks cleanly at <= 1536px to avoid any table clipping) */}
      <div className="grid grid-cols-1 2xl:grid-cols-12 gap-4">
        <div className="2xl:col-span-5 bg-[#0d121c] border border-slate-800/90 rounded-xl p-4 space-y-3">
          <div className="flex items-center gap-2">
            <Coins className="w-4 h-4 text-amber-400" />
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-200">
              动态风控趋势路由（震荡空仓版） · 真实交易成本拆解
            </h3>
          </div>
          <div className="space-y-2 text-xs font-mono-num">
            <div className="flex items-center justify-between p-2.5 rounded-lg bg-[#0a0f18] border border-slate-800">
              <span className="text-slate-400 font-sans">策略毛盈亏 (Gross PnL)</span>
              <span
                className={`font-bold ${
                  dynMetrics.grossPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
                }`}
              >
                {dynMetrics.grossPnl >= 0 ? '+' : '-'}$
                {Math.abs(dynMetrics.grossPnl).toFixed(2)}
              </span>
            </div>
            <div className="flex items-center justify-between p-2.5 rounded-lg bg-[#0a0f18] border border-slate-800">
              <span className="text-slate-400 font-sans">
                双边 Taker 手续费 ({(config.takerFeeRate * 100).toFixed(2)}%)
              </span>
              <span className="text-rose-400 font-semibold">
                -${dynMetrics.totalFees.toFixed(2)}
              </span>
            </div>
            <div className="flex items-center justify-between p-2.5 rounded-lg bg-[#0a0f18] border border-slate-800">
              <span className="text-slate-400 font-sans">
                成交滑点冲击 ({(config.slippageRate * 100).toFixed(2)}%, 高危 1.5×)
              </span>
              <span className="text-rose-400 font-semibold">
                -${dynMetrics.totalSlippage.toFixed(2)}
              </span>
            </div>
            <div className="flex items-center justify-between p-2.5 rounded-lg bg-[#0a0f18] border border-slate-800">
              <span className="text-slate-400 font-sans">
                8H 永续资金费率净收支 (Funding PnL)
              </span>
              <span
                className={`font-semibold ${
                  dynMetrics.totalFundingPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
                }`}
              >
                {dynMetrics.totalFundingPnl >= 0 ? '+' : '-'}$
                {Math.abs(dynMetrics.totalFundingPnl).toFixed(2)}
              </span>
            </div>
            <div className="flex items-center justify-between p-3 rounded-lg bg-cyan-500/10 border border-cyan-500/35">
              <span className="text-cyan-200 font-sans font-bold">
                扣除全部摩擦后净收益 (Net PnL)
              </span>
              <span
                className={`text-sm font-bold ${
                  dynMetrics.netPnl >= 0 ? 'text-emerald-300' : 'text-rose-400'
                }`}
              >
                {dynMetrics.netPnl >= 0 ? '+' : '-'}$
                {Math.abs(dynMetrics.netPnl).toFixed(2)} (
                {dynMetrics.totalReturnPct >= 0 ? '+' : ''}
                {dynMetrics.totalReturnPct.toFixed(2)}%)
              </span>
            </div>
          </div>
        </div>

        <div className="2xl:col-span-7 bg-[#0d121c] border border-slate-800/90 rounded-xl p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-200">
              按开仓市场状态归因 (验证高危波动零开单 + 震荡零逆势)
            </h3>
            <span className="text-[11px] text-slate-400">动态风控趋势路由（震荡空仓版）</span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-[11px] text-slate-400 whitespace-nowrap">
                  <th className="py-2 pr-3">开仓时行情状态</th>
                  <th className="py-2 px-3">路由策略</th>
                  <th className="py-2 px-3 text-right">成交笔数</th>
                  <th className="py-2 px-3 text-right">胜率</th>
                  <th className="py-2 px-3 text-right">平均 R 倍数</th>
                  <th className="py-2 pl-3 text-right">净盈亏 (USDT)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60 font-mono-num">
                {dynResult.attribution.map((row) => (
                  <tr key={row.regime}>
                    <td className="py-2.5 pr-3 font-sans whitespace-nowrap">
                      <RegimeBadge regime={row.regime} compact />
                    </td>
                    <td className="py-2.5 px-3 font-sans text-slate-300 whitespace-nowrap">
                      {row.regime === 'HIGH_VOLATILITY'
                        ? '全局锁仓禁止开新单'
                        : row.regime === 'EXTREME_SENTIMENT'
                          ? config.enableExtremeReversal
                            ? '极端费率反转 (50%轻仓 · 已开启)'
                            : '反转关闭 · 顺EMA放量突破直通'
                          : row.regime === 'TRENDING'
                            ? '放量突破动量 (1.5R+2.0×ATR)'
                            : '空仓观望 / 顺EMA放量突破零滞后直通'}
                    </td>
                    <td className="py-2.5 px-3 text-right text-slate-200 font-semibold whitespace-nowrap">
                      {row.tradeCount}
                    </td>
                    <td className="py-2.5 px-3 text-right text-slate-300 whitespace-nowrap">
                      {row.tradeCount > 0 ? `${row.winRatePct.toFixed(1)}%` : '—'}
                    </td>
                    <td className="py-2.5 px-3 text-right text-slate-300 whitespace-nowrap">
                      {row.tradeCount > 0
                        ? `${row.avgRMultiple >= 0 ? '+' : ''}${row.avgRMultiple.toFixed(2)}R`
                        : '—'}
                    </td>
                    <td
                      className={`py-2.5 pl-3 text-right font-bold whitespace-nowrap ${
                        row.netPnl > 0
                          ? 'text-emerald-400'
                          : row.netPnl < 0
                            ? 'text-rose-400'
                            : 'text-slate-500'
                      }`}
                    >
                      {row.tradeCount > 0
                        ? `${row.netPnl >= 0 ? '+' : '-'}$${Math.abs(row.netPnl).toFixed(0)}`
                        : '$0 (已拦截)'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* Trade Ledger */}
      <div className="bg-[#0d121c] border border-slate-800/90 rounded-xl overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-800 bg-[#101624] flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-bold uppercase tracking-wider text-slate-200">
            逐笔成交与保护审计明细 (最新 40 笔 / 共 {ledgerTrades.length} 笔)
          </h3>
          <div className="flex items-center gap-1.5">
            {MODE_ORDER.map((mode) => (
              <button
                type="button"
                key={mode}
                onClick={() => setSelectedLedgerMode(mode)}
                className={`px-2.5 py-1 rounded text-[11px] font-medium cursor-pointer transition-colors ${
                  selectedLedgerMode === mode
                    ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40'
                    : 'bg-slate-900 text-slate-400 border border-slate-800 hover:text-slate-200'
                }`}
              >
                {MODE_META[mode].short}
              </button>
            ))}
          </div>
        </div>

        <div className="overflow-x-auto max-h-[380px]">
          <table className="w-full text-left border-collapse text-xs">
            <thead className="sticky top-0 bg-[#0b1019] z-10">
              <tr className="border-b border-slate-800 text-[11px] text-slate-400 whitespace-nowrap">
                <th className="py-2.5 px-3">标的 / 方向</th>
                <th className="py-2.5 px-3">开仓状态</th>
                <th className="py-2.5 px-3">执行策略 & 风控标记</th>
                <th className="py-2.5 px-3 text-right">开仓 → 平仓价</th>
                <th className="py-2.5 px-3 text-right">费用+滑点</th>
                <th className="py-2.5 px-3 text-right">资金费</th>
                <th className="py-2.5 px-3 text-right">R 倍数</th>
                <th className="py-2.5 px-4 text-right">净盈亏</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/50 font-mono-num">
              {ledgerTrades.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-8 text-center text-slate-500 font-sans">
                    该策略在当前回测窗口内暂无触发成交
                  </td>
                </tr>
              ) : (
                [...ledgerTrades]
                  .reverse()
                  .slice(0, 40)
                  .map((t) => (
                    <tr key={t.id} className="hover:bg-slate-800/30">
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          <span className="font-bold text-slate-200">{t.symbol}</span>
                          <span
                            className={`text-[10px] px-1.5 py-0.5 rounded font-bold ${
                              t.side === 'LONG'
                                ? 'bg-emerald-500/15 text-emerald-300'
                                : 'bg-rose-500/15 text-rose-300'
                            }`}
                          >
                            {t.side === 'LONG' ? '多' : '空'} ·{' '}
                            {t.sizeMultiplier < 0.99
                              ? `${(t.sizeMultiplier * 100).toFixed(0)}%轻仓`
                              : '标准仓'}
                          </span>
                        </div>
                        <div className="text-[10px] text-slate-500">
                          {new Date(t.entryTime).toISOString().slice(5, 16).replace('T', ' ')}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 font-sans whitespace-nowrap">
                        <RegimeBadge regime={t.entryRegime} compact />
                      </td>
                      <td className="py-2.5 px-3 font-sans">
                        <div className="text-slate-200 text-[11px]">{t.exitReason}</div>
                        <div className="flex flex-wrap gap-1 mt-1">
                          {t.partialTpDone && (
                            <span className="text-[10px] px-1.5 py-0.2 rounded bg-cyan-500/15 text-cyan-300 whitespace-nowrap">
                              1.5R已平40%·保本
                            </span>
                          )}
                          {t.tightenedByHighVol && (
                            <span className="text-[10px] px-1.5 py-0.2 rounded bg-rose-500/15 text-rose-300 whitespace-nowrap">
                              1.0×ATR高危收紧
                            </span>
                          )}
                          {t.regimeSwitchProtectedCount > 0 && (
                            <span className="text-[10px] px-1.5 py-0.2 rounded bg-emerald-500/15 text-emerald-300 whitespace-nowrap">
                              旧仓位保护×{t.regimeSwitchProtectedCount}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-right text-slate-300 whitespace-nowrap">
                        {formatPrice(t.entryPrice)} → {formatPrice(t.exitPrice)}
                      </td>
                      <td className="py-2.5 px-3 text-right text-rose-400/90 whitespace-nowrap">
                        -${(t.fees + t.slippageCost).toFixed(1)}
                      </td>
                      <td
                        className={`py-2.5 px-3 text-right whitespace-nowrap ${
                          t.fundingPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
                        }`}
                      >
                        {t.fundingPnl >= 0 ? '+' : '-'}${Math.abs(t.fundingPnl).toFixed(1)}
                      </td>
                      <td
                        className={`py-2.5 px-3 text-right font-semibold whitespace-nowrap ${
                          t.rMultiple >= 0 ? 'text-emerald-300' : 'text-rose-400'
                        }`}
                      >
                        {t.rMultiple >= 0 ? '+' : ''}
                        {t.rMultiple.toFixed(2)}R
                      </td>
                      <td
                        className={`py-2.5 px-4 text-right font-bold whitespace-nowrap ${
                          t.netPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
                        }`}
                      >
                        {t.netPnl >= 0 ? '+' : '-'}${Math.abs(t.netPnl).toFixed(1)}
                      </td>
                    </tr>
                  ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
