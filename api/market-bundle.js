/**
 * AlphaRegime Vercel Serverless Market Data Proxy (pinned to `hkg1` in vercel.json).
 * Pure zero-dependency ESM (Node.js 20+ native fetch) for instant cold starts and zero bundler friction.
 *
 * Strategy:
 * 1. Primary: Binance USDT-M Perpetual Futures (`fapi.binance.com`) — fetches 15m, 5m, and direct closed
 *    1H & 4H klines (>= 300 closed bars each after dropping unclosed tail & leading boundary bar),
 *    plus real funding rate history & open interest.
 * 2. Automatic Failover: If Binance blocks the datacenter/region IP (e.g. HTTP 451) or times out,
 *    automatically fails over server-side to OKX USDT-SWAP (`www.okx.com`) with paginated direct 1H/4H klines.
 */

const BINANCE_FAPI_BASE = 'https://fapi.binance.com';
const OKX_API_BASE = 'https://www.okx.com';

const DEFAULT_BARS_15M = 400;
const DEFAULT_MACRO_CLOSED_BARS = 320;
const ONE_HOUR_MS = 60 * 60 * 1000;
const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;

const SYMBOL_DEFAULTS = [
  { symbol: 'BTCUSDT', basePrice: 46084, baseOiUsd: 3_200_000_000 },
  { symbol: 'ETHUSDT', basePrice: 1419, baseOiUsd: 1_850_000_000 },
  { symbol: 'SOLUSDT', basePrice: 60.75, baseOiUsd: 780_000_000 },
  { symbol: 'SUIUSDT', basePrice: 0.5942, baseOiUsd: 240_000_000 },
  { symbol: 'DOGEUSDT', basePrice: 0.0479, baseOiUsd: 420_000_000 },
  { symbol: 'XRPUSDT', basePrice: 0.7706, baseOiUsd: 510_000_000 },
  { symbol: 'BNBUSDT', basePrice: 450.96, baseOiUsd: 590_000_000 },
  { symbol: 'AVAXUSDT', basePrice: 5.615, baseOiUsd: 195_000_000 },
  { symbol: 'LINKUSDT', basePrice: 7.479, baseOiUsd: 215_000_000 },
  { symbol: 'ARBUSDT', basePrice: 0.1161, baseOiUsd: 165_000_000 },
];

function isValidOhlc(o, h, l, c) {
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

function trimClosedExchangeCandles(candles, intervalMs, nowMs, dropLeadingBar = true) {
  if (!Array.isArray(candles) || candles.length === 0) return [];
  let start = 0;
  let end = candles.length;
  while (end > start && candles[end - 1].timestamp + intervalMs > nowMs) {
    end--;
  }
  if (end - start > 1) {
    const first = candles[start];
    if (dropLeadingBar || first.timestamp % intervalMs !== 0) {
      start++;
    }
  }
  return candles.slice(start, end);
}

async function fetchJsonWithTimeout(url, timeoutMs = 9000) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: { 'User-Agent': 'AlphaRegime-MarketProxy/1.0' },
      });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        // Don't waste latency retrying HTTP 451 / 403 geo-blocks
        if (res.status === 451 || res.status === 403) {
          throw err;
        }
        lastErr = err;
        if (attempt === 0) await new Promise((r) => setTimeout(r, 150));
        continue;
      }
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (err && typeof err.message === 'string' && (err.message.includes('451') || err.message.includes('403'))) {
        throw err;
      }
      if (attempt === 0) await new Promise((r) => setTimeout(r, 150));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Upstream request timeout');
}

async function fetchBinancePaginated15m(symbol, totalBars) {
  const maxPerReq = 1500;
  if (totalBars <= maxPerReq) {
    return fetchJsonWithTimeout(
      `${BINANCE_FAPI_BASE}/fapi/v1/klines?symbol=${symbol}&interval=15m&limit=${totalBars}`
    );
  }
  const collected = [];
  let endTime;
  let remaining = totalBars;
  while (remaining > 0) {
    const reqLimit = Math.min(maxPerReq, remaining);
    const qs = endTime
      ? `symbol=${symbol}&interval=15m&limit=${reqLimit}&endTime=${endTime}`
      : `symbol=${symbol}&interval=15m&limit=${reqLimit}`;
    const page = await fetchJsonWithTimeout(`${BINANCE_FAPI_BASE}/fapi/v1/klines?${qs}`);
    if (!Array.isArray(page) || page.length === 0) break;
    collected.unshift(...page);
    remaining -= page.length;
    if (page.length < reqLimit) break;
    endTime = Number(page[0][0]) - 1;
  }
  const seen = new Set();
  const deduped = [];
  for (const row of collected) {
    const ts = Number(row[0]);
    if (!seen.has(ts)) {
      seen.add(ts);
      deduped.push(row);
    }
  }
  return deduped.sort((a, b) => Number(a[0]) - Number(b[0]));
}

function attachFundingAndOi(klines, fundingHist, liveFunding, oiHist, latestOiUsd) {
  const sortedFunding = (Array.isArray(fundingHist) ? fundingHist : [])
    .map((f) => ({ ts: Number(f.fundingTime), rate: parseFloat(f.fundingRate) || 0 }))
    .sort((a, b) => a.ts - b.ts);

  const sortedOi = (Array.isArray(oiHist) ? oiHist : [])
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

    while (fPtr + 1 < sortedFunding.length && sortedFunding[fPtr + 1].ts <= ts) fPtr++;
    const isLastFew = idx >= klines.length - 4;
    const fundingRate = isLastFew
      ? liveFunding
      : sortedFunding.length > 0
        ? sortedFunding[fPtr].rate
        : liveFunding;

    while (oPtr + 1 < sortedOi.length && sortedOi[oPtr + 1].ts <= ts) oPtr++;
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

function parseSimpleBinanceKlines(klines, liveFunding, latestOiUsd) {
  if (!Array.isArray(klines) || klines.length === 0) return [];
  const byTs = new Map();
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

async function fetchBinanceBundle(profiles, bars15m, includeMacro, macroBars) {
  const macroFetchLimit = Math.min(1000, Math.max(300, macroBars) + 2);
  const [premiumList, tickerList] = await Promise.all([
    fetchJsonWithTimeout(`${BINANCE_FAPI_BASE}/fapi/v1/premiumIndex`, 7000),
    fetchJsonWithTimeout(`${BINANCE_FAPI_BASE}/fapi/v1/ticker/24hr`, 7000),
  ]);

  const premiumMap = new Map();
  for (const item of premiumList) premiumMap.set(item.symbol, item);
  const tickerMap = new Map();
  for (const item of tickerList) tickerMap.set(item.symbol, item);

  const candlesBySymbol = {};
  const candles5mBySymbol = {};
  const candles1hBySymbol = {};
  const candles4hBySymbol = {};
  const change24hBySymbol = {};
  const liveFundingBySymbol = {};
  const failedSymbols = [];

  const fundingLimit = Math.min(200, Math.max(includeMacro ? 170 : 35, Math.ceil(bars15m / 32) + 8));
  const oiHistLimit = Math.min(500, Math.max(includeMacro ? 360 : 120, Math.ceil(bars15m / 4)));

  const batchSize = 5;
  for (let b = 0; b < profiles.length; b += batchSize) {
    const batch = profiles.slice(b, b + batchSize);
    await Promise.all(
      batch.map(async (profile) => {
        const sym = profile.symbol;
        try {
          const [klines, klines5m, klines1h, klines4h, fundingHist, oiNow, oiHist] = await Promise.all([
            fetchBinancePaginated15m(sym, bars15m),
            fetchJsonWithTimeout(`${BINANCE_FAPI_BASE}/fapi/v1/klines?symbol=${sym}&interval=5m&limit=6`).catch(
              () => []
            ),
            includeMacro
              ? fetchJsonWithTimeout(
                  `${BINANCE_FAPI_BASE}/fapi/v1/klines?symbol=${sym}&interval=1h&limit=${macroFetchLimit}`
                ).catch(() => [])
              : Promise.resolve([]),
            includeMacro
              ? fetchJsonWithTimeout(
                  `${BINANCE_FAPI_BASE}/fapi/v1/klines?symbol=${sym}&interval=4h&limit=${macroFetchLimit}`
                ).catch(() => [])
              : Promise.resolve([]),
            fetchJsonWithTimeout(
              `${BINANCE_FAPI_BASE}/fapi/v1/fundingRate?symbol=${sym}&limit=${fundingLimit}`
            ).catch(() => []),
            fetchJsonWithTimeout(`${BINANCE_FAPI_BASE}/fapi/v1/openInterest?symbol=${sym}`).catch(() => null),
            fetchJsonWithTimeout(
              `${BINANCE_FAPI_BASE}/futures/data/openInterestHist?symbol=${sym}&period=1h&limit=${oiHistLimit}`
            ).catch(() => []),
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

          candlesBySymbol[sym] = attachFundingAndOi(klines, fundingHist, liveFunding, oiHist, latestOiUsd);
          const parsed5m = parseSimpleBinanceKlines(klines5m, liveFunding, latestOiUsd);
          if (parsed5m.length > 0) candles5mBySymbol[sym] = parsed5m;

          if (includeMacro && Array.isArray(klines1h) && klines1h.length > 2) {
            const raw1h = attachFundingAndOi(klines1h, fundingHist, liveFunding, oiHist, latestOiUsd);
            candles1hBySymbol[sym] = trimClosedExchangeCandles(raw1h, ONE_HOUR_MS, nowMs, true);
          }
          if (includeMacro && Array.isArray(klines4h) && klines4h.length > 2) {
            const raw4h = attachFundingAndOi(klines4h, fundingHist, liveFunding, oiHist, latestOiUsd);
            candles4hBySymbol[sym] = trimClosedExchangeCandles(raw4h, FOUR_HOURS_MS, nowMs, true);
          }
          change24hBySymbol[sym] = chg24h;
          liveFundingBySymbol[sym] = liveFunding;
        } catch {
          failedSymbols.push(sym);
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
    transport: 'SERVER_PROXY',
  };
}

async function fetchOkxPaginatedCandles(instId, bar, targetBars, liveFunding, oiUsd, closedOnlyIntervalMs) {
  const pagesNeeded = Math.max(1, Math.min(30, Math.ceil(targetBars / 100)));
  const rawRows = [];
  let afterTs;
  let useHistory = false;

  for (let p = 0; p < pagesNeeded; p++) {
    const endpoint = useHistory ? 'history-candles' : 'candles';
    const url = afterTs
      ? `${OKX_API_BASE}/api/v5/market/${endpoint}?instId=${instId}&bar=${bar}&limit=100&after=${afterTs}`
      : `${OKX_API_BASE}/api/v5/market/${endpoint}?instId=${instId}&bar=${bar}&limit=100`;
    const res = await fetchJsonWithTimeout(url, 8000);
    let page = Array.isArray(res?.data) ? res.data : [];
    if (page.length === 0 && !useHistory && afterTs) {
      useHistory = true;
      const histRes = await fetchJsonWithTimeout(
        `${OKX_API_BASE}/api/v5/market/history-candles?instId=${instId}&bar=${bar}&limit=100&after=${afterTs}`,
        8000
      );
      page = Array.isArray(histRes?.data) ? histRes.data : [];
    }
    if (page.length === 0) break;
    rawRows.push(...page);
    afterTs = page[page.length - 1][0];
    if (page.length < 100) break;
  }

  const nowMs = Date.now();
  const byTs = new Map();
  for (const row of rawRows) {
    const ts = Number(row[0]);
    const open = parseFloat(row[1]);
    const high = parseFloat(row[2]);
    const low = parseFloat(row[3]);
    const close = parseFloat(row[4]);
    const volume = parseFloat(row[5]);
    const confirm = row[8];
    if (!Number.isFinite(ts) || !isValidOhlc(open, high, low, close)) continue;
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

async function fetchOkxBundle(profiles, bars15m, includeMacro, macroBars) {
  const macroTarget = Math.max(300, macroBars) + 2;
  const candlesBySymbol = {};
  const candles5mBySymbol = {};
  const candles1hBySymbol = {};
  const candles4hBySymbol = {};
  const change24hBySymbol = {};
  const liveFundingBySymbol = {};
  const failedSymbols = [];

  const batchSize = 5;
  for (let b = 0; b < profiles.length; b += batchSize) {
    const batch = profiles.slice(b, b + batchSize);
    await Promise.all(
      batch.map(async (profile) => {
        const sym = profile.symbol;
        const instId = `${sym.replace(/USDT$/i, '')}-USDT-SWAP`;
        try {
          const [frRes, oiRes, tickRes, klines5mRes] = await Promise.all([
            fetchJsonWithTimeout(`${OKX_API_BASE}/api/v5/public/funding-rate?instId=${instId}`).catch(() => null),
            fetchJsonWithTimeout(
              `${OKX_API_BASE}/api/v5/public/open-interest?instType=SWAP&instId=${instId}`
            ).catch(() => null),
            fetchJsonWithTimeout(`${OKX_API_BASE}/api/v5/market/ticker?instId=${instId}`).catch(() => null),
            fetchJsonWithTimeout(`${OKX_API_BASE}/api/v5/market/candles?instId=${instId}&bar=5m&limit=6`).catch(
              () => null
            ),
          ]);

          const liveFunding = parseFloat(frRes?.data?.[0]?.fundingRate ?? '0') || 0;
          const lastPx = parseFloat(tickRes?.data?.[0]?.last ?? String(profile.basePrice)) || profile.basePrice;
          const open24h = parseFloat(tickRes?.data?.[0]?.open24h ?? String(lastPx)) || lastPx;
          const chg24h = open24h > 0 ? ((lastPx - open24h) / open24h) * 100 : 0;
          const oiUsd =
            parseFloat(oiRes?.data?.[0]?.oiUsd ?? '0') ||
            parseFloat(oiRes?.data?.[0]?.oiCcy ?? '0') * lastPx ||
            profile.baseOiUsd;

          const [sorted15m, sorted1h, sorted4h] = await Promise.all([
            fetchOkxPaginatedCandles(instId, '15m', bars15m, liveFunding, oiUsd),
            includeMacro
              ? fetchOkxPaginatedCandles(instId, '1H', macroTarget, liveFunding, oiUsd, ONE_HOUR_MS).catch(() => [])
              : Promise.resolve([]),
            includeMacro
              ? fetchOkxPaginatedCandles(instId, '4H', macroTarget, liveFunding, oiUsd, FOUR_HOURS_MS).catch(() => [])
              : Promise.resolve([]),
          ]);

          if (sorted15m.length < 100) {
            failedSymbols.push(sym);
            return;
          }

          candlesBySymbol[sym] = sorted15m;
          if (includeMacro && sorted1h.length > 0) candles1hBySymbol[sym] = sorted1h;
          if (includeMacro && sorted4h.length > 0) candles4hBySymbol[sym] = sorted4h;

          if (Array.isArray(klines5mRes?.data) && klines5mRes.data.length > 0) {
            const byTs5m = new Map();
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
            if (sorted5m.length > 0) candles5mBySymbol[sym] = sorted5m;
          }

          change24hBySymbol[sym] = chg24h;
          liveFundingBySymbol[sym] = liveFunding;
        } catch {
          failedSymbols.push(sym);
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
    transport: 'SERVER_PROXY',
  };
}

function getQueryString(query, key) {
  const raw = query?.[key];
  if (Array.isArray(raw)) return raw[0];
  return typeof raw === 'string' ? raw : undefined;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  if (req.method && req.method !== 'GET') {
    res.status(405).json({ error: 'Method Not Allowed' });
    return;
  }

  const symbolsParam = getQueryString(req.query, 'symbols');
  const requestedSet = symbolsParam
    ? new Set(
        symbolsParam
          .split(',')
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean)
      )
    : null;

  const targetProfiles = requestedSet
    ? SYMBOL_DEFAULTS.filter((p) => requestedSet.has(p.symbol))
    : SYMBOL_DEFAULTS;

  if (targetProfiles.length === 0) {
    res.status(400).json({ error: 'No valid symbols requested' });
    return;
  }

  const bars15mRaw = Number(getQueryString(req.query, 'bars15m'));
  const bars15m = Number.isFinite(bars15mRaw)
    ? Math.max(120, Math.min(2880, Math.round(bars15mRaw)))
    : DEFAULT_BARS_15M;

  const includeMacroParam = getQueryString(req.query, 'includeMacro');
  const includeMacro = includeMacroParam !== '0' && includeMacroParam !== 'false';

  const macroBarsRaw = Number(getQueryString(req.query, 'macroBars'));
  const macroBars = Number.isFinite(macroBarsRaw)
    ? Math.max(300, Math.min(500, Math.round(macroBarsRaw)))
    : DEFAULT_MACRO_CLOSED_BARS;

  try {
    let bundle = null;
    try {
      const binance = await fetchBinanceBundle(targetProfiles, bars15m, includeMacro, macroBars);
      if (binance.syncedCount > 0) bundle = binance;
    } catch {
      // Automatically fail over to OKX server-side
    }

    if (!bundle) {
      bundle = await fetchOkxBundle(targetProfiles, bars15m, includeMacro, macroBars);
    }

    if (!bundle || bundle.syncedCount === 0) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(502).json({
        error: 'Binance 与 OKX 永续行情接口均不可达，请稍后重试',
        failedSymbols: bundle?.failedSymbols ?? targetProfiles.map((p) => p.symbol),
      });
      return;
    }

    res.setHeader('Cache-Control', 'public, s-maxage=12, stale-while-revalidate=25');
    res.status(200).json(bundle);
  } catch (err) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(502).json({
      error: err instanceof Error ? err.message : '行情代理拉取失败',
    });
  }
}
