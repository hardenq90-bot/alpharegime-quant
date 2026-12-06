import { runSingleSymbolBacktest } from './backtester.ts';
import type { Candle, EngineConfig } from './types.ts';

export type GridPreset = 'ADX_X_DEBOUNCE' | 'ADX_X_ATR_RATIO';

export interface GridCellResult {
  rowLabel: string;
  colLabel: string;
  rowValue: number;
  colValue: number;
  totalReturnPct: number;
  sharpeRatio: number;
  maxDrawdownPct: number;
  winRatePct: number;
  totalTrades: number;
  configPatch: Partial<EngineConfig>;
}

export interface GridOptimizationResult {
  preset: GridPreset;
  rowAxisLabel: string;
  colAxisLabel: string;
  rowValues: number[];
  colValues: number[];
  cells: GridCellResult[];
  bestCell: GridCellResult;
  durationMs: number;
}

/**
 * Runs a deterministic 2D grid sweep of Market Regime Detector parameters
 * over the active dataset(s) using the Dynamic Router engine.
 */
export function runParameterGridOptimization(
  datasets: Array<{ symbol: string; candles15m: Candle[] }>,
  baseConfig: EngineConfig,
  preset: GridPreset = 'ADX_X_DEBOUNCE'
): GridOptimizationResult {
  const t0 = Date.now();
  const rowValues = [20, 22, 25, 28, 32]; // ADX trend entry threshold
  const colValues =
    preset === 'ADX_X_DEBOUNCE'
      ? [1, 2, 3] // Debounce macro confirmation bars
      : [1.3, 1.5, 1.8]; // ATR(20)/ATR(60) circuit-breaker ratio

  const rowAxisLabel = 'ADX(14) 趋势阈值';
  const colAxisLabel =
    preset === 'ADX_X_DEBOUNCE' ? '趋势防抖 K 线数' : 'ATR(20)/ATR(60) 熔断比值';

  const cells: GridCellResult[] = [];
  const evalDatasets = datasets.slice(0, 4); // Cap at 4 symbols so UI sweep completes < 400ms
  const perSymbolCap = baseConfig.initialCapital / Math.max(1, evalDatasets.length);

  for (const adxVal of rowValues) {
    const safeRangeAdx = Math.min(baseConfig.adxRangeThreshold, Math.max(12, adxVal - 5));

    for (const colVal of colValues) {
      const configPatch: Partial<EngineConfig> =
        preset === 'ADX_X_DEBOUNCE'
          ? {
              adxTrendThreshold: adxVal,
              adxRangeThreshold: safeRangeAdx,
              trendDebounceBars: colVal,
            }
          : {
              adxTrendThreshold: adxVal,
              adxRangeThreshold: safeRangeAdx,
              highVolAtrRatio: colVal,
            };

      const testCfg: EngineConfig = {
        ...baseConfig,
        ...configPatch,
        initialCapital: perSymbolCap,
      };

      let totalFinalEq = 0;
      let totalTrades = 0;
      let totalWins = 0;
      let weightedSharpe = 0;
      let maxDd = 0;

      for (const ds of evalDatasets) {
        const res = runSingleSymbolBacktest(ds.symbol, ds.candles15m, testCfg, 'DYNAMIC_ROUTER');
        totalFinalEq += res.metrics.finalEquity;
        totalTrades += res.metrics.totalTrades;
        totalWins += res.metrics.winningTrades;
        weightedSharpe += res.metrics.sharpeRatio;
        if (res.metrics.maxDrawdownPct > maxDd) maxDd = res.metrics.maxDrawdownPct;
      }

      const totalReturnPct =
        ((totalFinalEq - baseConfig.initialCapital) / baseConfig.initialCapital) * 100;
      const winRatePct = totalTrades > 0 ? (totalWins / totalTrades) * 100 : 0;
      const avgSharpe = evalDatasets.length > 0 ? weightedSharpe / evalDatasets.length : 0;

      cells.push({
        rowLabel: `ADX>${adxVal}`,
        colLabel:
          preset === 'ADX_X_DEBOUNCE' ? `${colVal} 根` : `${colVal.toFixed(1)}×`,
        rowValue: adxVal,
        colValue: colVal,
        totalReturnPct,
        sharpeRatio: avgSharpe,
        maxDrawdownPct: maxDd,
        winRatePct,
        totalTrades,
        configPatch,
      });
    }
  }

  // Score combines risk-adjusted Sharpe & net return with drawdown penalty
  const scoreOf = (c: GridCellResult) =>
    c.totalTrades === 0 ? -999 : c.totalReturnPct * 0.65 + c.sharpeRatio * 1.4 - c.maxDrawdownPct * 0.5;

  let bestCell = cells[0];
  for (const cell of cells) {
    if (scoreOf(cell) > scoreOf(bestCell)) bestCell = cell;
  }

  return {
    preset,
    rowAxisLabel,
    colAxisLabel,
    rowValues,
    colValues,
    cells,
    bestCell,
    durationMs: Date.now() - t0,
  };
}
