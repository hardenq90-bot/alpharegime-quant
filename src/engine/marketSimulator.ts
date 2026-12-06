import type { Candle, MarketRegime, SymbolProfile } from './types.ts';

export const SYMBOL_POOL: SymbolProfile[] = [
  {
    symbol: 'BTCUSDT',
    name: 'Bitcoin Perp',
    basePrice: 46084,
    baseVolatility: 0.0042,
    baseOiUsd: 3_200_000_000,
    seed: 101,
    initialScenario: 'BULL_TREND',
  },
  {
    symbol: 'ETHUSDT',
    name: 'Ethereum Perp',
    basePrice: 1419,
    baseVolatility: 0.0052,
    baseOiUsd: 1_850_000_000,
    seed: 202,
    initialScenario: 'RANGING',
  },
  {
    symbol: 'SOLUSDT',
    name: 'Solana Perp',
    basePrice: 60.75,
    baseVolatility: 0.0072,
    baseOiUsd: 780_000_000,
    seed: 303,
    initialScenario: 'BEAR_TREND',
  },
  {
    symbol: 'SUIUSDT',
    name: 'Sui Perp',
    basePrice: 0.5942,
    baseVolatility: 0.0085,
    baseOiUsd: 240_000_000,
    seed: 404,
    initialScenario: 'HIGH_VOL',
  },
  {
    symbol: 'DOGEUSDT',
    name: 'Dogecoin Perp',
    basePrice: 0.0479,
    baseVolatility: 0.0082,
    baseOiUsd: 420_000_000,
    seed: 505,
    initialScenario: 'EXTREME_LONG',
  },
  {
    symbol: 'XRPUSDT',
    name: 'XRP Perp',
    basePrice: 0.7706,
    baseVolatility: 0.0068,
    baseOiUsd: 510_000_000,
    seed: 606,
    initialScenario: 'EXTREME_SHORT',
  },
  {
    symbol: 'BNBUSDT',
    name: 'BNB Perp',
    basePrice: 450.96,
    baseVolatility: 0.0045,
    baseOiUsd: 590_000_000,
    seed: 707,
    initialScenario: 'RANGING',
  },
  {
    symbol: 'AVAXUSDT',
    name: 'Avalanche Perp',
    basePrice: 5.615,
    baseVolatility: 0.0075,
    baseOiUsd: 195_000_000,
    seed: 808,
    initialScenario: 'BULL_TREND',
  },
  {
    symbol: 'LINKUSDT',
    name: 'Chainlink Perp',
    basePrice: 7.479,
    baseVolatility: 0.0066,
    baseOiUsd: 215_000_000,
    seed: 909,
    initialScenario: 'RANGING',
  },
  {
    symbol: 'ARBUSDT',
    name: 'Arbitrum Perp',
    basePrice: 0.1161,
    baseVolatility: 0.0078,
    baseOiUsd: 165_000_000,
    seed: 1010,
    initialScenario: 'BEAR_TREND',
  },
];

// Deterministic Mulberry32 PRNG
export function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rng: () => number): number {
  const u1 = Math.max(1e-7, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

type SimPhaseKind =
  | 'RANGE'
  | 'BULL_TREND'
  | 'EXTREME_TOP'
  | 'HIGH_VOL_CRASH'
  | 'BEAR_TREND'
  | 'EXTREME_BOTTOM'
  | 'RECOVERY_RANGE';

interface SimPhase {
  kind: SimPhaseKind;
  bars15m: number;
}

const FIFTEEN_MIN_MS = 15 * 60 * 1000;

/**
 * Generates realistic multi-regime 15m USDT perpetual futures OHLCV + Funding + OI series.
 * Covers all 4 market regimes thoroughly so both live scanner & historical backtest exercise
 * every branch of the Regime Detector and Strategy Router.
 */
export function generateMultiRegimeSeries(
  profile: SymbolProfile,
  totalBars15m = 3840, // 40 days of 15m candles (960 1H bars, 240 4H bars)
  endTimestamp?: number
): Candle[] {
  const rng = createRng(profile.seed * 7919 + totalBars15m);
  const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;
  // End on XX:45 of a 4H-aligned window so both the latest 1H (4 bars) and 4H (16 bars) candles are complete
  const alignedEnd =
    Math.floor((endTimestamp ?? Date.UTC(2026, 11, 6, 12, 0, 0)) / FOUR_HOURS_MS) *
      FOUR_HOURS_MS -
    FIFTEEN_MIN_MS;
  const startTs = alignedEnd - (totalBars15m - 1) * FIFTEEN_MIN_MS;

  // Build repeating realistic regime cycles so every symbol hits all 4 regimes after warmup
  const cycleTemplate: SimPhase[] = [
    { kind: 'RANGE', bars15m: 360 },
    { kind: 'BULL_TREND', bars15m: 420 },
    { kind: 'EXTREME_TOP', bars15m: 150 },
    { kind: 'HIGH_VOL_CRASH', bars15m: 84 },
    { kind: 'RECOVERY_RANGE', bars15m: 340 },
    { kind: 'BEAR_TREND', bars15m: 420 },
    { kind: 'EXTREME_BOTTOM', bars15m: 150 },
    { kind: 'HIGH_VOL_CRASH', bars15m: 76 },
    { kind: 'RANGE', bars15m: 320 },
  ];

  // Tail phase matches the symbol's initial live scenario
  const tailKindMap: Record<SymbolProfile['initialScenario'], SimPhaseKind> = {
    BULL_TREND: 'BULL_TREND',
    BEAR_TREND: 'BEAR_TREND',
    RANGING: 'RANGE',
    HIGH_VOL: 'HIGH_VOL_CRASH',
    EXTREME_LONG: 'EXTREME_TOP',
    EXTREME_SHORT: 'EXTREME_BOTTOM',
  };

  const tailBarsMap: Record<SymbolProfile['initialScenario'], number> = {
    BULL_TREND: 240,
    BEAR_TREND: 240,
    RANGING: 220,
    HIGH_VOL: 16, // Fresh 4-hour macro liquidation shock -> ATR20/ATR60 > 1.55 & spike bar > 3.5x ATR14 right now
    EXTREME_LONG: 80, // Overheated blow-off top -> Funding > +0.07% & RSI > 76 right now
    EXTREME_SHORT: 80, // Capitulation bottom -> Funding < -0.07% & RSI < 24 right now
  };

  const tailLen = tailBarsMap[profile.initialScenario];
  const phases: SimPhase[] = [];
  let remaining = totalBars15m - tailLen;
  // Start with a calm RANGE warmup block so ATR(60)/EMA(60) baseline is clean for every symbol
  const warmupLen = Math.min(remaining, 280);
  phases.push({ kind: 'RANGE', bars15m: warmupLen });
  remaining -= warmupLen;

  let idx = profile.seed % cycleTemplate.length;
  while (remaining > 0) {
    const base = cycleTemplate[idx % cycleTemplate.length];
    const len = Math.min(remaining, base.bars15m);
    phases.push({ kind: base.kind, bars15m: len });
    remaining -= len;
    idx++;
  }
  if (
    profile.initialScenario === 'HIGH_VOL' &&
    phases.length > 0 &&
    phases[phases.length - 1].kind === 'HIGH_VOL_CRASH'
  ) {
    phases[phases.length - 1].kind = 'RANGE';
  }
  phases.push({ kind: tailKindMap[profile.initialScenario], bars15m: tailLen });

  const candles: Candle[] = [];
  let price = profile.basePrice;
  let oi = profile.baseOiUsd;
  let funding = 0.0001;
  const baseVol = profile.baseVolatility;
  const baseBarVolume = (profile.baseOiUsd * 0.0025) / profile.basePrice;

  let barIdx = 0;

  for (let pIdx = 0; pIdx < phases.length; pIdx++) {
    const phase = phases[pIdx];
    const isFinalPhase = pIdx === phases.length - 1;
    const phaseAnchor = price;
    const rangeAmp = phaseAnchor * (baseVol * 5.0);

    for (let k = 0; k < phase.bars15m; k++) {
      const ts = startTs + barIdx * FIFTEEN_MIN_MS;
      const z = gaussian(rng);
      const z2 = gaussian(rng);
      const open = price;

      let drift = 0;
      let volScale = 1.0;
      let volumeMult = 0.78 + rng() * 0.55;
      let targetFunding = 0.0001;
      let oiDrift = 0;

      if (phase.kind === 'RANGE' || phase.kind === 'RECOVERY_RANGE') {
        // Realistic noisy Ornstein-Uhlenbeck oscillation with occasional fakeout breakouts
        const slowWave = Math.sin((k / 22) * Math.PI) * rangeAmp * 0.65;
        const target = phaseAnchor + slowWave;
        const isFakeout = k % 47 === 19 || k % 47 === 20;
        const meanRevertPull = ((target - open) / open) * 0.085;
        drift = meanRevertPull + z * baseVol * 1.12;
        if (isFakeout) {
          // Volume spike fakeout near range boundary that traps pure breakout strategies
          drift += (rng() > 0.5 ? 1 : -1) * baseVol * 1.4;
          volumeMult = 2.05 + rng() * 0.65;
        }
        volScale = 0.92;
        targetFunding = 0.00007 + Math.sin(k / 28) * 0.00009;
        oiDrift = (rng() - 0.5) * 0.0025;
      } else if (phase.kind === 'BULL_TREND') {
        // Realistic uptrend with noise, deep pullbacks, and volume breakout impulses
        const cyclePos = k % 38;
        const isBreakoutBurst = cyclePos === 16 || cyclePos === 17;
        const isFollowThrough = cyclePos >= 18 && cyclePos <= 25;
        const isPullback = cyclePos >= 5 && cyclePos <= 13;
        if (isBreakoutBurst) {
          drift = baseVol * 1.65 + z * baseVol * 0.75;
          volumeMult = 2.15 + rng() * 0.9; // >= 1.8x volume breakout
        } else if (isFollowThrough) {
          drift = baseVol * 0.48 + z * baseVol * 0.95;
          volumeMult = 1.05 + rng() * 0.5;
        } else if (isPullback) {
          drift = -baseVol * 0.42 + z * baseVol * 0.92;
          volumeMult = 0.75 + rng() * 0.35;
        } else {
          drift = baseVol * 0.24 + z * baseVol * 0.95;
          volumeMult = 0.85 + rng() * 0.45;
        }
        volScale = 1.02;
        targetFunding = 0.00024 + rng() * 0.00014; // Positive funding (< 0.05%)
        oiDrift = 0.0016 + (rng() - 0.4) * 0.0028;
      } else if (phase.kind === 'BEAR_TREND') {
        const cyclePos = k % 38;
        const isBreakdownBurst = cyclePos === 16 || cyclePos === 17;
        const isFollowThrough = cyclePos >= 18 && cyclePos <= 25;
        const isDeadCatBounce = cyclePos >= 5 && cyclePos <= 13;
        if (isBreakdownBurst) {
          drift = -(baseVol * 1.65) + z * baseVol * 0.75;
          volumeMult = 2.15 + rng() * 0.9;
        } else if (isFollowThrough) {
          drift = -baseVol * 0.48 + z * baseVol * 0.95;
          volumeMult = 1.05 + rng() * 0.5;
        } else if (isDeadCatBounce) {
          drift = baseVol * 0.42 + z * baseVol * 0.92;
          volumeMult = 0.75 + rng() * 0.35;
        } else {
          drift = -baseVol * 0.24 + z * baseVol * 0.95;
          volumeMult = 0.85 + rng() * 0.45;
        }
        volScale = 1.04;
        targetFunding = -0.00023 - rng() * 0.00012;
        oiDrift = 0.0013 + (rng() - 0.42) * 0.0028;
      } else if (phase.kind === 'EXTREME_TOP') {
        // Blow-off rally pushing 1H RSI > 76 + extreme positive funding (> 0.06%), then mean-reversion flush
        const progress = k / phase.bars15m;
        const rallyEnd = isFinalPhase ? 0.9 : 0.46;
        if (progress < rallyEnd) {
          drift = baseVol * 0.88 + z * baseVol * 0.65;
          targetFunding = 0.00072 + progress * 0.00052;
          oiDrift = 0.0042;
          volumeMult = 1.2 + rng() * 0.55;
        } else if (progress < rallyEnd + 0.1) {
          // Choppy exhaustion top (can stop out overly eager entries)
          drift = z * baseVol * 1.15 - baseVol * 0.18;
          targetFunding = 0.00096;
          oiDrift = 0.001;
          volumeMult = 1.55 + rng() * 0.5;
        } else {
          drift = -baseVol * 0.68 + z * baseVol * 0.95;
          targetFunding = 0.00078 - (progress - rallyEnd) * 0.00048;
          oiDrift = -0.0038;
          volumeMult = 1.4 + rng() * 0.55;
        }
        volScale = 0.92;
      } else if (phase.kind === 'EXTREME_BOTTOM') {
        const progress = k / phase.bars15m;
        const dumpEnd = isFinalPhase ? 0.9 : 0.46;
        if (progress < dumpEnd) {
          drift = -(baseVol * 0.88) + z * baseVol * 0.65;
          targetFunding = -(0.00072 + progress * 0.00052);
          oiDrift = 0.0038;
          volumeMult = 1.2 + rng() * 0.55;
        } else if (progress < dumpEnd + 0.1) {
          drift = z * baseVol * 1.15 + baseVol * 0.18;
          targetFunding = -0.00095;
          oiDrift = -0.0012;
          volumeMult = 1.55 + rng() * 0.5;
        } else {
          drift = baseVol * 0.68 + z * baseVol * 0.95;
          targetFunding = -(0.00076 - (progress - dumpEnd) * 0.00048);
          oiDrift = -0.0032;
          volumeMult = 1.4 + rng() * 0.55;
        }
        volScale = 0.92;
      } else if (phase.kind === 'HIGH_VOL_CRASH') {
        // Sudden macro shock & two-way liquidation cascade:
        // triggers both single-bar > 3*ATR(14) and ATR(20)/ATR(60) > 1.5
        const isShockHour = k < 4 || (isFinalPhase && k >= phase.bars15m - 4);
        const shockDir = k % 4 < 2 ? -1 : 1; // Directional 30m flush then violent 30m snapback
        if (isShockHour) {
          drift = shockDir * baseVol * (6.2 + Math.abs(z) * 1.8);
          volScale = 11.5;
          volumeMult = 4.6 + rng() * 2.4;
        } else {
          drift = (z > 0 ? 1 : -1) * baseVol * (2.8 + Math.abs(z2) * 1.5);
          volScale = 4.6;
          volumeMult = 2.6 + rng() * 1.8;
        }
        targetFunding = -0.00028 + (rng() - 0.5) * 0.00028;
        oiDrift = -0.011 + (rng() - 0.5) * 0.006;
      }

      // Clamp single-bar move reasonably to avoid negative prices
      const pctMove = Math.max(-0.14, Math.min(0.14, drift));
      const close = Math.max(profile.basePrice * 0.15, open * (1 + pctMove));

      const wickSpread = baseVol * volScale * (0.45 + Math.abs(z2) * 0.72);
      const high = Math.max(open, close) * (1 + wickSpread);
      const low = Math.max(profile.basePrice * 0.1, Math.min(open, close) * (1 - wickSpread));

      // Smooth funding rate evolution
      funding = funding * 0.72 + targetFunding * 0.28;
      oi = Math.max(profile.baseOiUsd * 0.35, oi * (1 + oiDrift));

      candles.push({
        timestamp: ts,
        open,
        high,
        low,
        close,
        volume: baseBarVolume * volumeMult,
        fundingRate: funding,
        openInterest: oi,
      });

      price = close;
      barIdx++;
    }
  }

  // Re-scale final price close to profile.basePrice so scanner prices match realistic BTC/ETH/SOL levels
  const finalClose = candles[candles.length - 1]?.close ?? profile.basePrice;
  const priceScale = profile.basePrice / finalClose;
  if (Number.isFinite(priceScale) && priceScale > 0) {
    for (const c of candles) {
      c.open *= priceScale;
      c.high *= priceScale;
      c.low *= priceScale;
      c.close *= priceScale;
    }
  }

  return candles;
}

/**
 * Generates the next live 15m candle for real-time terminal simulation,
 * optionally injecting a user-triggered regime shock for interactive testing.
 */
export function generateNextLiveCandle(
  prevCandle: Candle,
  profile: SymbolProfile,
  stepIndex: number,
  injectedRegime?: MarketRegime | 'BULL_BREAKOUT' | 'BEAR_BREAKDOWN'
): Candle {
  const rng = createRng(profile.seed * 31337 + stepIndex * 101 + 7);
  const z = gaussian(rng);
  const open = prevCandle.close;
  const baseVol = profile.baseVolatility;
  const baseBarVol = Math.max(prevCandle.volume * 0.8, (profile.baseOiUsd * 0.0022) / open);

  let pctMove = z * baseVol * 0.95;
  let wickMult = 0.65 + rng() * 0.55;
  let volumeMult = 0.85 + rng() * 0.5;
  let funding = prevCandle.fundingRate * 0.9 + 0.0001 * 0.1;
  let oiChange = (rng() - 0.5) * 0.003;

  if (injectedRegime === 'HIGH_VOLATILITY') {
    pctMove = (rng() > 0.5 ? 1 : -1) * baseVol * 5.2;
    wickMult = 8.2; // Guarantees > 3x ATR(14) zero-delay trigger even on a single forming-hour 15m bar
    volumeMult = 3.8;
    oiChange = -0.028;
  } else if (injectedRegime === 'EXTREME_SENTIMENT') {
    pctMove = baseVol * 1.4;
    funding = 0.00095; // +0.095% extreme funding
    oiChange = 0.018;
    volumeMult = 1.65;
  } else if (injectedRegime === 'BULL_BREAKOUT' || injectedRegime === 'TRENDING') {
    pctMove = baseVol * 2.25;
    wickMult = 0.55;
    volumeMult = 2.45; // >= 1.8x volume breakout
    funding = 0.00022;
    oiChange = 0.012;
  } else if (injectedRegime === 'BEAR_BREAKDOWN') {
    pctMove = -baseVol * 2.25;
    wickMult = 0.55;
    volumeMult = 2.45;
    funding = -0.00022;
    oiChange = 0.01;
  } else if (injectedRegime === 'RANGING') {
    pctMove = Math.sin(stepIndex * 0.7) * baseVol * 0.65;
    wickMult = 0.5;
    funding = 0.00008;
    oiChange = 0.0005;
  }

  const close = Math.max(open * 0.85, open * (1 + pctMove));
  const high = Math.max(open, close) * (1 + baseVol * wickMult);
  const low = Math.max(open * 0.8, Math.min(open, close) * (1 - baseVol * wickMult));

  return {
    timestamp: prevCandle.timestamp + FIFTEEN_MIN_MS,
    open,
    high,
    low,
    close,
    volume: baseBarVol * volumeMult,
    fundingRate: funding,
    openInterest: Math.max(profile.baseOiUsd * 0.25, prevCandle.openInterest * (1 + oiChange)),
  };
}
