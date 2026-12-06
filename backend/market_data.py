from __future__ import annotations

import asyncio
import time
from typing import Any, Dict, List, Optional, Tuple

import httpx

from indicators_regime import Candle

BINANCE_FAPI = "https://fapi.binance.com"

SYMBOLS: List[str] = [
    "BTCUSDT",
    "ETHUSDT",
    "SOLUSDT",
    "SUIUSDT",
    "DOGEUSDT",
    "XRPUSDT",
    "BNBUSDT",
    "AVAXUSDT",
    "LINKUSDT",
    "ARBUSDT",
]


class BinanceMarketClient:
    """Async Binance USDT-M Perpetual Futures public market data client with lightweight caching."""

    def __init__(self, symbols: Optional[List[str]] = None) -> None:
        self.symbols = symbols or list(SYMBOLS)
        self._kline_cache: Dict[str, Tuple[float, List[Candle]]] = {}
        self._oi_cache: Dict[str, Tuple[float, float]] = {}
        self._client: Optional[httpx.AsyncClient] = None

    async def _get_client(self) -> httpx.AsyncClient:
        if self._client is None or self._client.is_closed:
            self._client = httpx.AsyncClient(timeout=10.0, limits=httpx.Limits(max_connections=12))
        return self._client

    async def close(self) -> None:
        if self._client is not None and not self._client.is_closed:
            await self._client.aclose()

    async def fetch_premium_map(self) -> Dict[str, Dict[str, float]]:
        client = await self._get_client()
        resp = await client.get(f"{BINANCE_FAPI}/fapi/v1/premiumIndex")
        resp.raise_for_status()
        out: Dict[str, Dict[str, float]] = {}
        for item in resp.json():
            sym = item.get("symbol")
            if sym in self.symbols:
                out[sym] = {
                    "mark_price": float(item.get("markPrice", 0) or 0),
                    "funding_rate": float(item.get("lastFundingRate", 0) or 0),
                }
        return out

    async def fetch_symbol_candles_15m(
        self,
        symbol: str,
        mark_price: float,
        funding_rate: float,
        limit: int = 360,
        cache_ttl_sec: float = 45.0,
    ) -> List[Candle]:
        now = time.time()
        cached = self._kline_cache.get(symbol)
        if cached and (now - cached[0]) < cache_ttl_sec and len(cached[1]) >= 100:
            # Update latest candle's live mark/close & high/low smoothly without hammering kline API
            bars = list(cached[1])
            last = bars[-1]
            if mark_price > 0:
                bars[-1] = Candle(
                    timestamp=last.timestamp,
                    open=last.open,
                    high=max(last.high, mark_price),
                    low=min(last.low, mark_price),
                    close=mark_price,
                    volume=last.volume,
                    funding_rate=funding_rate,
                    open_interest=last.open_interest,
                )
            return bars

        client = await self._get_client()
        resp = await client.get(
            f"{BINANCE_FAPI}/fapi/v1/klines",
            params={"symbol": symbol, "interval": "15m", "limit": limit},
        )
        resp.raise_for_status()
        raw = resp.json()

        # Fetch OI lightly (cached 3 minutes)
        oi_usd = await self._fetch_oi_usd(symbol, mark_price)

        candles: List[Candle] = []
        for row in raw:
            candles.append(
                Candle(
                    timestamp=int(row[0]),
                    open=float(row[1]),
                    high=float(row[2]),
                    low=float(row[3]),
                    close=float(row[4]),
                    volume=float(row[5]),
                    funding_rate=funding_rate,
                    open_interest=oi_usd,
                )
            )
        if candles and mark_price > 0:
            last = candles[-1]
            candles[-1] = Candle(
                timestamp=last.timestamp,
                open=last.open,
                high=max(last.high, mark_price),
                low=min(last.low, mark_price),
                close=mark_price,
                volume=last.volume,
                funding_rate=funding_rate,
                open_interest=oi_usd,
            )

        self._kline_cache[symbol] = (now, candles)
        return candles

    async def _fetch_oi_usd(self, symbol: str, mark_price: float) -> float:
        now = time.time()
        cached = self._oi_cache.get(symbol)
        if cached and (now - cached[0]) < 180.0:
            return cached[1]
        try:
            client = await self._get_client()
            r = await client.get(f"{BINANCE_FAPI}/fapi/v1/openInterest", params={"symbol": symbol})
            r.raise_for_status()
            oi_contracts = float(r.json().get("openInterest", 0) or 0)
            oi_usd = oi_contracts * mark_price if mark_price > 0 else 500_000_000.0
            self._oi_cache[symbol] = (now, oi_usd)
            return oi_usd
        except Exception:
            return cached[1] if cached else 500_000_000.0

    async def fetch_market_snapshot(
        self, force_refresh_klines: bool = False
    ) -> Dict[str, Dict[str, Any]]:
        """Fetches live mark price, funding rate, and 15m candles for all symbols in batches."""
        premium = await self.fetch_premium_map()
        ttl = 0.0 if force_refresh_klines else 45.0
        result: Dict[str, Dict[str, Any]] = {}

        batch_size = 4
        for i in range(0, len(self.symbols), batch_size):
            batch = self.symbols[i : i + batch_size]

            async def load_one(sym: str) -> None:
                p = premium.get(sym, {"mark_price": 0.0, "funding_rate": 0.0})
                try:
                    candles = await self.fetch_symbol_candles_15m(
                        sym,
                        mark_price=p["mark_price"],
                        funding_rate=p["funding_rate"],
                        limit=360,
                        cache_ttl_sec=ttl,
                    )
                    if candles:
                        mp = p["mark_price"] if p["mark_price"] > 0 else candles[-1].close
                        result[sym] = {
                            "symbol": sym,
                            "mark_price": mp,
                            "funding_rate": p["funding_rate"],
                            "candles_15m": candles,
                        }
                except Exception:
                    return

            await asyncio.gather(*(load_one(s) for s in batch))

        return result
