from __future__ import annotations

import asyncio
from typing import Any, Dict, Optional

import httpx

from database import PaperDatabase


class AlertNotifier:
    """
    Persists alerts into SQLite (consumed by frontend for Desktop Notification + Audio chime)
    and optionally dispatches async remote Webhook pushes (DingTalk / Feishu / Telegram / Slack / Generic).
    """

    def __init__(self, db: PaperDatabase) -> None:
        self.db = db

    def emit(
        self,
        event_type: str,
        severity: str,
        symbol: str,
        title: str,
        message: str,
        schedule_webhook: bool = True,
    ) -> Dict[str, Any]:
        acct = self.db.get_account()
        webhook_url = (acct.get("webhook_url") or "").strip()
        webhook_enabled = bool(acct.get("webhook_enabled")) and bool(webhook_url)

        initial_status = "PENDING" if (webhook_enabled and schedule_webhook) else "SKIPPED"
        alert = self.db.insert_alert(
            event_type=event_type,
            severity=severity,
            symbol=symbol,
            title=title,
            message=message,
            webhook_status=initial_status,
        )

        if webhook_enabled and schedule_webhook:
            try:
                loop = asyncio.get_running_loop()
                loop.create_task(self._push_webhook(int(alert["id"]), webhook_url, alert))
            except RuntimeError:
                # Sync context (e.g., unit tests without event loop)
                self.db.update_alert_webhook_status(int(alert["id"]), "SKIPPED")

        return alert

    async def send_test_alert(self) -> Dict[str, Any]:
        acct = self.db.get_account()
        webhook_url = (acct.get("webhook_url") or "").strip()
        webhook_enabled = bool(acct.get("webhook_enabled")) and bool(webhook_url)

        alert = self.db.insert_alert(
            event_type="TEST_NOTIFICATION",
            severity="INFO",
            symbol="SYSTEM",
            title="AlphaRegime 提醒通道测试",
            message="桌面弹窗、提示音与远程 Webhook 联动通道已就绪。",
            webhook_status="PENDING" if webhook_enabled else "LOCAL_ONLY",
        )
        if webhook_enabled:
            await self._push_webhook(int(alert["id"]), webhook_url, alert)
            alerts = self.db.list_alerts(1)
            if alerts:
                return alerts[0]
        return alert

    async def _push_webhook(self, alert_id: int, url: str, alert: Dict[str, Any]) -> None:
        text = f"[AlphaRegime 模拟盘] {alert['title']}\n标的: {alert['symbol']} | 级别: {alert['severity']}\n{alert['message']}"
        lower = url.lower()

        if "oapi.dingtalk.com" in lower:
            payload: Dict[str, Any] = {"msgtype": "text", "text": {"content": text}}
        elif "open.feishu.cn" in lower or "open.larksuite.com" in lower:
            payload = {"msg_type": "text", "content": {"text": text}}
        elif "discord.com/api/webhooks" in lower:
            payload = {"content": text}
        elif "hooks.slack.com" in lower:
            payload = {"text": text}
        else:
            payload = {
                "source": "AlphaRegime-AutoPaper",
                "event_type": alert["event_type"],
                "severity": alert["severity"],
                "symbol": alert["symbol"],
                "title": alert["title"],
                "message": alert["message"],
                "text": text,
                "timestamp": alert["created_at"],
            }

        try:
            async with httpx.AsyncClient(timeout=6.0) as client:
                resp = await client.post(url, json=payload)
                status = "SENT" if 200 <= resp.status_code < 300 else f"HTTP_{resp.status_code}"
                self.db.update_alert_webhook_status(alert_id, status)
        except Exception:
            self.db.update_alert_webhook_status(alert_id, "FAILED")
