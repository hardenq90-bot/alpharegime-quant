import { trimClosedExchangeCandles } from './indicators.ts';
import type { Candle, SymbolProfile } from './types.ts';

export type DataSourceMode = 'BINANCE_LIVE' | 'SIMULATED';

export interface LiveFeedStatus {
  mode: DataSourceMode;
  loading: boolean;
  lastSyncedAt: number | null;
  error: string | null;
  syncedSymbols: number;
  exchangeSource?: 'BINANCE' | 'OKX_FALLBACK';
  transport?: 'SERVER_PROXY' | 'DIRECT';
}

export const DEFAULT_LIVE_BARS_15M = 400;
export const DEFAULT_MACRO_CLOSED_BARS = 320; // >= 300 closed bars after dropping unclosed tail & first bar
const ONE_HOUR_MS = 60 * 60 * 1000;
const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;

export interface FetchBundleOptions {
  /** Also fetch direct 1H & 4H klines (>= 300 closed bars each) for macro regime detection. Default true. */
  includeMacro?: boolean;
  /** Target minimum closed bars for 1H and 4H macro klines (default 320, guaranteed >= 300). */
  macroBars?: number;
}

const BINANCE_FAPI_BASE = 'https://fapi.binance.com';

interface BinancePremiumIndex {
  symbol: string;
  markPrice: string;
  lastFundingRate: string;
  nextFundingTime: number;
}

interface BinanceTicker24h {
  symbol: string;
  lastPrice: string;
  priceChangePercent: string;
}

interface BinanceFundingHistItem {
  symbol: string;
  fundingTime: number;
  fundingRate: string;
}

interface BinanceOpenInterest {
  symbol: string;
  openInterest: string;
  time: number;
}

interface BinanceOiHistItem {
  symbol: string;
  sumOpenInterest: string;
  sumOpenInterestValue: string;
  timestamp: number;
}

type BinanceKlineTuple = [
  number, // openTime
  string, // open
  string, // high
  string, // low
  string, // close
  string, // volume
  number, // closeTime
  string, // quoteAssetVolume
  number, // trades
  string, // takerBuyBase
  string, // takerBuyQuote
  string, // ignore
];

const INFLIGHT_CACHE = new Map<string, Promise<unknown>>();

async function fetchJsonWithTimeout<T>(url: string, timeoutMs = 12000): Promise<T> {
  const existing = INFLIGHT_CACHE.get(url);
  if (existing) return existing as Promise<T>;

  const run = (async (): Promise<T> => {
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(url, { signal: controller.signal });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        return (await res.json()) as T;
      } catch (err) {
        lastErr = err;
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 250));
        }
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('请求超时');
  })();

  INFLIGHT_CACHE.set(url, run);
  try {
    return await run;
  } finally {
    INFLIGHT_CACHE.delete(url);
  }
}

/**
 * Fetches paginated 15m klines from Binance USDT-M Futures (up to 1500 per request).
 * Supports multi-page fetching (e.g. 2880 bars = 30 days) for real historical backtesting.
 */
async function fetchPaginated15mKlines(
  symbol: string,
  totalBars: number
): Promise<BinanceKlineTuple[]> {
  const maxPerReq = 1500;
  if (totalBars <= maxPerReq) {
    return fetchJsonWithTimeout<BinanceKlineTuple[]>(
      `${BINANCE_FAPI_BASE}/fapi/v1/klines?symbol=${symbol}&interval=15m&limit=${totalBars}`
    );
  }

  const collected: BinanceKlineTuple[] = [];
  let endTime: number | undefined = undefined;
  let remaining = totalBars;

  while (remaining > 0) {
    const reqLimit = Math.min(maxPerReq, remaining);
    const qs: string = endTime
      ? `symbol=${symbol}&interval=15m&limit=${reqLimit}&endTime=${endTime}`
      : `symbol=${symbol}&interval=15m&limit=${reqLimit}`;
    const page: BinanceKlineTuple[] = await fetchJsonWithTimeout<BinanceKlineTuple[]>(
      `${BINANCE_FAPI_BASE}/fapi/v1/klines?${qs}`
    );
    if (!Array.isArray(page) || page.length === 0) break;
    collected.unshift(...page);
    remaining -= page.length;
    if (page.length < reqLimit) break;
    endTime = Number(page[0][0]) - 1;
  }

  // Deduplicate by timestamp ascending
  const seen = new Set<number>();
  const deduped: BinanceKlineTuple[] = [];
  for (const row of collected) {
    const ts = Number(row[0]);
    if (!seen.has(ts)) {
      seen.add(ts);
      deduped.push(row);
    }
  }
  return deduped.sort((a, b) => Number(a[0]) - Number(b[0]));
}

function attachFundingAndOi(
  klines: BinanceKlineTuple[],
  fundingHist: BinanceFundingHistItem[],
  liveFunding: number,
  oiHist: BinanceOiHistItem[],
  latestOiUsd: number
): Candle[] {
  const sortedFunding = fundingHist
    .map((f) => ({ ts: Number(f.fundingTime), rate: parseFloat(f.fundingRate) || 0 }))
    .sort((a, b) => a.ts - b.ts);

  const sortedOi = oiHist
    .map((o) => ({ ts: Number(o.timestamp), val: parseFloat(o.sumOpenInterestValue) || latestOiUsd }))
    .sort((a, b) => a.ts - b.ts);

  let fPtr = 0;
  let oPtr = 0;

  return klines.map((k, idx) => {
    const ts = Number(k[0]);
    const open = parseFloat(k[1]);
    const high = parseFloat(k[2]);
    const low = parseFloat(k[3]);
    const close = parseFloat(k[4]);
    const volume = parseFloat(k[5]);

    while (fPtr + 1 < sortedFunding.length && sortedFunding[fPtr + 1].ts <= ts) {
      fPtr++;
    }
    const isLastFew = idx >= klines.length - 4;
    const fundingRate = isLastFew
      ? liveFunding
      : sortedFunding.length > 0
        ? sortedFunding[fPtr].rate
        : liveFunding;

    while (oPtr + 1 < sortedOi.length && sortedOi[oPtr + 1].ts <= ts) {
      oPtr++;
    }
    const openInterest =
      idx === klines.length - 1
        ? latestOiUsd
        : sortedOi.length > 0
          ? sortedOi[oPtr].val
          : latestOiUsd;

    return {
      timestamp: ts,
      open,
      high,
      low,
      close,
      volume,
      fundingRate,
      openInterest,
    };
  });
}

function parseSimpleBinanceKlines(
  klines: BinanceKlineTuple[],
  liveFunding: number,
  latestOiUsd: number
): Candle[] {
  if (!Array.isArray(klines) || klines.length === 0) return [];
  const byTs = new Map<number, Candle>();
  for (const k of klines) {
    const ts = Number(k[0]);
    const open = parseFloat(k[1]);
    const high = parseFloat(k[2]);
    const low = parseFloat(k[3]);
    const close = parseFloat(k[4]);
    const volume = parseFloat(k[5]);
    if (!Number.isFinite(ts) || !isValidOhlc(open, high, low, close)) continue;
    byTs.set(ts, {
      timestamp: ts,
      open,
      high,
      low,
      close,
      volume: Number.isFinite(volume) ? volume : 0,
      fundingRate: liveFunding,
      openInterest: latestOiUsd,
    });
  }
  return [...byTs.values()].sort((a, b) => a.timestamp - b.timestamp);
}

export interface BinanceLiveBundle {
  candlesBySymbol: Record<string, Candle[]>;
  candles5mBySymbol?: Record<string, Candle[]>;
  candles1hBySymbol?: Record<string, Candle[]>;
  candles4hBySymbol?: Record<string, Candle[]>;
  change24hBySymbol: Record<string, number>;
  liveFundingBySymbol: Record<string, number>;
  syncedCount: number;
  failedSymbols: string[];
  syncedAt: number;
  exchangeSource?: 'BINANCE' | 'OKX_FALLBACK';
  transport?: 'SERVER_PROXY' | 'DIRECT';
}

/**
 * Fetches real-time 15m + 5m + direct closed 1H/4H (>= 300 bars each) OHLCV + real historical & live
 * Funding Rates + Open Interest + 24h change from Binance USDT-M Perpetual Futures public REST API.
 */
export async function fetchBinancePerpBundle(
  profiles: SymbolProfile[],
  bars15m = DEFAULT_LIVE_BARS_15M,
  options: FetchBundleOptions = {}
): Promise<BinanceLiveBundle> {
  const includeMacro = options.includeMacro !== false;
  const targetMacroBars = Math.max(300, options.macroBars ?? DEFAULT_MACRO_CLOSED_BARS);
  // Request +2 extra bars so after dropping the unclosed last bar and leading boundary bar we still have >= targetMacroBars closed bars
  const macroFetchLimit = Math.min(1000, targetMacroBars + 2);

  const [premiumList, tickerList] = await Promise.all([
    fetchJsonWithTimeout<BinancePremiumIndex[]>(`${BINANCE_FAPI_BASE}/fapi/v1/premiumIndex`),
    fetchJsonWithTimeout<BinanceTicker24h[]>(`${BINANCE_FAPI_BASE}/fapi/v1/ticker/24hr`),
  ]);

  const premiumMap = new Map<string, BinancePremiumIndex>();
  for (const item of premiumList) premiumMap.set(item.symbol, item);

  const tickerMap = new Map<string, BinanceTicker24h>();
  for (const item of tickerList) tickerMap.set(item.symbol, item);

  const candlesBySymbol: Record<string, Candle[]> = {};
  const candles5mBySymbol: Record<string, Candle[]> = {};
  const candles1hBySymbol: Record<string, Candle[]> = {};
  const candles4hBySymbol: Record<string, Candle[]> = {};
  const change24hBySymbol: Record<string, number> = {};
  const liveFundingBySymbol: Record<string, number> = {};
  const failedSymbols: string[] = [];

  const fundingLimit = Math.min(
    200,
    Math.max(includeMacro ? 170 : 35, Math.ceil(bars15m / 32) + 8)
  );
  const oiHistLimit = Math.min(500, Math.max(includeMacro ? 360 : 120, Math.ceil(bars15m / 4)));

  // Process in small batches of 3 symbols to stay well under exchange burst limits
  const batchSize = 3;
  for (let b = 0; b < profiles.length; b += batchSize) {
    const batch = profiles.slice(b, b + batchSize);
    await Promise.all(
      batch.map(async (profile) => {
        try {
          const sym = profile.symbol;
          const [klines, klines5m, klines1h, klines4h, fundingHist, oiNow, oiHist] = await Promise.all([
            fetchPaginated15mKlines(sym, bars15m),
            fetchJsonWithTimeout<BinanceKlineTuple[]>(
              `${BINANCE_FAPI_BASE}/fapi/v1/klines?symbol=${sym}&interval=5m&limit=6`
            ).catch(() => [] as BinanceKlineTuple[]),
            includeMacro
              ? fetchJsonWithTimeout<BinanceKlineTuple[]>(
                  `${BINANCE_FAPI_BASE}/fapi/v1/klines?symbol=${sym}&interval=1h&limit=${macroFetchLimit}`
                ).catch(() => [] as BinanceKlineTuple[])
              : Promise.resolve([] as BinanceKlineTuple[]),
            includeMacro
              ? fetchJsonWithTimeout<BinanceKlineTuple[]>(
                  `${BINANCE_FAPI_BASE}/fapi/v1/klines?symbol=${sym}&interval=4h&limit=${macroFetchLimit}`
                ).catch(() => [] as BinanceKlineTuple[])
              : Promise.resolve([] as BinanceKlineTuple[]),
            fetchJsonWithTimeout<BinanceFundingHistItem[]>(
              `${BINANCE_FAPI_BASE}/fapi/v1/fundingRate?symbol=${sym}&limit=${fundingLimit}`
            ).catch(() => [] as BinanceFundingHistItem[]),
            fetchJsonWithTimeout<BinanceOpenInterest>(
              `${BINANCE_FAPI_BASE}/fapi/v1/openInterest?symbol=${sym}`
            ).catch(() => null),
            fetchJsonWithTimeout<BinanceOiHistItem[]>(
              `${BINANCE_FAPI_BASE}/futures/data/openInterestHist?symbol=${sym}&period=1h&limit=${oiHistLimit}`
            ).catch(() => [] as BinanceOiHistItem[]),
          ]);

          if (!Array.isArray(klines) || klines.length < 100) {
            failedSymbols.push(sym);
            return;
          }

          const nowMs = Date.now();
          const prem = premiumMap.get(sym);
          const tick = tickerMap.get(sym);
          const liveFunding = prem ? parseFloat(prem.lastFundingRate) || 0 : 0;
          const chg24h = tick ? parseFloat(tick.priceChangePercent) || 0 : 0;
          const lastClose = parseFloat(klines[klines.length - 1][4]) || profile.basePrice;
          const latestOiUsd = oiNow
            ? (parseFloat(oiNow.openInterest) || 0) * lastClose
            : profile.baseOiUsd;

          candlesBySymbol[sym] = attachFundingAndOi(
            klines,
            fundingHist,
            liveFunding,
            oiHist,
            latestOiUsd
          );
          const parsed5m = parseSimpleBinanceKlines(klines5m, liveFunding, latestOiUsd);
          if (parsed5m.length > 0) {
            candles5mBySymbol[sym] = parsed5m;
          }
          if (includeMacro && Array.isArray(klines1h) && klines1h.length > 2) {
            const raw1h = attachFundingAndOi(klines1h, fundingHist, liveFunding, oiHist, latestOiUsd);
            // Drop unclosed trailing bar AND leading boundary bar before indicator computation
            candles1hBySymbol[sym] = trimClosedExchangeCandles(raw1h, ONE_HOUR_MS, nowMs, true);
          }
          if (includeMacro && Array.isArray(klines4h) && klines4h.length > 2) {
            const raw4h = attachFundingAndOi(klines4h, fundingHist, liveFunding, oiHist, latestOiUsd);
            // Drop unclosed trailing bar AND leading boundary bar before indicator computation
            candles4hBySymbol[sym] = trimClosedExchangeCandles(raw4h, FOUR_HOURS_MS, nowMs, true);
          }
          change24hBySymbol[sym] = chg24h;
          liveFundingBySymbol[sym] = liveFunding;
        } catch {
          failedSymbols.push(profile.symbol);
        }
      })
    );
  }

  return {
    candlesBySymbol,
    candles5mBySymbol,
    candles1hBySymbol: includeMacro ? candles1hBySymbol : undefined,
    candles4hBySymbol: includeMacro ? candles4hBySymbol : undefined,
    change24hBySymbol,
    liveFundingBySymbol,
    syncedCount: Object.keys(candlesBySymbol).length,
    failedSymbols,
    syncedAt: Date.now(),
    exchangeSource: 'BINANCE',
    transport: 'DIRECT',
  };
}

const OKX_API_BASE = 'https://www.okx.com';

function toOkxSwapInstId(symbol: string): string {
  const base = symbol.replace(/USDT$/i, '');
  return `${base}-USDT-SWAP`;
}

async function fetchOkxPaginatedCandles(
  instId: string,
  bar: '15m' | '1H' | '4H',
  targetBars: number,
  liveFunding: number,
  oiUsd: number,
  closedOnlyIntervalMs?: number
): Promise<Candle[]> {
  const pagesNeeded = Math.max(1, Math.min(30, Math.ceil(targetBars / 100)));
  const rawRows: string[][] = [];
  let afterTs: string | undefined = undefined;
  let useHistoryEndpoint = false;

  for (let p = 0; p < pagesNeeded; p++) {
    const endpoint = useHistoryEndpoint ? 'history-candles' : 'candles';
    const url: string = afterTs
      ? `${OKX_API_BASE}/api/v5/market/${endpoint}?instId=${instId}&bar=${bar}&limit=100&after=${afterTs}`
      : `${OKX_API_BASE}/api/v5/market/${endpoint}?instId=${instId}&bar=${bar}&limit=100`;
    const res = await fetchJsonWithTimeout<{ code: string; data: string[][] }>(url);
    let page = Array.isArray(res?.data) ? res.data : [];
    if (page.length === 0 && !useHistoryEndpoint && afterTs) {
      useHistoryEndpoint = true;
      const histUrl = `${OKX_API_BASE}/api/v5/market/history-candles?instId=${instId}&bar=${bar}&limit=100&after=${afterTs}`;
      const histRes = await fetchJsonWithTimeout<{ code: string; data: string[][] }>(histUrl);
      page = Array.isArray(histRes?.data) ? histRes.data : [];
    }
    if (page.length === 0) break;
    rawRows.push(...page);
    afterTs = page[page.length - 1][0];
    if (page.length < 100) break;
  }

  const nowMs = Date.now();
  const byTs = new Map<number, Candle>();
  for (const row of rawRows) {
    const ts = Number(row[0]);
    const open = parseFloat(row[1]);
    const high = parseFloat(row[2]);
    const low = parseFloat(row[3]);
    const close = parseFloat(row[4]);
    const volume = parseFloat(row[5]);
    const confirm = row[8];
    if (!Number.isFinite(ts) || !isValidOhlc(open, high, low, close)) continue;
    // Skip explicitly unclosed OKX macro candles when closedOnlyIntervalMs is set
    if (closedOnlyIntervalMs !== undefined && confirm === '0') continue;
    byTs.set(ts, {
      timestamp: ts,
      open,
      high,
      low,
      close,
      volume: Number.isFinite(volume) ? volume : 0,
      fundingRate: liveFunding,
      openInterest: oiUsd,
    });
  }

  const sorted = [...byTs.values()].sort((a, b) => a.timestamp - b.timestamp);
  if (closedOnlyIntervalMs !== undefined) {
    return trimClosedExchangeCandles(sorted, closedOnlyIntervalMs, nowMs, true);
  }
  return sorted;
}

/**
 * Fetches USDT-M perpetual swap candles (15m + 5m + optional direct closed 1H/4H >= 300 bars) + live funding rate + OI
 * from OKX public REST API. Used as automatic failover when Binance returns HTTP 451 / network errors.
 */
export async function fetchOkxPerpBundle(
  profiles: SymbolProfile[],
  bars15m = DEFAULT_LIVE_BARS_15M,
  options: FetchBundleOptions = {}
): Promise<BinanceLiveBundle> {
  const includeMacro = options.includeMacro !== false;
  const targetMacroBars = Math.max(300, options.macroBars ?? DEFAULT_MACRO_CLOSED_BARS);
  const macroFetchTarget = targetMacroBars + 2;

  const candlesBySymbol: Record<string, Candle[]> = {};
  const candles5mBySymbol: Record<string, Candle[]> = {};
  const candles1hBySymbol: Record<string, Candle[]> = {};
  const candles4hBySymbol: Record<string, Candle[]> = {};
  const change24hBySymbol: Record<string, number> = {};
  const liveFundingBySymbol: Record<string, number> = {};
  const failedSymbols: string[] = [];

  const batchSize = 3;
  for (let b = 0; b < profiles.length; b += batchSize) {
    const batch = profiles.slice(b, b + batchSize);
    await Promise.all(
      batch.map(async (profile) => {
        const instId = toOkxSwapInstId(profile.symbol);
        try {
          const [frRes, oiRes, tickRes, klines5mRes] = await Promise.all([
            fetchJsonWithTimeout<{ code: string; data: Array<{ fundingRate: string }> }>(
              `${OKX_API_BASE}/api/v5/public/funding-rate?instId=${instId}`
            ).catch(() => null),
            fetchJsonWithTimeout<{ code: string; data: Array<{ oiCcy: string; oiUsd?: string }> }>(
              `${OKX_API_BASE}/api/v5/public/open-interest?instType=SWAP&instId=${instId}`
            ).catch(() => null),
            fetchJsonWithTimeout<{ code: string; data: Array<{ last: string; open24h: string }> }>(
              `${OKX_API_BASE}/api/v5/market/ticker?instId=${instId}`
            ).catch(() => null),
            fetchJsonWithTimeout<{ code: string; data: string[][] }>(
              `${OKX_API_BASE}/api/v5/market/candles?instId=${instId}&bar=5m&limit=6`
            ).catch(() => null),
          ]);

          const liveFunding = parseFloat(frRes?.data?.[0]?.fundingRate ?? '0') || 0;
          const lastPx = parseFloat(tickRes?.data?.[0]?.last ?? String(profile.basePrice)) || profile.basePrice;
          const open24h = parseFloat(tickRes?.data?.[0]?.open24h ?? String(lastPx)) || lastPx;
          const chg24h = open24h > 0 ? ((lastPx - open24h) / open24h) * 100 : 0;
          const oiUsd =
            parseFloat(oiRes?.data?.[0]?.oiUsd ?? '0') ||
            (parseFloat(oiRes?.data?.[0]?.oiCcy ?? '0') * lastPx) ||
            profile.baseOiUsd;

          const [sorted15m, sorted1h, sorted4h] = await Promise.all([
            fetchOkxPaginatedCandles(instId, '15m', bars15m, liveFunding, oiUsd),
            includeMacro
              ? fetchOkxPaginatedCandles(instId, '1H', macroFetchTarget, liveFunding, oiUsd, ONE_HOUR_MS).catch(
                  () => [] as Candle[]
                )
              : Promise.resolve([] as Candle[]),
            includeMacro
              ? fetchOkxPaginatedCandles(instId, '4H', macroFetchTarget, liveFunding, oiUsd, FOUR_HOURS_MS).catch(
                  () => [] as Candle[]
                )
              : Promise.resolve([] as Candle[]),
          ]);

          if (sorted15m.length < 100) {
            failedSymbols.push(profile.symbol);
            return;
          }

          candlesBySymbol[profile.symbol] = sorted15m;
          if (includeMacro && sorted1h.length > 0) {
            candles1hBySymbol[profile.symbol] = sorted1h;
          }
          if (includeMacro && sorted4h.length > 0) {
            candles4hBySymbol[profile.symbol] = sorted4h;
          }

          if (Array.isArray(klines5mRes?.data) && klines5mRes.data.length > 0) {
            const byTs5m = new Map<number, Candle>();
            for (const row of klines5mRes.data) {
              const ts = Number(row[0]);
              const open = parseFloat(row[1]);
              const high = parseFloat(row[2]);
              const low = parseFloat(row[3]);
              const close = parseFloat(row[4]);
              const volume = parseFloat(row[5]);
              if (!Number.isFinite(ts) || !isValidOhlc(open, high, low, close)) continue;
              byTs5m.set(ts, {
                timestamp: ts,
                open,
                high,
                low,
                close,
                volume: Number.isFinite(volume) ? volume : 0,
                fundingRate: liveFunding,
                openInterest: oiUsd,
              });
            }
            const sorted5m = [...byTs5m.values()].sort((a, b) => a.timestamp - b.timestamp);
            if (sorted5m.length > 0) {
              candles5mBySymbol[profile.symbol] = sorted5m;
            }
          }

          change24hBySymbol[profile.symbol] = chg24h;
          liveFundingBySymbol[profile.symbol] = liveFunding;
        } catch {
          failedSymbols.push(profile.symbol);
        }
      })
    );
  }

  return {
    candlesBySymbol,
    candles5mBySymbol,
    candles1hBySymbol: includeMacro ? candles1hBySymbol : undefined,
    candles4hBySymbol: includeMacro ? candles4hBySymbol : undefined,
    change24hBySymbol,
    liveFundingBySymbol,
    syncedCount: Object.keys(candlesBySymbol).length,
    failedSymbols,
    syncedAt: Date.now(),
    exchangeSource: 'OKX_FALLBACK',
    transport: 'DIRECT',
  };
}

/**
 * Fetches live perpetual futures bundle from Binance first, automatically failing over to OKX
 * when Binance blocks the runner region (e.g., HTTP 451 on cloud/US IPs).
 */
export async function fetchPerpBundleWithFailover(
  profiles: SymbolProfile[],
  bars15m = DEFAULT_LIVE_BARS_15M,
  options: FetchBundleOptions = {}
): Promise<BinanceLiveBundle> {
  try {
    const binance = await fetchBinancePerpBundle(profiles, bars15m, options);
    if (binance.syncedCount > 0) {
      return binance;
    }
  } catch {
    // Fall through to OKX failover
  }
  return fetchOkxPerpBundle(profiles, bars15m, options);
}

/**
 * Browser-safe live market bundle loader:
 * 1. First calls same-origin Vercel serverless proxy (`/api/market-bundle`, pinned to `hkg1`) so users whose
 *    browser/ISP blocks `fapi.binance.com` still receive live real-time Binance/OKX data without `Failed to fetch`.
 * 2. Transparently falls back to direct `fetchPerpBundleWithFailover` when running locally without `/api/market-bundle`.
 */
export async function fetchBrowserMarketBundle(
  profiles: SymbolProfile[],
  bars15m = DEFAULT_LIVE_BARS_15M,
  options: FetchBundleOptions = {}
): Promise<BinanceLiveBundle> {
  const includeMacro = options.includeMacro !== false;
  const macroBars = Math.max(300, options.macroBars ?? DEFAULT_MACRO_CLOSED_BARS);

  if (typeof window !== 'undefined' && typeof fetch === 'function') {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 18_000);
    try {
      const qs = new URLSearchParams({
        symbols: profiles.map((p) => p.symbol).join(','),
        bars15m: String(bars15m),
        includeMacro: includeMacro ? '1' : '0',
        macroBars: String(macroBars),
      });
      const res = await fetch(`/api/market-bundle?${qs.toString()}`, {
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });
      const ct = res.headers.get('content-type') || '';
      if (res.ok && ct.includes('application/json')) {
        const data = (await res.json()) as BinanceLiveBundle;
        if (data && typeof data.syncedCount === 'number' && data.syncedCount > 0) {
          return {
            ...data,
            transport: 'SERVER_PROXY',
          };
        }
      }
    } catch {
      // Proxy unavailable (e.g., local vite dev server) -> fall back cleanly to direct failover
    } finally {
      clearTimeout(timer);
    }
  }

  return fetchPerpBundleWithFailover(profiles, bars15m, options);
}

export interface ParsedCustomDataset {
  symbol: string;
  candles15m: Candle[];
  warnings: string[];
}

/**
 * Parses user-supplied CSV or JSON 15m perpetual OHLCV data for custom backtesting.
 */
export function parseCustomCandlesData(
  rawText: string,
  fallbackSymbol = 'CUSTOMUSDT'
): ParsedCustomDataset {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error('输入内容为空，请粘贴或上传 CSV / JSON 格式的 15m K 线数据。');
  }

  const warnings: string[] = [];
  const candles: Candle[] = [];

  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed);
    const rows: unknown[] = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed.candles)
        ? parsed.candles
        : Array.isArray(parsed.data)
          ? parsed.data
          : [];

    if (rows.length === 0) {
      throw new Error('JSON 中未找到 K 线数组（需要数组或包含 candles/data 字段的对象）。');
    }

    const baseOi = 500_000_000;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (Array.isArray(r) && r.length >= 6) {
        const ts = normalizeTimestamp(Number(r[0]), i);
        const open = Number(r[1]);
        const high = Number(r[2]);
        const low = Number(r[3]);
        const close = Number(r[4]);
        const volume = Number(r[5]);
        if (isValidOhlc(open, high, low, close)) {
          candles.push({
            timestamp: ts,
            open,
            high,
            low,
            close,
            volume: Number.isFinite(volume) ? volume : 1000,
            fundingRate: Number.isFinite(Number(r[6])) ? Number(r[6]) : 0.0001,
            openInterest: Number.isFinite(Number(r[7])) ? Number(r[7]) : baseOi,
          });
        }
      } else if (r && typeof r === 'object') {
        const obj = r as Record<string, unknown>;
        const rawTs = obj.timestamp ?? obj.time ?? obj.openTime ?? obj.date;
        const ts = parseAnyTimestamp(rawTs, i);
        const open = Number(obj.open ?? obj.o);
        const high = Number(obj.high ?? obj.h);
        const low = Number(obj.low ?? obj.l);
        const close = Number(obj.close ?? obj.c);
        const volume = Number(obj.volume ?? obj.v ?? 1000);
        const fr = Number(obj.fundingRate ?? obj.funding ?? 0.0001);
        const oi = Number(obj.openInterest ?? obj.oi ?? baseOi);
        if (isValidOhlc(open, high, low, close)) {
          candles.push({
            timestamp: ts,
            open,
            high,
            low,
            close,
            volume: Number.isFinite(volume) ? volume : 1000,
            fundingRate: Number.isFinite(fr) ? fr : 0.0001,
            openInterest: Number.isFinite(oi) ? oi : baseOi,
          });
        }
      }
    }
  } else {
    const lines = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (lines.length < 2) {
      throw new Error('CSV 行数不足，至少需要表头与 K 线数据行。');
    }

    const firstCols = lines[0].split(',').map((s) => s.trim().toLowerCase());
    const hasHeader = firstCols.some((c) =>
      ['open', 'close', 'high', 'low', 'timestamp', 'time', 'date'].includes(c)
    );

    const findIdx = (names: string[], fallback: number) => {
      if (!hasHeader) return fallback;
      const idx = firstCols.findIndex((c) => names.includes(c));
      return idx >= 0 ? idx : -1;
    };

    const tsIdx = findIdx(['timestamp', 'time', 'opentime', 'open_time', 'date', 'datetime'], 0);
    const oIdx = findIdx(['open', 'o'], 1);
    const hIdx = findIdx(['high', 'h'], 2);
    const lIdx = findIdx(['low', 'l'], 3);
    const cIdx = findIdx(['close', 'c'], 4);
    const vIdx = findIdx(['volume', 'vol', 'v'], 5);
    const frIdx = findIdx(['fundingrate', 'funding_rate', 'funding', 'fr'], 6);
    const oiIdx = findIdx(['openinterest', 'open_interest', 'oi'], 7);

    if (oIdx < 0 || hIdx < 0 || lIdx < 0 || cIdx < 0) {
      throw new Error('CSV 缺少必需的 open / high / low / close 列。');
    }

    let skipped = 0;
    const startRow = hasHeader ? 1 : 0;
    for (let i = startRow; i < lines.length; i++) {
      const parts = lines[i].split(',').map((s) => s.trim());
      const open = Number(parts[oIdx]);
      const high = Number(parts[hIdx]);
      const low = Number(parts[lIdx]);
      const close = Number(parts[cIdx]);
      if (!isValidOhlc(open, high, low, close)) {
        skipped++;
        continue;
      }
      const ts =
        tsIdx >= 0 && parts[tsIdx] !== undefined
          ? parseAnyTimestamp(parts[tsIdx], i - startRow)
          : Date.UTC(2026, 0, 1) + (i - startRow) * 15 * 60 * 1000;
      const volume = vIdx >= 0 && Number.isFinite(Number(parts[vIdx])) ? Number(parts[vIdx]) : 1000;
      const fr =
        frIdx >= 0 && parts[frIdx] !== undefined && Number.isFinite(Number(parts[frIdx]))
          ? Number(parts[frIdx])
          : 0.0001;
      const oi =
        oiIdx >= 0 && parts[oiIdx] !== undefined && Number.isFinite(Number(parts[oiIdx]))
          ? Number(parts[oiIdx])
          : 500_000_000;

      candles.push({
        timestamp: ts,
        open,
        high,
        low,
        close,
        volume,
        fundingRate: fr,
        openInterest: oi,
      });
    }

    if (skipped > 0) {
      warnings.push(`已自动跳过 ${skipped} 行格式不合法的记录。`);
    }
  }

  candles.sort((a, b) => a.timestamp - b.timestamp);

  if (candles.length < 300) {
    throw new Error(
      `有效 15m K 线仅 ${candles.length} 根，至少需要 300 根（约 75 小时）以完成 ATR(60)/EMA(60) 预热。`
    );
  }

  return {
    symbol: fallbackSymbol.toUpperCase(),
    candles15m: candles,
    warnings,
  };
}

function isValidOhlc(o: number, h: number, l: number, c: number): boolean {
  return (
    Number.isFinite(o) &&
    Number.isFinite(h) &&
    Number.isFinite(l) &&
    Number.isFinite(c) &&
    o > 0 &&
    h > 0 &&
    l > 0 &&
    c > 0 &&
    h >= l
  );
}

function normalizeTimestamp(val: number, index: number): number {
  if (!Number.isFinite(val) || val <= 0) {
    return Date.UTC(2026, 0, 1) + index * 15 * 60 * 1000;
  }
  return val < 1e12 ? val * 1000 : val;
}

function parseAnyTimestamp(raw: unknown, index: number): number {
  if (typeof raw === 'number') return normalizeTimestamp(raw, index);
  if (typeof raw === 'string') {
    const asNum = Number(raw);
    if (Number.isFinite(asNum) && asNum > 0) return normalizeTimestamp(asNum, index);
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.UTC(2026, 0, 1) + index * 15 * 60 * 1000;
}

export function exportTradesToCsv(
  trades: Array<{
    id: string;
    symbol: string;
    side: string;
    originStrategy: string;
    entryRegime: string;
    exitRegime: string;
    entryTime: number;
    exitTime: number;
    entryPrice: number;
    exitPrice: number;
    sizeMultiplier: number;
    partialTpDone: boolean;
    tightenedByHighVol: boolean;
    regimeSwitchProtectedCount: number;
    grossPnl: number;
    fees: number;
    slippageCost: number;
    fundingPnl: number;
    netPnl: number;
    rMultiple: number;
    exitReason: string;
  }>
): string {
  const header = [
    'trade_id',
    'symbol',
    'side',
    'strategy',
    'entry_regime',
    'exit_regime',
    'entry_time_utc',
    'exit_time_utc',
    'entry_price',
    'exit_price',
    'size_ratio',
    'partial_tp_1_5r',
    'high_vol_tightened',
    'old_pos_protected_count',
    'gross_pnl',
    'fees',
    'slippage',
    'funding_pnl',
    'net_pnl',
    'r_multiple',
    'exit_reason',
  ].join(',');

  const rows = trades.map((t) =>
    [
      t.id,
      t.symbol,
      t.side,
      t.originStrategy,
      t.entryRegime,
      t.exitRegime,
      new Date(t.entryTime).toISOString(),
      new Date(t.exitTime).toISOString(),
      t.entryPrice.toFixed(4),
      t.exitPrice.toFixed(4),
      t.sizeMultiplier.toFixed(2),
      t.partialTpDone ? 'YES' : 'NO',
      t.tightenedByHighVol ? 'YES' : 'NO',
      t.regimeSwitchProtectedCount,
      t.grossPnl.toFixed(2),
      t.fees.toFixed(2),
      t.slippageCost.toFixed(2),
      t.fundingPnl.toFixed(2),
      t.netPnl.toFixed(2),
      t.rMultiple.toFixed(2),
      `"${t.exitReason.replace(/"/g, '""')}"`,
    ].join(',')
  );

  return [header, ...rows].join('\n');
}
