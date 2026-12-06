import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Bell, X } from 'lucide-react';
import { fetchBinancePerpBundle } from './engine/binanceFeed.ts';
import type { DataSourceMode, LiveFeedStatus } from './engine/binanceFeed.ts';
import {
  aggregateCandles,
  computeMicroIndicatorsSeries,
} from './engine/indicators.ts';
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
  fetchPaperState,
  manualClosePaperPosition,
  playAlertSound,
  replayRecentWindow,
  resetPaperAccount,
  sendDesktopNotification,
  sendTestAlert,
  syncEngineConfigToBackend,
  toggleAutoPaper,
  triggerScanNow,
  updatePaperConfig,
} from './services/paperApi.ts';
import type { PaperAccount, PaperAlert, PaperStateResponse } from './services/paperApi.ts';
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

export default function App() {
  const [config, setConfig] = useState<EngineConfig>({ ...DEFAULT_ENGINE_CONFIG });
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
  const configRef = useRef<EngineConfig>(config);
  configRef.current = config;

  // Auto Paper Trading backend state + alert toast queue
  const [paperState, setPaperState] = useState<PaperStateResponse | null>(null);
  const [paperError, setPaperError] = useState<string | null>(null);
  const [paperBusy, setPaperBusy] = useState<string | null>(null);
  const [toastAlerts, setToastAlerts] = useState<PaperAlert[]>([]);
  const lastSeenAlertIdRef = useRef<number | null>(null);

  const [symbolStates, setSymbolStates] = useState<SymbolLiveState[]>(() =>
    buildSimulatedScannerStates(DEFAULT_ENGINE_CONFIG)
  );

  // Process incoming Paper Trading state & trigger Desktop Popup + Sound on newly arrived backend alerts
  const applyPaperState = useCallback((next: PaperStateResponse) => {
    setPaperState(next);
    setPaperError(null);

    const incomingAlerts = next.alerts ?? [];
    if (incomingAlerts.length === 0) return;

    const newestId = incomingAlerts[0].id;
    if (lastSeenAlertIdRef.current === null) {
      lastSeenAlertIdRef.current = newestId;
      return;
    }

    if (newestId > lastSeenAlertIdRef.current) {
      const fresh = incomingAlerts
        .filter((a) => a.id > (lastSeenAlertIdRef.current ?? 0))
        .reverse();
      lastSeenAlertIdRef.current = newestId;

      if (fresh.length > 0) {
        const latest = fresh[fresh.length - 1];
        if (next.account.sound_enabled) {
          playAlertSound(latest.severity);
        }
        if (next.account.desktop_notify_enabled) {
          sendDesktopNotification(latest.title, latest.message);
        }
        setToastAlerts((prev) => [...fresh.slice(-3), ...prev].slice(0, 4));
        window.setTimeout(() => {
          setToastAlerts((prev) => prev.filter((item) => !fresh.some((f) => f.id === item.id)));
        }, 7000);
      }
    }
  }, []);

  // Poll backend Auto Paper Trading state every 3.5 seconds
  const pollPaperState = useCallback(async () => {
    try {
      const st = await fetchPaperState();
      applyPaperState(st);
    } catch (err) {
      setPaperError(err instanceof Error ? err.message : '后端连接失败');
    }
  }, [applyPaperState]);

  useEffect(() => {
    void pollPaperState();
    const timer = window.setInterval(() => {
      void pollPaperState();
    }, 3500);
    return () => window.clearInterval(timer);
  }, [pollPaperState]);

  // Paper Trading user actions
  const handleToggleAutoPaper = useCallback(
    async (enabled: boolean) => {
      setPaperBusy('toggle');
      try {
        const st = await toggleAutoPaper(enabled);
        applyPaperState(st);
      } catch (err) {
        setPaperError(err instanceof Error ? err.message : '切换失败');
      } finally {
        setPaperBusy(null);
      }
    },
    [applyPaperState]
  );

  const handleUpdatePaperConfig = useCallback(
    async (patch: Partial<PaperAccount>) => {
      try {
        const st = await updatePaperConfig(patch);
        applyPaperState(st);
      } catch (err) {
        setPaperError(err instanceof Error ? err.message : '更新参数失败');
      }
    },
    [applyPaperState]
  );

  const handleResetPaperAccount = useCallback(
    async (initialBalance: number) => {
      setPaperBusy('reset');
      try {
        const st = await resetPaperAccount(initialBalance);
        lastSeenAlertIdRef.current = st.alerts[0]?.id ?? 0;
        applyPaperState(st);
      } catch (err) {
        setPaperError(err instanceof Error ? err.message : '重置失败');
      } finally {
        setPaperBusy(null);
      }
    },
    [applyPaperState]
  );

  const handlePaperScanNow = useCallback(async () => {
    setPaperBusy('scan');
    try {
      const st = await triggerScanNow();
      applyPaperState(st);
    } catch (err) {
      setPaperError(err instanceof Error ? err.message : '扫描失败');
    } finally {
      setPaperBusy(null);
    }
  }, [applyPaperState]);

  const handleManualClosePaper = useCallback(
    async (positionId: string) => {
      setPaperBusy('close');
      try {
        const st = await manualClosePaperPosition(positionId);
        applyPaperState(st);
      } catch (err) {
        setPaperError(err instanceof Error ? err.message : '平仓失败');
      } finally {
        setPaperBusy(null);
      }
    },
    [applyPaperState]
  );

  const handleSendTestAlert = useCallback(async () => {
    try {
      await sendTestAlert();
      await pollPaperState();
    } catch (err) {
      setPaperError(err instanceof Error ? err.message : '测试提醒失败');
    }
  }, [pollPaperState]);

  const handleReplayRecent = useCallback(async () => {
    setPaperBusy('replay');
    try {
      const st = await replayRecentWindow(96);
      applyPaperState(st);
    } catch (err) {
      setPaperError(err instanceof Error ? err.message : '演练失败');
    } finally {
      setPaperBusy(null);
    }
  }, [applyPaperState]);

  // Live Binance Scanner sync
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
      setSymbolStates((prev) =>
        SYMBOL_POOL.map((profile) => {
          const liveCandles = bundle.candlesBySymbol[profile.symbol];
          const prevSt = prev.find((s) => s.profile.symbol === profile.symbol);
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
        })
      );
      setFeedStatus({
        mode: 'BINANCE_LIVE',
        loading: false,
        lastSyncedAt: bundle.syncedAt,
        error: null,
        syncedSymbols: bundle.syncedCount,
      });
    } catch (err) {
      setFeedStatus((prev) => ({
        ...prev,
        mode: 'BINANCE_LIVE',
        loading: false,
        error: err instanceof Error ? err.message : '网络异常',
      }));
    }
  }, []);

  useEffect(() => {
    if (dataSource !== 'BINANCE_LIVE') return;
    void syncBinanceLive();
    const timer = window.setInterval(() => {
      if (activeTab === 'scanner') {
        void syncBinanceLive();
      }
    }, 25_000);
    return () => window.clearInterval(timer);
  }, [dataSource, activeTab, syncBinanceLive]);

  const handleChangeDataSource = useCallback((nextMode: DataSourceMode) => {
    setDataSource(nextMode);
    setIsPlaying(false);
    if (nextMode === 'SIMULATED') {
      stepCountRef.current = 0;
      setSymbolStates(buildSimulatedScannerStates(configRef.current));
      setFeedStatus({
        mode: 'SIMULATED',
        loading: false,
        lastSyncedAt: Date.now(),
        error: null,
        syncedSymbols: SYMBOL_POOL.length,
      });
    }
  }, []);

  // Re-evaluate scanner & sync Regime/Strategy thresholds to backend Paper Engine
  const handleConfigChange = useCallback((nextConfig: EngineConfig) => {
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
    void syncEngineConfigToBackend(nextConfig).catch(() => {});
  }, []);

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

      setSymbolStates((prevList) =>
        prevList.map((st) => {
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
        })
      );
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
    setSymbolStates(buildSimulatedScannerStates(configRef.current));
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
        paperError={paperError}
        paperBusy={paperBusy !== null}
        onToggleAutoPaper={(en) => void handleToggleAutoPaper(en)}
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
                      paperState
                        ? paperState.positions.find(
                            (p) => p.symbol === selectedState.profile.symbol
                          ) ?? null
                        : undefined
                    }
                    sharedAccountEquity={paperState?.account.total_equity ?? 10000}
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
                backendError={paperError}
                busyAction={paperBusy}
                onToggleAuto={(en) => void handleToggleAutoPaper(en)}
                onUpdateConfig={(patch) => void handleUpdatePaperConfig(patch)}
                onResetAccount={(bal) => void handleResetPaperAccount(bal)}
                onScanNow={() => void handlePaperScanNow()}
                onManualClose={(id) => void handleManualClosePaper(id)}
                onSendTestAlert={() => void handleSendTestAlert()}
                onReplayRecent={() => void handleReplayRecent()}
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
