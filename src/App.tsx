import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Bell, X } from 'lucide-react';
import { fetchBinancePerpBundle } from './engine/binanceFeed.ts';
import type { DataSourceMode, LiveFeedStatus } from './engine/binanceFeed.ts';
import {
  aggregateCandles,
  computeMicroIndicatorsSeries,
} from './engine/indicators.ts';
import {
  buildPaperStateResponse,
  closePaperPosition,
  createDefaultPaperDoc,
  recomputeAccountDerived,
  replayRecentLocalPaperWindow,
  runLocalPaperScanCycle,
} from './engine/localPaperEngine.ts';
import type { MarketFeedInput, PersistedPaperDoc } from './engine/localPaperEngine.ts';
import {
  generateMultiRegimeSeries,
  generateNextLiveCandle,
  SYMBOL_POOL,
} from './engine/marketSimulator.ts';
import { evaluateRegimeSeries } from './engine/regimeDetector.ts';
import { processRouterBar } from './engine/strategyRouter.ts';
import { DEFAULT_ENGINE_CONFIG } from './engine/types.ts';
import type {
  ActivePosition,
  Candle,
  ClosedTrade,
  EngineConfig,
  ExecutionEvent,
  MarketRegime,
  SymbolLiveState,
  SymbolProfile,
} from './engine/types.ts';
import {
  playAlertSound,
  sendDesktopNotification,
} from './services/paperApi.ts';
import type { PaperAccount, PaperAlert } from './services/paperApi.ts';
import {
  getOrCreateClientId,
  loadLocalPaperDoc,
  pullPaperStateFromCloud,
  pushPaperStateToCloud,
  resolveSyncConflict,
  saveLocalPaperDoc,
} from './services/paperCloudSync.ts';
import type { CloudSyncStatus } from './services/paperCloudSync.ts';
import { ActiveTab, HeaderBar } from './components/HeaderBar.tsx';
import { ScannerTable } from './components/ScannerTable.tsx';
import { SymbolInspector } from './components/SymbolInspector.tsx';
import { ParameterPanel } from './components/ParameterPanel.tsx';
import { BacktestView } from './components/BacktestView.tsx';
import { PaperTradingView } from './components/PaperTradingView.tsx';

const LIVE_HISTORY_BARS_15M = 960;

function evaluateSymbolLiveState(
  profile: SymbolProfile,
  candles15m: Candle[],
  config: EngineConfig,
  existingPosition: ActivePosition | null = null,
  existingTrades: ClosedTrade[] = [],
  existingEvents: ExecutionEvent[] = [],
  runInitialWarmupRouter = false,
  override24hChangePct?: number
): SymbolLiveState {
  const candles1h = aggregateCandles(candles15m, 4);
  const candles4h = aggregateCandles(candles15m, 16);

  const res1h = evaluateRegimeSeries(profile.symbol, '1H', candles1h, config);
  const res4h = evaluateRegimeSeries(profile.symbol, '4H', candles4h, config);

  const regime1h = res1h.snapshots[res1h.snapshots.length - 1];
  const regime4h = res4h.snapshots[res4h.snapshots.length - 1];
  const activeRegime = config.macroTimeframe === '4H' ? regime4h : regime1h;

  let position = existingPosition;
  const closedTrades = [...existingTrades];
  const events = [...existingEvents];

  if (runInitialWarmupRouter && candles15m.length > 160) {
    const microSeries = computeMicroIndicatorsSeries(candles15m, config.breakoutLookbackBars);
    const groupSize: 4 | 16 = config.macroTimeframe === '4H' ? 16 : 4;
    const bucketMs = groupSize * 15 * 60 * 1000;
    const macroSnaps = config.macroTimeframe === '4H' ? res4h.snapshots : res1h.snapshots;
    const macroCandles = config.macroTimeframe === '4H' ? candles4h : candles1h;
    const bucketToIdx = new Map<number, number>();
    macroCandles.forEach((mc, idx) => bucketToIdx.set(mc.timestamp, idx));

    let eq = config.initialCapital / SYMBOL_POOL.length;
    let seq = 1;
    const startIdx = candles15m.length - 120;
    for (let i = startIdx; i < candles15m.length; i++) {
      const bar = candles15m[i];
      const bucketTs = Math.floor(bar.timestamp / bucketMs) * bucketMs;
      const mIdx = Math.max(0, (bucketToIdx.get(bucketTs) ?? 1) - 1);
      const snap = macroSnaps[mIdx] ?? activeRegime;
      const step = processRouterBar({
        symbol: profile.symbol,
        bar,
        micro: microSeries[i],
        prevMicro: microSeries[i - 1] ?? null,
        regimeSnap: snap,
        position,
        equity: eq,
        config,
        mode: 'DYNAMIC_ROUTER',
        tradeSeq: seq,
      });
      if (!position && step.position) seq++;
      position = step.position;
      eq = step.equity;
      if (step.closedTrade) closedTrades.push(step.closedTrade);
      if (step.events.length > 0) events.push(...step.events);
    }
  }

  const lastClose = candles15m[candles15m.length - 1]?.close ?? profile.basePrice;
  const ref24hIdx = Math.max(0, candles15m.length - 96);
  const ref24hClose = candles15m[ref24hIdx]?.close ?? lastClose;
  const computed24hPct = ref24hClose > 0 ? ((lastClose - ref24hClose) / ref24hClose) * 100 : 0;

  return {
    profile,
    candles15m,
    candles1h,
    candles4h,
    macroIndicators1h: res1h.indicators,
    macroIndicators4h: res4h.indicators,
    regime1h,
    regime4h,
    activeRegime,
    position,
    closedTrades: closedTrades.slice(-30),
    events: events.slice(-40),
    priceChange24hPct:
      override24hChangePct !== undefined && Number.isFinite(override24hChangePct)
        ? override24hChangePct
        : computed24hPct,
    lastSignalNote: activeRegime.triggerReason,
  };
}

function buildSimulatedScannerStates(config: EngineConfig): SymbolLiveState[] {
  return SYMBOL_POOL.map((profile) => {
    const full = generateMultiRegimeSeries(profile, 2400);
    const tail = full.slice(-LIVE_HISTORY_BARS_15M);
    return evaluateSymbolLiveState(profile, tail, config, null, [], [], true);
  });
}

async function dispatchBrowserWebhook(url: string, alert: PaperAlert): Promise<void> {
  const clean = url.trim();
  if (!clean) return;
  const text = `[AlphaRegime 模拟盘] ${alert.title}\n标的: ${alert.symbol} | 级别: ${alert.severity}\n${alert.message}`;
  const lower = clean.toLowerCase();
  const payload =
    lower.includes('oapi.dingtalk.com')
      ? { msgtype: 'text', text: { content: text } }
      : lower.includes('open.feishu.cn') || lower.includes('open.larksuite.com')
        ? { msg_type: 'text', content: { text } }
        : lower.includes('discord.com/api/webhooks')
          ? { content: text }
          : lower.includes('hooks.slack.com')
            ? { text }
            : { source: 'AlphaRegime', ...alert, text };

  try {
    await fetch(clean, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    // Ignore CORS/network errors on external webhook push
  }
}

export default function App() {
  const clientIdRef = useRef<string>(getOrCreateClientId());

  // Hydrate pure-frontend Paper Trading state synchronously from localStorage (offline fallback).
  // IMPORTANT: If no local cache exists yet, initialize with updated_at = 0 (placeholder) so
  // startup pull from Supabase ALWAYS adopts the cloud account & scan_count instead of overwriting it with 0!
  const [paperDoc, setPaperDoc] = useState<PersistedPaperDoc>(() => {
    const local = loadLocalPaperDoc();
    if (local) return local;
    return createDefaultPaperDoc(10000, DEFAULT_ENGINE_CONFIG, clientIdRef.current, 0);
  });

  const [config, setConfig] = useState<EngineConfig>(() => ({
    ...DEFAULT_ENGINE_CONFIG,
    ...paperDoc.engine_config,
  }));

  const [activeTab, setActiveTab] = useState<ActiveTab>('scanner');
  const [paramsOpen, setParamsOpen] = useState<boolean>(true);
  const [selectedSymbol, setSelectedSymbol] = useState<string>('BTCUSDT');

  const [dataSource, setDataSource] = useState<DataSourceMode>('BINANCE_LIVE');
  const [feedStatus, setFeedStatus] = useState<LiveFeedStatus>({
    mode: 'BINANCE_LIVE',
    loading: true,
    lastSyncedAt: null,
    error: null,
    syncedSymbols: 0,
  });

  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [speedMs, setSpeedMs] = useState<number>(1200);
  const stepCountRef = useRef<number>(0);

  const [paperBusy, setPaperBusy] = useState<string | null>(null);
  const [toastAlerts, setToastAlerts] = useState<PaperAlert[]>([]);
  const lastSeenAlertIdRef = useRef<number>(paperDoc.alerts[0]?.id ?? 0);

  const [cloudSyncStatus, setCloudSyncStatus] = useState<CloudSyncStatus>({
    kind: 'SYNCING',
    label: '同步中...',
    detail: null,
    lastSyncedAt: null,
    lastDirection: 'NONE',
  });

  const [symbolStates, setSymbolStates] = useState<SymbolLiveState[]>(() =>
    buildSimulatedScannerStates(config)
  );

  // Refs for stable interval/async callbacks without stale closures
  const configRef = useRef<EngineConfig>(config);
  configRef.current = config;
  const paperDocRef = useRef<PersistedPaperDoc>(paperDoc);
  paperDocRef.current = paperDoc;
  const symbolStatesRef = useRef<SymbolLiveState[]>(symbolStates);
  symbolStatesRef.current = symbolStates;
  const uploadDebounceRef = useRef<number | null>(null);
  const cloudSyncBusyRef = useRef<boolean>(false);
  const initialCloudPullDoneRef = useRef<boolean>(false);

  const paperState = useMemo(() => buildPaperStateResponse(paperDoc), [paperDoc]);

  // Fire Desktop Notification + Sound + Toast + optional Webhook on newly emitted alerts
  const notifyNewAlerts = useCallback((doc: PersistedPaperDoc) => {
    const alerts = doc.alerts;
    if (alerts.length === 0) return;
    const newestId = alerts[0].id;
    if (newestId <= lastSeenAlertIdRef.current) return;

    const fresh = alerts.filter((a) => a.id > lastSeenAlertIdRef.current).reverse();
    lastSeenAlertIdRef.current = newestId;
    if (fresh.length === 0) return;

    const latest = fresh[fresh.length - 1];
    if (doc.account.sound_enabled) playAlertSound(latest.severity);
    if (doc.account.desktop_notify_enabled) {
      sendDesktopNotification(latest.title, latest.message);
    }
    if (doc.account.webhook_enabled && doc.account.webhook_url) {
      void dispatchBrowserWebhook(doc.account.webhook_url, latest);
    }
    setToastAlerts((prev) => [...fresh.slice(-3), ...prev].slice(0, 4));
    window.setTimeout(() => {
      setToastAlerts((prev) => prev.filter((item) => !fresh.some((f) => f.id === item.id)));
    }, 7000);
  }, []);

  // Debounced (1000ms) cloud upload to Supabase `paper_account_state` (id = 'default')
  const scheduleCloudUpload = useCallback((docToUpload: PersistedPaperDoc) => {
    if (uploadDebounceRef.current !== null) {
      window.clearTimeout(uploadDebounceRef.current);
    }
    setCloudSyncStatus((prev) => ({
      ...prev,
      kind: 'SYNCING',
      label: '同步中...',
    }));
    uploadDebounceRef.current = window.setTimeout(async () => {
      uploadDebounceRef.current = null;
      const latest = paperDocRef.current.updated_at >= docToUpload.updated_at
        ? paperDocRef.current
        : docToUpload;
      const res = await pushPaperStateToCloud(latest);
      setCloudSyncStatus(res.status);
    }, 1000);
  }, []);

  // Commit any local state change: immediate localStorage save + state update + optional 1s debounced Supabase upload
  const commitPaperDoc = useCallback(
    (nextDoc: PersistedPaperDoc, uploadToCloud: boolean) => {
      const tagged: PersistedPaperDoc = {
        ...nextDoc,
        client_id: clientIdRef.current,
      };
      recomputeAccountDerived(tagged);
      paperDocRef.current = tagged;
      setPaperDoc(tagged);
      saveLocalPaperDoc(tagged);
      notifyNewAlerts(tagged);
      if (uploadToCloud) {
        scheduleCloudUpload(tagged);
      }
    },
    [notifyNewAlerts, scheduleCloudUpload]
  );

  // Adopt newer state pulled from Supabase (multi-device sync without re-uploading!)
  const adoptCloudDoc = useCallback((cloudDoc: PersistedPaperDoc) => {
    const curLocal = paperDocRef.current;
    // Within the same account reset_epoch, never let scan_count regress downward on sync
    const sameEpoch =
      (cloudDoc.reset_epoch || 0) === (curLocal.reset_epoch || 0) &&
      curLocal.updated_at > 0;
    const mergedScanCount = sameEpoch
      ? Math.max(cloudDoc.scan_count || 0, curLocal.scan_count || 0)
      : Math.max(0, cloudDoc.scan_count || 0);

    const adopted: PersistedPaperDoc = {
      ...cloudDoc,
      scan_count: mergedScanCount,
      account: {
        ...cloudDoc.account,
        scan_count: mergedScanCount,
        total_scans: mergedScanCount,
      },
    };
    paperDocRef.current = adopted;
    setPaperDoc(adopted);
    saveLocalPaperDoc(adopted);
    lastSeenAlertIdRef.current = Math.max(
      lastSeenAlertIdRef.current,
      adopted.alerts[0]?.id ?? 0
    );
    if (adopted.engine_config) {
      const mergedCfg = { ...DEFAULT_ENGINE_CONFIG, ...adopted.engine_config };
      setConfig(mergedCfg);
      setSymbolStates((prev) =>
        prev.map((st) =>
          evaluateSymbolLiveState(
            st.profile,
            st.candles15m,
            mergedCfg,
            st.position,
            st.closedTrades,
            st.events,
            false,
            st.priceChange24hPct
          )
        )
      );
    }
  }, []);

  // Bidirectional cloud sync (used on startup, 15s anti-conflict poll, and manual "立即同步")
  const syncWithCloud = useCallback(
    async (pushIfLocalNewer: boolean) => {
      if (cloudSyncBusyRef.current) return;
      cloudSyncBusyRef.current = true;
      setCloudSyncStatus((prev) => ({
        ...prev,
        kind: 'SYNCING',
        label: '同步中...',
      }));

      try {
        const pull = await pullPaperStateFromCloud(clientIdRef.current);
        if (!pull.ok) {
          setCloudSyncStatus(pull.status);
          return;
        }

        const localDoc = paperDocRef.current;
        const resolved = resolveSyncConflict(localDoc, pull.cloudDoc);

        if (resolved.winner === 'CLOUD' && resolved.doc) {
          adoptCloudDoc(resolved.doc);
          setCloudSyncStatus({
            kind: 'SYNCED',
            label: '云端已同步',
            detail: null,
            lastSyncedAt: Date.now(),
            lastDirection: 'PULL',
          });
        } else if (
          pushIfLocalNewer &&
          localDoc.updated_at > 0 &&
          (!pull.cloudDoc || localDoc.updated_at > pull.cloudDoc.updated_at)
        ) {
          const pushRes = await pushPaperStateToCloud(localDoc);
          setCloudSyncStatus(pushRes.status);
        } else if (!pull.cloudDoc && localDoc.updated_at === 0) {
          // Truly empty cloud AND fresh browser -> stamp initial doc and seed cloud once
          const seeded: PersistedPaperDoc = {
            ...localDoc,
            updated_at: Date.now(),
          };
          paperDocRef.current = seeded;
          setPaperDoc(seeded);
          saveLocalPaperDoc(seeded);
          const pushRes = await pushPaperStateToCloud(seeded);
          setCloudSyncStatus(pushRes.status);
        } else {
          // Even when timestamps tie, sync higher cloud scan_count if present
          if (
            pull.cloudDoc &&
            pull.cloudDoc.scan_count > (localDoc.scan_count || 0)
          ) {
            adoptCloudDoc(pull.cloudDoc);
          }
          setCloudSyncStatus({
            kind: 'SYNCED',
            label: '云端已同步',
            detail: null,
            lastSyncedAt: Date.now(),
            lastDirection: 'PULL',
          });
        }
      } finally {
        initialCloudPullDoneRef.current = true;
        cloudSyncBusyRef.current = false;
      }
    },
    [adoptCloudDoc]
  );

  // 1. Startup Pull + 2. Every 15s Anti-Conflict Cloud Polling
  useEffect(() => {
    void syncWithCloud(true);
    const pollTimer = window.setInterval(() => {
      // Skip polling overwrite while a local debounced push is pending
      if (uploadDebounceRef.current !== null) return;
      void syncWithCloud(false);
    }, 15_000);
    return () => {
      window.clearInterval(pollTimer);
      if (uploadDebounceRef.current !== null) {
        window.clearTimeout(uploadDebounceRef.current);
      }
    };
  }, [syncWithCloud]);

  // Helper: convert current scanner SymbolLiveState[] into MarketFeedInput[]
  const buildFeedsFromSymbols = useCallback(
    (states: SymbolLiveState[]): MarketFeedInput[] =>
      states.map((st) => ({
        symbol: st.profile.symbol,
        markPrice: st.candles15m[st.candles15m.length - 1]?.close ?? st.profile.basePrice,
        candles15m: st.candles15m,
        activeRegime: st.activeRegime,
      })),
    []
  );

  // Pure-frontend Auto-Execution Loop (scans every scan_interval_sec, default 10s).
  // Waits until startup cloud pull completes so a fresh browser never overwrites Supabase scan_count with 0!
  const executePaperTick = useCallback(
    (statesToScan?: SymbolLiveState[], forceSyncScanCount = false) => {
      if (!initialCloudPullDoneRef.current && !forceSyncScanCount) return;
      const list = statesToScan ?? symbolStatesRef.current;
      if (list.length === 0) return;
      const feeds = buildFeedsFromSymbols(list);
      const res = runLocalPaperScanCycle(paperDocRef.current, feeds, configRef.current);
      // Persist updated scan_count & updated_at on every completed scan and sync (1s debounced) to Supabase!
      res.doc.updated_at = Date.now();
      commitPaperDoc(res.doc, true);
    },
    [buildFeedsFromSymbols, commitPaperDoc]
  );

  useEffect(() => {
    const intervalSec = Math.max(5, Math.min(60, paperDoc.account.scan_interval_sec || 10));
    const timer = window.setInterval(() => {
      const cur = paperDocRef.current;
      if (cur.account.auto_enabled || cur.positions.length > 0) {
        executePaperTick();
      }
    }, intervalSec * 1000);
    return () => window.clearInterval(timer);
  }, [paperDoc.account.scan_interval_sec, executePaperTick]);

  // Live Binance Scanner sync (every 20s) + immediately refresh paper mark prices
  const syncBinanceLive = useCallback(async () => {
    setFeedStatus((prev) => ({
      ...prev,
      mode: 'BINANCE_LIVE',
      loading: true,
      error: null,
    }));
    try {
      const bundle = await fetchBinancePerpBundle(SYMBOL_POOL, LIVE_HISTORY_BARS_15M);
      if (bundle.syncedCount === 0) {
        throw new Error('无法获取任何 Binance 永续标的');
      }
      const curCfg = configRef.current;
      const nextStates = SYMBOL_POOL.map((profile) => {
        const liveCandles = bundle.candlesBySymbol[profile.symbol];
        const prevSt = symbolStatesRef.current.find((s) => s.profile.symbol === profile.symbol);
        if (!liveCandles) {
          return (
            prevSt ??
            evaluateSymbolLiveState(
              profile,
              generateMultiRegimeSeries(profile, 2400).slice(-LIVE_HISTORY_BARS_15M),
              curCfg,
              null,
              [],
              [],
              true
            )
          );
        }
        return evaluateSymbolLiveState(
          profile,
          liveCandles,
          curCfg,
          null,
          [],
          [],
          true,
          bundle.change24hBySymbol[profile.symbol]
        );
      });
      symbolStatesRef.current = nextStates;
      setSymbolStates(nextStates);
      setFeedStatus({
        mode: 'BINANCE_LIVE',
        loading: false,
        lastSyncedAt: bundle.syncedAt,
        error: null,
        syncedSymbols: bundle.syncedCount,
      });

      // Run a paper scan tick against freshly fetched live Binance prices
      executePaperTick(nextStates);
    } catch (err) {
      setFeedStatus((prev) => ({
        ...prev,
        mode: 'BINANCE_LIVE',
        loading: false,
        error: err instanceof Error ? err.message : '网络异常',
      }));
    }
  }, [executePaperTick]);

  useEffect(() => {
    if (dataSource !== 'BINANCE_LIVE') return;
    void syncBinanceLive();
    const timer = window.setInterval(() => {
      void syncBinanceLive();
    }, 20_000);
    return () => window.clearInterval(timer);
  }, [dataSource, syncBinanceLive]);

  // ---------- Paper Trading User Actions (all auto-persist + 1s debounced Supabase upload!) ----------

  const handleToggleAutoPaper = useCallback(
    (enabled: boolean) => {
      const ts = Date.now();
      const cur = paperDocRef.current;
      const nextId = Math.max(cur.next_alert_id || 1, (cur.alerts[0]?.id ?? 0) + 1);
      const alert: PaperAlert = {
        id: nextId,
        created_at: ts,
        event_type: 'AUTO_TOGGLE',
        severity: 'INFO',
        symbol: 'SYSTEM',
        title: enabled ? '自动模拟交易已开启' : '自动模拟交易已暂停',
        message: enabled
          ? '已开启自动托管循环，所有交易变更将自动同步至 Supabase 云端。'
          : '自动开平仓已暂停，您仍可随时手动市价平仓。',
        webhook_status: 'LOCAL_ONLY',
      };
      const nextDoc: PersistedPaperDoc = {
        ...cur,
        updated_at: ts,
        next_alert_id: nextId + 1,
        account: { ...cur.account, auto_enabled: enabled },
        alerts: [alert, ...cur.alerts].slice(0, 100),
      };
      commitPaperDoc(nextDoc, true);
      if (enabled) {
        executePaperTick();
      }
    },
    [commitPaperDoc, executePaperTick]
  );

  const handleUpdatePaperConfig = useCallback(
    (patch: Partial<PaperAccount>) => {
      const ts = Date.now();
      const cur = paperDocRef.current;
      const safePatch = { ...patch };
      if (safePatch.max_position_margin_pct !== undefined) {
        safePatch.max_position_margin_pct = Math.min(20, Math.max(5, safePatch.max_position_margin_pct));
      }
      if (safePatch.max_concurrent_positions !== undefined) {
        safePatch.max_concurrent_positions = Math.min(5, Math.max(1, Math.round(safePatch.max_concurrent_positions)));
      }
      const nextAcct: PaperAccount = { ...cur.account, ...safePatch };
      let nextSnapshots = cur.equity_snapshots;
      if (
        safePatch.initial_balance !== undefined &&
        cur.positions.length === 0 &&
        cur.trades.length === 0
      ) {
        nextAcct.wallet_balance = safePatch.initial_balance;
        nextAcct.daily_start_equity = safePatch.initial_balance;
        nextSnapshots = [
          {
            id: 1,
            timestamp: ts,
            total_equity: safePatch.initial_balance,
            wallet_balance: safePatch.initial_balance,
            unrealized_pnl: 0,
            used_margin: 0,
            open_positions_count: 0,
          },
        ];
      }
      commitPaperDoc(
        {
          ...cur,
          updated_at: ts,
          account: nextAcct,
          equity_snapshots: nextSnapshots,
        },
        true
      );
    },
    [commitPaperDoc]
  );

  const handleResetPaperAccount = useCallback(
    (initialBalance: number) => {
      const cur = paperDocRef.current;
      const fresh = createDefaultPaperDoc(initialBalance, configRef.current, clientIdRef.current);
      // Preserve user's toggle, leverage, fee/slippage & webhook settings across reset
      fresh.account = {
        ...fresh.account,
        auto_enabled: cur.account.auto_enabled,
        leverage: cur.account.leverage,
        risk_per_trade_pct: cur.account.risk_per_trade_pct,
        max_position_margin_pct: Math.min(20, cur.account.max_position_margin_pct),
        max_concurrent_positions: Math.min(5, cur.account.max_concurrent_positions),
        max_daily_loss_pct: cur.account.max_daily_loss_pct,
        taker_fee_rate: cur.account.taker_fee_rate,
        slippage_rate: cur.account.slippage_rate,
        webhook_enabled: cur.account.webhook_enabled,
        webhook_url: cur.account.webhook_url,
        sound_enabled: cur.account.sound_enabled,
        desktop_notify_enabled: cur.account.desktop_notify_enabled,
      };
      fresh.alerts = [
        {
          id: 1,
          created_at: fresh.updated_at,
          event_type: 'ACCOUNT_RESET',
          severity: 'INFO',
          symbol: 'ACCOUNT',
          title: '模拟盘账户已重置',
          message: `虚拟资金池已重置为 $${fresh.account.initial_balance.toFixed(2)} USDT，已同步更新云端状态。`,
          webhook_status: 'LOCAL_ONLY',
        },
      ];
      fresh.next_alert_id = 2;
      lastSeenAlertIdRef.current = 0;
      commitPaperDoc(fresh, true);
    },
    [commitPaperDoc]
  );

  const handlePaperScanNow = useCallback(async () => {
    setPaperBusy('scan');
    try {
      if (dataSource === 'BINANCE_LIVE') {
        await syncBinanceLive();
      } else {
        executePaperTick(undefined, true);
      }
    } finally {
      setPaperBusy(null);
    }
  }, [dataSource, syncBinanceLive, executePaperTick]);

  const handleManualClosePaper = useCallback(
    (positionId: string) => {
      const cur = paperDocRef.current;
      const pos = cur.positions.find((p) => p.id === positionId);
      if (!pos) return;
      const liveSym = symbolStatesRef.current.find((s) => s.profile.symbol === pos.symbol);
      const exitPrice =
        liveSym?.candles15m[liveSym.candles15m.length - 1]?.close ?? pos.mark_price;
      const exitRegime = liveSym?.activeRegime.regime ?? pos.last_observed_regime;

      const { doc } = closePaperPosition(cur, {
        positionId,
        rawExitPrice: exitPrice,
        exitRegime,
        closeReason: '手动市价平仓',
        closeRatio: 1.0,
      });
      commitPaperDoc(doc, true);
    },
    [commitPaperDoc]
  );

  const handleSendTestAlert = useCallback(() => {
    const ts = Date.now();
    const cur = paperDocRef.current;
    const nextId = Math.max(cur.next_alert_id || 1, (cur.alerts[0]?.id ?? 0) + 1);
    const testAlert: PaperAlert = {
      id: nextId,
      created_at: ts,
      event_type: 'TEST_NOTIFICATION',
      severity: 'INFO',
      symbol: 'SYSTEM',
      title: 'AlphaRegime 提醒通道测试',
      message: '桌面弹窗、提示音与远程 Webhook 联动通道已就绪。',
      webhook_status: cur.account.webhook_enabled && cur.account.webhook_url ? 'SENT' : 'LOCAL_ONLY',
    };
    commitPaperDoc(
      {
        ...cur,
        updated_at: ts,
        next_alert_id: nextId + 1,
        alerts: [testAlert, ...cur.alerts].slice(0, 100),
      },
      true
    );
  }, [commitPaperDoc]);

  const handleReplayRecent = useCallback(() => {
    setPaperBusy('replay');
    try {
      const feeds = buildFeedsFromSymbols(symbolStatesRef.current);
      const res = replayRecentLocalPaperWindow(
        paperDocRef.current,
        feeds,
        configRef.current,
        96
      );
      commitPaperDoc(res.doc, true);
    } finally {
      setPaperBusy(null);
    }
  }, [buildFeedsFromSymbols, commitPaperDoc]);

  // ---------- Scanner & Parameter Controls ----------

  const handleChangeDataSource = useCallback((nextMode: DataSourceMode) => {
    setDataSource(nextMode);
    setIsPlaying(false);
    if (nextMode === 'SIMULATED') {
      stepCountRef.current = 0;
      const simStates = buildSimulatedScannerStates(configRef.current);
      symbolStatesRef.current = simStates;
      setSymbolStates(simStates);
      setFeedStatus({
        mode: 'SIMULATED',
        loading: false,
        lastSyncedAt: Date.now(),
        error: null,
        syncedSymbols: SYMBOL_POOL.length,
      });
    }
  }, []);

  const handleConfigChange = useCallback(
    (nextConfig: EngineConfig) => {
      setConfig(nextConfig);
      setSymbolStates((prev) =>
        prev.map((st) =>
          evaluateSymbolLiveState(
            st.profile,
            st.candles15m,
            nextConfig,
            st.position,
            st.closedTrades,
            st.events,
            false,
            st.priceChange24hPct
          )
        )
      );
      // Persist strategy/regime parameters into shared cloud state (1s debounced)
      const cur = paperDocRef.current;
      commitPaperDoc(
        {
          ...cur,
          updated_at: Date.now(),
          engine_config: nextConfig,
        },
        true
      );
    },
    [commitPaperDoc]
  );

  const advanceBars = useCallback(
    (
      barsToAdvance = 1,
      shockTarget?: {
        symbol: string;
        kind: MarketRegime | 'BULL_BREAKOUT' | 'BEAR_BREAKDOWN';
      }
    ) => {
      const baseStep = stepCountRef.current;
      stepCountRef.current = baseStep + barsToAdvance;
      const curCfg = configRef.current;

      setSymbolStates((prevList) => {
        const nextList = prevList.map((st) => {
          let candles15m = [...st.candles15m];
          let position = st.position;
          const closedTrades = [...st.closedTrades];
          const events = [...st.events];
          let eq = curCfg.initialCapital / SYMBOL_POOL.length;

          const isTarget = shockTarget && shockTarget.symbol === st.profile.symbol;

          for (let k = 0; k < barsToAdvance; k++) {
            const last = candles15m[candles15m.length - 1];
            const nextCandle = generateNextLiveCandle(
              last,
              st.profile,
              baseStep + k + 1,
              isTarget ? shockTarget.kind : undefined
            );
            candles15m.push(nextCandle);
            if (candles15m.length > LIVE_HISTORY_BARS_15M + 120) {
              candles15m = candles15m.slice(-LIVE_HISTORY_BARS_15M);
            }

            const candles1h = aggregateCandles(candles15m, 4);
            const candles4h = aggregateCandles(candles15m, 16);
            const macroCandles = curCfg.macroTimeframe === '4H' ? candles4h : candles1h;
            const { snapshots } = evaluateRegimeSeries(
              st.profile.symbol,
              curCfg.macroTimeframe,
              macroCandles,
              curCfg
            );
            const latestSnap = snapshots[snapshots.length - 1];
            const microSeries = computeMicroIndicatorsSeries(
              candles15m.slice(-90),
              curCfg.breakoutLookbackBars
            );
            const micro = microSeries[microSeries.length - 1];
            const prevMicro = microSeries[microSeries.length - 2] ?? null;

            const step = processRouterBar({
              symbol: st.profile.symbol,
              bar: nextCandle,
              micro,
              prevMicro,
              regimeSnap: latestSnap,
              position,
              equity: eq,
              config: curCfg,
              mode: 'DYNAMIC_ROUTER',
              tradeSeq: closedTrades.length + 100 + k,
            });
            position = step.position;
            eq = step.equity;
            if (step.closedTrade) closedTrades.push(step.closedTrade);
            if (step.events.length > 0) events.push(...step.events);
          }

          return evaluateSymbolLiveState(
            st.profile,
            candles15m,
            curCfg,
            position,
            closedTrades,
            events,
            false
          );
        });
        symbolStatesRef.current = nextList;
        return nextList;
      });
    },
    []
  );

  useEffect(() => {
    if (!isPlaying || activeTab !== 'scanner' || dataSource !== 'SIMULATED') return;
    const timer = window.setInterval(() => {
      advanceBars(1);
    }, speedMs);
    return () => window.clearInterval(timer);
  }, [isPlaying, activeTab, dataSource, speedMs, advanceBars]);

  const handleInjectShock = useCallback(
    (symbol: string, kind: MarketRegime | 'BULL_BREAKOUT' | 'BEAR_BREAKDOWN') => {
      if (dataSource === 'BINANCE_LIVE') {
        setDataSource('SIMULATED');
        setFeedStatus({
          mode: 'SIMULATED',
          loading: false,
          lastSyncedAt: Date.now(),
          error: null,
          syncedSymbols: SYMBOL_POOL.length,
        });
      }
      advanceBars(4, { symbol, kind });
    },
    [dataSource, advanceBars]
  );

  const handleResetSim = useCallback(() => {
    setIsPlaying(false);
    stepCountRef.current = 0;
    const simStates = buildSimulatedScannerStates(configRef.current);
    symbolStatesRef.current = simStates;
    setSymbolStates(simStates);
  }, []);

  const selectedState = useMemo(
    () => symbolStates.find((s) => s.profile.symbol === selectedSymbol) ?? symbolStates[0],
    [symbolStates, selectedSymbol]
  );

  const simTime =
    selectedState?.candles15m[selectedState.candles15m.length - 1]?.timestamp ?? Date.now();

  return (
    <div className="min-h-screen bg-[#090c12] text-slate-100 flex flex-col">
      <HeaderBar
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        macroTimeframe={config.macroTimeframe}
        onChangeTimeframe={(tf) => handleConfigChange({ ...config, macroTimeframe: tf })}
        dataSource={dataSource}
        onChangeDataSource={handleChangeDataSource}
        feedStatus={feedStatus}
        onRefreshLive={() => void syncBinanceLive()}
        isPlaying={isPlaying}
        onTogglePlay={() => setIsPlaying((p) => !p)}
        onStepBar={() => advanceBars(1)}
        onResetSim={handleResetSim}
        speedMs={speedMs}
        onChangeSpeed={setSpeedMs}
        paramsOpen={paramsOpen}
        onToggleParams={() => setParamsOpen((v) => !v)}
        simTime={simTime}
        paperState={paperState}
        paperError={null}
        paperBusy={paperBusy !== null}
        onToggleAutoPaper={handleToggleAutoPaper}
        cloudSyncStatus={cloudSyncStatus}
        onSyncNow={() => void syncWithCloud(true)}
      />

      {/* Floating Live Alert Toasts */}
      {toastAlerts.length > 0 && (
        <div className="fixed bottom-4 right-4 z-50 flex flex-col gap-2 max-w-sm w-full pointer-events-none">
          {toastAlerts.map((al) => (
            <div
              key={al.id}
              className={`pointer-events-auto p-3 rounded-xl border shadow-2xl backdrop-blur-md flex items-start gap-2.5 text-xs ${
                al.severity === 'CRITICAL'
                  ? 'bg-rose-950/90 border-rose-500/50 text-rose-100'
                  : al.severity === 'SUCCESS'
                    ? 'bg-emerald-950/90 border-emerald-500/50 text-emerald-100'
                    : 'bg-slate-900/95 border-cyan-500/40 text-slate-100'
              }`}
            >
              <Bell className="w-4 h-4 shrink-0 mt-0.5 text-cyan-300" />
              <div className="flex-1 min-w-0">
                <div className="font-bold">{al.title}</div>
                <div className="text-[11px] opacity-85 mt-0.5 leading-snug">{al.message}</div>
              </div>
              <button
                type="button"
                onClick={() =>
                  setToastAlerts((prev) => prev.filter((item) => item.id !== al.id))
                }
                className="p-0.5 rounded hover:bg-white/10 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}

      <main className="flex-1 max-w-[1680px] w-full mx-auto px-4 lg:px-6 py-5">
        <div className="flex flex-col xl:flex-row items-start gap-5">
          <div className="flex-1 min-w-0 w-full space-y-5">
            {activeTab === 'scanner' && (
              <>
                <ScannerTable
                  symbols={symbolStates}
                  selectedSymbol={selectedState.profile.symbol}
                  onSelectSymbol={setSelectedSymbol}
                  config={config}
                  feedStatus={feedStatus}
                  onRefreshLive={() => void syncBinanceLive()}
                  paperState={paperState}
                  onOpenPaperTab={() => setActiveTab('paper')}
                />
                {selectedState && (
                  <SymbolInspector
                    symbolState={selectedState}
                    config={config}
                    sharedPaperPosition={
                      paperState.positions.find(
                        (p) => p.symbol === selectedState.profile.symbol
                      ) ?? null
                    }
                    sharedAccountEquity={paperState.account.total_equity}
                    onInjectShock={handleInjectShock}
                  />
                )}
              </>
            )}

            {activeTab === 'backtest' && (
              <BacktestView config={config} onApplyConfig={handleConfigChange} />
            )}

            {activeTab === 'paper' && (
              <PaperTradingView
                paperState={paperState}
                backendError={null}
                busyAction={paperBusy}
                cloudSyncStatus={cloudSyncStatus}
                onSyncNow={() => void syncWithCloud(true)}
                onToggleAuto={handleToggleAutoPaper}
                onUpdateConfig={handleUpdatePaperConfig}
                onResetAccount={handleResetPaperAccount}
                onScanNow={() => void handlePaperScanNow()}
                onManualClose={handleManualClosePaper}
                onSendTestAlert={handleSendTestAlert}
                onReplayRecent={handleReplayRecent}
              />
            )}
          </div>

          {paramsOpen && (
            <ParameterPanel
              config={config}
              onChange={handleConfigChange}
              onClose={() => setParamsOpen(false)}
            />
          )}
        </div>
      </main>
    </div>
  );
}
