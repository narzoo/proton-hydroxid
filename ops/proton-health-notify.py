#!/usr/bin/env python3
import fcntl
import json
import os
import sys
import tempfile
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

HEALTH_FILE = Path(
    os.environ.get(
        "PROTON_HEALTH_FILE",
        "/var/lib/docker/volumes/n8n_n8n-data/_data/proton-health/quarantine.json",
    )
)
NOTIFIED_FILE = Path(
    os.environ.get(
        "PROTON_HEALTH_NOTIFIED_FILE",
        "/var/lib/docker/volumes/n8n_n8n-data/_data/proton-health/notified.json",
    )
)
LOCK_FILE = Path(os.environ.get("PROTON_HEALTH_LOCK_FILE", "/run/proton-health-notify.lock"))
WEBHOOK_URL = os.environ.get("MATTERMOST_WEBHOOK_URL", "").strip()
MATTERMOST_CHANNEL = os.environ.get("MATTERMOST_CHANNEL", "").strip()
REMINDER_SECONDS = int(os.environ.get("PROTON_HEALTH_REMINDER_SECONDS", "21600"))
STALE_SECONDS = int(os.environ.get("PROTON_HEALTH_STALE_SECONDS", "900"))


def utc_now():
    return datetime.now(timezone.utc)


def parse_time(value):
    if not value:
        return None
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def read_json(path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return default


def atomic_write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(value, handle, indent=2, sort_keys=True)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    finally:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass


def post_message(text):
    payload = {"text": text}
    if MATTERMOST_CHANNEL:
        payload["channel"] = MATTERMOST_CHANNEL
    request = urllib.request.Request(
        WEBHOOK_URL,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    last_error = None
    for attempt in range(3):
        try:
            with urllib.request.urlopen(request, timeout=10) as response:
                if 200 <= response.status < 300:
                    return
                last_error = RuntimeError(f"HTTP {response.status}")
        except (urllib.error.URLError, TimeoutError, OSError) as error:
            last_error = error
        time.sleep(2**attempt)
    raise RuntimeError(f"Mattermost delivery failed: {last_error}")


def duration_text(start, end):
    if not start or not end:
        return "unknown"
    seconds = max(0, int((end - start).total_seconds()))
    hours, remainder = divmod(seconds, 3600)
    minutes, _ = divmod(remainder, 60)
    return f"{hours}h {minutes}m" if hours else f"{minutes}m"


def event_message(event):
    account = event.get("account") or event.get("label") or "unknown"
    label = event.get("label") or account
    event_type = event.get("type")
    if event_type in ("bridge_timeout", "bridge_cooldown"):
        title = (
            "#### ALERT: Proton bridge entered cooldown"
            if event_type == "bridge_cooldown"
            else "#### WARNING: Proton bridge account timeout"
        )
        return (
            f"{title}\n"
            f"- Bridge: `{event.get('bridge', 'unknown')}`\n"
            f"- Node: `{event.get('nodeName', 'unknown')}`\n"
            f"- Account: `{label}`\n"
            f"- Mailbox: `{event.get('mailbox', 'unknown')}`\n"
            f"- Bridge failures: `{event.get('bridgeFailures', 'unknown')}`\n"
            f"- Queue depth: `{event.get('queueDepth', 'unknown')}`\n"
            f"- Reason: `{event.get('reason', 'unknown')}`"
        )
    if event.get("type") == "recovered":
        return (
            "#### RECOVERED: Proton account operational\n"
            f"- Account: `{account}`\n"
            f"- Label: `{label}`\n"
            f"- Downtime: `{duration_text(parse_time(event.get('quarantinedAt')), parse_time(event.get('recoveredAt')))}`\n"
            "- INBOX and Spam polling resumed automatically."
        )
    if event.get("type") == "bridge_recovered":
        return (
            "#### RECOVERED: Proton bridge verified operational\n"
            f"- Bridge: `{event.get('bridge', 'unknown')}`\n"
            f"- Verified by: `{event.get('nodeName', 'unknown')}` -> `{event.get('label', 'unknown')}` [{event.get('mailbox', 'unknown')}]\n"
            f"- Check: `{event.get('reason', 'successful IMAP poll')}`\n"
            "- The recovery is confirmed by IMAP login and mailbox listing, not only by a container restart."
        )
    code = event.get("reasonCode") or "unknown"
    next_retry = event.get("nextRetryAt") or "scheduled automatically"
    return (
        "#### ALERT: Proton account quarantined\n"
        f"- Account: `{account}`\n"
        f"- Label: `{label}`\n"
        f"- Reason code: `{code}`\n"
        f"- Reason: `{event.get('reason', 'unknown')}`\n"
        f"- Next retry: `{next_retry}`\n"
        "- Other Proton accounts continue polling."
    )


def main():
    if not WEBHOOK_URL:
        raise RuntimeError("MATTERMOST_WEBHOOK_URL is not configured")

    LOCK_FILE.parent.mkdir(parents=True, exist_ok=True)
    with LOCK_FILE.open("w", encoding="utf-8") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 0

        health = read_json(HEALTH_FILE, None)
        state = read_json(
            NOTIFIED_FILE,
            {"version": 1, "events": {}, "reminders": {}, "staleEventId": None},
        )
        now = utc_now()

        if health is None:
            return 0

        updated_at = parse_time(health.get("updatedAt"))
        if updated_at and (now - updated_at).total_seconds() >= STALE_SECONDS:
            stale_event_id = f"stale:{health.get('updatedAt')}"
            if state.get("staleEventId") != stale_event_id:
                post_message(
                    "#### ALERT: Proton health monitor is stale\n"
                    f"- Last update: `{health.get('updatedAt')}`\n"
                    "- The n8n Proton trigger health file is no longer updating."
                )
                state["staleEventId"] = stale_event_id
        else:
            state["staleEventId"] = None

        for event in health.get("events", []):
            event_id = event.get("eventId")
            notify_after = parse_time(event.get("notifyAfter"))
            if not event_id or (notify_after and notify_after > now):
                continue
            if event_id in state["events"]:
                continue
            # Individual account timeouts are diagnostic noise during a bridge outage.
            # The corresponding bridge_cooldown event is the single actionable alert.
            if event.get("type") == "bridge_timeout":
                state["events"][event_id] = now.isoformat()
                continue
            post_message(event_message(event))
            state["events"][event_id] = now.isoformat()
            if event.get("type") == "quarantined" and event.get("accountKey"):
                state["reminders"][event["accountKey"]] = now.isoformat()

        for key, record in health.get("accounts", {}).items():
            if record.get("status") != "quarantined":
                state["reminders"].pop(key, None)
                continue
            notify_after = parse_time(record.get("notifyAfter"))
            if notify_after and notify_after > now:
                continue
            last_reminder = parse_time(state["reminders"].get(key))
            if last_reminder and (now - last_reminder).total_seconds() < REMINDER_SECONDS:
                continue
            if record.get("eventId") not in state["events"]:
                continue
            post_message(
                "#### REMINDER: Proton account remains quarantined\n"
                f"- Account: `{record.get('account', 'unknown')}`\n"
                f"- Label: `{record.get('label', 'unknown')}`\n"
                f"- Reason: `{record.get('reason', 'unknown')}`\n"
                f"- Since: `{record.get('quarantinedAt', 'unknown')}`\n"
                f"- Next retry: `{record.get('nextRetryAt', 'unknown')}`"
            )
            state["reminders"][key] = now.isoformat()

        atomic_write(NOTIFIED_FILE, state)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:
        print(f"proton-health-notify: {error}", file=sys.stderr)
        sys.exit(1)
