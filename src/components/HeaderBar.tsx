import React, { useEffect, useState } from 'react';
import {
  Activity,
  BarChart3,
  Bot,
  Cloud,
  CloudOff,
  Cpu,
  Loader2,
  Pause,
  Play,
  Radio,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  StepForward,
} from 'lucide-react';
import type { DataSourceMode, LiveFeedStatus } from '../engine/binanceFeed.ts';
import type { MacroTimeframe, SignalTimeframe } from '../engine/types.ts';
import type { PaperStateResponse } from '../services/paperApi.ts';
import type { CloudSyncStatus } from '../services/paperCloudSync.ts';

export type ActiveTab = 'scanner' | 'backtest' | 'paper';

interface HeaderBarProps {
  activeTab: ActiveTab;
  onSelectTab: (tab: ActiveTab) => void;
  macroTimeframe: MacroTimeframe;
  signalTimeframe: SignalTimeframe;
  onChangeTimeframe: (tf: MacroTimeframe) => void;
  dataSource: DataSourceMode;
  onChangeDataSource: (mode: DataSourceMode) => void;
  feedStatus: LiveFeedStatus;
  isNonLiveData: boolean;
  onRefreshLive: () => void;
  isPlaying: boolean;
  onTogglePlay: () => void;
  onStepBar: () => void;
  onResetSim: () => void;
  speedMs: number;
  onChangeSpeed: (ms: number) => void;
  paramsOpen: boolean;
  onToggleParams: () => void;
  simTime: number;
  paperState: PaperStateResponse | null;
  paperError: string | null;
  paperBusy: boolean;
  isCloudLoaded: boolean;
  cloudHydrationError: string | null;
  onToggleAutoPaper: (enabled: boolean) => void;
  cloudSyncStatus: CloudSyncStatus;
  onSyncNow: () => void;
}

export const HeaderBar: React.FC<HeaderBarProps> = ({
  activeTab,
  onSelectTab,
  macroTimeframe,
  signalTimeframe,
  onChangeTimeframe,
  dataSource,
  onChangeDataSource,
  feedStatus,
  isNonLiveData,
  onRefreshLive,
  isPlaying,
  onTogglePlay,
  onStepBar,
  onResetSim,
  speedMs,
  onChangeSpeed,
  paramsOpen,
  onToggleParams,
  simTime,
  paperState,
  paperError,
  paperBusy,
  isCloudLoaded,
  cloudHydrationError,
  onToggleAutoPaper,
  cloudSyncStatus,
  onSyncNow,
}) => {
  const [nowSec, setNowSec] = useState<number>(() => Math.floor(Date.now() / 1000));

  useEffect(() => {
    const id = window.setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 1000);
    return () => window.clearInterval(id);
  }, []);

  const formattedClock = new Date(simTime).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const paperAcct = paperState?.account;
  const autoOn = Boolean(paperAcct?.auto_enabled);
  const openPosCount = paperState?.positions.length ?? 0;

  const lastScanAgo =
    paperAcct?.last_scan_at
      ? Math.max(0, nowSec - Math.floor(paperAcct.last_scan_at / 1000))
      : null;

  const statusText = paperError
    ? '模拟盘后端离线'
    : !isCloudLoaded
      ? cloudHydrationError
        ? '云端加载失败 · 写入已锁定'
        : '云端加载中 · 写入已锁定'
      : autoOn
        ? lastScanAgo !== null
          ? `云端托管运行中 · 上次扫描 ${lastScanAgo} 秒前`
          : '云端托管运行中 · 正在同步'
        : '自动托管已暂停';

  return (
    <header className="sticky top-0 z-40 border-b border-slate-800/90 bg-[#0b0f17]/95 backdrop-blur-md">
      {/* Row 1: Primary Navigation & Controls */}
      <div className="max-w-[1680px] mx-auto px-4 lg:px-6 min-h-14 py-2 flex flex-wrap items-center justify-between gap-3">
        {/* Left: Brand + 3 Navigation Tabs */}
        <div className="flex flex-wrap items-center gap-3.5 min-w-0">
          <div className="flex items-center gap-2.5 shrink-0">
            <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-cyan-500/25 to-emerald-500/20 border border-cyan-500/40 flex items-center justify-center">
              <Cpu className="w-4 h-4 text-cyan-400" />
            </div>
            <div className="leading-tight">
              <div className="flex items-center gap-1.5">
                <span className="text-sm font-bold tracking-tight text-slate-100">
                  AlphaRegime
                </span>
                <span className="hidden sm:inline-block text-[10px] font-mono-num px-1.5 py-0.5 rounded bg-cyan-500/15 text-cyan-300 border border-cyan-500/30">
                  USDT-PERP
                </span>
                <span
                  data-testid="active-engine-badge"
                  className="hidden md:inline-block text-[10px] font-semibold px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/35 whitespace-nowrap"
                  title="当前全自动模拟盘与云端定时托管默认运行引擎：纯放量突破动量（大周期 EMA20/50 突破过滤 + 阶梯锁利；已关闭高危锁仓与 1.0×ATR 收紧）"
                >
                  纯放量突破动量（{signalTimeframe}）
                </span>
              </div>
              <p className="text-[11px] text-slate-400 hidden 2xl:block">
                纯放量突破动量（{signalTimeframe}） · 阶梯锁利 (0.6R保本/1R平半/追踪) · 24H 云端模拟盘
              </p>
            </div>
          </div>

          <nav className="flex items-center bg-slate-900/90 p-1 rounded-lg border border-slate-800">
            <button
              type="button"
              onClick={() => onSelectTab('scanner')}
              className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                activeTab === 'scanner'
                  ? 'bg-cyan-500/15 text-cyan-300 border border-cyan-500/35'
                  : 'text-slate-400 hover:text-slate-200 border border-transparent'
              }`}
            >
              <Activity className="w-3.5 h-3.5" />
              <span>{isNonLiveData ? '状态扫描台 (模拟)' : '实时扫描台'}</span>
            </button>
            <button
              type="button"
              onClick={() => onSelectTab('backtest')}
              className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                activeTab === 'backtest'
                  ? 'bg-cyan-500/15 text-cyan-300 border border-cyan-500/35'
                  : 'text-slate-400 hover:text-slate-200 border border-transparent'
              }`}
            >
              <BarChart3 className="w-3.5 h-3.5" />
              <span>一键回测与寻优</span>
            </button>
            <button
              type="button"
              onClick={() => onSelectTab('paper')}
              className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                activeTab === 'paper'
                  ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/35'
                  : 'text-slate-400 hover:text-slate-200 border border-transparent'
              }`}
            >
              <Bot className="w-3.5 h-3.5" />
              <span>全自动模拟盘</span>
              {openPosCount > 0 && (
                <span className="text-[10px] font-mono-num px-1.5 py-0.2 rounded-full bg-emerald-500/25 text-emerald-200">
                  {openPosCount}
                </span>
              )}
            </button>
          </nav>
        </div>

        {/* Center/Right: Prominent Global Auto Paper Trading Master Switch + Controls */}
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {/* Master Auto Paper Trading Switch Pill */}
          <div
            className={`flex items-center gap-2.5 px-2.5 py-1 rounded-lg border transition-colors ${
              paperError
                ? 'bg-rose-500/10 border-rose-500/35'
                : autoOn
                  ? 'bg-emerald-500/10 border-emerald-500/40'
                  : 'bg-slate-900/95 border-slate-700/80'
            }`}
          >
            <button
              type="button"
              role="switch"
              aria-checked={autoOn}
              aria-label="自动模拟交易开关"
              disabled={paperBusy || !isCloudLoaded || Boolean(paperError)}
              onClick={() => onToggleAutoPaper(!autoOn)}
              title={!isCloudLoaded ? '初始化加载锁生效：等待首次 Supabase 读取完成前禁止写入' : '切换云端自动模拟交易开关'}
              className="flex items-center gap-2 cursor-pointer disabled:opacity-50 whitespace-nowrap"
            >
              <span className="text-[11px] font-semibold text-slate-200">自动模拟交易</span>
              <span
                className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${
                  autoOn ? 'bg-emerald-500' : 'bg-slate-700'
                }`}
              >
                <span
                  className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                    autoOn ? 'translate-x-4.5' : 'translate-x-1'
                  }`}
                />
              </span>
              <span
                className={`text-[11px] font-bold ${
                  autoOn ? 'text-emerald-300' : 'text-slate-400'
                }`}
              >
                {autoOn ? '开启' : '暂停'}
              </span>
            </button>

            <span className="hidden xl:inline-flex items-center gap-1.5 pl-2 border-l border-slate-700/80 text-[11px] font-mono-num whitespace-nowrap">
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  paperError || (!isCloudLoaded && cloudHydrationError)
                    ? 'bg-rose-500'
                    : autoOn
                      ? 'bg-emerald-400 animate-pulse'
                      : 'bg-slate-500'
                }`}
              />
              <span
                className={
                  !isCloudLoaded && cloudHydrationError
                    ? 'text-rose-300 font-semibold'
                    : autoOn
                      ? 'text-emerald-200'
                      : 'text-slate-400'
                }
                title={!isCloudLoaded && cloudHydrationError ? cloudHydrationError : undefined}
              >
                {statusText}
              </span>
              {!isCloudLoaded && cloudHydrationError && (
                <button
                  type="button"
                  onClick={onSyncNow}
                  className="ml-1 px-1.5 py-0.5 rounded bg-rose-500/20 border border-rose-500/40 text-rose-200 hover:bg-rose-500/30 cursor-pointer font-sans font-semibold"
                  title={cloudHydrationError}
                >
                  重试
                </button>
              )}
              {paperAcct && (
                <button
                  type="button"
                  onClick={() => onSelectTab('paper')}
                  className="ml-1 px-1.5 py-0.5 rounded bg-slate-800/90 text-cyan-300 hover:bg-slate-700 cursor-pointer"
                  title="查看模拟盘账户详情"
                >
                  ${paperAcct.total_equity.toFixed(0)}
                </button>
              )}
            </span>
          </div>

          {/* Supabase Cloud Sync Status Pill + Read-Only Manual "立即同步" / "重试" Button */}
          <div
            data-testid="cloud-sync-bar"
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] whitespace-nowrap ${
              cloudSyncStatus.kind === 'SYNCED'
                ? 'bg-emerald-500/10 border-emerald-500/35 text-emerald-300'
                : cloudSyncStatus.kind === 'SYNCING' || cloudSyncStatus.kind === 'HYDRATING'
                  ? 'bg-cyan-500/10 border-cyan-500/35 text-cyan-300'
                  : cloudSyncStatus.kind === 'GUARD_BLOCKED' || cloudSyncStatus.kind === 'TIMEOUT'
                    ? 'bg-rose-500/15 border-rose-500/40 text-rose-200'
                    : 'bg-amber-500/10 border-amber-500/35 text-amber-300'
            }`}
            title={
              cloudSyncStatus.detail ??
              (cloudSyncStatus.lastSyncedAt
                ? `最近拉取: ${new Date(cloudSyncStatus.lastSyncedAt).toLocaleTimeString('zh-CN', { hour12: false })} (前端默认每 15 秒只读拉取 Supabase，不自动覆盖云端)`
                : 'Supabase paper_account_state 云端只读同步')
            }
          >
            {cloudSyncStatus.kind === 'SYNCING' || cloudSyncStatus.kind === 'HYDRATING' ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
            ) : cloudSyncStatus.kind === 'SYNCED' ? (
              <Cloud className="w-3.5 h-3.5 shrink-0" />
            ) : (
              <CloudOff className="w-3.5 h-3.5 shrink-0" />
            )}
            <span className="font-medium">{cloudSyncStatus.label}</span>
            <button
              type="button"
              onClick={onSyncNow}
              disabled={cloudSyncStatus.kind === 'SYNCING' || cloudSyncStatus.kind === 'HYDRATING'}
              className="ml-1 pl-1.5 border-l border-current/25 inline-flex items-center gap-1 hover:underline cursor-pointer disabled:opacity-50 font-semibold"
              title="立即从 Supabase 拉取最新云端状态（只读拉取，绝不覆盖云端）"
            >
              <RefreshCw
                className={`w-3 h-3 ${
                  cloudSyncStatus.kind === 'SYNCING' || cloudSyncStatus.kind === 'HYDRATING'
                    ? 'animate-spin'
                    : ''
                }`}
              />
              <span>{!isCloudLoaded && cloudHydrationError ? '重试' : '立即同步'}</span>
            </button>
          </div>

          {/* Scanner-only Data Source Switcher */}
          {activeTab === 'scanner' && (
            <>
              <div className="flex items-center gap-1 bg-slate-900/90 p-1 rounded-lg border border-slate-800">
                <button
                  type="button"
                  onClick={() => onChangeDataSource('BINANCE_LIVE')}
                  className={`inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-semibold cursor-pointer whitespace-nowrap ${
                    dataSource === 'BINANCE_LIVE'
                      ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                      : 'text-slate-400 hover:text-slate-200 border border-transparent'
                  }`}
                >
                  <Radio
                    className={`w-3 h-3 ${
                      dataSource === 'BINANCE_LIVE' && !feedStatus.error
                        ? 'text-emerald-400 animate-pulse'
                        : 'text-slate-500'
                    }`}
                  />
                  <span>实盘</span>
                </button>
                <button
                  type="button"
                  onClick={() => onChangeDataSource('SIMULATED')}
                  className={`px-2 py-1 rounded text-[11px] font-semibold cursor-pointer whitespace-nowrap ${
                    dataSource === 'SIMULATED'
                      ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                      : 'text-slate-400 hover:text-slate-200 border border-transparent'
                  }`}
                >
                  压测
                </button>
              </div>

              {dataSource === 'BINANCE_LIVE' ? (
                <button
                  type="button"
                  onClick={onRefreshLive}
                  disabled={feedStatus.loading}
                  aria-label="刷新 Binance 实盘行情"
                  className="hidden md:inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-[11px] text-emerald-300 hover:bg-slate-800 cursor-pointer disabled:opacity-50 whitespace-nowrap"
                >
                  <RefreshCw className={`w-3 h-3 ${feedStatus.loading ? 'animate-spin' : ''}`} />
                  <span>刷新</span>
                </button>
              ) : (
                <div className="hidden md:flex items-center gap-1 bg-slate-900/90 px-2 py-1 rounded-lg border border-slate-800">
                  <span
                    data-testid="sim-clock"
                    className="text-[11px] font-mono-num text-slate-400 pr-1.5 border-r border-slate-800 whitespace-nowrap"
                  >
                    {formattedClock.slice(5)}
                  </span>
                  <button
                    type="button"
                    onClick={onTogglePlay}
                    className={`p-1 rounded cursor-pointer ${
                      isPlaying ? 'bg-emerald-500/20 text-emerald-300' : 'text-slate-300 hover:bg-slate-800'
                    }`}
                    title={isPlaying ? '暂停' : '推演'}
                  >
                    {isPlaying ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                  </button>
                  <button
                    type="button"
                    onClick={onStepBar}
                    className="px-1.5 py-0.5 rounded text-[11px] font-mono-num text-slate-300 hover:bg-slate-800 cursor-pointer"
                    title="步进一根 15m K 线"
                  >
                    <StepForward className="w-3 h-3 inline mr-0.5" />
                    +15m
                  </button>
                  <button
                    type="button"
                    onClick={() => onChangeSpeed(speedMs === 1200 ? 400 : 1200)}
                    className="px-1 py-0.5 rounded text-[11px] font-mono-num text-slate-300 hover:bg-slate-800 cursor-pointer"
                  >
                    {speedMs === 1200 ? '1×' : '3×'}
                  </button>
                  <button
                    type="button"
                    onClick={onResetSim}
                    className="p-1 rounded text-slate-300 hover:bg-slate-800 cursor-pointer"
                    title="重置模拟盘"
                  >
                    <RotateCcw className="w-3 h-3" />
                  </button>
                </div>
              )}
            </>
          )}

          {/* Macro Timeframe Switcher */}
          <div className="flex items-center gap-1 bg-slate-900/90 px-1.5 py-1 rounded-lg border border-slate-800">
            {(['1H', '4H'] as MacroTimeframe[]).map((tf) => (
              <button
                type="button"
                key={tf}
                onClick={() => onChangeTimeframe(tf)}
                className={`px-2 py-0.5 rounded text-xs font-mono-num font-semibold transition-colors cursor-pointer ${
                  macroTimeframe === tf
                    ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40'
                    : 'text-slate-400 hover:text-slate-200 border border-transparent'
                }`}
              >
                {tf}
              </button>
            ))}
          </div>

          {/* Parameter Panel Drawer Button */}
          <button
            type="button"
            onClick={onToggleParams}
            className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer whitespace-nowrap ${
              paramsOpen
                ? 'bg-cyan-500/20 text-cyan-200 border-cyan-500/45'
                : 'bg-slate-900/90 text-slate-300 border-slate-700 hover:border-slate-600'
            }`}
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            <span>参数</span>
          </button>
        </div>
      </div>
    </header>
  );
};
