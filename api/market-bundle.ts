import {
  DEFAULT_LIVE_BARS_15M,
  DEFAULT_MACRO_CLOSED_BARS,
  fetchPerpBundleWithFailover,
} from '../src/engine/binanceFeed.ts';
import { SYMBOL_POOL } from '../src/engine/marketSimulator.ts';

interface VercelRequestLike {
  method?: string;
  query?: Record<string, string | string[] | undefined>;
}

interface VercelResponseLike {
  status: (code: number) => VercelResponseLike;
  setHeader: (name: string, value: string) => void;
  json: (body: unknown) => void;
  end: () => void;
}

function getQueryString(
  query: Record<string, string | string[] | undefined> | undefined,
  key: string
): string | undefined {
  const raw = query?.[key];
  if (Array.isArray(raw)) return raw[0];
  return typeof raw === 'string' ? raw : undefined;
}

/**
 * Vercel Serverless Proxy (pinned to `hkg1` via vercel.json) for USDT-M perpetual market data.
 * Fetches Binance Futures primary with automatic server-side OKX Perpetual failover so browsers
 * behind regional blocks / firewalls never hit `Failed to fetch` on direct `fapi.binance.com` calls.
 */
export default async function handler(
  req: VercelRequestLike,
  res: VercelResponseLike
): Promise<void> {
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
    ? SYMBOL_POOL.filter((p) => requestedSet.has(p.symbol))
    : SYMBOL_POOL;

  if (targetProfiles.length === 0) {
    res.status(400).json({ error: 'No valid symbols requested' });
    return;
  }

  const bars15mRaw = Number(getQueryString(req.query, 'bars15m'));
  const bars15m = Number.isFinite(bars15mRaw)
    ? Math.max(120, Math.min(2880, Math.round(bars15mRaw)))
    : DEFAULT_LIVE_BARS_15M;

  const includeMacroParam = getQueryString(req.query, 'includeMacro');
  const includeMacro = includeMacroParam !== '0' && includeMacroParam !== 'false';

  const macroBarsRaw = Number(getQueryString(req.query, 'macroBars'));
  const macroBars = Number.isFinite(macroBarsRaw)
    ? Math.max(300, Math.min(500, Math.round(macroBarsRaw)))
    : DEFAULT_MACRO_CLOSED_BARS;

  try {
    const bundle = await fetchPerpBundleWithFailover(targetProfiles, bars15m, {
      includeMacro,
      macroBars,
    });

    if (bundle.syncedCount === 0) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(502).json({
        error: 'Binance 与 OKX 永续行情接口均不可达，请稍后重试',
        failedSymbols: bundle.failedSymbols,
      });
      return;
    }

    // Short edge cache (12s fresh, 25s stale-while-revalidate) to absorb bursts and avoid exchange rate limits
    res.setHeader('Cache-Control', 'public, s-maxage=12, stale-while-revalidate=25');
    res.status(200).json({
      ...bundle,
      transport: 'SERVER_PROXY',
    });
  } catch (err) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(502).json({
      error: err instanceof Error ? err.message : '行情代理拉取失败',
    });
  }
}
