from __future__ import annotations

from contextlib import contextmanager
import json
import os
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional

DEFAULT_DB_PATH = Path(__file__).resolve().parent / "data" / "paper_trading.db"

DEFAULT_ENGINE_CONFIG: Dict[str, Any] = {
    "macroTimeframe": "1H",
    "adxTrendThreshold": 25,
    "adxRangeThreshold": 20,
    "minEmaSpreadPct": 0.0015,
    "fundingRateThreshold": 0.0005,
    "rsiOverbought": 75,
    "rsiOversold": 25,
    "highVolBarAtrMult": 3.0,
    "highVolAtrRatio": 1.5,
    "trendDebounceBars": 2,
    "breakoutLookbackBars": 20,
    "breakoutVolumeMult": 1.8,
    "breakoutInitialStopAtr": 1.5,
    "breakoutPartialTpR": 1.5,
    "breakoutPartialCloseRatio": 0.4,
    "breakoutTrailingAtr": 2.0,
    "highVolTightenAtr": 1.0,
    "extremeSentimentSizeRatio": 0.5,
    "extremeReversalTightStopAtr": 1.1,
    "rangeRsiOverbought": 68,
    "rangeRsiOversold": 32,
    "rangeStopAtr": 1.5,
    "rangeTakeProfitMode": "MID_BAND",
}


def now_ms() -> int:
    return int(time.time() * 1000)


def utc_date_str(ts_ms: Optional[int] = None) -> str:
    sec = (ts_ms if ts_ms is not None else now_ms()) / 1000.0
    return time.strftime("%Y-%m-%d", time.gmtime(sec))


class PaperDatabase:
    """Thread-safe SQLite persistence layer (WAL mode) for Auto Paper Trading."""

    def __init__(self, db_path: Path | str = DEFAULT_DB_PATH) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._init_schema()

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(str(self.db_path), timeout=15.0, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        try:
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    def _init_schema(self) -> None:
        with self._lock, self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS paper_account (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    initial_balance REAL NOT NULL DEFAULT 10000.0,
                    wallet_balance REAL NOT NULL DEFAULT 10000.0,
                    leverage INTEGER NOT NULL DEFAULT 5,
                    risk_per_trade_pct REAL NOT NULL DEFAULT 1.5,
                    max_position_margin_pct REAL NOT NULL DEFAULT 20.0,
                    taker_fee_rate REAL NOT NULL DEFAULT 0.0005,
                    slippage_rate REAL NOT NULL DEFAULT 0.0005,
                    maintenance_margin_rate REAL NOT NULL DEFAULT 0.005,
                    max_daily_loss_pct REAL NOT NULL DEFAULT 5.0,
                    max_concurrent_positions INTEGER NOT NULL DEFAULT 5,
                    scan_interval_sec INTEGER NOT NULL DEFAULT 10,
                    auto_enabled INTEGER NOT NULL DEFAULT 0,
                    daily_date_utc TEXT NOT NULL,
                    daily_start_equity REAL NOT NULL DEFAULT 10000.0,
                    daily_loss_locked INTEGER NOT NULL DEFAULT 0,
                    last_scan_at INTEGER DEFAULT NULL,
                    total_scans INTEGER NOT NULL DEFAULT 0,
                    webhook_enabled INTEGER NOT NULL DEFAULT 0,
                    webhook_url TEXT NOT NULL DEFAULT '',
                    sound_enabled INTEGER NOT NULL DEFAULT 1,
                    desktop_notify_enabled INTEGER NOT NULL DEFAULT 1,
                    engine_config_json TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );

                CREATE TABLE IF NOT EXISTS paper_positions (
                    id TEXT PRIMARY KEY,
                    symbol TEXT NOT NULL UNIQUE,
                    side TEXT NOT NULL,
                    origin_strategy TEXT NOT NULL,
                    entry_regime TEXT NOT NULL,
                    last_observed_regime TEXT NOT NULL,
                    leverage INTEGER NOT NULL,
                    entry_price REAL NOT NULL,
                    raw_entry_price REAL NOT NULL,
                    mark_price REAL NOT NULL,
                    initial_qty REAL NOT NULL,
                    remaining_qty REAL NOT NULL,
                    isolated_margin REAL NOT NULL,
                    liq_price REAL NOT NULL,
                    initial_stop_loss REAL NOT NULL,
                    current_stop_loss REAL NOT NULL,
                    initial_risk_r REAL NOT NULL,
                    take_profit REAL DEFAULT NULL,
                    partial_tp_done INTEGER NOT NULL DEFAULT 0,
                    partial_tp_price REAL DEFAULT NULL,
                    trailing_atr_mult REAL DEFAULT NULL,
                    tightened_by_high_vol INTEGER NOT NULL DEFAULT 0,
                    regime_switch_protected_count INTEGER NOT NULL DEFAULT 0,
                    highest_price REAL NOT NULL,
                    lowest_price REAL NOT NULL,
                    size_multiplier REAL NOT NULL DEFAULT 1.0,
                    entry_fee_remaining REAL NOT NULL DEFAULT 0.0,
                    entry_slippage_remaining REAL NOT NULL DEFAULT 0.0,
                    entry_reason TEXT NOT NULL DEFAULT '',
                    opened_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );

                CREATE TABLE IF NOT EXISTS paper_trades (
                    id TEXT PRIMARY KEY,
                    position_id TEXT NOT NULL,
                    symbol TEXT NOT NULL,
                    side TEXT NOT NULL,
                    leverage INTEGER NOT NULL,
                    strategy TEXT NOT NULL,
                    entry_regime TEXT NOT NULL,
                    exit_regime TEXT NOT NULL,
                    opened_at INTEGER NOT NULL,
                    closed_at INTEGER NOT NULL,
                    entry_price REAL NOT NULL,
                    exit_price REAL NOT NULL,
                    qty REAL NOT NULL,
                    notional REAL NOT NULL,
                    margin_released REAL NOT NULL,
                    fee REAL NOT NULL,
                    slippage REAL NOT NULL,
                    gross_pnl REAL NOT NULL,
                    net_pnl REAL NOT NULL,
                    roe_pct REAL NOT NULL,
                    r_multiple REAL NOT NULL,
                    close_reason TEXT NOT NULL,
                    is_partial INTEGER NOT NULL DEFAULT 0
                );

                CREATE TABLE IF NOT EXISTS paper_equity_snapshots (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    timestamp INTEGER NOT NULL,
                    total_equity REAL NOT NULL,
                    wallet_balance REAL NOT NULL,
                    unrealized_pnl REAL NOT NULL,
                    used_margin REAL NOT NULL,
                    open_positions_count INTEGER NOT NULL DEFAULT 0
                );

                CREATE TABLE IF NOT EXISTS paper_alerts (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    created_at INTEGER NOT NULL,
                    event_type TEXT NOT NULL,
                    severity TEXT NOT NULL,
                    symbol TEXT NOT NULL,
                    title TEXT NOT NULL,
                    message TEXT NOT NULL,
                    webhook_status TEXT NOT NULL DEFAULT 'SKIPPED'
                );
                """
            )

            row = conn.execute("SELECT id FROM paper_account WHERE id = 1").fetchone()
            if row is None:
                ts = now_ms()
                conn.execute(
                    """
                    INSERT INTO paper_account (
                        id, initial_balance, wallet_balance, daily_date_utc,
                        daily_start_equity, engine_config_json, created_at, updated_at
                    ) VALUES (1, 10000.0, 10000.0, ?, 10000.0, ?, ?, ?)
                    """,
                    (utc_date_str(ts), json.dumps(DEFAULT_ENGINE_CONFIG), ts, ts),
                )
                conn.execute(
                    """
                    INSERT INTO paper_equity_snapshots (
                        timestamp, total_equity, wallet_balance, unrealized_pnl,
                        used_margin, open_positions_count
                    ) VALUES (?, 10000.0, 10000.0, 0.0, 0.0, 0)
                    """,
                    (ts,),
                )

    def get_account(self) -> Dict[str, Any]:
        with self._lock, self._connect() as conn:
            row = conn.execute("SELECT * FROM paper_account WHERE id = 1").fetchone()
            assert row is not None
            data = dict(row)
            data["auto_enabled"] = bool(data["auto_enabled"])
            data["daily_loss_locked"] = bool(data["daily_loss_locked"])
            data["webhook_enabled"] = bool(data["webhook_enabled"])
            data["sound_enabled"] = bool(data["sound_enabled"])
            data["desktop_notify_enabled"] = bool(data["desktop_notify_enabled"])
            try:
                cfg = json.loads(data["engine_config_json"])
            except Exception:
                cfg = dict(DEFAULT_ENGINE_CONFIG)
            merged = {**DEFAULT_ENGINE_CONFIG, **cfg}
            data["engine_config"] = merged
            return data

    def update_account(self, **fields: Any) -> Dict[str, Any]:
        allowed = {
            "initial_balance",
            "wallet_balance",
            "leverage",
            "risk_per_trade_pct",
            "max_position_margin_pct",
            "taker_fee_rate",
            "slippage_rate",
            "maintenance_margin_rate",
            "max_daily_loss_pct",
            "max_concurrent_positions",
            "scan_interval_sec",
            "auto_enabled",
            "daily_date_utc",
            "daily_start_equity",
            "daily_loss_locked",
            "last_scan_at",
            "total_scans",
            "webhook_enabled",
            "webhook_url",
            "sound_enabled",
            "desktop_notify_enabled",
            "engine_config_json",
        }
        if "engine_config" in fields:
            cur = self.get_account()["engine_config"]
            merged = {**cur, **fields.pop("engine_config")}
            fields["engine_config_json"] = json.dumps(merged)

        updates: Dict[str, Any] = {}
        for k, v in fields.items():
            if k not in allowed:
                continue
            if isinstance(v, bool):
                updates[k] = 1 if v else 0
            else:
                updates[k] = v

        if not updates:
            return self.get_account()

        updates["updated_at"] = now_ms()
        set_clause = ", ".join(f"{k} = ?" for k in updates.keys())
        values = list(updates.values())

        with self._lock, self._connect() as conn:
            conn.execute(f"UPDATE paper_account SET {set_clause} WHERE id = 1", values)
        return self.get_account()

    def reset_account(self, initial_balance: Optional[float] = None) -> Dict[str, Any]:
        with self._lock, self._connect() as conn:
            cur = self.get_account()
            bal = float(initial_balance if initial_balance is not None else cur["initial_balance"])
            bal = max(100.0, bal)
            ts = now_ms()
            conn.execute("DELETE FROM paper_positions")
            conn.execute("DELETE FROM paper_trades")
            conn.execute("DELETE FROM paper_equity_snapshots")
            conn.execute("DELETE FROM paper_alerts")
            conn.execute(
                """
                UPDATE paper_account
                SET initial_balance = ?,
                    wallet_balance = ?,
                    max_position_margin_pct = CASE WHEN max_position_margin_pct > 20.0 THEN 20.0 ELSE max_position_margin_pct END,
                    max_concurrent_positions = CASE WHEN max_concurrent_positions > 5 THEN 5 ELSE max_concurrent_positions END,
                    daily_date_utc = ?,
                    daily_start_equity = ?,
                    daily_loss_locked = 0,
                    total_scans = 0,
                    updated_at = ?
                WHERE id = 1
                """,
                (bal, bal, utc_date_str(ts), bal, ts),
            )
            conn.execute(
                """
                INSERT INTO paper_equity_snapshots (
                    timestamp, total_equity, wallet_balance, unrealized_pnl,
                    used_margin, open_positions_count
                ) VALUES (?, ?, ?, 0.0, 0.0, 0)
                """,
                (ts, bal, bal),
            )
        return self.get_account()

    # ---------- Positions ----------

    def list_positions(self) -> List[Dict[str, Any]]:
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM paper_positions ORDER BY opened_at DESC"
            ).fetchall()
            out = []
            for r in rows:
                d = dict(r)
                d["partial_tp_done"] = bool(d["partial_tp_done"])
                d["tightened_by_high_vol"] = bool(d["tightened_by_high_vol"])
                out.append(d)
            return out

    def get_position(self, position_id: str) -> Optional[Dict[str, Any]]:
        with self._lock, self._connect() as conn:
            r = conn.execute(
                "SELECT * FROM paper_positions WHERE id = ?", (position_id,)
            ).fetchone()
            if not r:
                return None
            d = dict(r)
            d["partial_tp_done"] = bool(d["partial_tp_done"])
            d["tightened_by_high_vol"] = bool(d["tightened_by_high_vol"])
            return d

    def upsert_position(self, pos: Dict[str, Any]) -> None:
        cols = [
            "id",
            "symbol",
            "side",
            "origin_strategy",
            "entry_regime",
            "last_observed_regime",
            "leverage",
            "entry_price",
            "raw_entry_price",
            "mark_price",
            "initial_qty",
            "remaining_qty",
            "isolated_margin",
            "liq_price",
            "initial_stop_loss",
            "current_stop_loss",
            "initial_risk_r",
            "take_profit",
            "partial_tp_done",
            "partial_tp_price",
            "trailing_atr_mult",
            "tightened_by_high_vol",
            "regime_switch_protected_count",
            "highest_price",
            "lowest_price",
            "size_multiplier",
            "entry_fee_remaining",
            "entry_slippage_remaining",
            "entry_reason",
            "opened_at",
            "updated_at",
        ]
        vals = []
        for c in cols:
            v = pos.get(c)
            if isinstance(v, bool):
                vals.append(1 if v else 0)
            else:
                vals.append(v)
        placeholders = ", ".join(["?"] * len(cols))
        col_list = ", ".join(cols)
        with self._lock, self._connect() as conn:
            conn.execute(
                f"INSERT OR REPLACE INTO paper_positions ({col_list}) VALUES ({placeholders})",
                vals,
            )

    def delete_position(self, position_id: str) -> None:
        with self._lock, self._connect() as conn:
            conn.execute("DELETE FROM paper_positions WHERE id = ?", (position_id,))

    # ---------- Trades ----------

    def insert_trade(self, trade: Dict[str, Any]) -> None:
        cols = [
            "id",
            "position_id",
            "symbol",
            "side",
            "leverage",
            "strategy",
            "entry_regime",
            "exit_regime",
            "opened_at",
            "closed_at",
            "entry_price",
            "exit_price",
            "qty",
            "notional",
            "margin_released",
            "fee",
            "slippage",
            "gross_pnl",
            "net_pnl",
            "roe_pct",
            "r_multiple",
            "close_reason",
            "is_partial",
        ]
        vals = [
            (1 if trade.get(c) else 0) if isinstance(trade.get(c), bool) else trade.get(c)
            for c in cols
        ]
        placeholders = ", ".join(["?"] * len(cols))
        col_list = ", ".join(cols)
        with self._lock, self._connect() as conn:
            conn.execute(
                f"INSERT INTO paper_trades ({col_list}) VALUES ({placeholders})", vals
            )

    def list_trades(self, limit: int = 200) -> List[Dict[str, Any]]:
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM paper_trades ORDER BY closed_at DESC LIMIT ?", (limit,)
            ).fetchall()
            out = []
            for r in rows:
                d = dict(r)
                d["is_partial"] = bool(d["is_partial"])
                out.append(d)
            return out

    # ---------- Equity Snapshots ----------

    def record_equity_snapshot(
        self,
        total_equity: float,
        wallet_balance: float,
        unrealized_pnl: float,
        used_margin: float,
        open_positions_count: int,
        force: bool = False,
        ts: Optional[int] = None,
    ) -> None:
        stamp = ts if ts is not None else now_ms()
        with self._lock, self._connect() as conn:
            if not force:
                last = conn.execute(
                    "SELECT timestamp, total_equity FROM paper_equity_snapshots ORDER BY id DESC LIMIT 1"
                ).fetchone()
                if last is not None:
                    # Throttle identical snapshots within 20s unless equity moved > $0.50
                    if stamp - int(last["timestamp"]) < 20_000 and abs(float(last["total_equity"]) - total_equity) < 0.5:
                        return
            conn.execute(
                """
                INSERT INTO paper_equity_snapshots (
                    timestamp, total_equity, wallet_balance, unrealized_pnl,
                    used_margin, open_positions_count
                ) VALUES (?, ?, ?, ?, ?, ?)
                """,
                (stamp, total_equity, wallet_balance, unrealized_pnl, used_margin, open_positions_count),
            )
            # Keep last 2000 snapshots bounded
            conn.execute(
                """
                DELETE FROM paper_equity_snapshots
                WHERE id NOT IN (
                    SELECT id FROM paper_equity_snapshots ORDER BY id DESC LIMIT 2000
                )
                """
            )

    def list_equity_snapshots(self, limit: int = 500) -> List[Dict[str, Any]]:
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                """
                SELECT * FROM (
                    SELECT * FROM paper_equity_snapshots ORDER BY id DESC LIMIT ?
                ) ORDER BY id ASC
                """,
                (limit,),
            ).fetchall()
            return [dict(r) for r in rows]

    # ---------- Alerts ----------

    def insert_alert(
        self,
        event_type: str,
        severity: str,
        symbol: str,
        title: str,
        message: str,
        webhook_status: str = "SKIPPED",
    ) -> Dict[str, Any]:
        ts = now_ms()
        with self._lock, self._connect() as conn:
            cur = conn.execute(
                """
                INSERT INTO paper_alerts (
                    created_at, event_type, severity, symbol, title, message, webhook_status
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (ts, event_type, severity, symbol, title, message, webhook_status),
            )
            alert_id = cur.lastrowid
            # Keep last 200 alerts
            conn.execute(
                """
                DELETE FROM paper_alerts
                WHERE id NOT IN (SELECT id FROM paper_alerts ORDER BY id DESC LIMIT 200)
                """
            )
        return {
            "id": alert_id,
            "created_at": ts,
            "event_type": event_type,
            "severity": severity,
            "symbol": symbol,
            "title": title,
            "message": message,
            "webhook_status": webhook_status,
        }

    def update_alert_webhook_status(self, alert_id: int, status: str) -> None:
        with self._lock, self._connect() as conn:
            conn.execute(
                "UPDATE paper_alerts SET webhook_status = ? WHERE id = ?",
                (status, alert_id),
            )

    def list_alerts(self, limit: int = 60) -> List[Dict[str, Any]]:
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM paper_alerts ORDER BY id DESC LIMIT ?", (limit,)
            ).fetchall()
            return [dict(r) for r in rows]
