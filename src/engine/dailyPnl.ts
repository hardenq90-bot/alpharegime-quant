import type { PaperTrade } from '../services/paperApi.ts';

/** Fixed UTC+8 (Beijing Time / China Standard Time, no DST) offset in ms */
export const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

export interface DailyPnlBucket {
  /** Beijing Time (UTC+8) natural day key, e.g. '2026-12-15' */
  dateKey: string;
  /** Compact 'MM-DD' label for charts & mobile tables */
  shortLabel: string;
  /** Realized net PnL in USDT (already after fees & slippage) */
  netPnl: number;
  /** Number of closed / partial-closed trades settled on this Beijing day */
  tradeCount: number;
  /** Trades with net_pnl > 0 */
  winCount: number;
  /** Trades with net_pnl <= 0 */
  lossCount: number;
  /** Daily win rate percentage (0..100); 0 when tradeCount === 0 */
  winRatePct: number;
  /** Cumulative trading fees paid on this Beijing day (USDT) */
  totalFees: number;
  /** Cumulative slippage cost on this Beijing day (USDT) */
  totalSlippage: number;
  /** Whether this bucket is today in Beijing Time (UTC+8) */
  isToday: boolean;
}

export interface DailyPnlSummary {
  todayKey: string;
  today: DailyPnlBucket;
  /** Chronological (oldest -> newest) calendar days covering exact `rangeDays` ending today (UTC+8) */
  series: DailyPnlBucket[];
  /** Newest -> oldest rows for the detail table (days with trades in window + always includes today) */
  tableRows: DailyPnlBucket[];
  windowNetPnl: number;
  windowTradeCount: number;
  windowWinCount: number;
  windowWinRatePct: number;
  windowTotalFees: number;
  maxAbsNetPnl: number;
}

function formatUtcDateFromShiftedMs(shiftedMs: number): { dateKey: string; shortLabel: string } {
  const d = new Date(shiftedMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return {
    dateKey: `${y}-${m}-${day}`,
    shortLabel: `${m}-${day}`,
  };
}

/**
 * Converts any Unix ms timestamp into its Beijing Time (UTC+8) natural calendar date (`YYYY-MM-DD`).
 * Completely independent of the user's device/browser local timezone so mobile and desktop always match.
 */
export function toBeijingDateKey(tsMs: number): string {
  return formatUtcDateFromShiftedMs(tsMs + BEIJING_OFFSET_MS).dateKey;
}

/**
 * Aggregates Supabase-synced closed trades by Beijing Time (UTC+8) natural days.
 * Uses `trade.net_pnl` (net profit/loss strictly after fees and slippage).
 */
export function buildDailyPnlSummary(
  trades: readonly PaperTrade[],
  rangeDays: 14 | 30 = 14,
  nowMs: number = Date.now()
): DailyPnlSummary {
  const days = rangeDays === 30 ? 30 : 14;
  const shiftedNow = nowMs + BEIJING_OFFSET_MS;
  const todayShiftedMidnight = Math.floor(shiftedNow / ONE_DAY_MS) * ONE_DAY_MS;
  const { dateKey: todayKey, shortLabel: todayShort } =
    formatUtcDateFromShiftedMs(todayShiftedMidnight);

  // Accumulate all trades into UTC+8 calendar day buckets
  const rawMap = new Map<
    string,
    {
      netPnl: number;
      tradeCount: number;
      winCount: number;
      lossCount: number;
      totalFees: number;
      totalSlippage: number;
    }
  >();

  for (const t of trades) {
    if (!Number.isFinite(t.closed_at)) continue;
    const key = toBeijingDateKey(t.closed_at);
    let acc = rawMap.get(key);
    if (!acc) {
      acc = {
        netPnl: 0,
        tradeCount: 0,
        winCount: 0,
        lossCount: 0,
        totalFees: 0,
        totalSlippage: 0,
      };
      rawMap.set(key, acc);
    }
    const net = Number.isFinite(t.net_pnl) ? t.net_pnl : 0;
    const fee = Number.isFinite(t.fee) ? t.fee : 0;
    const slip = Number.isFinite(t.slippage) ? t.slippage : 0;
    acc.netPnl += net;
    acc.tradeCount += 1;
    if (net > 0) acc.winCount += 1;
    else acc.lossCount += 1;
    acc.totalFees += fee;
    acc.totalSlippage += slip;
  }

  const series: DailyPnlBucket[] = [];
  let windowNetPnl = 0;
  let windowTradeCount = 0;
  let windowWinCount = 0;
  let windowTotalFees = 0;
  let maxAbsNetPnl = 0;

  for (let offset = days - 1; offset >= 0; offset--) {
    const dayShifted = todayShiftedMidnight - offset * ONE_DAY_MS;
    const { dateKey, shortLabel } = formatUtcDateFromShiftedMs(dayShifted);
    const agg = rawMap.get(dateKey);
    const tradeCount = agg?.tradeCount ?? 0;
    const winCount = agg?.winCount ?? 0;
    const lossCount = agg?.lossCount ?? 0;
    const netPnl = agg?.netPnl ?? 0;
    const totalFees = agg?.totalFees ?? 0;
    const totalSlippage = agg?.totalSlippage ?? 0;
    const winRatePct = tradeCount > 0 ? (winCount / tradeCount) * 100 : 0;

    const bucket: DailyPnlBucket = {
      dateKey,
      shortLabel,
      netPnl,
      tradeCount,
      winCount,
      lossCount,
      winRatePct,
      totalFees,
      totalSlippage,
      isToday: dateKey === todayKey,
    };
    series.push(bucket);

    windowNetPnl += netPnl;
    windowTradeCount += tradeCount;
    windowWinCount += winCount;
    windowTotalFees += totalFees;
    if (Math.abs(netPnl) > maxAbsNetPnl) {
      maxAbsNetPnl = Math.abs(netPnl);
    }
  }

  const today = series[series.length - 1] ?? {
    dateKey: todayKey,
    shortLabel: todayShort,
    netPnl: 0,
    tradeCount: 0,
    winCount: 0,
    lossCount: 0,
    winRatePct: 0,
    totalFees: 0,
    totalSlippage: 0,
    isToday: true,
  };

  const tableRows = [...series]
    .reverse()
    .filter((b) => b.tradeCount > 0 || b.isToday);

  return {
    todayKey,
    today,
    series,
    tableRows,
    windowNetPnl,
    windowTradeCount,
    windowWinCount,
    windowWinRatePct: windowTradeCount > 0 ? (windowWinCount / windowTradeCount) * 100 : 0,
    windowTotalFees,
    maxAbsNetPnl,
  };
}
