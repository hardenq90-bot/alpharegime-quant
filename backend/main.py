from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager
from typing import Any, Dict, List, Optional

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from database import PaperDatabase, now_ms
from indicators_regime import Candle
from market_data import BinanceMarketClient
from notifier import AlertNotifier
from paper_engine import PaperTradingEngine

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s")
logger = logging.getLogger("alpharegime.paper")

db = PaperDatabase()
notifier = AlertNotifier(db)
market_client = BinanceMarketClient()
engine = PaperTradingEngine(db, notifier)

_scan_lock = asyncio.Lock()
_loop_task: Optional[asyncio.Task[Any]] = None


async def execute_live_scan(force_refresh_klines: bool = False) -> Dict[str, Any]:
    async with _scan_lock:
        snapshot = await market_client.fetch_market_snapshot(
            force_refresh_klines=force_refresh_klines
        )
        if not snapshot:
            raise RuntimeError("无法从 Binance 获取实时永续行情")
        return engine.run_scan_cycle(snapshot)


async def auto_execution_loop() -> None:
    """Continuous background async task monitoring live Binance markets & simulated positions."""
    logger.info("Auto Paper Trading background loop started.")
    # Initial gentle delay so FastAPI starts serving immediately
    await asyncio.sleep(1.5)
    while True:
        interval = 10
        try:
            acct = db.get_account()
            interval = max(5, min(60, int(acct.get("scan_interval_sec", 10))))
            positions = db.list_positions()
            # Scan whenever auto trading is enabled OR there are open positions needing mark price updates
            if acct["auto_enabled"] or len(positions) > 0 or acct["last_scan_at"] is None:
                res = await execute_live_scan(force_refresh_klines=False)
                logger.info("Paper scan tick: %s", res["summary"])
        except asyncio.CancelledError:
            logger.info("Auto Paper Trading background loop cancelled.")
            raise
        except Exception as exc:
            logger.warning("Auto scan tick error: %s", exc)
        await asyncio.sleep(interval)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global _loop_task
    _loop_task = asyncio.create_task(auto_execution_loop())
    try:
        yield
    finally:
        if _loop_task is not None:
            _loop_task.cancel()
            try:
                await _loop_task
            except asyncio.CancelledError:
                pass
        await market_client.close()


app = FastAPI(
    title="AlphaRegime Auto Paper Trading Engine",
    version="1.0.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# ---------- Pydantic Request Models ----------

class ToggleRequest(BaseModel):
    enabled: bool


class AccountConfigUpdate(BaseModel):
    initial_balance: Optional[float] = Field(default=None, ge=100.0, le=100_000_000.0)
    leverage: Optional[int] = Field(default=None, ge=1, le=50)
    risk_per_trade_pct: Optional[float] = Field(default=None, ge=0.2, le=20.0)
    max_position_margin_pct: Optional[float] = Field(default=None, ge=5.0, le=90.0)
    taker_fee_rate: Optional[float] = Field(default=None, ge=0.0, le=0.01)
    slippage_rate: Optional[float] = Field(default=None, ge=0.0, le=0.01)
    max_daily_loss_pct: Optional[float] = Field(default=None, ge=0.5, le=50.0)
    max_concurrent_positions: Optional[int] = Field(default=None, ge=1, le=10)
    scan_interval_sec: Optional[int] = Field(default=None, ge=5, le=60)
    webhook_enabled: Optional[bool] = None
    webhook_url: Optional[str] = None
    sound_enabled: Optional[bool] = None
    desktop_notify_enabled: Optional[bool] = None


class ResetRequest(BaseModel):
    initial_balance: Optional[float] = Field(default=None, ge=100.0, le=100_000_000.0)


class EngineConfigSync(BaseModel):
    engine_config: Dict[str, Any]


# ---------- REST Endpoints ----------

@app.get("/api/health")
async def health() -> Dict[str, Any]:
    acct = db.get_account()
    return {
        "status": "ok",
        "auto_enabled": acct["auto_enabled"],
        "last_scan_at": acct["last_scan_at"],
        "total_scans": acct["total_scans"],
        "db_path": str(db.db_path),
    }


@app.get("/api/paper/state")
async def get_paper_state() -> Dict[str, Any]:
    state = engine.compute_account_summary()
    state["regimes"] = engine.last_regime_map
    return state


@app.post("/api/paper/toggle")
async def toggle_auto_trading(body: ToggleRequest) -> Dict[str, Any]:
    db.update_account(auto_enabled=body.enabled)
    notifier.emit(
        event_type="AUTO_TOGGLE",
        severity="INFO",
        symbol="SYSTEM",
        title="自动模拟交易已开启" if body.enabled else "自动模拟交易已暂停",
        message=(
            "后台托管循环已启动，将按策略信号自动执行开仓、1.5R减仓保本与ATR移动止盈。"
            if body.enabled
            else "后台自动开平仓已暂停，您仍可随时手动市价平仓。"
        ),
        schedule_webhook=False,
    )
    scan_result = None
    if body.enabled:
        try:
            scan_result = await execute_live_scan(force_refresh_klines=False)
        except Exception as exc:
            logger.warning("Immediate scan on toggle failed: %s", exc)
    state = engine.compute_account_summary()
    state["regimes"] = engine.last_regime_map
    state["scan_result"] = scan_result
    return state


@app.patch("/api/paper/config")
async def update_paper_config(body: AccountConfigUpdate) -> Dict[str, Any]:
    payload = body.model_dump(exclude_none=True)
    # If initial_balance changed and there are zero positions and zero trades, update wallet balance too!
    if "initial_balance" in payload:
        positions = db.list_positions()
        trades = db.list_trades(1)
        if len(positions) == 0 and len(trades) == 0:
            bal = float(payload["initial_balance"])
            payload["wallet_balance"] = bal
            payload["daily_start_equity"] = bal
    db.update_account(**payload)
    state = engine.compute_account_summary()
    state["regimes"] = engine.last_regime_map
    return state


@app.patch("/api/paper/engine-config")
async def sync_engine_config(body: EngineConfigSync) -> Dict[str, Any]:
    db.update_account(engine_config=body.engine_config)
    return {"status": "ok", "engine_config": db.get_account()["engine_config"]}


@app.post("/api/paper/reset")
async def reset_paper_account(body: ResetRequest) -> Dict[str, Any]:
    async with _scan_lock:
        db.reset_account(initial_balance=body.initial_balance)
        notifier.emit(
            event_type="ACCOUNT_RESET",
            severity="INFO",
            symbol="ACCOUNT",
            title="模拟盘账户已重置",
            message=f"虚拟资金池已重置为 {db.get_account()['initial_balance']:.2f} USDT，持仓与成交记录已清空。",
            schedule_webhook=False,
        )
    state = engine.compute_account_summary()
    state["regimes"] = engine.last_regime_map
    return state


@app.post("/api/paper/scan-now")
async def scan_now() -> Dict[str, Any]:
    try:
        res = await execute_live_scan(force_refresh_klines=True)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    state = engine.compute_account_summary()
    state["regimes"] = engine.last_regime_map
    state["scan_result"] = res
    return state


@app.post("/api/paper/positions/{position_id}/close")
async def manual_close_position(position_id: str) -> Dict[str, Any]:
    async with _scan_lock:
        pos = db.get_position(position_id)
        if not pos:
            raise HTTPException(status_code=404, detail="未找到该模拟持仓")

        # Pull freshest live mark price from Binance before executing manual market close
        exit_price = float(pos["mark_price"])
        try:
            prem = await market_client.fetch_premium_map()
            sym_p = prem.get(pos["symbol"])
            if sym_p and sym_p["mark_price"] > 0:
                exit_price = sym_p["mark_price"]
        except Exception:
            pass

        reg = engine.last_regime_map.get(pos["symbol"])
        exit_regime = reg["regime"] if reg else pos["last_observed_regime"]

        trade = engine.close_position(
            position_id=position_id,
            raw_exit_price=exit_price,
            exit_regime=exit_regime,
            close_reason="手动市价平仓",
            close_ratio=1.0,
            timestamp_ms=now_ms(),
        )
        if not trade:
            raise HTTPException(status_code=400, detail="平仓执行失败")

    state = engine.compute_account_summary()
    state["regimes"] = engine.last_regime_map
    state["closed_trade"] = trade
    return state


@app.post("/api/paper/alerts/test")
async def trigger_test_alert() -> Dict[str, Any]:
    alert = await notifier.send_test_alert()
    return {"status": "ok", "alert": alert}


@app.post("/api/paper/replay-recent")
async def replay_recent_binance_window(bars: int = 96) -> Dict[str, Any]:
    """
    Replays the last N (default 96 = 24 hours) real Binance 15m candles bar-by-bar through
    the exact PaperTradingEngine so users can immediately watch and audit full auto open,
    1.5R partial close + breakeven, ATR trailing / BB target close, and SQLite persistence
    on real recent Binance market action.
    """
    bars = max(24, min(160, bars))
    async with _scan_lock:
        acct = db.get_account()
        if not acct["auto_enabled"]:
            raise HTTPException(status_code=400, detail="请先开启「自动模拟交易」总控开关再执行托管演练")

        snapshot = await market_client.fetch_market_snapshot(force_refresh_klines=True)
        if not snapshot:
            raise HTTPException(status_code=502, detail="无法拉取 Binance 实时 K 线")

        # Determine common aligned length
        min_len = min(len(v["candles_15m"]) for v in snapshot.values())
        if min_len < 120:
            raise HTTPException(status_code=502, detail="K 线历史长度不足")

        start_i = max(80, min_len - bars)
        total_opened = 0
        total_partial = 0
        total_closed = 0

        for step_idx in range(start_i, min_len):
            step_snap: Dict[str, Dict[str, Any]] = {}
            for sym, payload in snapshot.items():
                sliced: List[Candle] = payload["candles_15m"][: step_idx + 1]
                cur_bar = sliced[-1]
                step_snap[sym] = {
                    "symbol": sym,
                    "mark_price": cur_bar.close,
                    "funding_rate": cur_bar.funding_rate,
                    "candles_15m": sliced,
                }
            step_ts = max(v["candles_15m"][step_idx].timestamp for v in snapshot.values())
            res = engine.run_scan_cycle(step_snap, override_ts_ms=step_ts)
            total_opened += res["opened"]
            total_partial += res["partial_closed"]
            total_closed += res["closed"]

        # Final sync to current live mark price
        live_res = engine.run_scan_cycle(snapshot)
        total_opened += live_res["opened"]
        total_partial += live_res["partial_closed"]
        total_closed += live_res["closed"]

    state = engine.compute_account_summary()
    state["regimes"] = engine.last_regime_map
    state["replay_summary"] = {
        "bars_replayed": min_len - start_i,
        "opened": total_opened,
        "partial_closed": total_partial,
        "closed": total_closed,
    }
    return state
