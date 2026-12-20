import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Bell, RefreshCw, X } from 'lucide-react';
import {
  DEFAULT_LIVE_BARS_15M,
  DEFAULT_MACRO_CLOSED_BARS,
  fetchBrowserMarketBundle,
} from './engine/binanceFeed.ts';
import type { DataSourceMode, LiveFeedStatus } from './engine/binanceFeed.ts';
import {
  aggregateCandles,
  computeMicroIndicatorsSeries,
  getSignalGroupSize,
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
import { createInsufficientDataSnapshot, evaluateRegimeSeries } from './engine/regimeDetector.ts';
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
  saveLocalPaperDoc,
} from './services/paperCloudSync.ts';
import type { CloudSyncStatus } from './services/paperCloudSync.ts';
import { ActiveTab, HeaderBar } from './components/HeaderBar.tsx';
import { ScannerTable } from './components/ScannerTable.tsx';
import { SymbolInspector } from './components/SymbolInspector.tsx';
import { ParameterPanel } from './components/ParameterPanel.tsx';
import { BacktestView } from './components/BacktestView.tsx';
import { PaperTradingView } from './components/PaperTradingView.tsx';

// 5,120 x 15m bars = 1,280 x 1H bars = 320 complete 4H bars (>= 300 bars, full EMA60/ATR60 warmup!)
const SIM_HISTORY_BARS_15M = 5120;

function evaluateSymbolLiveState(
  profile: SymbolProfile,
  candles15m: Candle[],
  config: EngineConfig,
  existingPosition: ActivePosition | null = null,
  existingTrades: ClosedTrade[] = [],
  existingEvents: ExecutionEvent[] = [],
  runInitialWarmupRouter = false,
  override24hChangePct?: number,
  directMacro?: { candles1h?: Candle[]; candles4h?: Candle[] }
): SymbolLiveState {
  const candles1h =
    directMacro?.candles1h && directMacro.candles1h.length > 0
      ? directMacro.candles1h
      : aggregateCandles(candles15m, 4, { dropIncomplete: true });
  const candles4h =
    directMacro?.candles4h && directMacro.candles4h.length > 0
      ? directMacro.candles4h
      : aggregateCandles(candles15m, 16, { dropIncomplete: true });

  const res1h = evaluateRegimeSeries(profile.symbol, '1H', candles1h, config);
  const res4h = evaluateRegimeSeries(profile.symbol, '4H', candles4h, config);

  const fallbackTs = candles15m[candles15m.length - 1]?.timestamp ?? Date.now();
  const regime1h =
    res1h.snapshots[res1h.snapshots.length - 1] ??
    createInsufficientDataSnapshot(profile.symbol, '1H', fallbackTs, config, undefined, candles1h.length);
  const regime4h =
    res4h.snapshots[res4h.snapshots.length - 1] ??
    createInsufficientDataSnapshot(profile.symbol, '4H', fallbackTs, config, undefined, candles4h.length);
  const activeRegime = config.macroTimeframe === '4H' ? regime4h : regime1h;

  let position = existingPosition;
  const closedTrades = [...existingTrades];
  const events = [...existingEvents];

  if (runInitialWarmupRouter && candles15m.length > 160) {
    const sigGroupSize = getSignalGroupSize(config.signalTimeframe);
    const signalCandles = aggregateCandles(candles15m, sigGroupSize);
    const microSeries = computeMicroIndicatorsSeries(signalCandles, config.breakoutLookbackBars);
    const groupSize: 4 | 16 = config.macroTimeframe === '4H' ? 16 : 4;
    const bucketMs = groupSize * 15 * 60 * 1000;
    const macroSnaps = config.macroTimeframe === '4H' ? res4h.snapshots : res1h.snapshots;
    const macroCandles = config.macroTimeframe === '4H' ? candles4h : candles1h;
    const bucketToIdx = new Map<number, number>();
    macroCandles.forEach((mc, idx) => bucketToIdx.set(mc.timestamp, idx));

    let eq = config.initialCapital / SYMBOL_POOL.length;
    let seq = 1;
    let cooldownRemaining = 0;
    const startIdx = Math.max(25, signalCandles.length - Math.max(30, Math.round(120 / sigGroupSize)));
    for (let i = startIdx; i < signalCandles.length; i++) {
      const bar = signalCandles[i];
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
        mode: 'SINGLE_BREAKOUT',
        tradeSeq: seq,
        cooldownBarsRemaining: cooldownRemaining,
      });
      if (!position && step.position) seq++;
      position = step.position;
      eq = step.equity;
      if (cooldownRemaining > 0) cooldownRemaining--;
      if (step.triggeredStopLossCooldown) {
        cooldownRemaining = Math.max(0, Math.round(config.stopLossCooldownBars));
      }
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

function buildSimulatedScannerStates(
  config: EngineConfig,
  runWarmupSignals = false
): SymbolLiveState[] {
  return SYMBOL_POOL.map((profile) => {
    const full = generateMultiRegimeSeries(profile, SIM_HISTORY_BARS_15M);
    return evaluateSymbolLiveState(profile, full, config, null, [], [], runWarmupSignals);
  });
}

async function dispatchBrowserWebhook(url: string, alert: PaperAlert): Promise<void> {
  const clean = url.trim();
  if (!clean) return;
  const text = `[AlphaRegime 模拟盘] ${alert.title}\n标的: ${alert.symbol} | 触发策略: ${alert.strategy_label ?? alert.strategy ?? '系统事件'} | 级别: ${alert.severity}\n${alert.message}`;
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

  // Rule 1 (Hydration Lock): starts strictly `false` until initial Supabase SELECT succeeds.
  // Before `isCloudLoaded === true`, ALL Supabase UPDATE / UPSERT writes are hard-blocked.
  const [isCloudLoaded, setIsCloudLoaded] = useState<boolean>(false);
  const isCloudLoadedRef = useRef<boolean>(false);

  // Read-only initial cache for instant UI paint while waiting for Supabase hydration.
  // NEVER written back to Supabase automatically.
  const [paperDoc, setPaperDoc] = useState<PersistedPaperDoc>(() => {
    const local = loadLocalPaperDoc();
    if (local) return local;
    return createDefaultPaperDoc(10000, DEFAULT_ENGINE_CONFIG, clientIdRef.current, 0);
  });

  const [config, setConfig] = useState<EngineConfig>(() => ({
    ...DEFAULT_ENGINE_CONFIG,
    ...paperDoc.engine_config,
  }));
  const configDirtyRef = useRef<boolean>(false);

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
  const localToastIdRef = useRef<number>(900_000);

  const [cloudSyncStatus, setCloudSyncStatus] = useState<CloudSyncStatus>({
    kind: 'HYDRATING',
    label: '云端加载中...',
    detail: '初始化加载锁已生效：正在从 Supabase 读取最新状态，加载完成前禁止任何写入',
    lastSyncedAt: null,
    lastDirection: 'NONE',
  });
  const [cloudHydrationError, setCloudHydrationError] = useState<string | null>(null);

  // Boot placeholder MUST NOT generate fake signals or positions before live feed connects!
  const [symbolStates, setSymbolStates] = useState<SymbolLiveState[]>(() =>
    buildSimulatedScannerStates(config, false)
  );

  // Refs for stable async callbacks without stale closures
  const configRef = useRef<EngineConfig>(config);
  configRef.current = config;
  const paperDocRef = useRef<PersistedPaperDoc>(paperDoc);
  paperDocRef.current = paperDoc;
  const symbolStatesRef = useRef<SymbolLiveState[]>(symbolStates);
  symbolStatesRef.current = symbolStates;
  const dataSourceRef = useRef<DataSourceMode>(dataSource);
  dataSourceRef.current = dataSource;
  const feedStatusRef = useRef<LiveFeedStatus>(feedStatus);
  feedStatusRef.current = feedStatus;
  const candles5mBySymbolRef = useRef<Record<string, Candle[]>>({});
  const candles1hBySymbolRef = useRef<Record<string, Candle[]>>({});
  const candles4hBySymbolRef = useRef<Record<string, Candle[]>>({});
  const cloudPullBusyRef = useRef<boolean>(false);
  const cloudWriteBusyRef = useRef<boolean>(false);

  const isFallbackSimulated =
    dataSource === 'BINANCE_LIVE' &&
    (Boolean(feedStatus.error) || feedStatus.syncedSymbols === 0);
  const isNonLiveData = dataSource === 'SIMULATED' || isFallbackSimulated;

  const paperState = useMemo(() => buildPaperStateResponse(paperDoc), [paperDoc]);

  const hasUnsavedEngineConfig = useMemo(
    () =>
      JSON.stringify({ ...DEFAULT_ENGINE_CONFIG, ...config }) !==
      JSON.stringify({ ...DEFAULT_ENGINE_CONFIG, ...paperDoc.engine_config }),
    [config, paperDoc.engine_config]
  );

  // Local transient toast (never persisted to Supabase)
  const pushUiToast = useCallback(
    (
      eventType: string,
      title: string,
      message: string,
      severity: PaperAlert['severity'] = 'INFO'
    ) => {
      const id = ++localToastIdRef.current;
      const toast: PaperAlert = {
        id,
        created_at: Date.now(),
        event_type: eventType,
        severity,
        symbol: 'SYSTEM',
        title,
        message,
        webhook_status: 'LOCAL_ONLY',
      };
      setToastAlerts((prev) => [toast, ...prev].slice(0, 4));
      window.setTimeout(() => {
        setToastAlerts((prev) => prev.filter((item) => item.id !== id));
      }, 7000);
    },
    []
  );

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

  // Overwrite frontend state directly with authoritative cloud snapshot (READ-ONLY adoption, never pushes back)
  const adoptCloudDoc = useCallback((cloudDoc: PersistedPaperDoc, forceSyncConfig = false) => {
    paperDocRef.current = cloudDoc;
    setPaperDoc(cloudDoc);
    saveLocalPaperDoc(cloudDoc);
    lastSeenAlertIdRef.current = Math.max(
      lastSeenAlertIdRef.current,
      cloudDoc.alerts[0]?.id ?? 0
    );
    if (cloudDoc.engine_config && (forceSyncConfig || !configDirtyRef.current)) {
      const mergedCfg = { ...DEFAULT_ENGINE_CONFIG, ...cloudDoc.engine_config };
      configDirtyRef.current = false;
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
            st.priceChange24hPct,
            dataSourceRef.current === 'BINANCE_LIVE'
              ? {
                  candles1h: candles1hBySymbolRef.current[st.profile.symbol] ?? st.candles1h,
                  candles4h: candles4hBySymbolRef.current[st.profile.symbol] ?? st.candles4h,
                }
              : undefined
          )
        )
      );
    }
  }, []);

  // Rule 1 + Rule 3: Pure READ-ONLY SELECT pull from Supabase (used on startup, 15s poll, and "立即同步").
  // NEVER executes INSERT / UPDATE / UPSERT under any circumstances!
  const pullCloudReadOnly = useCallback(async () => {
    if (cloudPullBusyRef.current) return;
    cloudPullBusyRef.current = true;
    if (!isCloudLoadedRef.current) {
      setCloudHydrationError(null);
    }
    setCloudSyncStatus((prev) => ({
      ...prev,
      kind: isCloudLoadedRef.current ? 'SYNCING' : 'HYDRATING',
      label: isCloudLoadedRef.current ? '拉取云端中...' : '云端加载中...',
    }));

    try {
      const pull = await pullPaperStateFromCloud(clientIdRef.current);
      if (!pull.ok) {
        // Keep isCloudLoadedRef unchanged (stays false if initial hydration failed -> writes stay locked!)
        if (!isCloudLoadedRef.current) {
          setCloudHydrationError(pull.status.detail ?? pull.status.label);
        }
        setCloudSyncStatus(pull.status);
        return;
      }

      const isInitialHydration = !isCloudLoadedRef.current;
      if (pull.cloudDoc) {
        adoptCloudDoc(pull.cloudDoc, isInitialHydration);
      }

      // Unlock Hydration Lock ONLY after Supabase SELECT succeeded
      isCloudLoadedRef.current = true;
      setIsCloudLoaded(true);
      setCloudHydrationError(null);
      setCloudSyncStatus({
        kind: 'SYNCED',
        label: '云端只读同步中',
        detail: null,
        lastSyncedAt: Date.now(),
        lastDirection: 'PULL',
      });
    } finally {
      cloudPullBusyRef.current = false;
    }
  }, [adoptCloudDoc]);

  // Rule 3: Default frontend mode is READ-ONLY PULL on mount + every 15s (zero background writes!).
  useEffect(() => {
    void pullCloudReadOnly();
    const pollTimer = window.setInterval(() => {
      if (cloudWriteBusyRef.current) return;
      void pullCloudReadOnly();
    }, 15_000);
    return () => {
      window.clearInterval(pollTimer);
    };
  }, [pullCloudReadOnly]);

  // Rule 1 + Rule 2 + Rule 3: Centralized guarded cloud write for EXPLICIT user button clicks ONLY.
  // 1. Enforces Hydration Lock (`isCloudLoaded === true`).
  // 2. Runs live pre-write SELECT & Anti-Overwrite Guard (`scan_count`, `trades`, `updated_at`) inside `pushPaperStateToCloud`.
  // 3. If blocked by guard, aborts write and immediately overwrites/refreshes frontend UI with latest cloud data!
  const executeTargetedCloudWrite = useCallback(
    async (
      actionTag: string,
      buildNextDoc: (currentDoc: PersistedPaperDoc, nowTs: number) => PersistedPaperDoc | null,
      options: {
        allowConfirmedReset?: boolean;
        successTitle?: string;
        successMessage?: string;
      } = {}
    ): Promise<boolean> => {
      if (!isCloudLoadedRef.current) {
        const msg = '初始化加载锁生效：正在等待首次 Supabase 读取完成，已禁止写入操作。';
        setCloudSyncStatus((prev) => ({
          ...prev,
          kind: 'GUARD_BLOCKED',
          label: '加载锁拦截写入',
          detail: msg,
        }));
        pushUiToast('HYDRATION_LOCK', '已拦截写入 (初始化加载锁)', msg, 'CRITICAL');
        return false;
      }

      if (cloudWriteBusyRef.current) return false;
      cloudWriteBusyRef.current = true;
      setPaperBusy(actionTag);
      setCloudSyncStatus((prev) => ({
        ...prev,
        kind: 'SYNCING',
        label: '校验并写入云端...',
      }));

      try {
        const baseDoc = paperDocRef.current;
        const baseUpdatedAt = baseDoc.updated_at || 0;
        const nowTs = Math.max(Date.now(), baseUpdatedAt + 1);
        const candidate = buildNextDoc(baseDoc, nowTs);
        if (!candidate) {
          setCloudSyncStatus({
            kind: 'SYNCED',
            label: '云端只读同步中',
            detail: null,
            lastSyncedAt: Date.now(),
            lastDirection: 'PULL',
          });
          return false;
        }

        const tagged: PersistedPaperDoc = {
          ...candidate,
          updated_at: Math.max(candidate.updated_at || nowTs, baseUpdatedAt + 1),
          client_id: clientIdRef.current,
        };
        recomputeAccountDerived(tagged);

        const res = await pushPaperStateToCloud(tagged, {
          isCloudLoaded: isCloudLoadedRef.current,
          baseUpdatedAt,
          allowConfirmedReset: Boolean(options.allowConfirmedReset),
          clientId: clientIdRef.current,
        });

        if (!res.ok) {
          if (res.blocked && res.latestCloudDoc) {
            // Rule 2: Overwrite frontend UI with latest cloud data immediately when write is blocked!
            adoptCloudDoc(res.latestCloudDoc, false);
            pushUiToast(
              res.blockReason ?? 'GUARD_BLOCKED',
              '防倒退校验已拦截本次写入',
              res.status.detail ?? '检测到云端数据更新，已改用云端最新数据刷新界面，请确认后重试。',
              'CRITICAL'
            );
          } else {
            pushUiToast(
              'CLOUD_WRITE_FAILED',
              '云端定向更新失败',
              res.status.detail ?? res.status.label,
              'CRITICAL'
            );
          }
          setCloudSyncStatus(res.status);
          return false;
        }

        const committed = res.writtenDoc ?? tagged;
        paperDocRef.current = committed;
        setPaperDoc(committed);
        saveLocalPaperDoc(committed);
        notifyNewAlerts(committed);
        setCloudSyncStatus(res.status);

        if (options.successTitle && options.successMessage) {
          pushUiToast('CLOUD_UPDATE_OK', options.successTitle, options.successMessage, 'SUCCESS');
        }
        return true;
      } finally {
        cloudWriteBusyRef.current = false;
        setPaperBusy(null);
      }
    },
    [adoptCloudDoc, notifyNewAlerts, pushUiToast]
  );

  // Helper: convert current scanner SymbolLiveState[] into MarketFeedInput[] (including 5m wick bars + direct 1H/4H macro klines)
  const buildFeedsFromSymbols = useCallback(
    (states: SymbolLiveState[]): MarketFeedInput[] =>
      states.map((st) => {
        const candles5m =
          dataSourceRef.current === 'BINANCE_LIVE'
            ? candles5mBySymbolRef.current[st.profile.symbol]
            : undefined;
        const latest5mClose =
          candles5m && candles5m.length > 0 ? candles5m[candles5m.length - 1].close : undefined;
        return {
          symbol: st.profile.symbol,
          markPrice:
            latest5mClose ??
            st.candles15m[st.candles15m.length - 1]?.close ??
            st.profile.basePrice,
          candles15m: st.candles15m,
          candles5m,
          candles1h: st.candles1h,
          candles4h: st.candles4h,
          activeRegime: st.activeRegime,
        };
      }),
    []
  );

  // Live Exchange Scanner sync (every 20s) via Vercel hkg1 proxy (`/api/market-bundle`) with Binance->OKX failover.
  // Rule 3: NEVER triggers auto paper trading or writes to Supabase on timer/render!
  // Fallback guard: on error, NEVER generates fake signals or writes fallback placeholder prices to cloud!
  const syncBinanceLive = useCallback(async (): Promise<SymbolLiveState[] | null> => {
    setFeedStatus((prev) => ({
      ...prev,
      mode: 'BINANCE_LIVE',
      loading: true,
      error: null,
    }));
    try {
      const bundle = await fetchBrowserMarketBundle(SYMBOL_POOL, DEFAULT_LIVE_BARS_15M, {
        includeMacro: true,
        macroBars: DEFAULT_MACRO_CLOSED_BARS,
      });
      if (bundle.syncedCount === 0) {
        throw new Error('无法获取任何 Binance / OKX 永续标的');
      }
      if (bundle.candles5mBySymbol) {
        candles5mBySymbolRef.current = {
          ...candles5mBySymbolRef.current,
          ...bundle.candles5mBySymbol,
        };
      }
      if (bundle.candles1hBySymbol) {
        candles1hBySymbolRef.current = {
          ...candles1hBySymbolRef.current,
          ...bundle.candles1hBySymbol,
        };
      }
      if (bundle.candles4hBySymbol) {
        candles4hBySymbolRef.current = {
          ...candles4hBySymbolRef.current,
          ...bundle.candles4hBySymbol,
        };
      }
      const curCfg = configRef.current;
      const nextStates = SYMBOL_POOL.map((profile) => {
        const liveCandles = bundle.candlesBySymbol[profile.symbol];
        const prevSt = symbolStatesRef.current.find((s) => s.profile.symbol === profile.symbol);
        if (!liveCandles) {
          // Never fabricate fake positions/signals for a missing symbol
          return (
            prevSt ??
            evaluateSymbolLiveState(
              profile,
              generateMultiRegimeSeries(profile, SIM_HISTORY_BARS_15M),
              curCfg,
              null,
              [],
              [],
              false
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
          false,
          bundle.change24hBySymbol[profile.symbol],
          {
            candles1h: bundle.candles1hBySymbol?.[profile.symbol],
            candles4h: bundle.candles4hBySymbol?.[profile.symbol],
          }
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
        exchangeSource: bundle.exchangeSource,
        transport: bundle.transport,
      });
      return nextStates;
    } catch (err) {
      setFeedStatus((prev) => ({
        ...prev,
        mode: 'BINANCE_LIVE',
        loading: false,
        error: err instanceof Error ? err.message : '网络异常',
      }));
      return null;
    }
  }, []);

  useEffect(() => {
    if (dataSource !== 'BINANCE_LIVE') return;
    void syncBinanceLive();
    const timer = window.setInterval(() => {
      void syncBinanceLive();
    }, 20_000);
    return () => window.clearInterval(timer);
  }, [dataSource, syncBinanceLive]);

  // ---------- Explicit User Button Actions (ONLY authorized paths to update Supabase!) ----------

  const handleToggleAutoPaper = useCallback(
    (enabled: boolean) => {
      void executeTargetedCloudWrite('toggle-auto', (cur, ts) => {
        const nextId = Math.max(cur.next_alert_id || 1, (cur.alerts[0]?.id ?? 0) + 1);
        const alert: PaperAlert = {
          id: nextId,
          created_at: ts,
          event_type: 'AUTO_TOGGLE',
          severity: 'INFO',
          symbol: 'SYSTEM',
          strategy: 'SYSTEM_CONTROL',
          strategy_label: '系统控制',
          title: enabled ? '自动模拟交易已开启' : '自动模拟交易已暂停',
          message: enabled
            ? '云端 24H 自动托管已开启（由 GitHub Actions 每 5 分钟扫描执行，前端保持只读同步防冲突）。'
            : '自动开仓已暂停，您仍可随时在界面手动市价平仓。',
          webhook_status: 'LOCAL_ONLY',
        };
        return {
          ...cur,
          updated_at: ts,
          next_alert_id: nextId + 1,
          account: { ...cur.account, auto_enabled: enabled },
          alerts: [alert, ...cur.alerts].slice(0, 100),
        };
      });
    },
    [executeTargetedCloudWrite]
  );

  const handleUpdatePaperConfig = useCallback(
    (patch: Partial<PaperAccount>, noticeText?: string) => {
      void executeTargetedCloudWrite(
        'update-config',
        (cur, ts) => {
          const safePatch = { ...patch };
          if (safePatch.max_position_margin_pct !== undefined) {
            safePatch.max_position_margin_pct = Math.min(20, Math.max(5, safePatch.max_position_margin_pct));
          }
          if (safePatch.max_concurrent_positions !== undefined) {
            safePatch.max_concurrent_positions = 0; // Total concurrent positions is unlimited
          }
          if (safePatch.max_same_side_positions !== undefined) {
            safePatch.max_same_side_positions = Math.max(
              1,
              Math.min(10, Math.round(safePatch.max_same_side_positions))
            );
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
          return {
            ...cur,
            updated_at: ts,
            account: nextAcct,
            equity_snapshots: nextSnapshots,
          };
        },
        {
          successTitle: '定向配置已同步云端',
          successMessage: noticeText ?? '账户风控/通知配置已校验通过并保存至 Supabase。',
        }
      );
    },
    [executeTargetedCloudWrite]
  );

  // Rule 3: ONLY explicit click on "重置模拟盘" + secondary confirmation (`confirmedReset === true`)
  // is allowed to clear `trades` and reset balance!
  const handleResetPaperAccount = useCallback(
    (initialBalance: number, confirmedReset: boolean) => {
      if (!confirmedReset) {
        pushUiToast(
          'RESET_BLOCKED',
          '重置操作已拦截',
          '必须在二次确认弹窗中主动确认后，才允许清空成交历史并重置余额。',
          'CRITICAL'
        );
        return;
      }
      void executeTargetedCloudWrite(
        'reset-account',
        (cur, ts) => {
          const fresh = createDefaultPaperDoc(initialBalance, configRef.current, clientIdRef.current, ts);
          fresh.reset_epoch = (cur.reset_epoch || 0) + 1;
          // Preserve user's toggle, leverage, fee/slippage & webhook settings across reset
          fresh.account = {
            ...fresh.account,
            auto_enabled: cur.account.auto_enabled,
            leverage: cur.account.leverage,
            risk_per_trade_pct: cur.account.risk_per_trade_pct,
            max_position_margin_pct: Math.min(20, cur.account.max_position_margin_pct),
            max_concurrent_positions: 0,
            max_same_side_positions: cur.account.max_same_side_positions ?? 3,
            max_daily_loss_pct: cur.account.max_daily_loss_pct,
            taker_fee_rate: cur.account.taker_fee_rate,
            maker_fee_rate: cur.account.maker_fee_rate,
            slippage_rate: cur.account.slippage_rate,
            webhook_enabled: cur.account.webhook_enabled,
            webhook_url: cur.account.webhook_url,
            sound_enabled: cur.account.sound_enabled,
            desktop_notify_enabled: cur.account.desktop_notify_enabled,
          };
          fresh.alerts = [
            {
              id: 1,
              created_at: ts,
              event_type: 'ACCOUNT_RESET',
              severity: 'INFO',
              symbol: 'ACCOUNT',
              strategy: 'SYSTEM_CONTROL',
              strategy_label: '系统控制',
              title: '模拟盘账户已重置 (二次确认)',
              message: `虚拟资金池已重置为 $${fresh.account.initial_balance.toFixed(2)} USDT，已清空成交历史并同步云端。`,
              webhook_status: 'LOCAL_ONLY',
            },
          ];
          fresh.next_alert_id = 2;
          lastSeenAlertIdRef.current = 0;
          return fresh;
        },
        {
          allowConfirmedReset: true,
          successTitle: '模拟盘已重置',
          successMessage: `余额已重置为 $${initialBalance.toLocaleString()} USDT 并同步 Supabase。`,
        }
      );
    },
    [executeTargetedCloudWrite, pushUiToast]
  );

  // Explicit manual "立即扫描实盘" button click (never triggered by timers, strictly blocked during simulated/fallback mode!)
  const handlePaperScanNow = useCallback(async () => {
    if (!isCloudLoadedRef.current) {
      pushUiToast(
        'HYDRATION_LOCK',
        '已拦截手动扫描 (初始化加载锁)',
        '正在等待首次 Supabase 读取完成，请稍候再试。',
        'CRITICAL'
      );
      return;
    }
    if (dataSourceRef.current !== 'BINANCE_LIVE') {
      pushUiToast(
        'FALLBACK_WRITE_BLOCKED',
        '已拦截云端写入 (当前为模拟压测数据)',
        '当前处于模拟压测模式（非实时行情），禁止基于模拟数据产生信号或写入云端模拟盘；请先切回「实盘」模式。',
        'CRITICAL'
      );
      return;
    }
    setPaperBusy('scan');
    let list: SymbolLiveState[] | null = null;
    try {
      list = await syncBinanceLive();
    } finally {
      setPaperBusy(null);
    }

    // Strict fallback guard: if live fetch failed, NEVER scan or write simulated placeholder prices to Supabase!
    if (!list || list.length === 0) {
      pushUiToast(
        'FALLBACK_WRITE_BLOCKED',
        '已拦截信号扫描与云端写入',
        '实时行情同步失败，当前为模拟回退数据（非实时行情），已禁止产生开仓信号及向云端模拟盘写入任何成交或状态。',
        'CRITICAL'
      );
      return;
    }

    await executeTargetedCloudWrite('scan', (cur, ts) => {
      const feeds = buildFeedsFromSymbols(list);
      const res = runLocalPaperScanCycle(cur, feeds, configRef.current, ts);
      res.doc.updated_at = ts;
      return res.doc;
    });
  }, [syncBinanceLive, buildFeedsFromSymbols, executeTargetedCloudWrite, pushUiToast]);

  const handleManualClosePaper = useCallback(
    (positionId: string) => {
      const fs = feedStatusRef.current;
      const fallbackBlocked =
        dataSourceRef.current !== 'BINANCE_LIVE' ||
        Boolean(fs.error) ||
        fs.syncedSymbols === 0;
      if (fallbackBlocked) {
        pushUiToast(
          'FALLBACK_WRITE_BLOCKED',
          '已拦截手动平仓写入 (非实时行情)',
          '当前行情处于模拟/回退状态，禁止使用模拟占位价格结算并写入云端模拟盘，请先恢复实时行情后重试。',
          'CRITICAL'
        );
        return;
      }
      void executeTargetedCloudWrite('manual-close', (cur, ts) => {
        const pos = cur.positions.find((p) => p.id === positionId);
        if (!pos) return null;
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
          timestampMs: ts,
        });
        doc.updated_at = ts;
        return doc;
      });
    },
    [executeTargetedCloudWrite, pushUiToast]
  );

  const handleSendTestAlert = useCallback(() => {
    void executeTargetedCloudWrite('test-alert', (cur, ts) => {
      const nextId = Math.max(cur.next_alert_id || 1, (cur.alerts[0]?.id ?? 0) + 1);
      const testAlert: PaperAlert = {
        id: nextId,
        created_at: ts,
        event_type: 'TEST_NOTIFICATION',
        severity: 'INFO',
        symbol: 'SYSTEM',
        strategy: 'SYSTEM_CONTROL',
        strategy_label: '系统控制',
        title: 'AlphaRegime 提醒通道测试',
        message: '桌面弹窗、提示音与远程 Webhook 联动通道已就绪。',
        webhook_status: cur.account.webhook_enabled && cur.account.webhook_url ? 'SENT' : 'LOCAL_ONLY',
      };
      return {
        ...cur,
        updated_at: ts,
        next_alert_id: nextId + 1,
        alerts: [testAlert, ...cur.alerts].slice(0, 100),
      };
    });
  }, [executeTargetedCloudWrite]);

  const handleReplayRecent = useCallback(() => {
    const fs = feedStatusRef.current;
    const fallbackBlocked =
      dataSourceRef.current !== 'BINANCE_LIVE' ||
      Boolean(fs.error) ||
      fs.syncedSymbols === 0;
    if (fallbackBlocked) {
      pushUiToast(
        'FALLBACK_WRITE_BLOCKED',
        '已拦截托管演练写入 (非实时行情)',
        '当前行情处于模拟/回退状态，禁止基于假数据产生信号或写入云端模拟盘，请先恢复实时行情。',
        'CRITICAL'
      );
      return;
    }
    void executeTargetedCloudWrite('replay', (cur, ts) => {
      const feeds = buildFeedsFromSymbols(symbolStatesRef.current);
      const res = replayRecentLocalPaperWindow(cur, feeds, configRef.current, 96);
      res.doc.updated_at = ts;
      return res.doc;
    });
  }, [buildFeedsFromSymbols, executeTargetedCloudWrite, pushUiToast]);

  // ---------- Scanner & Parameter Controls (Local preview; explicit button saves to cloud!) ----------

  const handleChangeDataSource = useCallback((nextMode: DataSourceMode) => {
    setDataSource(nextMode);
    setIsPlaying(false);
    if (nextMode === 'SIMULATED') {
      stepCountRef.current = 0;
      const simStates = buildSimulatedScannerStates(configRef.current, true);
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

  // Adjusting sliders/timeframe updates local scanner & backtest preview ONLY (zero Supabase write!)
  const handleConfigChange = useCallback((nextConfig: EngineConfig) => {
    configDirtyRef.current = true;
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
          st.priceChange24hPct,
          dataSourceRef.current === 'BINANCE_LIVE'
            ? {
                candles1h: candles1hBySymbolRef.current[st.profile.symbol] ?? st.candles1h,
                candles4h: candles4hBySymbolRef.current[st.profile.symbol] ?? st.candles4h,
              }
            : undefined
        )
      )
    );
  }, []);

  // Explicit "保存策略参数到云端" button click -> targeted engine_config + Maker/Taker fee update through guards!
  const handleSaveEngineConfigToCloud = useCallback(async () => {
    const ok = await executeTargetedCloudWrite(
      'save-engine-config',
      (cur, ts) => ({
        ...cur,
        updated_at: ts,
        account: {
          ...cur.account,
          maker_fee_rate: configRef.current.makerFeeRate ?? 0.0002,
          taker_fee_rate: configRef.current.takerFeeRate ?? 0.0005,
          slippage_rate: configRef.current.slippageRate ?? 0.0003,
        },
        engine_config: { ...configRef.current },
      }),
      {
        successTitle: '策略与费率参数已保存至云端',
        successMessage: `Maker ${((configRef.current.makerFeeRate ?? 0.0002) * 100).toFixed(2)}% / Taker ${(configRef.current.takerFeeRate * 100).toFixed(2)}% 与策略参数已同步至 Supabase。`,
      }
    );
    if (ok) {
      configDirtyRef.current = false;
    }
  }, [executeTargetedCloudWrite]);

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
            if (candles15m.length > SIM_HISTORY_BARS_15M + 128) {
              candles15m = candles15m.slice(-SIM_HISTORY_BARS_15M);
            }

            const candles1h = aggregateCandles(candles15m, 4, { dropIncomplete: true });
            const candles4h = aggregateCandles(candles15m, 16, { dropIncomplete: true });
            const macroCandles = curCfg.macroTimeframe === '4H' ? candles4h : candles1h;
            const { snapshots } = evaluateRegimeSeries(
              st.profile.symbol,
              curCfg.macroTimeframe,
              macroCandles,
              curCfg
            );
            const latestSnap =
              snapshots[snapshots.length - 1] ??
              createInsufficientDataSnapshot(
                st.profile.symbol,
                curCfg.macroTimeframe,
                nextCandle.timestamp,
                curCfg,
                undefined,
                macroCandles.length
              );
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
              mode: 'SINGLE_BREAKOUT',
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
    const simStates = buildSimulatedScannerStates(configRef.current, true);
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
        signalTimeframe={config.signalTimeframe || '15m'}
        onChangeTimeframe={(tf) => handleConfigChange({ ...config, macroTimeframe: tf })}
        dataSource={dataSource}
        onChangeDataSource={handleChangeDataSource}
        feedStatus={feedStatus}
        isNonLiveData={isNonLiveData}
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
        isCloudLoaded={isCloudLoaded}
        cloudHydrationError={cloudHydrationError}
        onToggleAutoPaper={handleToggleAutoPaper}
        cloudSyncStatus={cloudSyncStatus}
        onSyncNow={() => void pullCloudReadOnly()}
      />

      {/* Persistent Prominent Non-Live / Fallback Warning Banner */}
      {isNonLiveData && (
        <div
          data-testid="simulated-data-banner"
          className={`border-b px-4 lg:px-6 py-2.5 text-xs ${
            feedStatus.error
              ? 'bg-rose-950/85 border-rose-500/50 text-rose-100'
              : 'bg-amber-950/80 border-amber-500/45 text-amber-100'
          }`}
        >
          <div className="max-w-[1680px] mx-auto flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex items-center gap-2 min-w-0">
              <AlertTriangle
                className={`w-4 h-4 shrink-0 ${
                  feedStatus.error ? 'text-rose-400' : 'text-amber-400'
                }`}
              />
              <span className="font-bold whitespace-nowrap">
                当前为模拟数据，非实时行情
              </span>
              <span className="opacity-90 truncate sm:whitespace-normal">
                {feedStatus.error
                  ? `实时行情同步失败（${feedStatus.error}），已回退至本地基准占位行情，且已自动禁止基于模拟数据产生开仓信号或向云端模拟盘写入任何成交与状态。`
                  : dataSource === 'SIMULATED'
                    ? '当前处于多态压力测试模式，仅供状态机演示与冲击压测，不会写入云端模拟盘。'
                    : '正在连接实盘行情接口，当前暂展示基准占位数据（已禁止信号与写入）。'}
              </span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {dataSource === 'SIMULATED' ? (
                <button
                  type="button"
                  onClick={() => handleChangeDataSource('BINANCE_LIVE')}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-emerald-500/20 border border-emerald-400/50 text-emerald-200 hover:bg-emerald-500/30 font-semibold cursor-pointer"
                >
                  切回实盘行情
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void syncBinanceLive()}
                  disabled={feedStatus.loading}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-white/10 border border-white/25 hover:bg-white/20 font-semibold cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3 h-3 ${feedStatus.loading ? 'animate-spin' : ''}`} />
                  <span>{feedStatus.loading ? '重连中...' : '重试实时行情'}</span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}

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
                  isNonLiveData={isNonLiveData}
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
                isCloudLoaded={isCloudLoaded}
                cloudHydrationError={cloudHydrationError}
                isNonLiveData={isNonLiveData}
                signalTimeframe={config.signalTimeframe || '15m'}
                cloudSyncStatus={cloudSyncStatus}
                onSyncNow={() => void pullCloudReadOnly()}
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
              hasUnsavedCloudChanges={hasUnsavedEngineConfig}
              canSaveToCloud={isCloudLoaded && paperBusy === null}
              savingToCloud={paperBusy === 'save-engine-config'}
              onSaveToCloud={() => void handleSaveEngineConfigToCloud()}
            />
          )}
        </div>
      </main>
    </div>
  );
}
