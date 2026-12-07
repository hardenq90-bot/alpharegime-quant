import React from 'react';
import {
  Activity,
  Flame,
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
  compact?: boolean;
}

export const StrategyPill: React.FC<StrategyPillProps> = ({ strategy, compact = false }) => {
  switch (strategy) {
    case 'RISK_LOCKDOWN':
      return (
        <div className="inline-flex flex-col gap-0.5">
          <span className="inline-flex items-center gap-1 text-xs font-semibold text-rose-400">
            <span>全局锁仓 · 禁止开新单</span>
          </span>
          {!compact && (
            <span className="text-[11px] text-slate-400">
              旧仓移动止损收紧至 1.0×ATR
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
              EMA20/50 顺势直通 · 1.5R平40%保本 + 2.0×ATR追踪
            </span>
          )}
        </div>
      );
    case 'CASH_FLAT':
      return (
        <div className="inline-flex flex-col gap-0.5">
          <span className="inline-flex items-center gap-1 text-xs font-semibold text-slate-300">
            <span>空仓观望 (CASH / FLAT)</span>
          </span>
          {!compact && (
            <span className="text-[11px] text-slate-400">
              震荡期不逆势开单 · 强放量顺均线突破零滞后直通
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

export function formatPrice(price: number): string {
  if (!Number.isFinite(price)) return '-';
  if (price >= 10000) return price.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  if (price >= 100) return price.toFixed(2);
  if (price >= 1) return price.toFixed(3);
  return price.toFixed(4);
}

export function formatUsd(val: number, showSign = false): string {
  const sign = showSign && val > 0 ? '+' : val < 0 ? '-' : '';
  const abs = Math.abs(val);
  if (abs >= 1_000_000_000) return `${sign}$${(abs / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  return `${sign}$${abs.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
}
