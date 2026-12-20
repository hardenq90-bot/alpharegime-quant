import {
  PAPER_STATE_RECORD_ID,
  PAPER_STATE_TABLE,
  supabase,
} from '../config/supabase.ts';
import {
  calcBreakevenProtectedPrice,
  createDefaultPaperDoc,
  PAPER_DAILY_REALIZED_LOSS_LIMIT_PCT,
  PAPER_MAX_SAME_SIDE_POSITIONS,
  PAPER_TRAILING_PULLBACK_R,
  PAPER_TRAILING_TIGHT_PULLBACK_R,
  PAPER_TRAILING_TIGHT_TRIGGER_R,
  recomputeAccountDerived,
  resolveProfitProtectionStage,
} from '../engine/localPaperEngine.ts';
import type { PersistedPaperDoc } from '../engine/localPaperEngine.ts';
import {
  BINANCE_MAKER_FEE_RATE,
  BINANCE_MARKET_SLIPPAGE_RATE,
  BINANCE_TAKER_FEE_RATE,
  DEFAULT_ENGINE_CONFIG,
} from '../engine/types.ts';

export const LOCAL_PAPER_STORAGE_KEY = 'alpharegime_paper_account_state_v1';
const CLIENT_ID_KEY = 'alpharegime_client_id_v1';
export const CLOUD_PULL_TIMEOUT_MS = 10_000;

export type CloudSyncStateKind =
  | 'IDLE'
  | 'HYDRATING'
  | 'SYNCING'
  | 'SYNCED'
  | 'GUARD_BLOCKED'
  | 'TIMEOUT'
  | 'PERMISSION_ERROR'
  | 'OFFLINE';

export type GuardBlockReason =
  | 'HYDRATION_LOCK'
  | 'PRECHECK_FAILED'
  | 'SCAN_COUNT_REGRESSION'
  | 'TRADES_WIPED'
  | 'STALE_UPDATED_AT';

export interface CloudSyncStatus {
  kind: CloudSyncStateKind;
  label: string;
  detail: string | null;
  lastSyncedAt: number | null;
  lastDirection: 'PULL' | 'PUSH' | 'NONE';
}

export interface OverwriteGuardResult {
  allowed: boolean;
  reason: GuardBlockReason | null;
  detail: string | null;
}

export interface PushCloudOptions {
  /** Rule 1 (Hydration Lock): MUST be true only after an initial Supabase SELECT succeeded */
  isCloudLoaded: boolean;
  /** The cloud updated_at timestamp that the local change was based on (for stale-write detection) */
  baseUpdatedAt?: number;
  /** Rule 3: ONLY true after explicit user click on "重置模拟盘" + secondary confirmation */
  allowConfirmedReset?: boolean;
  /** Client ID used when normalizing the pre-write cloud SELECT */
  clientId?: string;
  /** Optional dependency injection for unit testing pre-write cloud reads */
  fetchCloudBeforeWrite?: () => Promise<PullCloudResult>;
  /** Optional dependency injection for unit testing Supabase writes */
  writeCloudRecord?: (
    col: 'state' | 'data' | 'payload',
    record: Record<string, unknown>
  ) => Promise<{ error: { code?: string; message?: string } | null }>;
}

export interface PullCloudResult {
  ok: boolean;
  cloudDoc: PersistedPaperDoc | null;
  status: CloudSyncStatus;
}

export interface PushCloudResult {
  ok: boolean;
  blocked: boolean;
  blockReason: GuardBlockReason | null;
  latestCloudDoc: PersistedPaperDoc | null;
  writtenDoc: PersistedPaperDoc | null;
  status: CloudSyncStatus;
}

export function getOrCreateClientId(): string {
  if (typeof window === 'undefined') {
    return 'github-actions-cloud-runner';
  }
  try {
    const existing = window.localStorage.getItem(CLIENT_ID_KEY);
    if (existing) return existing;
    const id = `dev-${Math.random().toString(36).slice(2, 8)}-${Date.now().toString(36).slice(-4)}`;
    window.localStorage.setItem(CLIENT_ID_KEY, id);
    return id;
  } catch {
    return `dev-${Math.random().toString(36).slice(2, 8)}`;
  }
}

export function getCanonicalScanCount(
  doc: Pick<PersistedPaperDoc, 'scan_count' | 'account'> | null | undefined
): number {
  if (!doc) return 0;
  return Math.max(
    0,
    Number(doc.scan_count) || 0,
    Number(doc.account?.scan_count) || 0,
    Number(doc.account?.total_scans) || 0
  );
}

export function loadLocalPaperDoc(): PersistedPaperDoc | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(LOCAL_PAPER_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedPaperDoc>;
    return normalizePaperDoc(parsed, getOrCreateClientId());
  } catch {
    return null;
  }
}

export function saveLocalPaperDoc(doc: PersistedPaperDoc): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(LOCAL_PAPER_STORAGE_KEY, JSON.stringify(doc));
  } catch {
    // Ignore storage quota / private mode failures
  }
}

export function parseUpdatedAtMs(val: unknown): number {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val < 1e12 ? val * 1000 : val;
  }
  if (typeof val === 'string') {
    const asNum = Number(val);
    if (Number.isFinite(asNum) && asNum > 0) return asNum < 1e12 ? asNum * 1000 : asNum;
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

/**
 * Safely normalizes any localStorage or Supabase row payload into a complete PersistedPaperDoc.
 */
export function normalizePaperDoc(
  raw: unknown,
  fallbackClientId: string,
  rowUpdatedAt?: unknown
): PersistedPaperDoc | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;

  // Support nested JSON column (`state` / `data` / `payload`) OR flattened row columns
  const inner: Record<string, unknown> =
    (obj.state && typeof obj.state === 'object' ? (obj.state as Record<string, unknown>) : null) ??
    (obj.data && typeof obj.data === 'object' ? (obj.data as Record<string, unknown>) : null) ??
    (obj.payload && typeof obj.payload === 'object'
      ? (obj.payload as Record<string, unknown>)
      : null) ??
    obj;

  if (!inner.account || typeof inner.account !== 'object') {
    return null;
  }

  const base = createDefaultPaperDoc(10000, DEFAULT_ENGINE_CONFIG, fallbackClientId, 0);
  const accRaw = inner.account as Partial<PersistedPaperDoc['account']>;
  const updatedMs = Math.max(
    parseUpdatedAtMs(rowUpdatedAt),
    parseUpdatedAtMs(obj.updated_at),
    parseUpdatedAtMs(inner.updated_at)
  );
  // Read scan_count from top-level Supabase column OR nested state JSONB (whichever is highest)
  const resolvedScanCount = Math.max(
    0,
    Number(obj.scan_count) || 0,
    Number(inner.scan_count) || 0,
    Number(accRaw.scan_count) || 0,
    Number(accRaw.total_scans) || 0
  );

  // Seamless non-destructive migration for pre-Maker/Taker cloud rows (preserves all balances, positions, trades & scan_count)
  const rawEngineCfg =
    inner.engine_config && typeof inner.engine_config === 'object'
      ? (inner.engine_config as Partial<PersistedPaperDoc['engine_config']>)
      : {};
  const isLegacyFeeRow = accRaw.maker_fee_rate === undefined;
  const resolvedMakerFee = isLegacyFeeRow
    ? (rawEngineCfg.makerFeeRate ?? BINANCE_MAKER_FEE_RATE)
    : Number(accRaw.maker_fee_rate);
  const resolvedTakerFee = isLegacyFeeRow
    ? BINANCE_TAKER_FEE_RATE
    : Number(accRaw.taker_fee_rate ?? BINANCE_TAKER_FEE_RATE);
  const resolvedSlippage = isLegacyFeeRow
    ? BINANCE_MARKET_SLIPPAGE_RATE
    : Number(accRaw.slippage_rate ?? BINANCE_MARKET_SLIPPAGE_RATE);

  // Seamless non-destructive migration for pre-correlation-risk cloud rows:
  // defaults max_same_side_positions=3 and upgrades legacy default 5% daily loss cap -> 4% (UTC+8 realized)
  const isLegacyCorrelationRow = accRaw.max_same_side_positions === undefined;
  const resolvedMaxSameSide = isLegacyCorrelationRow
    ? PAPER_MAX_SAME_SIDE_POSITIONS
    : Math.max(1, Math.min(10, Math.round(Number(accRaw.max_same_side_positions) || PAPER_MAX_SAME_SIDE_POSITIONS)));
  const rawDailyLimit = Number(accRaw.max_daily_loss_pct);
  const resolvedDailyLossLimit = isLegacyCorrelationRow
    ? (!Number.isFinite(rawDailyLimit) || Math.abs(rawDailyLimit - 5) < 1e-6
        ? PAPER_DAILY_REALIZED_LOSS_LIMIT_PCT
        : rawDailyLimit)
    : Math.max(0.5, Math.min(30, Number.isFinite(rawDailyLimit) ? rawDailyLimit : PAPER_DAILY_REALIZED_LOSS_LIMIT_PCT));

  const doc: PersistedPaperDoc = {
    version: Number(inner.version) || 1,
    updated_at: updatedMs > 0 ? updatedMs : 0,
    reset_epoch: Number(inner.reset_epoch) || 0,
    scan_count: resolvedScanCount,
    client_id: typeof inner.client_id === 'string' ? inner.client_id : fallbackClientId,
    account: {
      ...base.account,
      ...accRaw,
      maker_fee_rate: resolvedMakerFee,
      taker_fee_rate: resolvedTakerFee,
      slippage_rate: resolvedSlippage,
      total_scans: resolvedScanCount,
      scan_count: resolvedScanCount,
      // Enforce safety caps on load (total concurrent positions is unlimited: 0 = 不限; same-side <= 3)
      max_position_margin_pct: Math.min(20, Number(accRaw.max_position_margin_pct ?? 20)),
      max_concurrent_positions: 0,
      max_same_side_positions: resolvedMaxSameSide,
      max_daily_loss_pct: resolvedDailyLossLimit,
      daily_loss_locked_at: accRaw.daily_loss_locked_at != null ? Number(accRaw.daily_loss_locked_at) : null,
    },
    positions: Array.isArray(inner.positions)
      ? (inner.positions as PersistedPaperDoc['positions']).map((p) => {
          const highest = Number(p.highest_price ?? Math.max(p.entry_price, p.mark_price));
          const lowest = Number(p.lowest_price ?? Math.min(p.entry_price, p.mark_price));
          const peakPrice =
            p.trailing_peak_price != null
              ? Number(p.trailing_peak_price)
              : p.side === 'LONG'
                ? highest
                : lowest;
          const riskR = Math.max(Number(p.initial_risk_r) || 1e-9, 1e-9);
          const peakFav = p.side === 'LONG' ? peakPrice - p.entry_price : p.entry_price - peakPrice;
          const peakR =
            p.trailing_peak_r != null
              ? Number(p.trailing_peak_r)
              : Math.max(0, Number((peakFav / riskR).toFixed(3)));
          const trailingActive = Boolean(p.trailing_active);
          const breakevenArmed = Boolean(
            p.breakeven_armed ||
              p.partial_tp_done ||
              trailingActive ||
              (p.side === 'LONG' && p.current_stop_loss >= p.entry_price) ||
              (p.side === 'SHORT' && p.current_stop_loss <= p.entry_price)
          );
          const resolvedTrailR = trailingActive
            ? peakR > PAPER_TRAILING_TIGHT_TRIGGER_R
              ? PAPER_TRAILING_TIGHT_PULLBACK_R
              : p.trailing_r_mult === PAPER_TRAILING_TIGHT_PULLBACK_R
                ? PAPER_TRAILING_TIGHT_PULLBACK_R
                : PAPER_TRAILING_PULLBACK_R
            : null;
          const normalized = {
            ...p,
            highest_price: highest,
            lowest_price: lowest,
            entry_fee_remaining: Number(p.entry_fee_remaining ?? 0),
            entry_slippage_remaining: Number(p.entry_slippage_remaining ?? 0),
            partial_tp_at: p.partial_tp_at != null ? Number(p.partial_tp_at) : null,
            sl_updated_at: p.sl_updated_at != null ? Number(p.sl_updated_at) : null,
            breakeven_armed: breakevenArmed,
            breakeven_price:
              p.breakeven_price != null
                ? Number(p.breakeven_price)
                : breakevenArmed
                  ? calcBreakevenProtectedPrice(p.side, p.entry_price)
                  : null,
            breakeven_at: p.breakeven_at != null ? Number(p.breakeven_at) : null,
            trailing_active: trailingActive,
            trailing_r_mult: resolvedTrailR,
            trailing_atr_mult: null,
            trailing_peak_price: peakPrice,
            trailing_peak_r: peakR,
          };
          return {
            ...normalized,
            profit_protection_stage: resolveProfitProtectionStage(normalized),
          };
        })
      : [],
    trades: Array.isArray(inner.trades) ? (inner.trades as PersistedPaperDoc['trades']) : [],
    equity_snapshots: Array.isArray(inner.equity_snapshots) && inner.equity_snapshots.length > 0
      ? (inner.equity_snapshots as PersistedPaperDoc['equity_snapshots'])
      : base.equity_snapshots,
    alerts: Array.isArray(inner.alerts) ? (inner.alerts as PersistedPaperDoc['alerts']) : [],
    engine_config: {
      ...DEFAULT_ENGINE_CONFIG,
      ...rawEngineCfg,
      makerFeeRate: rawEngineCfg.makerFeeRate ?? resolvedMakerFee,
      takerFeeRate: isLegacyFeeRow ? resolvedTakerFee : (rawEngineCfg.takerFeeRate ?? resolvedTakerFee),
      slippageRate: isLegacyFeeRow ? resolvedSlippage : (rawEngineCfg.slippageRate ?? resolvedSlippage),
    },
    last_scan_summary:
      typeof inner.last_scan_summary === 'string'
        ? inner.last_scan_summary
        : base.last_scan_summary,
    next_alert_id: Number(inner.next_alert_id) || 1,
    symbol_cooldown_until:
      inner.symbol_cooldown_until && typeof inner.symbol_cooldown_until === 'object'
        ? (inner.symbol_cooldown_until as Record<string, number>)
        : {},
  };

  recomputeAccountDerived(doc);
  return doc;
}

/**
 * Pure Rule 1 + Rule 2 + Rule 3 write protection evaluator.
 *
 * Guarantees:
 * 1. Hydration Lock: Never allows any write before initial SELECT (`isCloudLoaded === true`).
 * 2. Anti-Overwrite Guard (unless `allowConfirmedReset === true`):
 *    - Blocks if local `scan_count < cloud.scan_count`.
 *    - Blocks if local `trades` is empty while cloud `trades` is non-empty.
 *    - Blocks if local `baseUpdatedAt` (or `local.updated_at`) is older than cloud `updated_at`.
 * 3. Confirmed Reset: Only `allowConfirmedReset === true` (triggered after explicit user reset +
 *    secondary confirmation) may clear `trades` and reset balance/scan_count.
 */
export function evaluateAntiOverwriteGuard(
  localDoc: PersistedPaperDoc,
  cloudDoc: PersistedPaperDoc | null,
  options: {
    isCloudLoaded: boolean;
    baseUpdatedAt?: number;
    allowConfirmedReset?: boolean;
  }
): OverwriteGuardResult {
  // Rule 1: Strict Hydration Lock
  if (!options.isCloudLoaded) {
    return {
      allowed: false,
      reason: 'HYDRATION_LOCK',
      detail: '初始化加载锁未解除：尚未成功从 Supabase 读取最新云端数据，已禁止本次写入。',
    };
  }

  // If cloud row genuinely does not exist yet (after SELECT succeeded), allow first write
  if (!cloudDoc) {
    return { allowed: true, reason: null, detail: null };
  }

  // Rule 3: Explicit confirmed reset is the ONLY path allowed to wipe trades / reset scan_count
  if (options.allowConfirmedReset === true) {
    return { allowed: true, reason: null, detail: null };
  }

  // Rule 2a: Prevent scan_count regression
  const localScan = getCanonicalScanCount(localDoc);
  const cloudScan = getCanonicalScanCount(cloudDoc);
  if (localScan < cloudScan) {
    return {
      allowed: false,
      reason: 'SCAN_COUNT_REGRESSION',
      detail: `防倒退校验已拦截写入：本地扫描次数 (${localScan}) 小于云端 (${cloudScan})，已自动刷新为云端最新数据。`,
    };
  }

  // Rule 2b: Prevent empty local trades from wiping non-empty cloud trade history
  const localTradeCount = Array.isArray(localDoc.trades) ? localDoc.trades.length : 0;
  const cloudTradeCount = Array.isArray(cloudDoc.trades) ? cloudDoc.trades.length : 0;
  if (localTradeCount === 0 && cloudTradeCount > 0) {
    return {
      allowed: false,
      reason: 'TRADES_WIPED',
      detail: `防倒退校验已拦截写入：本地成交记录为空，而云端存在 ${cloudTradeCount} 笔成交，已阻止清空并刷新云端最新数据。`,
    };
  }

  // Rule 2c: Prevent stale local snapshot from overwriting a newer cloud updated_at
  const cloudUpdated = cloudDoc.updated_at || 0;
  const localUpdated = localDoc.updated_at || 0;
  const baseUpdated =
    options.baseUpdatedAt !== undefined ? options.baseUpdatedAt : localUpdated;
  if (cloudUpdated > 0 && (baseUpdated < cloudUpdated || localUpdated < cloudUpdated)) {
    return {
      allowed: false,
      reason: 'STALE_UPDATED_AT',
      detail: `防倒退校验已拦截写入：云端数据已更新 (${new Date(cloudUpdated).toLocaleTimeString('zh-CN', { hour12: false })})，已拒绝旧版本覆盖并刷新界面。`,
    };
  }

  return { allowed: true, reason: null, detail: null };
}

/**
 * Pure conflict resolver kept for read-only reconciliation: cloud wins whenever present on pull.
 */
export function resolveSyncConflict(
  localDoc: PersistedPaperDoc | null,
  cloudDoc: PersistedPaperDoc | null
): { winner: 'CLOUD' | 'LOCAL' | 'NONE'; doc: PersistedPaperDoc | null } {
  if (!localDoc && !cloudDoc) return { winner: 'NONE', doc: null };
  if (cloudDoc) return { winner: 'CLOUD', doc: cloudDoc };
  return { winner: 'LOCAL', doc: localDoc };
}

// Remember detected JSON payload column name & whether top-level `scan_count` column exists
let detectedJsonColumn: 'state' | 'data' | 'payload' = 'state';
let hasTopLevelScanCountCol: boolean | null = null;

function classifySupabaseError(err: { code?: string; message?: string } | null): {
  kind: CloudSyncStateKind;
  label: string;
  detail: string;
} {
  const code = err?.code || '';
  const msg = err?.message || '云端请求失败';
  const lower = msg.toLowerCase();
  if (lower.includes('row-level security')) {
    return {
      kind: 'PERMISSION_ERROR',
      label: '云端RLS待放行 (只读离线)',
      detail:
        'Supabase paper_account_state 已开启 RLS 但缺少 anon 写入策略（42501），请在 SQL Editor 放行 id=default 策略或关闭 RLS',
    };
  }
  if (code === '42501' || lower.includes('permission denied')) {
    return {
      kind: 'PERMISSION_ERROR',
      label: '云端待授权 (只读离线)',
      detail:
        'Supabase paper_account_state 表尚未授予 anon 读写权限（42501），当前处于只读离线模式',
    };
  }
  return {
    kind: 'OFFLINE',
    label: '离线只读模式',
    detail: msg,
  };
}

export interface PullCloudOptions {
  /** Max milliseconds to wait for Supabase SELECT before failing loudly (default 10,000ms) */
  timeoutMs?: number;
  /** Optional dependency injection for unit testing timeout & error handling */
  fetchRow?: () => Promise<{ data: unknown; error: { code?: string; message?: string } | null }>;
}

/**
 * Read-only SELECT of `id = 'default'` from Supabase `paper_account_state`.
 * NEVER performs any INSERT, UPDATE, or UPSERT.
 * Enforces a strict 10-second timeout so Hydration Lock never stalls silently forever.
 */
export async function pullPaperStateFromCloud(
  clientId: string,
  options: PullCloudOptions = {}
): Promise<PullCloudResult> {
  const timeoutMs = Math.max(50, options.timeoutMs ?? CLOUD_PULL_TIMEOUT_MS);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;

  try {
    const queryPromise: Promise<{
      data: unknown;
      error: { code?: string; message?: string } | null;
    }> = options.fetchRow
      ? options.fetchRow()
      : Promise.resolve(
          supabase
            .from(PAPER_STATE_TABLE)
            .select('*')
            .eq('id', PAPER_STATE_RECORD_ID)
            .maybeSingle()
        );

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error(`连接 Supabase 超时（>${Math.round(timeoutMs / 1000)} 秒未响应）`));
      }, timeoutMs);
    });

    const { data, error } = await Promise.race([queryPromise, timeoutPromise]);

    if (error) {
      const c = classifySupabaseError(error);
      return {
        ok: false,
        cloudDoc: null,
        status: {
          kind: c.kind,
          label: c.label,
          detail: c.detail,
          lastSyncedAt: null,
          lastDirection: 'NONE',
        },
      };
    }

    if (!data) {
      return {
        ok: true,
        cloudDoc: null,
        status: {
          kind: 'SYNCED',
          label: '云端已连接 (只读)',
          detail: null,
          lastSyncedAt: Date.now(),
          lastDirection: 'PULL',
        },
      };
    }

    // Detect payload column and top-level scan_count column automatically from returned row keys
    const rowObj = data as Record<string, unknown>;
    if ('state' in rowObj) detectedJsonColumn = 'state';
    else if ('data' in rowObj) detectedJsonColumn = 'data';
    else if ('payload' in rowObj) detectedJsonColumn = 'payload';
    hasTopLevelScanCountCol = 'scan_count' in rowObj;

    const normalized = normalizePaperDoc(rowObj, clientId, rowObj.updated_at);
    return {
      ok: true,
      cloudDoc: normalized,
      status: {
        kind: 'SYNCED',
        label: '云端只读同步中',
        detail: null,
        lastSyncedAt: Date.now(),
        lastDirection: 'PULL',
      },
    };
  } catch (err) {
    const detailMsg = err instanceof Error ? err.message : '网络异常';
    return {
      ok: false,
      cloudDoc: null,
      status: {
        kind: timedOut ? 'TIMEOUT' : 'OFFLINE',
        label: timedOut ? '云端加载超时 (写入已锁定)' : '云端连接失败 (写入已锁定)',
        detail: timedOut
          ? `${detailMsg}，已保持写入锁以防本地覆盖云端，请检查网络后点击重试。`
          : `读取 Supabase paper_account_state 失败：${detailMsg}（写入锁保持开启）`,
        lastSyncedAt: null,
        lastDirection: 'NONE',
      },
    };
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

/**
 * Guarded UPSERT of `id = 'default'` into Supabase `paper_account_state`.
 *
 * Strictly enforces:
 * - Rule 1 (Hydration Lock): Rejects immediately if `options.isCloudLoaded !== true`.
 * - Rule 2 (Anti-Overwrite Guard): Performs a live pre-write SELECT from Supabase and validates
 *   `scan_count`, `trades`, and `updated_at` BEFORE any UPSERT. If blocked, aborts write and
 *   returns `latestCloudDoc` so the caller overwrites/refreshes the frontend UI.
 * - Rule 3 (Confirmed Reset): Only `options.allowConfirmedReset === true` can clear trades / reset.
 */
export async function pushPaperStateToCloud(
  doc: PersistedPaperDoc,
  options: PushCloudOptions
): Promise<PushCloudResult> {
  // Rule 1: Hard Hydration Lock BEFORE any network traffic
  if (!options || options.isCloudLoaded !== true) {
    const detail = '初始化加载锁未解除：尚未从 Supabase 成功拉取数据，绝对禁止写入。';
    return {
      ok: false,
      blocked: true,
      blockReason: 'HYDRATION_LOCK',
      latestCloudDoc: null,
      writtenDoc: null,
      status: {
        kind: 'GUARD_BLOCKED',
        label: '加载锁已拦截写入',
        detail,
        lastSyncedAt: null,
        lastDirection: 'NONE',
      },
    };
  }

  // Rule 2: Mandatory pre-write SELECT to inspect live cloud `scan_count`, `updated_at`, `trades`
  const prePull = options.fetchCloudBeforeWrite
    ? await options.fetchCloudBeforeWrite()
    : await pullPaperStateFromCloud(options.clientId ?? doc.client_id);

  if (!prePull.ok) {
    // Fail-closed: if we cannot verify live cloud state, NEVER blindly overwrite Supabase!
    return {
      ok: false,
      blocked: true,
      blockReason: 'PRECHECK_FAILED',
      latestCloudDoc: null,
      writtenDoc: null,
      status: {
        ...prePull.status,
        detail: `写入前云端校验失败，已自动取消写入以防覆盖：${prePull.status.detail ?? prePull.status.label}`,
      },
    };
  }

  const liveCloud = prePull.cloudDoc;
  const canonicalScanCount = getCanonicalScanCount(doc);
  const candidateDoc: PersistedPaperDoc = {
    ...doc,
    scan_count: canonicalScanCount,
    account: {
      ...doc.account,
      scan_count: canonicalScanCount,
      total_scans: canonicalScanCount,
    },
  };

  // Run Anti-Overwrite Guard against live cloud state
  const guard = evaluateAntiOverwriteGuard(candidateDoc, liveCloud, {
    isCloudLoaded: options.isCloudLoaded,
    baseUpdatedAt: options.baseUpdatedAt,
    allowConfirmedReset: options.allowConfirmedReset,
  });

  if (!guard.allowed) {
    return {
      ok: false,
      blocked: true,
      blockReason: guard.reason,
      latestCloudDoc: liveCloud,
      writtenDoc: null,
      status: {
        kind: 'GUARD_BLOCKED',
        label: '已拦截倒退写入',
        detail: guard.detail,
        lastSyncedAt: Date.now(),
        lastDirection: 'PULL',
      },
    };
  }

  // Advance updated_at strictly past live cloud timestamp (and bump reset_epoch on confirmed reset)
  const finalUpdatedAt = Math.max(
    candidateDoc.updated_at || Date.now(),
    liveCloud ? (liveCloud.updated_at || 0) + 1 : 0
  );
  const finalResetEpoch = options.allowConfirmedReset
    ? Math.max(liveCloud?.reset_epoch || 0, candidateDoc.reset_epoch || 0) + 1
    : Math.max(liveCloud?.reset_epoch || 0, candidateDoc.reset_epoch || 0);

  const syncedDoc: PersistedPaperDoc = {
    ...candidateDoc,
    updated_at: finalUpdatedAt,
    reset_epoch: finalResetEpoch,
  };

  const candidates: Array<'state' | 'data' | 'payload'> = [
    detectedJsonColumn,
    ...(['state', 'data', 'payload'] as const).filter((c) => c !== detectedJsonColumn),
  ];

  let lastErr: { code?: string; message?: string } | null = null;

  for (const col of candidates) {
    // Try writing top-level `scan_count` column if present/unknown; gracefully fallback to JSONB-only if column not added yet
    const includeTopScanOptions =
      hasTopLevelScanCountCol === false ? [false] : [true, false];

    for (const includeTopScan of includeTopScanOptions) {
      try {
        const record: Record<string, unknown> = {
          id: PAPER_STATE_RECORD_ID,
          [col]: syncedDoc,
          updated_at: new Date(syncedDoc.updated_at).toISOString(),
        };
        if (includeTopScan) {
          record.scan_count = canonicalScanCount;
        }

        const { error } = options.writeCloudRecord
          ? await options.writeCloudRecord(col, record)
          : await supabase
              .from(PAPER_STATE_TABLE)
              .upsert(record, { onConflict: 'id' });

        if (!error) {
          detectedJsonColumn = col;
          hasTopLevelScanCountCol = includeTopScan;
          return {
            ok: true,
            blocked: false,
            blockReason: null,
            latestCloudDoc: syncedDoc,
            writtenDoc: syncedDoc,
            status: {
              kind: 'SYNCED',
              label: '云端已更新',
              detail: null,
              lastSyncedAt: Date.now(),
              lastDirection: 'PUSH',
            },
          };
        }

        lastErr = error;
        const msg = error.message ?? '';
        const isMissingScanCol =
          includeTopScan &&
          (error.code === 'PGRST204' || error.code === '42703') &&
          msg.includes('scan_count');
        if (isMissingScanCol) {
          hasTopLevelScanCountCol = false;
          continue; // Retry immediately without top-level scan_count column
        }

        const isMissingJsonCol =
          (error.code === 'PGRST204' || error.code === '42703') && msg.includes(`'${col}'`);
        if (isMissingJsonCol) {
          break; // Try next JSON column candidate
        }
        // Any other error (e.g., 42501 RLS) -> stop immediately
        const c = classifySupabaseError(lastErr);
        return {
          ok: false,
          blocked: false,
          blockReason: null,
          latestCloudDoc: liveCloud,
          writtenDoc: null,
          status: {
            kind: c.kind,
            label: c.label,
            detail: c.detail,
            lastSyncedAt: null,
            lastDirection: 'NONE',
          },
        };
      } catch (err) {
        lastErr = { message: err instanceof Error ? err.message : '网络异常' };
        break;
      }
    }
  }

  const c = classifySupabaseError(lastErr);
  return {
    ok: false,
    blocked: false,
    blockReason: null,
    latestCloudDoc: liveCloud,
    writtenDoc: null,
    status: {
      kind: c.kind,
      label: c.label,
      detail: c.detail,
      lastSyncedAt: null,
      lastDirection: 'NONE',
    },
  };
}
