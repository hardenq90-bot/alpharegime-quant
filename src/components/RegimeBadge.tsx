import React from 'react';
import {
  Activity,
  Flame,
  HelpCircle,
  ShieldAlert,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import type { MarketRegime, SentimentBias, StrategyId, TrendDirection } from '../engine/types.ts';

interface RegimeBadgeProps {
  regime: MarketRegime;
  trendDirection?: TrendDirection;
  sentimentBias?: SentimentBias;
  hysteresisActive?: boolean;
  debounceCurrent?: number;
  debounceRequired?: number;
  compact?: boolean;
}

export const REGIME_COLORS: Record<
  MarketRegime,
  { hex: string; ribbon: string; label: string }
> = {
  HIGH_VOLATILITY: {
    hex: '#f43f5e',
    ribbon: 'rgba(244, 63, 94, 0.24)',
    label: '高危波动',
  },
  EXTREME_SENTIMENT: {
    hex: '#a855f7',
    ribbon: 'rgba(168, 85, 247, 0.22)',
    label: '极端情绪',
  },
  TRENDING: {
    hex: '#10b981',
    ribbon: 'rgba(16, 185, 129, 0.16)',
    label: '单边趋势',
  },
  RANGING: {
    hex: '#eab308',
    ribbon: 'rgba(234, 179, 8, 0.12)',
    label: '宽幅震荡',
  },
  INSUFFICIENT_DATA: {
    hex: '#64748b',
    ribbon: 'rgba(100, 116, 139, 0.12)',
    label: '数据不足',
  },
};

export const RegimeBadge: React.FC<RegimeBadgeProps> = ({
  regime,
  trendDirection = 'NONE',
  sentimentBias = 'NEUTRAL',
  hysteresisActive = false,
  debounceCurrent = 0,
  debounceRequired = 2,
  compact = false,
}) => {
  if (regime === 'INSUFFICIENT_DATA') {
    return (
      <span
        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-slate-800/80 text-slate-300 border border-slate-600/60 whitespace-nowrap"
        title="该周期已收盘 K 线不足 60 根，EMA60 / ATR60 预热未完成，暂不归类为震荡"
      >
        <HelpCircle className="w-3.5 h-3.5 shrink-0 text-slate-400" />
        <span>数据不足</span>
      </span>
    );
  }

  if (regime === 'HIGH_VOLATILITY') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-rose-500/15 text-rose-400 border border-rose-500/40 whitespace-nowrap">
        <span className="w-1.5 h-1.5 rounded-full bg-rose-500 animate-pulse" />
        <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
        <span>高危波动</span>
      </span>
    );
  }

  if (regime === 'EXTREME_SENTIMENT') {
    const biasText =
      sentimentBias === 'OVERHEATED_LONG'
        ? '多头过热'
        : sentimentBias === 'PANIC_SHORT'
          ? '空头恐慌'
          : '';
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-purple-500/15 text-purple-300 border border-purple-500/40 whitespace-nowrap">
        <Flame className="w-3.5 h-3.5 shrink-0 text-purple-400" />
        <span>极端情绪</span>
        {!compact && biasText && (
          <span className="text-[10px] px-1 py-0.2 rounded bg-purple-500/25 text-purple-200">
            {biasText}
          </span>
        )}
      </span>
    );
  }

  if (regime === 'TRENDING') {
    const isBear = trendDirection === 'BEAR';
    const isBull = trendDirection === 'BULL';
    const cls = isBear
      ? 'bg-sky-500/15 text-sky-300 border-sky-500/40'
      : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40';
    const label = isBear ? '单边趋势 · 空' : isBull ? '单边趋势 · 多' : '单边趋势';
    return (
      <span
        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold border whitespace-nowrap ${cls}`}
      >
        {isBear ? (
          <TrendingDown className="w-3.5 h-3.5 shrink-0" />
        ) : (
          <TrendingUp className="w-3.5 h-3.5 shrink-0" />
        )}
        <span>{label}</span>
        {!compact && hysteresisActive && (
          <span
            className="text-[10px] px-1 rounded bg-white/10 text-slate-200 whitespace-nowrap"
            title="切入趋势后 ADX 处于 [20, 25] 滞回区，维持趋势直至 ADX < 20"
          >
            滞回
          </span>
        )}
      </span>
    );
  }

  return (
    <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-amber-500/10 text-amber-300 border border-amber-500/30 whitespace-nowrap">
      <Activity className="w-3.5 h-3.5 shrink-0 text-amber-400/90" />
      <span>宽幅震荡</span>
      {!compact && debounceCurrent > 0 && debounceCurrent < debounceRequired && (
        <span
          className="text-[10px] px-1 rounded bg-slate-700/80 text-slate-200 font-mono-num"
          title="满足趋势条件防抖计数中"
        >
          确认 {debounceCurrent}/{debounceRequired}
        </span>
      )}
    </span>
  );
};

interface StrategyPillProps {
  strategy: StrategyId;
  regime?: MarketRegime;
  enableExtremeReversal?: boolean;
  signalTimeframe?: string;
  compact?: boolean;
}

export const StrategyPill: React.FC<StrategyPillProps> = ({
  strategy,
  regime,
  enableExtremeReversal = false,
  signalTimeframe = '15m',
  compact = false,
}) => {
  // Regime-aware copy strictly aligned with the actual live primary engine (Pure Volume Breakout Momentum)
  if (regime === 'INSUFFICIENT_DATA') {
    return (
      <div className="inline-flex flex-col gap-0.5">
        <span className="inline-flex items-center gap-1 text-xs font-semibold text-slate-300">
          <span>数据不足 · 暂不判定</span>
        </span>
        {!compact && (
          <span className="text-[11px] text-slate-500">
            大周期已收盘 K 线不足 60 根，EMA60 / ATR60 预热未完成
          </span>
        )}
      </div>
    );
  }

  if (regime === 'HIGH_VOLATILITY') {
    return (
      <div className="inline-flex flex-col gap-0.5">
        <span className="inline-flex items-center gap-1 text-xs font-semibold text-rose-300">
          <span>高危波动预警 · 放量突破照常监听</span>
        </span>
        {!compact && (
          <span className="text-[11px] text-slate-400">
            高危锁仓与 1.0×ATR 收紧已关闭 · 顺大周期 EMA20/50 放量突破执行
          </span>
        )}
      </div>
    );
  }

  if (regime === 'EXTREME_SENTIMENT') {
    if (enableExtremeReversal) {
      return (
        <div className="inline-flex flex-col gap-0.5">
          <span className="inline-flex items-center gap-1 text-xs font-semibold text-purple-300">
            <span>极端费率背离反转 (可选已开)</span>
          </span>
          {!compact && (
            <span className="text-[11px] text-slate-400">
              仓位上限 50% · 紧止损 · 均线回归
            </span>
          )}
        </div>
      );
    }
    return (
      <div className="inline-flex flex-col gap-0.5">
        <span className="inline-flex items-center gap-1 text-xs font-semibold text-purple-300">
          <span>极端情绪预警 · 反转模块已关闭</span>
        </span>
        {!compact && (
          <span className="text-[11px] text-slate-400">
            不逆势开反转单 · 主引擎仅顺大周期 EMA20/50 放量突破 ({signalTimeframe}) 执行
          </span>
        )}
      </div>
    );
  }

  if (regime === 'TRENDING') {
    return (
      <div className="inline-flex flex-col gap-0.5">
        <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-300">
          <span>放量突破动量策略 (主引擎)</span>
        </span>
        {!compact && (
          <span className="text-[11px] text-slate-400">
            顺大周期 EMA20/50 过滤 ({signalTimeframe}) · 阶梯锁利管理
          </span>
        )}
      </div>
    );
  }

  if (regime === 'RANGING') {
    return (
      <div className="inline-flex flex-col gap-0.5">
        <span className="inline-flex items-center gap-1 text-xs font-semibold text-amber-200/90">
          <span>震荡观望 · 仅顺势突破触发</span>
        </span>
        {!compact && (
          <span className="text-[11px] text-slate-400">
            不做均值回归 · 仅强放量且顺大周期 EMA20/50 突破 ({signalTimeframe}) 直通
          </span>
        )}
      </div>
    );
  }

  switch (strategy) {
    case 'RISK_LOCKDOWN':
      return (
        <div className="inline-flex flex-col gap-0.5">
          <span className="inline-flex items-center gap-1 text-xs font-semibold text-rose-300">
            <span>高危波动预警 · 放量突破照常监听</span>
          </span>
          {!compact && (
            <span className="text-[11px] text-slate-400">
              高危锁仓与 1.0×ATR 收紧已关闭 · 顺大周期 EMA20/50 执行
            </span>
          )}
        </div>
      );
    case 'EXTREME_FUNDING_REVERSAL':
      return (
        <div className="inline-flex flex-col gap-0.5">
          <span className="inline-flex items-center gap-1 text-xs font-semibold text-purple-300">
            <span>极端费率背离反转策略</span>
          </span>
          {!compact && (
            <span className="text-[11px] text-slate-400">
              仓位上限 50% · 紧止损 · 均线回归
            </span>
          )}
        </div>
      );
    case 'BREAKOUT_MOMENTUM':
      return (
        <div className="inline-flex flex-col gap-0.5">
          <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-300">
            <span>放量突破动量策略 (主引擎)</span>
          </span>
          {!compact && (
            <span className="text-[11px] text-slate-400">
              顺大周期 EMA20/50 过滤 ({signalTimeframe}) · 阶梯锁利管理
            </span>
          )}
        </div>
      );
    case 'CASH_FLAT':
      return (
        <div className="inline-flex flex-col gap-0.5">
          <span className="inline-flex items-center gap-1 text-xs font-semibold text-slate-300">
            <span>空仓观望 · 仅顺势突破触发</span>
          </span>
          {!compact && (
            <span className="text-[11px] text-slate-400">
              不逆势开单 · 仅强放量且顺大周期 EMA20/50 突破直通
            </span>
          )}
        </div>
      );
    case 'BOLLINGER_RSI_MEAN_REVERSION':
      return (
        <div className="inline-flex flex-col gap-0.5">
          <span className="inline-flex items-center gap-1 text-xs font-semibold text-amber-300/75">
            <span>布林带 + RSI 均值回归 (已剥离)</span>
          </span>
          {!compact && (
            <span className="text-[11px] text-slate-500">
              已从默认路由停用 · 仅保留历史单展示
            </span>
          )}
        </div>
      );
  }
};

const SYMBOL_PRICE_DECIMALS: Record<string, number> = {
  BTCUSDT: 1,
  ETHUSDT: 2,
  BNBUSDT: 2,
  SOLUSDT: 2,
  AVAXUSDT: 3,
  LINKUSDT: 3,
  XRPUSDT: 4,
  SUIUSDT: 4,
  ARBUSDT: 4,
  DOGEUSDT: 5,
};

export function getPriceDecimals(price: number, symbol?: string): number {
  if (symbol) {
    const key = symbol.toUpperCase();
    if (key in SYMBOL_PRICE_DECIMALS) {
      return SYMBOL_PRICE_DECIMALS[key];
    }
  }
  const abs = Math.abs(price);
  if (abs >= 10000) return 1;
  if (abs >= 10) return 2;
  if (abs >= 1) return 3;
  if (abs >= 0.1) return 4;
  return 5;
}

export function formatPrice(price: number, symbol?: string): string {
  if (!Number.isFinite(price)) return '-';
  const decimals = getPriceDecimals(price, symbol);
  return price.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

export function formatUsd(val: number, showSign = false): string {
  const sign = showSign && val > 0 ? '+' : val < 0 ? '-' : '';
  const abs = Math.abs(val);
  if (abs >= 1_000_000_000) return `${sign}$${(abs / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  return `${sign}$${abs.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
}
