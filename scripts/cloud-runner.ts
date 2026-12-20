/**
 * AlphaRegime Headless 24/7 Cloud Auto Paper Trading Runner
 * Executed locally (`npm run cloud:run`) or every 5 minutes via GitHub Actions.
 *
 * Flow:
 * 1. Pull latest `id = 'default'` account state from Supabase `paper_account_state`
 *    (initializes a fresh 10,000 USDT isolated-margin account if cloud row does not exist yet).
 * 2. Fetch live USDT-M perpetual 15m klines, funding rates & OI from Binance Futures
 *    (with automatic OKX Perpetual failover if the cloud runner IP hits Binance HTTP 451).
 * 3. Run the pure Volume Breakout Momentum (15m default) strategy 24/7 with Isolated-Margin
 *    Risk Engine (<=20% margin cap, <=3 per direction with signal ranking, strict anti-overdraft guard,
 *    tightened tiered profit-locking: 0.6R breakeven +0.15%, 1.0R 50% half-close + +0.3R SL floor,
 *    1.2R trailing 0.35R / >2.0R trailing 0.25R, 6h positive TIME_PROFIT_EXIT & 12h negative TIME_STOP,
 *    UTC+8 -4% daily realized loss circuit breaker, liquidation guard).
 * 4. Optional async Webhook notification push for any newly opened/reduced/closed/blocked events.
 * 5. Guarded write back to Supabase (with pre-write Anti-Overwrite Guard + mid-run reset/settings reconciliation).
 */

import {
  DEFAULT_LIVE_BARS_15M,
  DEFAULT_MACRO_CLOSED_BARS,
  fetchPerpBundleWithFailover,
} from '../src/engine/binanceFeed.ts';
import { getSignalGroupSize } from '../src/engine/indicators.ts';
import {
  buildPaperStateResponse,
  createDefaultPaperDoc,
  formatProtectionStageLabel,
  PAPER_BREAKEVEN_FEE_BUFFER_PCT,
  PAPER_BREAKEVEN_TRIGGER_R,
  PAPER_DAILY_REALIZED_LOSS_LIMIT_PCT,
  PAPER_HALF_CLOSE_FLOOR_R,
  PAPER_HALF_CLOSE_TRIGGER_R,
  PAPER_MAX_SAME_SIDE_POSITIONS,
  PAPER_TIME_PROFIT_EXIT_HOURS,
  PAPER_TIME_STOP_HOURS,
  PAPER_TRAILING_PULLBACK_R,
  PAPER_TRAILING_TIGHT_PULLBACK_R,
  PAPER_TRAILING_TIGHT_TRIGGER_R,
  PAPER_TRAILING_TRIGGER_R,
  resolveProfitProtectionStage,
  runLocalPaperScanCycle,
} from '../src/engine/localPaperEngine.ts';
import type { MarketFeedInput, PersistedPaperDoc } from '../src/engine/localPaperEngine.ts';
import { SYMBOL_POOL } from '../src/engine/marketSimulator.ts';
import { DEFAULT_ENGINE_CONFIG } from '../src/engine/types.ts';
import {
  getCanonicalScanCount,
  pullPaperStateFromCloud,
  pushPaperStateToCloud,
} from '../src/services/paperCloudSync.ts';
import type { PaperAlert } from '../src/services/paperApi.ts';

const RUNNER_CLIENT_ID = process.env.GITHUB_RUN_ID
  ? `gha-runner-${process.env.GITHUB_RUN_ID}`
  : 'local-cloud-runner';

async function pushWebhookIfConfigured(
  url: string,
  alerts: PaperAlert[]
): Promise<void> {
  const clean = url.trim();
  if (!clean || alerts.length === 0) return;

  const lower = clean.toLowerCase();
  for (const al of alerts) {
    const stratTag = al.strategy_label ?? al.strategy ?? '放量突破动量';
    const text = `[AlphaRegime 云端托管] ${al.title}\n标的: ${al.symbol} | 触发策略: ${stratTag} | 级别: ${al.severity}\n${al.message}`;
    const payload = lower.includes('oapi.dingtalk.com')
      ? { msgtype: 'text', text: { content: text } }
      : lower.includes('open.feishu.cn') || lower.includes('open.larksuite.com')
        ? { msg_type: 'text', content: { text } }
        : lower.includes('discord.com/api/webhooks')
          ? { content: text }
          : lower.includes('hooks.slack.com')
            ? { text }
            : { source: 'AlphaRegime-CloudRunner', ...al, text };
    try {
      await fetch(clean, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch {
      // Never fail cloud cycle due to external webhook timeout
    }
  }
}

function executeCloudScanOnDoc(
  baseDoc: PersistedPaperDoc,
  feeds: MarketFeedInput[],
  exchangeSource: string | undefined
): {
  prevScanCount: number;
  nextScanCount: number;
  prevLatestAlertId: number;
  nextDoc: PersistedPaperDoc;
  cycle: ReturnType<typeof runLocalPaperScanCycle>;
} {
  const prevScanCount = getCanonicalScanCount(baseDoc);
  const prevLatestAlertId = baseDoc.alerts[0]?.id ?? 0;
  const engineCfg = { ...DEFAULT_ENGINE_CONFIG, ...baseDoc.engine_config };
  const nowTs = Math.max(Date.now(), (baseDoc.updated_at || 0) + 1);

  const cycle = runLocalPaperScanCycle(baseDoc, feeds, engineCfg, nowTs);
  const nextDoc = cycle.doc;
  const nextScanCount = prevScanCount + 1;
  nextDoc.scan_count = nextScanCount;
  nextDoc.account.scan_count = nextScanCount;
  nextDoc.account.total_scans = nextScanCount;
  nextDoc.client_id = RUNNER_CLIENT_ID;
  nextDoc.updated_at = nowTs;

  const sourceTag = exchangeSource === 'OKX_FALLBACK' ? 'OKX备用源' : 'Binance实盘';
  const modeTag = nextDoc.account.auto_enabled ? '云端自动托管' : '云端盯盘(自动开仓暂停)';
  nextDoc.last_scan_summary = `[${modeTag}·${sourceTag}] ${cycle.doc.last_scan_summary}`;

  return { prevScanCount, nextScanCount, prevLatestAlertId, nextDoc, cycle };
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  const startedIso = new Date(startedAt).toISOString();
  console.log(`[AlphaRegime Cloud Runner] Started at ${startedIso} (client=${RUNNER_CLIENT_ID})`);

  // Step 1: Pull latest state from Supabase `paper_account_state` (id = 'default')
  const pullRes = await pullPaperStateFromCloud(RUNNER_CLIENT_ID);
  if (!pullRes.ok) {
    throw new Error(
      `Failed to read Supabase paper_account_state: [${pullRes.status.kind}] ${pullRes.status.detail ?? pullRes.status.label}`
    );
  }

  let doc: PersistedPaperDoc;
  let baseUpdatedAt = 0;
  if (pullRes.cloudDoc) {
    doc = pullRes.cloudDoc;
    baseUpdatedAt = doc.updated_at || 0;
    const prevScanCount = getCanonicalScanCount(doc);
    console.log(
      `[Step 1] Loaded cloud account: equity=$${doc.account.total_equity.toFixed(2)}, ` +
        `wallet=$${doc.account.wallet_balance.toFixed(2)}, positions=${doc.positions.length} / 不限, ` +
        `scan_count=${prevScanCount}, auto_enabled=${doc.account.auto_enabled}, updated_at=${new Date(doc.updated_at).toISOString()}`
    );
  } else {
    doc = createDefaultPaperDoc(10000, DEFAULT_ENGINE_CONFIG, RUNNER_CLIENT_ID);
    console.log('[Step 1] Cloud record id="default" not found; initialized fresh $10,000 USDT account (scan_count=0).');
  }

  const engineCfg = { ...DEFAULT_ENGINE_CONFIG, ...doc.engine_config };

  // Step 2: Pull live perpetual futures market data (Binance primary, OKX automatic failover)
  // Directly fetches >= 300 closed 1H and 4H klines (eliminating the legacy 960x15m -> 60x4H truncation!)
  const sigGroupSize = getSignalGroupSize(engineCfg.signalTimeframe);
  const bars15mNeeded = Math.max(DEFAULT_LIVE_BARS_15M, sigGroupSize * 96);
  const marketBundle = await fetchPerpBundleWithFailover(SYMBOL_POOL, bars15mNeeded, {
    includeMacro: true,
    macroBars: DEFAULT_MACRO_CLOSED_BARS,
  });
  if (marketBundle.syncedCount === 0) {
    throw new Error('Unable to fetch live market klines from both Binance and OKX.');
  }

  console.log(
    `[Step 2] Market data synced via ${marketBundle.exchangeSource ?? 'BINANCE'}: ` +
      `${marketBundle.syncedCount}/${SYMBOL_POOL.length} symbols` +
      (marketBundle.failedSymbols.length > 0
        ? ` (failed: ${marketBundle.failedSymbols.join(', ')})`
        : '')
  );

  const feeds: MarketFeedInput[] = [];
  let synced5mCount = 0;
  let min1hBars = Infinity;
  let min4hBars = Infinity;
  for (const profile of SYMBOL_POOL) {
    const candles15m = marketBundle.candlesBySymbol[profile.symbol];
    if (!candles15m || candles15m.length < 60) continue;
    const candles5m = marketBundle.candles5mBySymbol?.[profile.symbol];
    const candles1h = marketBundle.candles1hBySymbol?.[profile.symbol];
    const candles4h = marketBundle.candles4hBySymbol?.[profile.symbol];
    if (candles5m && candles5m.length > 0) synced5mCount++;
    if (candles1h) min1hBars = Math.min(min1hBars, candles1h.length);
    if (candles4h) min4hBars = Math.min(min4hBars, candles4h.length);
    const latest5mClose =
      candles5m && candles5m.length > 0 ? candles5m[candles5m.length - 1].close : undefined;
    feeds.push({
      symbol: profile.symbol,
      markPrice: latest5mClose ?? candles15m[candles15m.length - 1].close,
      candles15m,
      candles5m,
      candles1h,
      candles4h,
    });
  }
  console.log(
    `[Step 2b] 5m K-line wick matching feed ready: ${synced5mCount}/${feeds.length} symbols | ` +
      `Direct closed macro bars: 1H min=${Number.isFinite(min1hBars) ? min1hBars : 0}, 4H min=${Number.isFinite(min4hBars) ? min4hBars : 0}`
  );

  // Step 3: Execute one complete Regime Detection + Risk Check + Position Monitoring + Auto Entry cycle
  let run = executeCloudScanOnDoc(doc, feeds, marketBundle.exchangeSource);

  // Step 5 (with mid-cycle concurrency guard): Persist updated state back to Supabase
  let pushRes = await pushPaperStateToCloud(run.nextDoc, {
    isCloudLoaded: true,
    baseUpdatedAt,
    clientId: RUNNER_CLIENT_ID,
  });

  // If the user explicitly edited settings or reset the account during the 2-5s market fetch, reconcile safely!
  if (!pushRes.ok && pushRes.blocked && pushRes.latestCloudDoc) {
    const latestCloud = pushRes.latestCloudDoc;
    if ((latestCloud.reset_epoch || 0) > (doc.reset_epoch || 0)) {
      console.log(
        `[Step 5] Account reset detected mid-cycle (reset_epoch ${doc.reset_epoch || 0} -> ${latestCloud.reset_epoch}). ` +
          `Skipping stale cloud write so user reset is preserved.`
      );
      return;
    }

    console.log(
      `[Step 5] Cloud updated mid-cycle (${pushRes.blockReason}); rebasing scan on latest cloud state and retrying once...`
    );
    doc = latestCloud;
    baseUpdatedAt = latestCloud.updated_at || 0;
    run = executeCloudScanOnDoc(doc, feeds, marketBundle.exchangeSource);
    pushRes = await pushPaperStateToCloud(run.nextDoc, {
      isCloudLoaded: true,
      baseUpdatedAt,
      clientId: RUNNER_CLIENT_ID,
    });
  }

  if (!pushRes.ok) {
    throw new Error(
      `Failed to write Supabase paper_account_state: [${pushRes.status.kind}] ${pushRes.status.detail ?? pushRes.status.label}`
    );
  }

  // Step 4: Dispatch webhook notifications for any newly emitted trade/risk alerts
  const newAlerts = run.nextDoc.alerts.filter((a) => a.id > run.prevLatestAlertId).reverse();
  if (run.nextDoc.account.webhook_enabled && run.nextDoc.account.webhook_url && newAlerts.length > 0) {
    await pushWebhookIfConfigured(run.nextDoc.account.webhook_url, newAlerts);
  }

  const finalDoc = pushRes.writtenDoc ?? run.nextDoc;
  const finalState = buildPaperStateResponse(finalDoc);
  const a = finalState.account;
  const activeCfg = { ...DEFAULT_ENGINE_CONFIG, ...finalDoc.engine_config };
  const elapsedMs = Date.now() - startedAt;

  // Explicitly log any TIME_PROFIT_EXIT, TIME_STOP, 0.6R breakeven, 1.0R half-close, circuit-breaker, or same-side ranking events
  for (const al of newAlerts) {
    if (
      al.event_type === 'TIME_PROFIT_EXIT' ||
      al.event_type === 'TIME_STOP' ||
      al.event_type === 'PROFIT_PROTECT_BREAKEVEN' ||
      al.event_type === 'PARTIAL_CLOSE_1R' ||
      al.event_type === 'RISK_DAILY_LOSS_LOCK' ||
      al.event_type === 'RISK_DAILY_LOSS_UNLOCK' ||
      al.event_type === 'RISK_SAME_SIDE_CAP' ||
      al.event_type === 'RISK_SAME_SIDE_RANK_SKIP'
    ) {
      console.log(`  [${al.event_type}] ${al.symbol} | ${al.title} — ${al.message}`);
    }
  }

  const maxSameSide = a.max_same_side_positions ?? PAPER_MAX_SAME_SIDE_POSITIONS;
  const longCount = a.long_positions_count ?? finalState.positions.filter((p) => p.side === 'LONG').length;
  const shortCount = a.short_positions_count ?? finalState.positions.filter((p) => p.side === 'SHORT').length;
  const dailyRealizedUsd = a.daily_realized_pnl_usd ?? 0;
  const dailyRealizedPct = a.daily_realized_pnl_pct ?? 0;
  const dailyLimitPct = a.max_daily_loss_pct || PAPER_DAILY_REALIZED_LOSS_LIMIT_PCT;
  const breakerLabel = a.daily_loss_locked
    ? `熔断中 (今日已实现 ${dailyRealizedPct.toFixed(2)}% <= -${dailyLimitPct.toFixed(1)}% · 次日00:00 UTC+8解除)`
    : `正常 (今日已实现 ${dailyRealizedUsd >= 0 ? '+' : ''}$${dailyRealizedUsd.toFixed(2)} / ${dailyRealizedPct >= 0 ? '+' : ''}${dailyRealizedPct.toFixed(2)}%, 熔断线 -${dailyLimitPct.toFixed(1)}% UTC+8)`;

  const posProtectionSummary =
    finalState.positions.length > 0
      ? finalState.positions
          .map((p) => {
            const stage = resolveProfitProtectionStage(p);
            const stageLabel = formatProtectionStageLabel(stage);
            const peakR = (p.trailing_peak_r ?? 0).toFixed(2);
            const heldH = Math.max(0, (finalDoc.updated_at - p.opened_at) / 3_600_000).toFixed(1);
            return `${p.symbol}(${p.side} SL=${p.current_stop_loss.toFixed(4)} ${stageLabel} 峰值+${peakR}R ${heldH}h)`;
          })
          .join(', ')
      : '无持仓';

  console.log(
    `[Step 3-5] Synced to Supabase successfully in ${elapsedMs}ms!\n` +
      `  Strategy Mode    : 纯放量突破动量（${activeCfg.signalTimeframe || '15m'} · 阶梯锁利保护）\n` +
      `  Profit Protect   : ${PAPER_BREAKEVEN_TRIGGER_R}R推保本(+${(PAPER_BREAKEVEN_FEE_BUFFER_PCT * 100).toFixed(2)}%) | ${PAPER_HALF_CLOSE_TRIGGER_R.toFixed(1)}R平半仓(底线+${PAPER_HALF_CLOSE_FLOOR_R}R) | ${PAPER_TRAILING_TRIGGER_R}R追踪(${PAPER_TRAILING_PULLBACK_R}R) / >${PAPER_TRAILING_TIGHT_TRIGGER_R.toFixed(1)}R收紧(${PAPER_TRAILING_TIGHT_PULLBACK_R}R) | ${PAPER_TIME_PROFIT_EXIT_HOURS}h正盈落袋 / ${PAPER_TIME_STOP_HOURS}h超时止损\n` +
      `  Correlation Risk : 多 ${longCount}/${maxSameSide} | 空 ${shortCount}/${maxSameSide} (总持仓不限 · 信号按评分/量比择优) | 单日熔断: ${breakerLabel}\n` +
      `  Fee / Slippage   : Maker ${((a.maker_fee_rate ?? 0.0002) * 100).toFixed(2)}% (1.0R平半限价0滑点) / Taker ${(a.taker_fee_rate * 100).toFixed(2)}% (市价/止损滑点 ${(a.slippage_rate * 100).toFixed(2)}%)\n` +
      `  Wick Matching    : 5m K线高低点插针撮合=ON (${synced5mCount}/${feeds.length} 标的) · 同K线双触优先止损\n` +
      `  Guard Profile    : 高危锁仓=OFF, 高危1.0×ATR收紧=OFF, 布林带回归=OFF, 极端反转=OFF, 止损冷却=${activeCfg.stopLossCooldownBars ?? 3}bars\n` +
      `  Summary          : ${finalDoc.last_scan_summary}\n` +
      `  Total Equity     : $${a.total_equity.toFixed(2)} (${a.total_return_pct >= 0 ? '+' : ''}${a.total_return_pct.toFixed(2)}%)\n` +
      `  Wallet Balance   : $${a.wallet_balance.toFixed(2)}\n` +
      `  Used / Available : $${a.used_margin.toFixed(2)} / $${a.available_balance.toFixed(2)} (diff=$${Math.abs(a.used_margin + a.available_balance - a.wallet_balance).toFixed(6)})\n` +
      `  Open Positions   : ${finalState.positions.length} / 不限 [多 ${longCount}/${maxSameSide} | 空 ${shortCount}/${maxSameSide}] (${posProtectionSummary})\n` +
      `  Scan Count       : ${run.prevScanCount} -> ${run.nextScanCount} (persisted to Supabase)\n` +
      `  Trades Executed  : opened=${run.cycle.opened}, half_1R=${run.cycle.partialClosed}, closed=${run.cycle.closed}, be_0.6R=${run.cycle.breakevenMoved}, trail_upd=${run.cycle.trailingUpdated}, TIME_PROFIT_EXIT=${run.cycle.timeProfitExited}, TIME_STOP=${run.cycle.timeStopped}, total_history=${finalState.stats.total_trades}\n` +
      `  Risk Blocks      : same_side_blocked=${run.cycle.sameSideBlocked}, cooldown_blocked=${run.cycle.cooldownBlocked}, daily_loss_locked=${a.daily_loss_locked}\n` +
      `  Updated At (UTC) : ${new Date(finalDoc.updated_at).toISOString()}`
  );
}

main().catch((err) => {
  console.error('[AlphaRegime Cloud Runner] FATAL ERROR:', err instanceof Error ? err.message : err);
  process.exit(1);
});
