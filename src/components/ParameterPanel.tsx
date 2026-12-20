import React from 'react';
import { CloudUpload, RotateCcw, Shield, SlidersHorizontal, X } from 'lucide-react';
import { DEFAULT_ENGINE_CONFIG } from '../engine/types.ts';
import type { EngineConfig, MacroTimeframe, SignalTimeframe } from '../engine/types.ts';

interface ParameterPanelProps {
  config: EngineConfig;
  onChange: (next: EngineConfig) => void;
  onClose?: () => void;
  hasUnsavedCloudChanges?: boolean;
  canSaveToCloud?: boolean;
  savingToCloud?: boolean;
  onSaveToCloud?: () => void;
}

interface SliderFieldProps {
  label: string;
  hint?: string;
  value: number;
  min: number;
  max: number;
  step: number;
  display: string;
  disabled?: boolean;
  onChange: (val: number) => void;
}

const SliderField: React.FC<SliderFieldProps> = ({
  label,
  hint,
  value,
  min,
  max,
  step,
  display,
  disabled = false,
  onChange,
}) => (
  <div className={`space-y-1.5 ${disabled ? 'opacity-50' : ''}`}>
    <div className="flex items-center justify-between gap-2">
      <div className="min-w-0">
        <div className={`text-xs font-medium ${disabled ? 'text-slate-400' : 'text-slate-200'}`}>
          {label}
        </div>
        {hint && <div className="text-[10px] text-slate-500 leading-tight">{hint}</div>}
      </div>
      <span
        className={`text-xs font-mono-num font-semibold px-2 py-0.5 rounded shrink-0 border ${
          disabled
            ? 'text-slate-400 bg-slate-900 border-slate-700'
            : 'text-cyan-300 bg-cyan-500/10 border-cyan-500/25'
        }`}
      >
        {display}
      </span>
    </div>
    <input
      type="range"
      min={min}
      max={max}
      step={step}
      value={value}
      disabled={disabled}
      onChange={(e) => {
        if (!disabled) onChange(parseFloat(e.target.value));
      }}
      className={`w-full h-1.5 bg-slate-800 rounded-lg ${
        disabled ? 'cursor-not-allowed' : 'cursor-pointer'
      }`}
    />
  </div>
);

export const ParameterPanel: React.FC<ParameterPanelProps> = ({
  config,
  onChange,
  onClose,
  hasUnsavedCloudChanges = false,
  canSaveToCloud = false,
  savingToCloud = false,
  onSaveToCloud,
}) => {
  const update = <K extends keyof EngineConfig>(key: K, val: EngineConfig[K]) => {
    const next = { ...config, [key]: val };
    // Enforce ADX hysteresis invariant: adxRangeThreshold < adxTrendThreshold
    if (key === 'adxTrendThreshold' && next.adxRangeThreshold >= (val as number)) {
      next.adxRangeThreshold = Math.max(10, (val as number) - 2);
    }
    if (key === 'adxRangeThreshold' && (val as number) >= next.adxTrendThreshold) {
      next.adxTrendThreshold = Math.min(45, (val as number) + 2);
    }
    onChange(next);
  };

  return (
    <aside className="w-full xl:w-[340px] shrink-0 bg-[#0d121c] border border-slate-800/90 rounded-xl flex flex-col overflow-hidden">
      {/* Header */}
      <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between bg-[#101624]">
        <div className="flex items-center gap-2">
          <SlidersHorizontal className="w-4 h-4 text-cyan-400" />
          <h2 className="text-xs font-bold tracking-wide text-slate-100 uppercase">
            引擎参数微调面板
          </h2>
        </div>
        <div className="flex items-center gap-1">
          <button
            onClick={() => onChange({ ...DEFAULT_ENGINE_CONFIG })}
            className="flex items-center gap-1 px-2 py-1 rounded text-[11px] text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors cursor-pointer"
            title="恢复默认规范参数"
          >
            <RotateCcw className="w-3 h-3" />
            <span>重置</span>
          </button>
          {onClose && (
            <button
              onClick={onClose}
              className="p-1 rounded text-slate-400 hover:text-slate-100 hover:bg-slate-800 cursor-pointer"
              aria-label="关闭参数面板"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {onSaveToCloud && (
        <div className="px-4 py-2.5 border-b border-slate-800/80 bg-[#0b1019] flex items-center justify-between gap-2">
          <span className="text-[11px] text-slate-400 leading-tight">
            {hasUnsavedCloudChanges
              ? '参数已本地预览（未自动写库）'
              : '与云端托管策略参数一致'}
          </span>
          <button
            type="button"
            onClick={onSaveToCloud}
            disabled={!canSaveToCloud || savingToCloud}
            title={
              !canSaveToCloud
                ? '等待首次 Supabase 读取完成或当前写入中'
                : '主动定向保存当前策略参数到 Supabase 云端'
            }
            className={`inline-flex items-center gap-1 px-2.5 py-1 rounded text-[11px] font-semibold border transition-colors cursor-pointer disabled:opacity-45 shrink-0 ${
              hasUnsavedCloudChanges
                ? 'bg-cyan-500 text-slate-950 border-cyan-400 hover:bg-cyan-400'
                : 'bg-slate-900 text-slate-300 border-slate-700 hover:bg-slate-800'
            }`}
          >
            <CloudUpload className="w-3.5 h-3.5" />
            <span>{savingToCloud ? '保存中...' : '保存参数到云端'}</span>
          </button>
        </div>
      )}

      <div className="p-4 space-y-5 overflow-y-auto max-h-[calc(100vh-120px)]">
        {/* Active Core Strategy Banner */}
        <div className="p-3 rounded-lg bg-emerald-500/10 border border-emerald-500/35 space-y-1">
          <div className="text-xs font-bold text-emerald-300">
            主引擎：纯放量突破动量（{config.signalTimeframe || '15m'}）
          </div>
          <p className="text-[11px] text-slate-300 leading-relaxed">
            全天候执行 {config.signalTimeframe || '15m'} 放量突破（模拟盘采用阶梯锁利：0.6R保本 / 1.0R平半+0.3R / 1.2R&amp;2.0R追踪 / 6h正盈·12h超时；回测页基准采用 1.5R平40% + {config.breakoutTrailingAtr.toFixed(1)}×ATR追踪）。均线分工：大周期状态判定用 EMA20/60，突破开仓方向过滤用 EMA20/50。已彻底关闭高危 1.0×ATR 收紧、高危锁仓拦截、布林带回归与极端费率反转。
          </p>
        </div>

        {/* Section 1: Regime Detector Thresholds */}
        <section className="space-y-3.5">
          <div className="flex items-center justify-between border-b border-slate-800/80 pb-1.5">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-cyan-400">
              1. 市场状态判定参数 (Regime Detector)
            </span>
          </div>

          {/* Macro TF Toggle */}
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-200">大周期计算框架</span>
            <div className="flex items-center bg-slate-900 p-0.5 rounded-md border border-slate-800">
              {(['1H', '4H'] as MacroTimeframe[]).map((tf) => (
                <button
                  key={tf}
                  onClick={() => update('macroTimeframe', tf)}
                  className={`px-2.5 py-1 rounded text-xs font-mono-num font-semibold cursor-pointer ${
                    config.macroTimeframe === tf
                      ? 'bg-cyan-500/20 text-cyan-300'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {tf}
                </button>
              ))}
            </div>
          </div>

          {/* Signal Timeframe Switcher (15m / 30m / 1h) */}
          <div className="flex items-center justify-between">
            <div>
              <span className="text-xs font-medium text-slate-200 block">信号执行周期</span>
              <span className="text-[10px] text-slate-500">切至 30m/1h 可降低磨损对比回测</span>
            </div>
            <div className="flex items-center bg-slate-900 p-0.5 rounded-md border border-slate-800">
              {(['15m', '30m', '1h'] as SignalTimeframe[]).map((tf) => (
                <button
                  key={tf}
                  type="button"
                  onClick={() => update('signalTimeframe', tf)}
                  className={`px-2 py-1 rounded text-xs font-mono-num font-semibold cursor-pointer ${
                    (config.signalTimeframe || '15m') === tf
                      ? 'bg-emerald-500/20 text-emerald-300'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {tf}
                </button>
              ))}
            </div>
          </div>

          <SliderField
            label="单根 K 线振幅预警倍数"
            hint="P1 高危波动观测阈值: Range > N × ATR(14)（主引擎仅预警不锁仓）"
            value={config.highVolBarAtrMult}
            min={1.8}
            max={5.0}
            step={0.1}
            display={`${config.highVolBarAtrMult.toFixed(1)}× ATR`}
            onChange={(v) => update('highVolBarAtrMult', v)}
          />

          <SliderField
            label="ATR(20) / ATR(60) 波动扩张预警"
            hint="P1 高危波动观测阈值: 短长波动率比值（主引擎仅预警不锁仓）"
            value={config.highVolAtrRatio}
            min={1.15}
            max={2.4}
            step={0.05}
            display={`${config.highVolAtrRatio.toFixed(2)}×`}
            onChange={(v) => update('highVolAtrRatio', v)}
          />

          <SliderField
            label="资金费率绝对值阈值"
            hint="P2 极端情绪: |Funding| > 阈值 且 RSI超买/超卖/背离"
            value={config.fundingRateThreshold * 100}
            min={0.01}
            max={0.2}
            step={0.005}
            display={`${(config.fundingRateThreshold * 100).toFixed(3)}%`}
            onChange={(v) => update('fundingRateThreshold', v / 100)}
          />

          <div className="grid grid-cols-2 gap-3 pt-0.5">
            <div className="bg-slate-900/70 border border-slate-800 rounded-lg p-2.5">
              <div className="text-[10px] text-slate-400 mb-1">RSI 超买阈值</div>
              <input
                type="number"
                min={60}
                max={90}
                value={config.rsiOverbought}
                onChange={(e) => update('rsiOverbought', Math.max(60, Math.min(90, Number(e.target.value) || 75)))}
                className="w-full bg-slate-950 border border-slate-700 rounded px-2 py-1 text-xs font-mono-num text-slate-100"
              />
            </div>
            <div className="bg-slate-900/70 border border-slate-800 rounded-lg p-2.5">
              <div className="text-[10px] text-slate-400 mb-1">RSI 超卖阈值</div>
              <input
                type="number"
                min={10}
                max={40}
                value={config.rsiOversold}
                onChange={(e) => update('rsiOversold', Math.max(10, Math.min(40, Number(e.target.value) || 25)))}
                className="w-full bg-slate-950 border border-slate-700 rounded px-2 py-1 text-xs font-mono-num text-slate-100"
              />
            </div>
          </div>

          <SliderField
            label="ADX(14) 单边趋势切入阈值"
            hint="P3 状态判定门槛 (需配合大周期 EMA20/60 多空排列)"
            value={config.adxTrendThreshold}
            min={18}
            max={40}
            step={1}
            display={`ADX > ${config.adxTrendThreshold}`}
            onChange={(v) => update('adxTrendThreshold', v)}
          />

          <SliderField
            label="ADX(14) 震荡退回阈值 (滞回下界)"
            hint="切入趋势后需 ADX < 此值才退回宽幅震荡"
            value={config.adxRangeThreshold}
            min={10}
            max={30}
            step={1}
            display={`ADX < ${config.adxRangeThreshold}`}
            onChange={(v) => update('adxRangeThreshold', v)}
          />

          <SliderField
            label="趋势防抖确认 K 线数"
            hint="连续 N 根大周期 K 线满足才切入单边趋势"
            value={config.trendDebounceBars}
            min={1}
            max={5}
            step={1}
            display={`${config.trendDebounceBars} 根 ${config.macroTimeframe}`}
            onChange={(v) => update('trendDebounceBars', Math.round(v))}
          />
        </section>

        {/* Section 2: Strategy Execution Rules */}
        <section className="space-y-3.5">
          <div className="flex items-center justify-between border-b border-slate-800/80 pb-1.5">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-emerald-400">
              2. 动态路由与风控执行参数
            </span>
          </div>

          <SliderField
            label="高危波动旧仓止损收紧 (主引擎已关闭)"
            hint="主引擎已关闭高危锁仓与 1.0×ATR 收紧，滑块已置灰（仅回测「高危风控对照」组生效）"
            value={config.highVolTightenAtr}
            min={0.5}
            max={2.0}
            step={0.1}
            display={`已关闭 (${config.highVolTightenAtr.toFixed(1)}×)`}
            disabled={true}
            onChange={(v) => update('highVolTightenAtr', v)}
          />

          <SliderField
            label="单币种止损冷却期 (Cooldown)"
            hint="同一交易对止损后 N 根信号 K 线内不再重复开单，防假突破打损"
            value={config.stopLossCooldownBars ?? 3}
            min={0}
            max={10}
            step={1}
            display={`${config.stopLossCooldownBars ?? 3} 根 ${config.signalTimeframe || '15m'}`}
            onChange={(v) => update('stopLossCooldownBars', Math.round(v))}
          />

          <SliderField
            label="趋势突破放量倍数"
            hint={`${config.signalTimeframe || '15m'} 突破 K 线成交量 ≥ N 倍 20 均量（大周期 EMA20/50 方向过滤）`}
            value={config.breakoutVolumeMult}
            min={1.2}
            max={3.0}
            step={0.1}
            display={`${config.breakoutVolumeMult.toFixed(1)}× 均量`}
            onChange={(v) => update('breakoutVolumeMult', v)}
          />

          <SliderField
            label="回测移动止盈倍数 (回测页剩余60%)"
            hint="用于回测页 1.5R 平 40% 后追踪（实盘模拟盘采用 1.2R/2.0R 阶梯追踪）"
            value={config.breakoutTrailingAtr}
            min={1.2}
            max={3.5}
            step={0.1}
            display={`${config.breakoutTrailingAtr.toFixed(1)}× ATR`}
            onChange={(v) => update('breakoutTrailingAtr', v)}
          />

          {/* Disabled Sub-Strategies Status */}
          <div className="p-2.5 rounded-lg bg-slate-900/75 border border-slate-800 space-y-1.5 text-[11px]">
            <div className="font-semibold text-slate-200">
              已关闭模块（不参与自动开平仓）
            </div>
            <div className="flex flex-wrap gap-1.5 text-[10px]">
              <span className="px-1.5 py-0.5 rounded bg-slate-950 border border-slate-800 text-slate-400">
                高危1.0×ATR收紧：关闭
              </span>
              <span className="px-1.5 py-0.5 rounded bg-slate-950 border border-slate-800 text-slate-400">
                高危锁仓拦截：关闭
              </span>
              <span className="px-1.5 py-0.5 rounded bg-slate-950 border border-slate-800 text-slate-400">
                布林带+RSI回归：关闭
              </span>
              <span className="px-1.5 py-0.5 rounded bg-slate-950 border border-slate-800 text-slate-400">
                极端费率反转：关闭
              </span>
            </div>
          </div>
        </section>

        {/* Section 3: Real Binance Maker/Taker Fees, Slippage & Funding */}
        <section className="space-y-3">
          <div className="flex items-center justify-between border-b border-slate-800/80 pb-1.5">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-amber-400">
              3. 真实币安合约费率与成本模型
            </span>
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <div className="bg-slate-900/70 border border-slate-800 rounded-lg p-2.5">
              <div className="text-[10px] text-emerald-300 font-medium mb-1">Maker 挂单费率 (%)</div>
              <input
                type="number"
                step={0.005}
                min={0}
                max={0.2}
                value={Number(((config.makerFeeRate ?? 0.0002) * 100).toFixed(4))}
                onChange={(e) =>
                  update('makerFeeRate', Math.max(0, (parseFloat(e.target.value) || 0) / 100))
                }
                className="w-full bg-slate-950 border border-slate-700 rounded px-2 py-1 text-xs font-mono-num text-slate-100"
              />
              <div className="text-[9.5px] text-slate-500 mt-1">1.0R(模拟)/1.5R(回测)限价止盈 · 滑点 0%</div>
            </div>
            <div className="bg-slate-900/70 border border-slate-800 rounded-lg p-2.5">
              <div className="text-[10px] text-amber-300 font-medium mb-1">Taker 吃单费率 (%)</div>
              <input
                type="number"
                step={0.005}
                min={0}
                max={0.2}
                value={Number((config.takerFeeRate * 100).toFixed(4))}
                onChange={(e) =>
                  update('takerFeeRate', Math.max(0, (parseFloat(e.target.value) || 0) / 100))
                }
                className="w-full bg-slate-950 border border-slate-700 rounded px-2 py-1 text-xs font-mono-num text-slate-100"
              />
              <div className="text-[9.5px] text-slate-500 mt-1">市价开仓/止损/追踪/手动</div>
            </div>
          </div>

          <div className="bg-slate-900/70 border border-slate-800 rounded-lg p-2.5 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-[11px] font-medium text-slate-200">市价单滑点 (Taker Slippage %)</div>
              <div className="text-[10px] text-slate-500">仅市价单扣滑点，限价止盈 Maker 挂单滑点恒为 0%</div>
            </div>
            <input
              type="number"
              step={0.01}
              min={0}
              max={0.2}
              value={Number((config.slippageRate * 100).toFixed(4))}
              onChange={(e) =>
                update('slippageRate', Math.max(0, (parseFloat(e.target.value) || 0) / 100))
              }
              className="w-20 shrink-0 bg-slate-950 border border-slate-700 rounded px-2 py-1 text-xs font-mono-num text-slate-100 text-right"
            />
          </div>

          <p className="text-[10px] text-slate-500 leading-relaxed">
            默认采用币安 USDT 永续 VIP0 费率（Maker 0.02% / Taker 0.05%）；开启 BNB 9 折抵扣或升级 VIP 后可直接微调并点击顶部「保存参数到云端」同步至云端模拟盘。
          </p>

          <label className="flex items-center justify-between p-2.5 rounded-lg bg-slate-900/70 border border-slate-800 cursor-pointer">
            <div>
              <div className="text-xs font-medium text-slate-200">计入 8H 永续资金费率结算</div>
              <div className="text-[10px] text-slate-500">按多空方向实时收取或扣除持仓资金费</div>
            </div>
            <input
              type="checkbox"
              checked={config.includeFundingCost}
              onChange={(e) => update('includeFundingCost', e.target.checked)}
              className="w-4 h-4 accent-cyan-400 rounded cursor-pointer"
            />
          </label>

          <div className="p-2.5 rounded-lg bg-emerald-500/8 border border-emerald-500/20 flex items-start gap-2">
            <Shield className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
            <p className="text-[11px] text-slate-300 leading-relaxed">
              <strong className="text-emerald-300">旧仓位保护已硬编码锁定：</strong>
              行情状态切换永不市价强平存量持仓；主引擎已关闭高危波动锁仓与 1.0×ATR 收紧，存量模拟盘持仓统一交由阶梯锁利与止损规则管理。
            </p>
          </div>
        </section>
      </div>
    </aside>
  );
};
