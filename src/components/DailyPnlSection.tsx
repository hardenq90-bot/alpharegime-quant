import React, { useMemo, useState } from 'react';
import { BarChart3 } from 'lucide-react';
import type { PaperTrade } from '../services/paperApi.ts';
import { buildDailyPnlSummary } from '../engine/dailyPnl.ts';
import type { DailyPnlBucket } from '../engine/dailyPnl.ts';

interface DailyPnlSectionProps {
  trades: PaperTrade[];
  unrealizedPnl: number;
  openPositionsCount: number;
  nowMs?: number;
}

function fmtSignedUsd(val: number): string {
  if (Math.abs(val) < 0.005) return '$0.00';
  return `${val > 0 ? '+' : '-'}$${Math.abs(val).toFixed(2)}`;
}

function pnlTextClass(val: number): string {
  if (val > 0.0001) return 'text-emerald-400';
  if (val < -0.0001) return 'text-rose-400';
  return 'text-slate-300';
}

export const DailyPnlSection: React.FC<DailyPnlSectionProps> = ({
  trades,
  unrealizedPnl,
  openPositionsCount,
  nowMs,
}) => {
  const [rangeDays, setRangeDays] = useState<14 | 30>(14);
  const [activeKey, setActiveKey] = useState<string | null>(null);

  const summary = useMemo(
    () => buildDailyPnlSummary(trades, rangeDays, nowMs ?? Date.now()),
    [trades, rangeDays, nowMs]
  );

  const activeDay: DailyPnlBucket | null = useMemo(() => {
    if (!activeKey) return null;
    return summary.series.find((b) => b.dateKey === activeKey) ?? null;
  }, [activeKey, summary.series]);

  const todayCombined = summary.today.netPnl + unrealizedPnl;

  // Bar chart layout geometry (symmetric around zero baseline)
  const svgW = 720;
  const svgH = 176;
  const padL = 54;
  const padR = 14;
  const padT = 16;
  const padB = 24;
  const plotW = svgW - padL - padR;
  const plotH = svgH - padT - padB;
  const zeroY = padT + plotH / 2;
  const halfH = plotH / 2;
  const scaleMax = Math.max(1, summary.maxAbsNetPnl * 1.15);

  const slotW = plotW / Math.max(1, summary.series.length);
  const barW = Math.max(6, Math.min(28, slotW * 0.62));
  const labelStep = rangeDays === 14 ? 2 : 5;

  const fmtAxisVal = (v: number): string => {
    const abs = Math.abs(v);
    const digits = abs >= 100 ? 0 : abs >= 10 ? 1 : 2;
    return `${v > 0 ? '+' : v < 0 ? '-' : ''}$${abs.toFixed(digits)}`;
  };

  return (
    <div className="bg-[#0d121c] border border-slate-800/90 rounded-xl p-3.5 sm:p-4 space-y-3.5">
      {/* Compact Header + 14/30d Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <BarChart3 className="w-4 h-4 text-cyan-400 shrink-0" />
          <h3 className="text-xs font-bold uppercase tracking-wider text-slate-100">
            每日盈亏 (Daily PnL)
          </h3>
          <span className="text-[10px] font-mono-num px-1.5 py-0.5 rounded bg-slate-900 text-slate-400 border border-slate-800">
            北京时间 UTC+8
          </span>
        </div>

        <div className="inline-flex items-center rounded-lg bg-[#090d14] border border-slate-800 p-0.5 text-[11px] font-medium">
          {([14, 30] as const).map((d) => {
            const selected = rangeDays === d;
            return (
              <button
                key={d}
                type="button"
                onClick={() => {
                  setRangeDays(d);
                  setActiveKey(null);
                }}
                className={`px-2.5 py-1 rounded-md transition-colors cursor-pointer ${
                  selected
                    ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40'
                    : 'text-slate-400 hover:text-slate-200 border border-transparent'
                }`}
              >
                近 {d} 天
              </button>
            );
          })}
        </div>
      </div>

      {/* Top Strip: Today Realized Net PnL + Current Unrealized PnL */}
      <div className="grid grid-cols-2 gap-2.5 sm:gap-3">
        <div className="bg-[#090d14] border border-slate-800/90 rounded-lg p-3">
          <div className="flex items-center justify-between gap-1 text-[11px] text-slate-400">
            <span>今日已实现净盈亏</span>
            <span className="font-mono-num text-[10px] text-slate-500 hidden sm:inline">
              {summary.todayKey}
            </span>
          </div>
          <div
            className={`text-base sm:text-xl font-bold font-mono-num mt-1 ${pnlTextClass(
              summary.today.netPnl
            )}`}
          >
            {fmtSignedUsd(summary.today.netPnl)}{' '}
            <span className="text-[11px] font-normal text-slate-500">USDT</span>
          </div>
          <div className="text-[11px] font-mono-num text-slate-400 mt-1 truncate">
            {summary.today.tradeCount} 笔 · 胜率{' '}
            {summary.today.tradeCount > 0
              ? `${summary.today.winRatePct.toFixed(0)}%`
              : '--'}{' '}
            · 费 -${summary.today.totalFees.toFixed(2)}
          </div>
        </div>

        <div className="bg-[#090d14] border border-slate-800/90 rounded-lg p-3">
          <div className="flex items-center justify-between gap-1 text-[11px] text-slate-400">
            <span>当前未实现浮盈</span>
            <span className="font-mono-num text-[10px] text-slate-500 hidden sm:inline">
              实时持仓
            </span>
          </div>
          <div
            className={`text-base sm:text-xl font-bold font-mono-num mt-1 ${pnlTextClass(
              unrealizedPnl
            )}`}
          >
            {fmtSignedUsd(unrealizedPnl)}{' '}
            <span className="text-[11px] font-normal text-slate-500">USDT</span>
          </div>
          <div className="text-[11px] font-mono-num text-slate-400 mt-1 truncate">
            持仓 {openPositionsCount} 笔 · 今日含浮盈{' '}
            <span className={pnlTextClass(todayCombined)}>
              {fmtSignedUsd(todayCombined)}
            </span>
          </div>
        </div>
      </div>

      {/* Daily PnL Bar Chart (Green = Profit, Red = Loss) */}
      <div className="bg-[#090d14] border border-slate-800/80 rounded-lg p-2.5 sm:p-3 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono-num">
          {activeDay ? (
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-slate-300">
              <span className="text-cyan-300 font-semibold">
                {activeDay.dateKey}
                {activeDay.isToday ? ' (今日)' : ''}
              </span>
              <span className={`font-bold ${pnlTextClass(activeDay.netPnl)}`}>
                {fmtSignedUsd(activeDay.netPnl)}
              </span>
              <span className="text-slate-400">{activeDay.tradeCount} 笔</span>
              <span className="text-slate-400">
                胜率 {activeDay.tradeCount > 0 ? `${activeDay.winRatePct.toFixed(1)}%` : '--'}
              </span>
              <span className="text-slate-500">费 -${activeDay.totalFees.toFixed(2)}</span>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-slate-400">
              <span className="font-sans text-slate-300">近 {rangeDays} 天合计</span>
              <span className={`font-bold ${pnlTextClass(summary.windowNetPnl)}`}>
                {fmtSignedUsd(summary.windowNetPnl)}
              </span>
              <span>{summary.windowTradeCount} 笔</span>
              <span>
                胜率{' '}
                {summary.windowTradeCount > 0
                  ? `${summary.windowWinRatePct.toFixed(1)}%`
                  : '--'}
              </span>
              <span className="text-slate-500">费 -${summary.windowTotalFees.toFixed(2)}</span>
            </div>
          )}
          <div className="flex items-center gap-2 text-[10px] font-sans text-slate-500">
            <span className="inline-flex items-center gap-1">
              <span className="w-2 h-2 rounded-sm bg-emerald-500" />盈
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="w-2 h-2 rounded-sm bg-rose-500" />亏
            </span>
          </div>
        </div>

        <svg
          viewBox={`0 0 ${svgW} ${svgH}`}
          className="w-full h-[160px] sm:h-[184px] select-none"
          onMouseLeave={() => setActiveKey(null)}
        >
          {/* Y-Axis Gridlines (+max, 0, -max) */}
          {[
            { y: padT, val: scaleMax },
            { y: zeroY, val: 0 },
            { y: padT + plotH, val: -scaleMax },
          ].map((g, i) => (
            <g key={`dp-grid-${i}`}>
              <line
                x1={padL}
                x2={svgW - padR}
                y1={g.y}
                y2={g.y}
                stroke={g.val === 0 ? 'rgba(148,163,184,0.35)' : 'rgba(148,163,184,0.1)'}
                strokeDasharray={g.val === 0 ? undefined : '3 3'}
              />
              <text
                x={padL - 6}
                y={g.y + 3}
                textAnchor="end"
                fill={g.val === 0 ? '#cbd5e1' : '#64748b'}
                fontSize="10"
                fontFamily="JetBrains Mono, monospace"
              >
                {fmtAxisVal(g.val)}
              </text>
            </g>
          ))}

          {/* Daily Bars */}
          {summary.series.map((bucket, idx) => {
            const cx = padL + (idx + 0.5) * slotW;
            const x = cx - barW / 2;
            const isSelected = activeKey === bucket.dateKey;
            const hasTrades = bucket.tradeCount > 0;
            const rawBarH = (Math.abs(bucket.netPnl) / scaleMax) * (halfH - 4);
            const h = hasTrades ? Math.max(3, rawBarH) : 2;
            const isPos = bucket.netPnl >= 0;
            const y = hasTrades ? (isPos ? zeroY - h : zeroY) : zeroY - 1;
            const fill = !hasTrades
              ? 'rgba(100,116,139,0.35)'
              : isPos
                ? isSelected
                  ? '#34d399'
                  : '#10b981'
                : isSelected
                  ? '#fb7185'
                  : '#f43f5e';

            const showTick =
              idx === 0 ||
              idx === summary.series.length - 1 ||
              (idx % labelStep === 0 && summary.series.length - 1 - idx >= Math.ceil(labelStep / 2));

            return (
              <g
                key={bucket.dateKey}
                className="cursor-pointer"
                onMouseEnter={() => setActiveKey(bucket.dateKey)}
                onClick={() =>
                  setActiveKey((prev) => (prev === bucket.dateKey ? null : bucket.dateKey))
                }
              >
                {isSelected && (
                  <rect
                    x={padL + idx * slotW}
                    y={padT}
                    width={slotW}
                    height={plotH}
                    fill="rgba(34,211,238,0.08)"
                    rx={2}
                  />
                )}
                <rect x={x} y={y} width={barW} height={h} fill={fill} rx={2} />
                {/* Full-column hit zone for smooth mobile tap & desktop hover */}
                <rect
                  x={padL + idx * slotW}
                  y={padT}
                  width={slotW}
                  height={plotH + padB}
                  fill="transparent"
                />
                {showTick && (
                  <text
                    x={cx}
                    y={svgH - 6}
                    textAnchor="middle"
                    fill={bucket.isToday ? '#22d3ee' : '#64748b'}
                    fontSize="10"
                    fontFamily="JetBrains Mono, monospace"
                  >
                    {bucket.shortLabel}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>

      {/* Compact Daily PnL Detail Table */}
      <div className="border border-slate-800/80 rounded-lg overflow-hidden">
        <div className="overflow-x-auto max-h-[260px]">
          <table className="w-full text-left border-collapse text-xs">
            <thead className="sticky top-0 bg-[#0b1019] z-10">
              <tr className="border-b border-slate-800 text-[11px] font-semibold text-slate-400 whitespace-nowrap">
                <th className="py-2 px-3 sm:px-4">日期 (UTC+8)</th>
                <th className="py-2 px-2.5 sm:px-3 text-right">已实现净盈亏</th>
                <th className="py-2 px-2.5 sm:px-3 text-right">成交笔数</th>
                <th className="py-2 px-2.5 sm:px-3 text-right">当日胜率</th>
                <th className="py-2 px-3 sm:px-4 text-right">累计手续费</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/50 font-mono-num">
              {summary.tableRows.map((row) => {
                const isSelected = activeKey === row.dateKey;
                return (
                  <tr
                    key={row.dateKey}
                    onClick={() =>
                      setActiveKey((prev) => (prev === row.dateKey ? null : row.dateKey))
                    }
                    className={`cursor-pointer transition-colors ${
                      isSelected ? 'bg-cyan-500/10' : 'hover:bg-slate-800/30'
                    }`}
                  >
                    <td className="py-2 px-3 sm:px-4 whitespace-nowrap text-slate-200">
                      <span className="hidden sm:inline">{row.dateKey}</span>
                      <span className="sm:hidden">{row.shortLabel}</span>
                      {row.isToday && (
                        <span className="ml-1.5 font-sans text-[10px] px-1.5 py-0.5 rounded bg-cyan-500/15 text-cyan-300 border border-cyan-500/30">
                          今日
                        </span>
                      )}
                    </td>
                    <td
                      className={`py-2 px-2.5 sm:px-3 text-right font-bold whitespace-nowrap ${pnlTextClass(
                        row.netPnl
                      )}`}
                    >
                      {fmtSignedUsd(row.netPnl)}
                    </td>
                    <td className="py-2 px-2.5 sm:px-3 text-right text-slate-200 whitespace-nowrap">
                      {row.tradeCount}
                      {row.tradeCount > 0 && (
                        <span className="hidden sm:inline text-[10px] text-slate-500 ml-1">
                          ({row.winCount}胜/{row.lossCount}负)
                        </span>
                      )}
                    </td>
                    <td className="py-2 px-2.5 sm:px-3 text-right text-slate-300 whitespace-nowrap">
                      {row.tradeCount > 0 ? `${row.winRatePct.toFixed(1)}%` : '--'}
                    </td>
                    <td className="py-2 px-3 sm:px-4 text-right text-slate-400 whitespace-nowrap">
                      -${row.totalFees.toFixed(2)}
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
