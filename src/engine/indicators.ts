import type {
  BollingerBands,
  Candle,
  MacroIndicators,
  MicroIndicators,
  RsiDivergence,
  SignalTimeframe,
  TrendDirection,
} from './types.ts';

export function computeSMA(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  if (period <= 0 || values.length < period) return out;
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

export function computeEMA(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  if (period <= 0 || values.length < period) return out;
  let sum = 0;
  for (let i = 0; i < period; i++) sum += values[i];
  const k = 2 / (period + 1);
  out[period - 1] = sum / period;
  for (let i = period; i < values.length; i++) {
    out[i] = values[i] * k + out[i - 1] * (1 - k);
  }
  return out;
}

export function computeTrueRange(candles: Candle[]): number[] {
  const n = candles.length;
  const tr = new Array<number>(n).fill(0);
  if (n === 0) return tr;
  tr[0] = candles[0].high - candles[0].low;
  for (let i = 1; i < n; i++) {
    const h = candles[i].high;
    const l = candles[i].low;
    const prevC = candles[i - 1].close;
    tr[i] = Math.max(h - l, Math.abs(h - prevC), Math.abs(l - prevC));
  }
  return tr;
}

export function computeWilderATR(candles: Candle[], period: number): number[] {
  const n = candles.length;
  const atr = new Array<number>(n).fill(NaN);
  if (n < period || period <= 0) return atr;
  const tr = computeTrueRange(candles);
  let sum = 0;
  for (let i = 0; i < period; i++) sum += tr[i];
  atr[period - 1] = sum / period;
  for (let i = period; i < n; i++) {
    atr[i] = (atr[i - 1] * (period - 1) + tr[i]) / period;
  }
  return atr;
}

export function computeWilderADX(
  candles: Candle[],
  period = 14
): { adx: number[]; plusDI: number[]; minusDI: number[] } {
  const n = candles.length;
  const adx = new Array<number>(n).fill(NaN);
  const plusDI = new Array<number>(n).fill(NaN);
  const minusDI = new Array<number>(n).fill(NaN);
  if (n <= period) return { adx, plusDI, minusDI };

  const tr = computeTrueRange(candles);
  const plusDM = new Array<number>(n).fill(0);
  const minusDM = new Array<number>(n).fill(0);

  for (let i = 1; i < n; i++) {
    const upMove = candles[i].high - candles[i - 1].high;
    const downMove = candles[i - 1].low - candles[i].low;
    plusDM[i] = upMove > downMove && upMove > 0 ? upMove : 0;
    minusDM[i] = downMove > upMove && downMove > 0 ? downMove : 0;
  }

  let smoothTR = 0;
  let smoothPlusDM = 0;
  let smoothMinusDM = 0;
  for (let i = 1; i <= period; i++) {
    smoothTR += tr[i];
    smoothPlusDM += plusDM[i];
    smoothMinusDM += minusDM[i];
  }

  const dx = new Array<number>(n).fill(NaN);

  const calcStep = (idx: number) => {
    const pdi = smoothTR > 0 ? (100 * smoothPlusDM) / smoothTR : 0;
    const mdi = smoothTR > 0 ? (100 * smoothMinusDM) / smoothTR : 0;
    plusDI[idx] = pdi;
    minusDI[idx] = mdi;
    const diSum = pdi + mdi;
    dx[idx] = diSum > 0 ? (100 * Math.abs(pdi - mdi)) / diSum : 0;
  };

  calcStep(period);
  for (let i = period + 1; i < n; i++) {
    smoothTR = smoothTR - smoothTR / period + tr[i];
    smoothPlusDM = smoothPlusDM - smoothPlusDM / period + plusDM[i];
    smoothMinusDM = smoothMinusDM - smoothMinusDM / period + minusDM[i];
    calcStep(i);
  }

  const firstAdxIdx = 2 * period - 1;
  if (n > firstAdxIdx) {
    let dxSum = 0;
    for (let i = period; i <= firstAdxIdx; i++) {
      dxSum += dx[i];
    }
    adx[firstAdxIdx] = dxSum / period;
    for (let i = firstAdxIdx + 1; i < n; i++) {
      adx[i] = (adx[i - 1] * (period - 1) + dx[i]) / period;
    }
  }

  return { adx, plusDI, minusDI };
}

export function computeWilderRSI(closes: number[], period = 14): number[] {
  const n = closes.length;
  const rsi = new Array<number>(n).fill(NaN);
  if (n <= period) return rsi;

  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) avgGain += diff;
    else avgLoss -= diff;
  }
  avgGain /= period;
  avgLoss /= period;

  const toRsi = (g: number, l: number) => {
    if (l === 0) return g === 0 ? 50 : 100;
    const rs = g / l;
    return 100 - 100 / (1 + rs);
  };

  rsi[period] = toRsi(avgGain, avgLoss);

  for (let i = period + 1; i < n; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    rsi[i] = toRsi(avgGain, avgLoss);
  }
  return rsi;
}

export function computeBollingerBands(
  closes: number[],
  period = 20,
  mult = 2
): BollingerBands[] {
  const n = closes.length;
  const out: BollingerBands[] = new Array(n);
  for (let i = 0; i < n; i++) {
    if (i < period - 1) {
      out[i] = {
        upper: NaN,
        middle: NaN,
        lower: NaN,
        stdDev: NaN,
        bandwidth: NaN,
        percentB: NaN,
      };
      continue;
    }
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += closes[j];
    const mean = sum / period;
    let sqSum = 0;
    for (let j = i - period + 1; j <= i; j++) {
      const d = closes[j] - mean;
      sqSum += d * d;
    }
    const stdDev = Math.sqrt(sqSum / period);
    const upper = mean + mult * stdDev;
    const lower = mean - mult * stdDev;
    const width = upper - lower;
    out[i] = {
      upper,
      middle: mean,
      lower,
      stdDev,
      bandwidth: mean > 0 ? width / mean : 0,
      percentB: width > 0 ? (closes[i] - lower) / width : 0.5,
    };
  }
  return out;
}

/**
 * Non-repainting RSI divergence check comparing recent swing window [idx-5..idx]
 * against prior swing window [idx-22..idx-6].
 */
export function detectRsiDivergenceAt(
  candles: Candle[],
  rsiArr: number[],
  idx: number
): RsiDivergence {
  if (idx < 24 || Number.isNaN(rsiArr[idx])) return 'NONE';

  const priorStart = idx - 22;
  const priorEnd = idx - 6;
  const recentStart = idx - 5;

  let priorHigh = -Infinity;
  let priorHighRsi = -Infinity;
  let priorLow = Infinity;
  let priorLowRsi = Infinity;

  for (let j = priorStart; j <= priorEnd; j++) {
    if (Number.isNaN(rsiArr[j])) continue;
    if (candles[j].high > priorHigh) {
      priorHigh = candles[j].high;
      priorHighRsi = rsiArr[j];
    }
    if (candles[j].low < priorLow) {
      priorLow = candles[j].low;
      priorLowRsi = rsiArr[j];
    }
  }

  let recentHigh = -Infinity;
  let recentHighRsi = -Infinity;
  let recentLow = Infinity;
  let recentLowRsi = Infinity;

  for (let j = recentStart; j <= idx; j++) {
    if (Number.isNaN(rsiArr[j])) continue;
    if (candles[j].high > recentHigh) {
      recentHigh = candles[j].high;
      recentHighRsi = rsiArr[j];
    }
    if (candles[j].low < recentLow) {
      recentLow = candles[j].low;
      recentLowRsi = rsiArr[j];
    }
  }

  // Bearish divergence: higher price high, lower RSI peak, still elevated RSI
  if (
    recentHigh > priorHigh * 1.001 &&
    priorHighRsi >= 62 &&
    recentHighRsi <= priorHighRsi - 3.5 &&
    rsiArr[idx] >= 54
  ) {
    return 'BEARISH';
  }

  // Bullish divergence: lower price low, higher RSI trough, still depressed RSI
  if (
    recentLow < priorLow * 0.999 &&
    priorLowRsi <= 38 &&
    recentLowRsi >= priorLowRsi + 3.5 &&
    rsiArr[idx] <= 46
  ) {
    return 'BULLISH';
  }

  return 'NONE';
}

export function computeMacroIndicatorsSeries(
  candles: Candle[],
  minEmaSpreadPct = 0.0015,
  oiLookbackBars = 4
): MacroIndicators[] {
  const closes = candles.map((c) => c.close);
  const ema20Arr = computeEMA(closes, 20);
  const ema50Arr = computeEMA(closes, 50);
  const ema60Arr = computeEMA(closes, 60);
  const atr14Arr = computeWilderATR(candles, 14);
  const atr20Arr = computeWilderATR(candles, 20);
  const atr60Arr = computeWilderATR(candles, 60);
  const { adx, plusDI, minusDI } = computeWilderADX(candles, 14);
  const bbArr = computeBollingerBands(closes, 20, 2);
  const rsiArr = computeWilderRSI(closes, 14);

  return candles.map((c, i) => {
    const ema20 = ema20Arr[i];
    const ema50 = ema50Arr[i];
    const ema60 = ema60Arr[i];
    const hasEma = Number.isFinite(ema20) && Number.isFinite(ema60) && ema60 > 0;
    const emaSpreadPct = hasEma ? (ema20 - ema60) / ema60 : NaN;

    let emaAlignment: TrendDirection = 'NONE';
    if (
      hasEma &&
      ema20 > ema60 &&
      emaSpreadPct >= minEmaSpreadPct &&
      c.close > ema60
    ) {
      emaAlignment = 'BULL';
    } else if (
      hasEma &&
      ema20 < ema60 &&
      Math.abs(emaSpreadPct) >= minEmaSpreadPct &&
      c.close < ema60
    ) {
      emaAlignment = 'BEAR';
    }

    const atr14 = atr14Arr[i];
    const atr20 = atr20Arr[i];
    const atr60 = atr60Arr[i];
    const atrRatio =
      Number.isFinite(atr20) && Number.isFinite(atr60) && atr60 > 0
        ? atr20 / atr60
        : NaN;
    const barRange = c.high - c.low;
    const barRangeAtrMult =
      Number.isFinite(atr14) && atr14 > 0 ? barRange / atr14 : NaN;

    const prevOiIdx = Math.max(0, i - oiLookbackBars);
    const prevOi = candles[prevOiIdx].openInterest;
    const oiChangeRate = prevOi > 0 ? (c.openInterest - prevOi) / prevOi : 0;

    const bb = Number.isFinite(bbArr[i].middle)
      ? bbArr[i]
      : {
          upper: NaN,
          middle: NaN,
          lower: NaN,
          stdDev: NaN,
          bandwidth: NaN,
          percentB: NaN,
        };

    const warmupComplete =
      Number.isFinite(ema20) &&
      Number.isFinite(ema60) &&
      Number.isFinite(atr14) &&
      Number.isFinite(atr20) &&
      Number.isFinite(atr60) &&
      Number.isFinite(adx[i]);

    return {
      timestamp: c.timestamp,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      volume: c.volume,
      adx14: adx[i],
      plusDI14: plusDI[i],
      minusDI14: minusDI[i],
      ema20,
      ema50,
      ema60,
      emaSpreadPct,
      emaAlignment,
      atr14,
      atr20,
      atr60,
      atrRatio,
      barRange,
      barRangeAtrMult,
      bollinger: bb,
      rsi14: Number.isFinite(rsiArr[i]) ? rsiArr[i] : NaN,
      rsiDivergence: detectRsiDivergenceAt(candles, rsiArr, i),
      fundingRate: c.fundingRate,
      openInterest: c.openInterest,
      oiChangeRate,
      warmupComplete,
    };
  });
}

export function computeMicroIndicatorsSeries(
  candles15m: Candle[],
  breakoutLookback = 20
): MicroIndicators[] {
  const closes = candles15m.map((c) => c.close);
  const volumes = candles15m.map((c) => c.volume);
  const ema9Arr = computeEMA(closes, 9);
  const ema20Arr = computeEMA(closes, 20);
  const ema60Arr = computeEMA(closes, 60);
  const atr14Arr = computeWilderATR(candles15m, 14);
  const rsiArr = computeWilderRSI(closes, 14);
  const bbArr = computeBollingerBands(closes, 20, 2);
  const volSma20Arr = computeSMA(volumes, 20);

  return candles15m.map((c, i) => {
    let prevHigh = c.high;
    let prevLow = c.low;
    if (i > 0) {
      prevHigh = -Infinity;
      prevLow = Infinity;
      const start = Math.max(0, i - breakoutLookback);
      for (let j = start; j < i; j++) {
        if (candles15m[j].high > prevHigh) prevHigh = candles15m[j].high;
        if (candles15m[j].low < prevLow) prevLow = candles15m[j].low;
      }
    }

    const volSma = Number.isFinite(volSma20Arr[i]) ? volSma20Arr[i] : c.volume;
    const bb = Number.isFinite(bbArr[i].middle)
      ? bbArr[i]
      : {
          upper: c.close * 1.01,
          middle: c.close,
          lower: c.close * 0.99,
          stdDev: c.close * 0.005,
          bandwidth: 0.02,
          percentB: 0.5,
        };

    return {
      timestamp: c.timestamp,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      volume: c.volume,
      ema9: Number.isFinite(ema9Arr[i]) ? ema9Arr[i] : c.close,
      ema20: Number.isFinite(ema20Arr[i]) ? ema20Arr[i] : c.close,
      ema60: Number.isFinite(ema60Arr[i]) ? ema60Arr[i] : c.close,
      atr14: Number.isFinite(atr14Arr[i])
        ? atr14Arr[i]
        : Math.max(c.high - c.low, c.close * 0.003),
      rsi14: Number.isFinite(rsiArr[i]) ? rsiArr[i] : 50,
      bollinger: bb,
      volSma20: volSma,
      volumeRatio: volSma > 0 ? c.volume / volSma : 1,
      prevHigh20: prevHigh,
      prevLow20: prevLow,
    };
  });
}

export function getSignalGroupSize(tf: SignalTimeframe = '15m'): 1 | 2 | 4 {
  switch (tf) {
    case '30m':
      return 2;
    case '1h':
      return 4;
    default:
      return 1;
  }
}

export function getSignalBarDurationMs(tf: SignalTimeframe = '15m'): number {
  return getSignalGroupSize(tf) * 15 * 60 * 1000;
}

export interface AggregateCandlesOptions {
  /** Drop incomplete leading bucket (< groupSize bars) and unclosed trailing bucket (< groupSize bars or bucketEnd > nowMs) */
  dropIncomplete?: boolean;
  /** Reference wall-clock timestamp (Unix ms) to identify an unclosed forming last candle */
  nowMs?: number;
}

/**
 * Strips unclosed trailing candle(s) (`openTime + intervalMs > nowMs`) and any incomplete/unaligned
 * leading candle from exchange-fetched klines before computing indicators.
 */
export function trimClosedExchangeCandles(
  candles: Candle[],
  intervalMs: number,
  nowMs: number = Date.now(),
  dropLeadingBar = false
): Candle[] {
  if (candles.length === 0) return [];
  let start = 0;
  let end = candles.length;

  // Drop trailing unclosed forming candle(s) whose close boundary is still in the future
  while (end > start && candles[end - 1].timestamp + intervalMs > nowMs) {
    end--;
  }

  // Drop leading candle if misaligned with interval boundary or explicitly requested
  if (end - start > 1) {
    const first = candles[start];
    if (dropLeadingBar || first.timestamp % intervalMs !== 0) {
      start++;
    }
  }

  return candles.slice(start, end);
}

/**
 * Aggregate 15m candles into 15m (1 bar), 30m (2 bars), 1H (4 bars), or 4H (16 bars) aligned buckets.
 * When `options.dropIncomplete` is true, drops an incomplete first bucket (< groupSize constituent bars)
 * and an unclosed last bucket (< groupSize bars or bucketEnd > nowMs) before indicator calculation.
 */
export function aggregateCandles(
  candles15m: Candle[],
  groupSize: 1 | 2 | 4 | 16,
  options?: AggregateCandlesOptions
): Candle[] {
  const bucketMs = groupSize * 15 * 60 * 1000;
  if (groupSize === 1) {
    if (options?.dropIncomplete && options.nowMs !== undefined) {
      return trimClosedExchangeCandles(candles15m, bucketMs, options.nowMs, false);
    }
    return candles15m;
  }

  const result: Candle[] = [];
  const counts: number[] = [];
  let currentBucketKey = -1;

  for (const c of candles15m) {
    const key = Math.floor(c.timestamp / bucketMs) * bucketMs;
    if (key !== currentBucketKey || result.length === 0) {
      currentBucketKey = key;
      result.push({
        timestamp: key,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
        fundingRate: c.fundingRate,
        openInterest: c.openInterest,
      });
      counts.push(1);
    } else {
      const last = result[result.length - 1];
      if (c.high > last.high) last.high = c.high;
      if (c.low < last.low) last.low = c.low;
      last.close = c.close;
      last.volume += c.volume;
      last.fundingRate = c.fundingRate;
      last.openInterest = c.openInterest;
      counts[counts.length - 1] += 1;
    }
  }

  if (options?.dropIncomplete && result.length > 0) {
    let start = 0;
    let end = result.length;
    if (counts[start] < groupSize) {
      start++;
    }
    while (
      end > start &&
      (counts[end - 1] < groupSize ||
        (options.nowMs !== undefined && result[end - 1].timestamp + bucketMs > options.nowMs))
    ) {
      end--;
    }
    return result.slice(start, end);
  }

  return result;
}
