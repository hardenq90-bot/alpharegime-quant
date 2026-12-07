import {
  PAPER_STATE_RECORD_ID,
  PAPER_STATE_TABLE,
  supabase,
} from '../config/supabase.ts';
import {
  createDefaultPaperDoc,
  recomputeAccountDerived,
} from '../engine/localPaperEngine.ts';
import type { PersistedPaperDoc } from '../engine/localPaperEngine.ts';
import { DEFAULT_ENGINE_CONFIG } from '../engine/types.ts';

export const LOCAL_PAPER_STORAGE_KEY = 'alpharegime_paper_account_state_v1';
const CLIENT_ID_KEY = 'alpharegime_client_id_v1';

export type CloudSyncStateKind =
  | 'IDLE'
  | 'SYNCING'
  | 'SYNCED'
  | 'PERMISSION_ERROR'
  | 'OFFLINE';

export interface CloudSyncStatus {
  kind: CloudSyncStateKind;
  label: string;
  detail: string | null;
  lastSyncedAt: number | null;
  lastDirection: 'PULL' | 'PUSH' | 'NONE';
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

  const base = createDefaultPaperDoc(10000, DEFAULT_ENGINE_CONFIG, fallbackClientId);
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

  const doc: PersistedPaperDoc = {
    version: Number(inner.version) || 1,
    updated_at: updatedMs > 0 ? updatedMs : Date.now(),
    reset_epoch: Number(inner.reset_epoch) || 0,
    scan_count: resolvedScanCount,
    client_id: typeof inner.client_id === 'string' ? inner.client_id : fallbackClientId,
    account: {
      ...base.account,
      ...accRaw,
      total_scans: resolvedScanCount,
      scan_count: resolvedScanCount,
      // Enforce safety caps on load
      max_position_margin_pct: Math.min(20, Number(accRaw.max_position_margin_pct ?? 20)),
      max_concurrent_positions: Math.min(5, Math.max(1, Number(accRaw.max_concurrent_positions ?? 5))),
    },
    positions: Array.isArray(inner.positions)
      ? (inner.positions as PersistedPaperDoc['positions']).map((p) => ({
          ...p,
          highest_price: Number(p.highest_price ?? Math.max(p.entry_price, p.mark_price)),
          lowest_price: Number(p.lowest_price ?? Math.min(p.entry_price, p.mark_price)),
          entry_fee_remaining: Number(p.entry_fee_remaining ?? 0),
          entry_slippage_remaining: Number(p.entry_slippage_remaining ?? 0),
        }))
      : [],
    trades: Array.isArray(inner.trades) ? (inner.trades as PersistedPaperDoc['trades']) : [],
    equity_snapshots: Array.isArray(inner.equity_snapshots) && inner.equity_snapshots.length > 0
      ? (inner.equity_snapshots as PersistedPaperDoc['equity_snapshots'])
      : base.equity_snapshots,
    alerts: Array.isArray(inner.alerts) ? (inner.alerts as PersistedPaperDoc['alerts']) : [],
    engine_config: {
      ...DEFAULT_ENGINE_CONFIG,
      ...(inner.engine_config && typeof inner.engine_config === 'object'
        ? (inner.engine_config as Partial<PersistedPaperDoc['engine_config']>)
        : {}),
    },
    last_scan_summary:
      typeof inner.last_scan_summary === 'string'
        ? inner.last_scan_summary
        : base.last_scan_summary,
    next_alert_id: Number(inner.next_alert_id) || 1,
  };

  recomputeAccountDerived(doc);
  return doc;
}

/**
 * Pure conflict resolver: returns `'CLOUD'` when cloud record is strictly newer than local.
 */
export function resolveSyncConflict(
  localDoc: PersistedPaperDoc | null,
  cloudDoc: PersistedPaperDoc | null
): { winner: 'CLOUD' | 'LOCAL' | 'NONE'; doc: PersistedPaperDoc | null } {
  if (!localDoc && !cloudDoc) return { winner: 'NONE', doc: null };
  if (!localDoc && cloudDoc) return { winner: 'CLOUD', doc: cloudDoc };
  if (localDoc && !cloudDoc) return { winner: 'LOCAL', doc: localDoc };
  if ((cloudDoc!.updated_at || 0) > (localDoc!.updated_at || 0)) {
    return { winner: 'CLOUD', doc: cloudDoc };
  }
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
      label: '云端RLS待放行 (本地兜底)',
      detail:
        'Supabase paper_account_state 已开启 RLS 但缺少 anon 写入策略（42501），请在 SQL Editor 放行 id=default 策略或关闭 RLS',
    };
  }
  if (code === '42501' || lower.includes('permission denied')) {
    return {
      kind: 'PERMISSION_ERROR',
      label: '云端待授权 (本地兜底)',
      detail:
        'Supabase paper_account_state 表尚未授予 anon 读写权限（42501），当前已使用 localStorage 离线兜底',
    };
  }
  return {
    kind: 'OFFLINE',
    label: '离线兜底',
    detail: msg,
  };
}

/**
 * Pulls `id = 'default'` from Supabase `paper_account_state`.
 */
export async function pullPaperStateFromCloud(clientId: string): Promise<{
  ok: boolean;
  cloudDoc: PersistedPaperDoc | null;
  status: CloudSyncStatus;
}> {
  try {
    const { data, error } = await supabase
      .from(PAPER_STATE_TABLE)
      .select('*')
      .eq('id', PAPER_STATE_RECORD_ID)
      .maybeSingle();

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
          label: '云端已连接 (待首次写入)',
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
        label: '云端已同步',
        detail: null,
        lastSyncedAt: Date.now(),
        lastDirection: 'PULL',
      },
    };
  } catch (err) {
    return {
      ok: false,
      cloudDoc: null,
      status: {
        kind: 'OFFLINE',
        label: '离线兜底',
        detail: err instanceof Error ? err.message : '网络异常',
        lastSyncedAt: null,
        lastDirection: 'NONE',
      },
    };
  }
}

/**
 * Upserts `id = 'default'` into Supabase `paper_account_state`.
 * Automatically tries canonical `state` column first and falls back to `data` / `payload`
 * if schema uses a different JSONB column name.
 */
export async function pushPaperStateToCloud(doc: PersistedPaperDoc): Promise<{
  ok: boolean;
  status: CloudSyncStatus;
}> {
  const candidates: Array<'state' | 'data' | 'payload'> = [
    detectedJsonColumn,
    ...(['state', 'data', 'payload'] as const).filter((c) => c !== detectedJsonColumn),
  ];

  // Ensure scan_count is synchronized across doc & account before saving
  const canonicalScanCount = Math.max(
    0,
    Number(doc.scan_count) || 0,
    Number(doc.account.scan_count) || 0,
    Number(doc.account.total_scans) || 0
  );
  const syncedDoc: PersistedPaperDoc = {
    ...doc,
    scan_count: canonicalScanCount,
    account: {
      ...doc.account,
      scan_count: canonicalScanCount,
      total_scans: canonicalScanCount,
    },
  };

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
          updated_at: new Date(syncedDoc.updated_at || Date.now()).toISOString(),
        };
        if (includeTopScan) {
          record.scan_count = canonicalScanCount;
        }

        const { error } = await supabase
          .from(PAPER_STATE_TABLE)
          .upsert(record, { onConflict: 'id' });

        if (!error) {
          detectedJsonColumn = col;
          hasTopLevelScanCountCol = includeTopScan;
          return {
            ok: true,
            status: {
              kind: 'SYNCED',
              label: '云端已同步',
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
    status: {
      kind: c.kind,
      label: c.label,
      detail: c.detail,
      lastSyncedAt: null,
      lastDirection: 'NONE',
    },
  };
}
