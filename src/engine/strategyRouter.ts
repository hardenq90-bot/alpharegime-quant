import type {
  ActivePosition,
  BacktestMode,
  Candle,
  ClosedTrade,
  EngineConfig,
  ExecutionEvent,
  MicroIndicators,
  PositionSide,
  RegimeSnapshot,
  SignalCandidate,
} from './types.ts';
import {
  evaluateBollingerRsiSignal,
  evaluateBreakoutMomentumSignal,
  evaluateExtremeFundingReversalSignal,
} from './strategies.ts';

export interface RouterStepCounters {
  partialTpTriggerCount: number;
  highVolBlockedSignals: number;
  highVolTightenCount: number;
  oldPositionProtectedCount: number;
  cooldownBlockedSignals: number;
}

export interface RouterStepResult {
  position: ActivePosition | null;
  equity: number;
  closedTrade: ClosedTrade | null;
  events: ExecutionEvent[];
  countersDelta: RouterStepCounters;
  triggeredStopLossCooldown: boolean;
}

const EIGHT_HOURS_MS = 8 * 60 * 60 * 1000;

function applySlippage(
  price: number,
  side: PositionSide,
  isEntry: boolean,
  slippageRate: number
): { fillPrice: number; slippagePerUnit: number } {
  // Buying (LONG entry or SHORT exit) slips UP; Selling (SHORT entry or LONG exit) slips DOWN
  const isBuy = (side === 'LONG' && isEntry) || (side === 'SHORT' && !isEntry);
  const slippagePerUnit = price * slippageRate;
  const fillPrice = isBuy ? price + slippagePerUnit : price - slippagePerUnit;
  return { fillPrice, slippagePerUnit };
}

function calcRawPnl(
  side: PositionSide,
  entryPrice: number,
  exitPrice: number,
  qty: number
): number {
  return side === 'LONG' ? (exitPrice - entryPrice) * qty : (entryPrice - exitPrice) * qty;
}

/**
 * Processes one 15m candle through the Strategy Router & Position Lifecycle Engine.
 *
 * Strictly guarantees:
 * 1. Old Position Protection: Regime transitions NEVER force market liquidation of open positions.
 * 2. High Volatility Lockdown: In DYNAMIC_ROUTER mode, blocks all new entries and tightens any
 *    open position's trailing stop to 1.0 * ATR(14).
 * 3. Breakout Momentum Exit: Auto-closes 40% at +1.5R, moves SL to breakeven, and trails
 *    the remaining 60% dynamically with 2.0 * ATR(14) (no fixed TP ceiling).
 * 4. Bollinger+RSI Exit: Fixed target take-profit (BB Mid or Opposite Band).
 * 5. Extreme Funding Reversal: 50% capped position size, tight stop, mean-reversion target.
 * 6. Realistic Costs: Taker fees, directional slippage, and 8-hour funding rate settlement.
 */
export function processRouterBar(params: {
  symbol: string;
  bar: Candle;
  micro: MicroIndicators;
  prevMicro: MicroIndicators | null;
  regimeSnap: RegimeSnapshot;
  position: ActivePosition | null;
  equity: number;
  config: EngineConfig;
  mode: BacktestMode;
  tradeSeq: number;
  cooldownBarsRemaining?: number;
}): RouterStepResult {
  const {
    symbol,
    bar,
    micro,
    prevMicro,
    regimeSnap,
    config,
    mode,
    tradeSeq,
    cooldownBarsRemaining = 0,
  } = params;

  let position = params.position ? { ...params.position } : null;
  let equity = params.equity;
  let closedTrade: ClosedTrade | null = null;
  let triggeredStopLossCooldown = false;
  const events: ExecutionEvent[] = [];
  const countersDelta: RouterStepCounters = {
    partialTpTriggerCount: 0,
    highVolBlockedSignals: 0,
    highVolTightenCount: 0,
    oldPositionProtectedCount: 0,
    cooldownBlockedSignals: 0,
  };

  const isRouter = mode === 'DYNAMIC_ROUTER';
  const effectiveAtr = prevMicro?.atr14 && prevMicro.atr14 > 0 ? prevMicro.atr14 : micro.atr14;
  // Slightly wider slippage on stop fills during high volatility
  const stopSlippageRate =
    regimeSnap.regime === 'HIGH_VOLATILITY'
      ? config.slippageRate * 1.5
      : config.slippageRate;

  // =========================================================================
  // STEP 1: MANAGE EXISTING POSITION (OLD POSITION PROTECTION GUARANTEED)
  // =========================================================================
  if (position) {
    // 1A. Detect regime change while holding an existing position -> PROTECT, DO NOT FORCE-CLOSE!
    if (isRouter && position.lastObservedRegime !== regimeSnap.regime) {
      position.regimeSwitchProtectedCount += 1;
      countersDelta.oldPositionProtectedCount += 1;
      events.push({
        timestamp: bar.timestamp,
        symbol,
        type: 'OLD_POSITION_PROTECTED',
        regime: regimeSnap.regime,
        strategy: position.originStrategy,
        price: bar.open,
        detail: `行情由 ${position.lastObservedRegime} 切换为 ${regimeSnap.regime}，旧持仓保护生效（禁止市价强平，维持原策略出场逻辑）`,
      });
      position.lastObservedRegime = regimeSnap.regime;
    }

    // 1B. HIGH_VOLATILITY safety rule: tighten trailing stop to 1.0 * ATR(14) without force closing
    if (isRouter && regimeSnap.regime === 'HIGH_VOLATILITY') {
      const targetTightMult = config.highVolTightenAtr; // default 1.0
      const dist = targetTightMult * effectiveAtr;
      const tightenedStop =
        position.side === 'LONG'
          ? Math.max(position.currentStopLoss, Math.max(position.highestPrice, bar.open) - dist)
          : Math.min(position.currentStopLoss, Math.min(position.lowestPrice, bar.open) + dist);

      const actuallyTightened =
        !position.tightenedByHighVol ||
        (position.side === 'LONG' && tightenedStop > position.currentStopLoss + 1e-8) ||
        (position.side === 'SHORT' && tightenedStop < position.currentStopLoss - 1e-8);

      position.trailingAtrMult = targetTightMult;
      if (actuallyTightened) {
        const firstTighten = !position.tightenedByHighVol;
        position.tightenedByHighVol = true;
        position.currentStopLoss = tightenedStop;
        if (firstTighten) {
          countersDelta.highVolTightenCount += 1;
        }
        events.push({
          timestamp: bar.timestamp,
          symbol,
          type: 'HIGH_VOL_STOP_TIGHTEN',
          regime: regimeSnap.regime,
          strategy: 'RISK_LOCKDOWN',
          price: bar.open,
          detail: `高危波动触发：旧持仓不强平，移动止损自动收紧至 ${targetTightMult.toFixed(1)}×ATR → ${tightenedStop.toFixed(2)}`,
        });
      }
    }

    // 1C. Check Stop-Loss hit intrabar (conservative: check stop before target on same bar)
    const stopHit =
      position.side === 'LONG'
        ? bar.low <= position.currentStopLoss
        : bar.high >= position.currentStopLoss;

    if (stopHit) {
      // Gap-aware trigger price
      const rawTrigger =
        position.side === 'LONG'
          ? Math.min(bar.open, position.currentStopLoss)
          : Math.max(bar.open, position.currentStopLoss);

      const { fillPrice, slippagePerUnit } = applySlippage(
        rawTrigger,
        position.side,
        false,
        stopSlippageRate
      );
      const exitNotional = position.remainingQty * fillPrice;
      const exitFee = exitNotional * config.takerFeeRate;
      const exitSlipCost = position.remainingQty * slippagePerUnit;

      // PnL on remaining portion (rawEntry -> rawTrigger for gross, slippage tracked cleanly)
      const remPnlWithSlip = calcRawPnl(
        position.side,
        position.entryPrice,
        fillPrice,
        position.remainingQty
      );
      const remGrossBeforeSlip = calcRawPnl(
        position.side,
        position.rawEntryPrice,
        rawTrigger,
        position.remainingQty
      );

      equity += remPnlWithSlip - exitFee;
      const totalFees = position.accumulatedFees + exitFee;
      const totalSlip = position.accumulatedSlippage + exitSlipCost;
      const totalGross = position.partialRealizedGrossPnl + remGrossBeforeSlip;
      const totalNet = totalGross - totalFees - totalSlip + position.accumulatedFundingPnl;

      const exitType =
        position.partialTpDone || position.tightenedByHighVol
          ? 'EXIT_TRAILING_STOP'
          : 'EXIT_STOP';

      const exitReason = position.tightenedByHighVol
        ? `高危波动收紧止损 (${config.highVolTightenAtr}×ATR) 触发离场`
        : position.partialTpDone
          ? `动态移动止盈 (${position.trailingAtrMult ?? config.breakoutTrailingAtr}×ATR / 保本线) 触发离场`
          : '初始止损触发离场';

      events.push({
        timestamp: bar.timestamp,
        symbol,
        type: exitType,
        regime: regimeSnap.regime,
        strategy: position.originStrategy,
        price: fillPrice,
        detail: `${exitReason} @ ${fillPrice.toFixed(2)} | 净盈亏 ${totalNet >= 0 ? '+' : ''}${totalNet.toFixed(2)} USDT`,
      });

      const riskUsd = Math.max(position.initialRiskR * position.initialQty, 1e-6);
      closedTrade = {
        id: position.id,
        symbol,
        side: position.side,
        originStrategy: position.originStrategy,
        entryRegime: position.entryRegime,
        exitRegime: regimeSnap.regime,
        entryTime: position.entryTime,
        exitTime: bar.timestamp,
        holdingBars15m: Math.max(1, Math.round((bar.timestamp - position.entryTime) / (15 * 60 * 1000))),
        entryPrice: position.entryPrice,
        exitPrice: fillPrice,
        initialNotional: position.initialNotional,
        sizeMultiplier: position.sizeMultiplier,
        partialTpDone: position.partialTpDone,
        partialTpPrice: position.partialTpPrice,
        tightenedByHighVol: position.tightenedByHighVol,
        regimeSwitchProtectedCount: position.regimeSwitchProtectedCount,
        exitReason,
        grossPnl: totalGross,
        fees: totalFees,
        slippageCost: totalSlip,
        fundingPnl: position.accumulatedFundingPnl,
        netPnl: totalNet,
        returnOnNotionalPct: (totalNet / position.initialNotional) * 100,
        rMultiple: totalNet / riskUsd,
      };

      // Trigger single-symbol stop-loss cooldown on losing / initial stop-outs (not winning trailing TPs)
      if (!position.partialTpDone || totalNet < 0) {
        triggeredStopLossCooldown = true;
      }

      position = null;
    } else {
      // 1D. Not stopped out -> check strategy-specific exit / dynamic partial take-profit
      if (position.originStrategy === 'BREAKOUT_MOMENTUM') {
        // Dynamic Partial TP: at +1.5R close 40% & move stop to breakeven, then 2.0x ATR trail on 60%
        if (!position.partialTpDone) {
          const partialTriggerPrice =
            position.side === 'LONG'
              ? position.entryPrice + config.breakoutPartialTpR * position.initialRiskR
              : position.entryPrice - config.breakoutPartialTpR * position.initialRiskR;

          const reachedPartial =
            position.side === 'LONG'
              ? bar.high >= partialTriggerPrice
              : bar.low <= partialTriggerPrice;

          if (reachedPartial) {
            // 1.5R partial TP (40%) executes as a Maker limit order: makerFeeRate (0.02%) + ZERO slippage!
            const closeQty = position.initialQty * config.breakoutPartialCloseRatio;
            const fillPrice = partialTriggerPrice;
            const partialNotional = closeQty * fillPrice;
            const makerFeeRate = config.makerFeeRate ?? 0.0002;
            const partialFee = partialNotional * makerFeeRate;
            const partialSlip = 0;
            const partialPnlWithSlip = calcRawPnl(
              position.side,
              position.entryPrice,
              fillPrice,
              closeQty
            );
            const partialGrossBeforeSlip = calcRawPnl(
              position.side,
              position.rawEntryPrice,
              partialTriggerPrice,
              closeQty
            );

            equity += partialPnlWithSlip - partialFee;
            position.remainingQty = Math.max(0, position.initialQty - closeQty);
            position.partialTpDone = true;
            position.partialTpPrice = fillPrice;
            position.partialTpTime = bar.timestamp;
            position.partialRealizedGrossPnl += partialGrossBeforeSlip;
            position.accumulatedFees += partialFee;
            position.accumulatedSlippage += partialSlip;

            // Move SL to breakeven (strictly protective)
            const breakevenStop = position.entryPrice;
            position.currentStopLoss =
              position.side === 'LONG'
                ? Math.max(position.currentStopLoss, breakevenStop)
                : Math.min(position.currentStopLoss, breakevenStop);

            // Activate 2.0x ATR trailing stop on remaining 60% (or keep 1.0x ATR if tightened by High Vol)
            position.trailingAtrMult = position.tightenedByHighVol
              ? config.highVolTightenAtr
              : config.breakoutTrailingAtr;

            countersDelta.partialTpTriggerCount += 1;

            events.push({
              timestamp: bar.timestamp,
              symbol,
              type: 'PARTIAL_TP_1_5R',
              regime: regimeSnap.regime,
              strategy: position.originStrategy,
              price: fillPrice,
              detail: `浮盈达 ${config.breakoutPartialTpR}R：限价挂单自动平仓 ${(config.breakoutPartialCloseRatio * 100).toFixed(0)}% @ ${fillPrice.toFixed(2)} (Maker ${((config.makerFeeRate ?? 0.0002) * 100).toFixed(2)}% · 零滑点)`,
            });
            events.push({
              timestamp: bar.timestamp,
              symbol,
              type: 'STOP_MOVED_BREAKEVEN',
              regime: regimeSnap.regime,
              strategy: position.originStrategy,
              price: position.currentStopLoss,
              detail: `止损移至保本价 ${position.currentStopLoss.toFixed(2)}，剩余 ${((1 - config.breakoutPartialCloseRatio) * 100).toFixed(0)}% 开启 ${position.trailingAtrMult.toFixed(1)}×ATR 动态移动止盈`,
            });
          }
        }
      } else if (position.takeProfit !== null) {
        // Fixed Target Take-Profit (Bollinger+RSI Mean Reversion OR Extreme Funding Reversal)
        const targetHit =
          position.side === 'LONG'
            ? bar.high >= position.takeProfit
            : bar.low <= position.takeProfit;

        if (targetHit) {
          // Fixed target take-profit executes as a limit (Maker) order with zero slippage
          const rawTarget =
            position.side === 'LONG'
              ? Math.max(bar.open, position.takeProfit)
              : Math.min(bar.open, position.takeProfit);
          const fillPrice = rawTarget;
          const exitNotional = position.remainingQty * fillPrice;
          const makerFeeRate = config.makerFeeRate ?? 0.0002;
          const exitFee = exitNotional * makerFeeRate;
          const exitSlipCost = 0;

          const remPnlWithSlip = calcRawPnl(
            position.side,
            position.entryPrice,
            fillPrice,
            position.remainingQty
          );
          const remGrossBeforeSlip = calcRawPnl(
            position.side,
            position.rawEntryPrice,
            rawTarget,
            position.remainingQty
          );

          equity += remPnlWithSlip - exitFee;
          const totalFees = position.accumulatedFees + exitFee;
          const totalSlip = position.accumulatedSlippage + exitSlipCost;
          const totalGross = position.partialRealizedGrossPnl + remGrossBeforeSlip;
          const totalNet = totalGross - totalFees - totalSlip + position.accumulatedFundingPnl;

          const exitReason =
            position.originStrategy === 'BOLLINGER_RSI_MEAN_REVERSION'
              ? `到达布林带${config.rangeTakeProfitMode === 'OPPOSITE_BAND' ? '对侧轨' : '中轨'}固定止盈`
              : '到达均线回归目标止盈';

          events.push({
            timestamp: bar.timestamp,
            symbol,
            type: 'EXIT_TARGET_TP',
            regime: regimeSnap.regime,
            strategy: position.originStrategy,
            price: fillPrice,
            detail: `${exitReason} @ ${fillPrice.toFixed(2)} | 净盈亏 ${totalNet >= 0 ? '+' : ''}${totalNet.toFixed(2)} USDT`,
          });

          const riskUsd = Math.max(position.initialRiskR * position.initialQty, 1e-6);
          closedTrade = {
            id: position.id,
            symbol,
            side: position.side,
            originStrategy: position.originStrategy,
            entryRegime: position.entryRegime,
            exitRegime: regimeSnap.regime,
            entryTime: position.entryTime,
            exitTime: bar.timestamp,
            holdingBars15m: Math.max(1, Math.round((bar.timestamp - position.entryTime) / (15 * 60 * 1000))),
            entryPrice: position.entryPrice,
            exitPrice: fillPrice,
            initialNotional: position.initialNotional,
            sizeMultiplier: position.sizeMultiplier,
            partialTpDone: position.partialTpDone,
            partialTpPrice: position.partialTpPrice,
            tightenedByHighVol: position.tightenedByHighVol,
            regimeSwitchProtectedCount: position.regimeSwitchProtectedCount,
            exitReason,
            grossPnl: totalGross,
            fees: totalFees,
            slippageCost: totalSlip,
            fundingPnl: position.accumulatedFundingPnl,
            netPnl: totalNet,
            returnOnNotionalPct: (totalNet / position.initialNotional) * 100,
            rMultiple: totalNet / riskUsd,
          };

          // Trigger single-symbol stop-loss cooldown on losing / initial stop-outs (not winning trailing TPs)
      if (!position.partialTpDone || totalNet < 0) {
        triggeredStopLossCooldown = true;
      }

      position = null;
        }
      }

      // 1E. Update High/Low Water Marks, Trailing Stop (for next bar), and 8h Funding Settlement
      if (position) {
        if (bar.high > position.highestPrice) position.highestPrice = bar.high;
        if (bar.low < position.lowestPrice) position.lowestPrice = bar.low;

        // Ratchet trailing stop if active (e.g. Breakout runner after 1.5R OR High-Vol tightened position)
        if (position.trailingAtrMult !== null && micro.atr14 > 0) {
          const trailDist = position.trailingAtrMult * micro.atr14;
          if (position.side === 'LONG') {
            const candidate = position.highestPrice - trailDist;
            if (candidate > position.currentStopLoss) {
              position.currentStopLoss = candidate;
            }
          } else {
            const candidate = position.lowestPrice + trailDist;
            if (candidate < position.currentStopLoss) {
              position.currentStopLoss = candidate;
            }
          }
        }

        // 8-hour perpetual funding settlement
        if (config.includeFundingCost && bar.timestamp % EIGHT_HOURS_MS === 0) {
          const markNotional = position.remainingQty * bar.close;
          // Positive funding: LONG pays, SHORT receives; Negative funding: SHORT pays, LONG receives
          const cashflow =
            (position.side === 'LONG' ? -1 : 1) * markNotional * bar.fundingRate;
          position.accumulatedFundingPnl += cashflow;
          position.fundingEventsCount += 1;
          equity += cashflow;

          events.push({
            timestamp: bar.timestamp,
            symbol,
            type: 'FUNDING_SETTLEMENT',
            regime: regimeSnap.regime,
            strategy: position.originStrategy,
            price: bar.close,
            detail: `8H资金费率结算 (${(bar.fundingRate * 100).toFixed(4)}%)：${cashflow >= 0 ? '收取' : '支付'} ${Math.abs(cashflow).toFixed(2)} USDT`,
          });
        }
      }
    }
  }

  // =========================================================================
  // STEP 2: NEW ENTRY SIGNAL ROUTING (ONLY WHEN FLAT & NOT LOCKED)
  // =========================================================================
  if (!position && !closedTrade && equity > 100) {
    let signal: SignalCandidate | null = null;

    if (isRouter) {
      if (regimeSnap.regime === 'HIGH_VOLATILITY') {
        // Priority 1 Global Lockdown: prohibit opening new orders!
        // Measure how many core breakout signals were blocked by the High-Vol moat
        const wouldFire =
          evaluateBreakoutMomentumSignal(
            micro,
            prevMicro,
            regimeSnap.indicators,
            'NONE',
            config
          ) ||
          (config.enableExtremeReversal
            ? evaluateExtremeFundingReversalSignal(micro, prevMicro, regimeSnap, config, true)
            : null);
        if (wouldFire) {
          countersDelta.highVolBlockedSignals += 1;
          events.push({
            timestamp: bar.timestamp,
            symbol,
            type: 'HIGH_VOL_LOCKDOWN',
            regime: 'HIGH_VOLATILITY',
            strategy: 'RISK_LOCKDOWN',
            price: bar.close,
            detail: `高危波动全局锁仓：拦截 ${wouldFire.side === 'LONG' ? '多头' : '空头'} 开仓信号，禁止开新单`,
          });
        }
      } else {
        // Non-High-Volatility routing:
        // 1. Optional Extreme Funding Reversal (OFF by default; manual toggle in ParameterPanel)
        // 2. Core Engine: Zero-Lag Volume Breakout Momentum aligned with macro EMA20/EMA50
        //    (directly enters breakout ignition without waiting for lagged TRENDING debounce;
        //     dull RANGING without volume breakout stays strictly CASH / FLAT — no Bollinger+RSI churn!)
        let candidate: SignalCandidate | null = null;
        if (regimeSnap.regime === 'EXTREME_SENTIMENT' && config.enableExtremeReversal) {
          candidate = evaluateExtremeFundingReversalSignal(
            micro,
            prevMicro,
            regimeSnap,
            config,
            false
          );
        } else {
          candidate = evaluateBreakoutMomentumSignal(
            micro,
            prevMicro,
            regimeSnap.indicators,
            regimeSnap.trendDirection,
            config
          );
        }

        if (candidate && cooldownBarsRemaining > 0) {
          countersDelta.cooldownBlockedSignals += 1;
          events.push({
            timestamp: bar.timestamp,
            symbol,
            type: 'COOLDOWN_BLOCKED',
            regime: regimeSnap.regime,
            strategy: candidate.strategy,
            price: bar.close,
            detail: `止损冷却期拦截（剩余 ${cooldownBarsRemaining} 根 ${config.signalTimeframe || '15m'} K线）：防止假突破区间反复打损`,
          });
          signal = null;
        } else {
          signal = candidate;
        }
      }
    } else if (mode === 'SINGLE_BREAKOUT') {
      signal = evaluateBreakoutMomentumSignal(
        micro,
        prevMicro,
        regimeSnap.indicators,
        'NONE',
        config
      );
    } else if (mode === 'SINGLE_BOLLINGER_RSI') {
      signal = evaluateBollingerRsiSignal(micro, prevMicro, config);
    } else if (mode === 'SINGLE_FUNDING_REVERSAL') {
      signal = evaluateExtremeFundingReversalSignal(
        micro,
        prevMicro,
        regimeSnap,
        config,
        true
      );
    }

    if (signal) {
      const { fillPrice, slippagePerUnit } = applySlippage(
        signal.entryPrice,
        signal.side,
        true,
        config.slippageRate
      );

      // Guard invalid stop placement after slippage
      const validStop =
        signal.side === 'LONG'
          ? signal.stopLoss < fillPrice * 0.9985
          : signal.stopLoss > fillPrice * 1.0015;

      if (validStop) {
        const baseNotional = equity * config.baseNotionalPct * config.leverage;
        const notional = baseNotional * signal.sizeMultiplier;
        const qty = notional / fillPrice;
        const entryFee = notional * config.takerFeeRate;
        const entrySlipCost = qty * slippagePerUnit;
        const initialRiskR = Math.abs(fillPrice - signal.stopLoss);

        equity -= entryFee;

        position = {
          id: `${symbol}-${tradeSeq}`,
          symbol,
          side: signal.side,
          originStrategy: signal.strategy,
          entryRegime: regimeSnap.regime,
          entryTime: bar.timestamp,
          entryPrice: fillPrice,
          rawEntryPrice: signal.entryPrice,
          initialQty: qty,
          remainingQty: qty,
          initialNotional: notional,
          sizeMultiplier: signal.sizeMultiplier,
          initialStopLoss: signal.stopLoss,
          currentStopLoss: signal.stopLoss,
          initialRiskR,
          takeProfit: signal.takeProfit,
          partialTpDone: false,
          partialTpPrice: null,
          partialTpTime: null,
          partialRealizedGrossPnl: 0,
          highestPrice: bar.high,
          lowestPrice: bar.low,
          trailingAtrMult: null, // Activated after 1.5R partial TP for Breakout or 1.0x on High Vol
          tightenedByHighVol: false,
          regimeSwitchProtectedCount: 0,
          lastObservedRegime: regimeSnap.regime,
          accumulatedFees: entryFee,
          accumulatedSlippage: entrySlipCost,
          accumulatedFundingPnl: 0,
          fundingEventsCount: 0,
          entryReason: signal.reason,
        };

        events.push({
          timestamp: bar.timestamp,
          symbol,
          type: 'ENTRY',
          regime: regimeSnap.regime,
          strategy: signal.strategy,
          price: fillPrice,
          detail: `开${signal.side === 'LONG' ? '多' : '空'} @ ${fillPrice.toFixed(2)} | 名义仓位 ${notional.toFixed(0)} USDT (${(signal.sizeMultiplier * 100).toFixed(0)}%) | SL ${signal.stopLoss.toFixed(2)}${signal.takeProfit ? ` / TP ${signal.takeProfit.toFixed(2)}` : ' / 动态分批+追踪止盈'} — ${signal.reason}`,
        });
      }
    }
  }

  return {
    position,
    equity,
    closedTrade,
    events,
    countersDelta,
    triggeredStopLossCooldown,
  };
}
