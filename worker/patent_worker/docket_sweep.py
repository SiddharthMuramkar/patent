"""Content-free DBOS-style docket sweep worker.

The sweep runs every 5 minutes, catches up on worker startup, claims docket
commands through ``patent.docket_workflow_commands`` with ``SKIP LOCKED``, guards each
application with a transaction-scoped advisory lock, emits content-free
notifications and delivers the transactional outbox. It makes zero LLM calls.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import secrets
from datetime import date, datetime, time, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx
from psycopg.types.json import Jsonb

log = logging.getLogger("patent_worker")

SCHEDULE_NAME = "docket_sweep"
SCHEDULE_INTERVAL_SECONDS = 300
CATCH_UP_ON_STARTUP = True
ZERO_LLM_CALLS = True

STANDARD_BUCKET_DAYS = (90, 60, 30, 14, 7, 3, 1, 0)
SHORT_BUCKET_DAYS = (14, 7, 3, 1, 0)
OVERDUE_FIXED_DAYS = (1, 7, 14)
IMMEDIATE_BUCKETS = {"T-0", "T-1"}
IMMEDIATE_ALERT_TYPES = {"earlier_date_applied", "missed_declared", "heartbeat_alert"}
DEFAULT_EMAIL_ENDPOINT = "https://email.patent.invalid/send"

DBOS_SCHEDULE = {
    "name": SCHEDULE_NAME,
    "interval_seconds": SCHEDULE_INTERVAL_SECONDS,
    "catch_up_on_startup": CATCH_UP_ON_STARTUP,
    "llm_calls": 0,
}


def utc_now(explicit: datetime | None = None) -> datetime:
    if explicit is not None:
        if explicit.tzinfo is None:
            return explicit.replace(tzinfo=timezone.utc)
        return explicit.astimezone(timezone.utc)
    raw = os.getenv("PATENT_TEST_NOW")
    if raw:
        parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed.astimezone(timezone.utc)
    return datetime.now(timezone.utc)


def next_digest_at(now: datetime) -> datetime:
    at = utc_now(now)
    digest = datetime.combine(at.date(), time(9, 0, 0), tzinfo=timezone.utc)
    if at <= digest:
        return digest
    return digest + timedelta(days=1)


def _zone(name: str | None) -> ZoneInfo:
    try:
        return ZoneInfo(name or "UTC")
    except (ZoneInfoNotFoundError, ValueError):
        return ZoneInfo("UTC")


def _office_today(now: datetime, office_timezone: str | None) -> date:
    return utc_now(now).astimezone(_zone(office_timezone)).date()


def _as_date(value: Any) -> date | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    return date.fromisoformat(str(value)[:10])


def _as_datetime(value: Any) -> datetime | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return utc_now(value)
    parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    return utc_now(parsed)


def pick_bucket(
    cadence: str,
    due_date: date,
    due_at: datetime | None,
    now: datetime,
    office_timezone: str = "UTC",
) -> tuple[str, bool, int] | None:
    """Return (bucket, urgent, days_delta) for the most recently triggered bucket."""
    at = utc_now(now)
    today = _office_today(at, office_timezone)
    days_until = (due_date - today).days
    if days_until > 0:
        days = SHORT_BUCKET_DAYS if cadence == "short" else STANDARD_BUCKET_DAYS
        candidates = [value for value in days if value >= days_until]
        if not candidates:
            return None
        threshold = min(candidates)
        return f"T-{threshold}", threshold <= 1, days_until
    if days_until == 0 and (due_at is None or at <= due_at):
        return "T-0", True, 0
    days_overdue = max(1, -days_until)
    if days_overdue <= 14:
        threshold = max(value for value in OVERDUE_FIXED_DAYS if value <= days_overdue)
    else:
        threshold = 14 + ((days_overdue - 14) // 7) * 7
    return f"T+{threshold}", True, -days_overdue


def escalation_roles_for_bucket(bucket: str) -> list[str]:
    if bucket.startswith("T+"):
        return ["assignee", "matter_lead", "practitioner_reviewer", "tenant_owner"]
    try:
        days = int(bucket[2:])
    except ValueError:
        return ["matter_lead"]
    if days <= 3:
        return ["assignee", "matter_lead", "practitioner_reviewer", "tenant_owner"]
    if days <= 14:
        return ["assignee", "matter_lead", "practitioner_reviewer"]
    return ["assignee", "matter_lead"]


def is_urgent(alert_type: str, bucket: str) -> bool:
    return alert_type in IMMEDIATE_ALERT_TYPES or bucket in IMMEDIATE_BUCKETS or bucket.startswith("T+")


def _fallback_email(user_id: str) -> str:
    digest = hashlib.sha256(user_id.encode("utf-8")).hexdigest()[:16]
    return f"user-{digest}@notify.patent.invalid"


def opaque_link(token: str) -> str:
    origin = os.environ.get("PATENT_APP_ORIGIN", "").strip().rstrip("/")
    if not origin:
        origin = "https://app.patent.invalid"
    return f"{origin}/docket/open/{token}"


def build_reminder_content(
    *,
    bucket: str,
    alert_type: str,
    template_code: str,
    reference: str,
    due_date: str | None,
    office: str,
    token: str,
    include_ics: bool = False,
    digest_entries: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    subject = {
        "earlier_date_applied": "Patent docket: earlier statutory deadline applied",
        "missed_declared": "Patent docket: deadline declared missed",
    }.get(alert_type, "Patent docket: 09:00 deadline digest" if template_code == "DIGEST_REMINDER"
            else f"Patent docket reminder {bucket}")
    lines = [
        "This is a content-free automated docket notice.",
        f"Template: {template_code}",
        f"Bucket: {bucket}",
        f"Alert: {alert_type}",
        f"Reference: {reference}",
        f"Office: {office}",
        f"Due date (office civil): {due_date or 'unscheduled'}",
    ]
    if digest_entries:
        lines.append(f"Digest entries: {len(digest_entries)}")
        for entry in digest_entries:
            lines.append(f"- {entry.get('reference')} {entry.get('bucket')} {entry.get('dueDate') or 'unscheduled'}")
    lines.append(f"Open: {opaque_link(token)}")
    content: dict[str, Any] = {"subject": subject, "text": "\n".join(lines)}
    if include_ics:
        compact_due = (due_date or "").replace("-", "")
        ics_lines = [
            "BEGIN:VCALENDAR",
            "VERSION:2.0",
            "PRODID:-//Patent Studio//Docket//EN",
            "BEGIN:VEVENT",
            f"UID:{reference}@docket.patent.invalid",
            "DTSTAMP:19700101T000000Z",
            *( [f"DTSTART;VALUE=DATE:{compact_due}"] if compact_due else [] ),
            f"SUMMARY:Patent docket {bucket}",
            f"DESCRIPTION:Opaque reference {token}",
            "END:VEVENT",
            "END:VCALENDAR",
        ]
        content["ics"] = {
            "filename": "patent-deadline.ics",
            "content": "\r\n".join(ics_lines) + "\r\n",
        }
    return content


def _resolve_recipients(
    conn: Any,
    tenant_id: str,
    matter_id: str,
    application_id: str,
    role: str,
) -> list[dict[str, str]]:
    rows = conn.execute(
        """SELECT user_id, email FROM patent.docket_worker_recipients(%s, %s, %s, %s)""",
        (tenant_id, matter_id, application_id, role),
    ).fetchall()
    return [
        {"userId": str(row["user_id"]), "email": row["email"] or _fallback_email(str(row["user_id"]))}
        for row in sorted(rows, key=lambda item: str(item["user_id"]))
    ]


def _dedupe_key(
    deadline_instance_id: str,
    bucket: str,
    channel: str,
    role: str,
    user_id: str,
) -> str:
    digest = hashlib.sha256(
        f"{deadline_instance_id}|{bucket}|{channel}|{role}|{user_id}".encode("utf-8")
    ).hexdigest()[:24]
    return f"w:{deadline_instance_id}:{bucket}:{channel}:{role}:{digest}"


def _emit_notifications(
    conn: Any,
    application: dict[str, Any],
    deadline: dict[str, Any],
    bucket: str,
    urgent: bool,
    now: datetime,
) -> int:
    tenant_id = str(application["tenant_id"])
    matter_id = str(application["matter_id"])
    application_id = str(application["application_id"])
    deadline_id = str(deadline["deadline_instance_id"])
    created = 0
    scheduled_for = now if urgent else next_digest_at(now)
    digest_date = None if urgent else scheduled_for.date().isoformat()
    due_date = _as_date(deadline["due_date"])
    due_iso = due_date.isoformat() if due_date else None
    office = application["office"]
    for role in escalation_roles_for_bucket(bucket):
        recipients = _resolve_recipients(conn, tenant_id, matter_id, application_id, role)
        for recipient in recipients:
            for channel in ("in_app", "email"):
                dedupe = _dedupe_key(deadline_id, bucket, channel, role, recipient["userId"])
                exists = conn.execute(
                    "SELECT 1 FROM patent.deadline_notification WHERE dedupe_key = %s", (dedupe,)
                ).fetchone()
                if exists:
                    continue
                token = secrets.token_urlsafe(24)
                include_ics = channel == "email" and (bucket in ("T-7", "T-3", "T-1", "T-0") or bucket.startswith("T+"))
                payload = {
                    "reference": deadline_id,
                    "applicationId": application_id,
                    "dueDate": due_iso,
                    "bucket": bucket,
                    "office": office,
                    "alertType": "deadline_reminder",
                }
                conn.execute(
                    """INSERT INTO patent.deadline_notification
                         (notification_id, tenant_id, matter_id, application_id, deadline_instance_id,
                          channel, recipient_role, recipient_user_id, recipient_email, bucket, alert_type,
                          template_code, opaque_link_token, payload, include_ics, status, scheduled_for,
                          digest_bucket_date, attempts, dedupe_key, created_at, updated_at)
                       VALUES (gen_random_uuid(), %s, %s, %s, %s, %s, %s, %s, %s, %s, 'deadline_reminder',
                               'DEADLINE_REMINDER', %s, %s, %s, %s, %s, %s, 0, %s, %s, %s)
                       ON CONFLICT (dedupe_key) DO NOTHING""",
                    (
                        tenant_id, matter_id, application_id, deadline_id, channel, role,
                        recipient["userId"], recipient["email"] if channel == "email" else None,
                        bucket, token, Jsonb(payload), include_ics,
                        "pending" if urgent else "batched", scheduled_for.isoformat(),
                        digest_date, dedupe, now.isoformat(), now.isoformat(),
                    ),
                )
                created += 1
    return created


def process_application(
    conn: Any,
    application_id: str,
    now: datetime,
    *,
    acquire_lock: bool = True,
) -> dict[str, Any]:
    """Sweep one application under a per-application advisory lock. Zero LLM calls."""
    at = utc_now(now)
    with conn.transaction():
        if acquire_lock:
            locked = conn.execute(
                "SELECT pg_try_advisory_xact_lock(hashtext('patent.docket'), hashtext(%s::text)) AS ok",
                (application_id,),
            ).fetchone()
            if not locked or not locked["ok"]:
                return {"processed": False, "skipped": "advisory_lock"}
        application = conn.execute(
            "SELECT * FROM patent.applications WHERE application_id = %s", (application_id,)
        ).fetchone()
        if application is None:
            return {"processed": False, "skipped": "application_missing"}
        application = dict(application)
        application["application_id"] = str(application["application_id"])
        application["tenant_id"] = str(application["tenant_id"])
        application["matter_id"] = str(application["matter_id"])
        overdue_rows = conn.execute(
            """UPDATE patent.deadline_instances
                  SET status = 'overdue', status_reason_code = 'due_at_passed', updated_at = %s
                WHERE tenant_id = %s AND application_id = %s AND status = 'armed'
                  AND due_at IS NOT NULL AND due_at <= %s
                RETURNING deadline_instance_id""",
            (at.isoformat(), application["tenant_id"], application_id, at.isoformat()),
        ).fetchall()
        deadlines = conn.execute(
            """SELECT * FROM patent.deadline_instances
                WHERE tenant_id = %s AND application_id = %s
                  AND status IN ('armed', 'overdue')
                ORDER BY due_at, deadline_instance_id""",
            (application["tenant_id"], application_id),
        ).fetchall()
        notifications_created = 0
        for deadline in deadlines:
            deadline = dict(deadline)
            deadline["deadline_instance_id"] = str(deadline["deadline_instance_id"])
            due_date = _as_date(deadline["due_date"])
            if due_date is None:
                continue
            due_at = _as_datetime(deadline["due_at"])
            picked = pick_bucket(
                deadline.get("cadence") or "standard",
                due_date,
                due_at,
                at,
                deadline.get("office_timezone") or "UTC",
            )
            if picked is None:
                continue
            bucket, urgent, _days = picked
            notifications_created += _emit_notifications(
                conn, application, deadline, bucket, urgent, at
            )
        return {
            "processed": True,
            "applicationId": application_id,
            "markedOverdue": len(overdue_rows),
            "deadlines": len(deadlines),
            "notificationsCreated": notifications_created,
        }


def claim_docket_workflow_commands(conn: Any, now: datetime, limit: int = 50) -> list[dict[str, Any]]:
    at = utc_now(now)
    with conn.transaction():
        rows = conn.execute(
            """WITH candidate AS (
                   SELECT command_id FROM patent.docket_workflow_commands
                    WHERE status = 'queued' AND available_at <= %s
                    ORDER BY created_at, command_id
                    FOR UPDATE SKIP LOCKED
                    LIMIT %s
               )
               UPDATE patent.docket_workflow_commands c
                  SET status = 'running', attempts = c.attempts + 1,
                      lease_token = gen_random_uuid(), lease_until = %s,
                      updated_at = %s
                 FROM candidate
                WHERE c.command_id = candidate.command_id
               RETURNING c.*""",
            (at.isoformat(), limit, (at + timedelta(seconds=60)).isoformat(), at.isoformat()),
        ).fetchall()
        return list(rows)


def finish_workflow_command(
    conn: Any,
    command_id: str,
    status: str,
    now: datetime,
    *,
    error_code: str | None = None,
    available_at: datetime | None = None,
) -> None:
    at = utc_now(now)
    with conn.transaction():
        conn.execute(
            """UPDATE patent.docket_workflow_commands
                  SET status = %s, last_error_code = %s, lease_token = NULL, lease_until = NULL,
                      available_at = COALESCE(%s, available_at), updated_at = %s
                WHERE command_id = %s""",
            (status, error_code, available_at.isoformat() if available_at else None, at.isoformat(), command_id),
        )


def send_email(content: dict[str, Any], *, to: str, transport: Any = None, endpoint: str | None = None) -> bool:
    url = endpoint or os.getenv("PATENT_DOCKET_EMAIL_ENDPOINT") or DEFAULT_EMAIL_ENDPOINT
    payload = {"to": to, **content}
    headers = {"content-type": "application/json"}
    try:
        if transport is not None:
            with httpx.Client(transport=transport, timeout=10.0) as client:
                response = client.post(url, json=payload, headers=headers)
        else:
            with httpx.Client(timeout=10.0) as client:
                response = client.post(url, json=payload, headers=headers)
        return 200 <= response.status_code < 300
    except Exception:
        log.warning("docket.worker.email_transport_failed")
        return False


def deliver_notifications(
    conn: Any,
    now: datetime,
    *,
    transport: Any = None,
    email_endpoint: str | None = None,
) -> dict[str, int]:
    at = utc_now(now)
    delivered = 0
    failed = 0
    digest_sent = 0
    with conn.transaction():
        rows = conn.execute(
            """SELECT * FROM patent.deadline_notification
                WHERE channel IN ('in_app', 'email')
                  AND status IN ('pending', 'batched')
                  AND scheduled_for <= %s
                ORDER BY scheduled_for, created_at, notification_id
                FOR UPDATE SKIP LOCKED""",
            (at.isoformat(),),
        ).fetchall()
        batched_groups: dict[tuple[str, str], list[dict[str, Any]]] = {}
        for row in rows:
            if row["channel"] == "in_app":
                conn.execute(
                    """UPDATE patent.deadline_notification
                          SET status = 'sent', attempts = attempts + 1, sent_at = %s, updated_at = %s
                        WHERE notification_id = %s""",
                    (at.isoformat(), at.isoformat(), row["notification_id"]),
                )
                delivered += 1
                continue
            if row["status"] == "batched" or row["alert_type"] == "digest":
                key = (row["tenant_id"], row["recipient_email"] or "")
                batched_groups.setdefault(key, []).append(row)
                continue
            payload = row["payload"] if isinstance(row["payload"], dict) else {}
            content = build_reminder_content(
                bucket=row["bucket"],
                alert_type=row["alert_type"],
                template_code=row["template_code"],
                reference=str(payload.get("reference") or row["deadline_instance_id"] or payload.get("applicationId") or ""),
                due_date=payload.get("dueDate"),
                office=str(payload.get("office") or "GENERIC"),
                token=row["opaque_link_token"],
                include_ics=bool(row.get("include_ics")),
            )
            ok = send_email(content, to=row["recipient_email"] or "", transport=transport, endpoint=email_endpoint)
            conn.execute(
                """UPDATE patent.deadline_notification
                      SET status = %s, attempts = attempts + 1, sent_at = %s,
                          last_error_code = %s, updated_at = %s
                    WHERE notification_id = %s""",
                (
                    "sent" if ok else "failed",
                    at.isoformat() if ok else None,
                    None if ok else "EMAIL_TRANSPORT_FAILED",
                    at.isoformat(),
                    row["notification_id"],
                ),
            )
            if ok:
                delivered += 1
            else:
                failed += 1
        for (tenant_id, email), group in batched_groups.items():
            entries = []
            first_payload = group[0]["payload"] if isinstance(group[0]["payload"], dict) else {}
            for row in group:
                payload = row["payload"] if isinstance(row["payload"], dict) else {}
                entries.append({
                    "reference": str(payload.get("reference") or row["deadline_instance_id"] or payload.get("applicationId") or ""),
                    "dueDate": payload.get("dueDate"),
                    "bucket": row["bucket"],
                })
            content = build_reminder_content(
                bucket="DIGEST",
                alert_type="digest",
                template_code="DIGEST_REMINDER",
                reference=f"digest-{len(group)}",
                due_date=entries[0].get("dueDate") if entries else None,
                office=str(first_payload.get("office") or "GENERIC"),
                token=group[0]["opaque_link_token"],
                include_ics=False,
                digest_entries=entries,
            )
            ok = send_email(content, to=email, transport=transport, endpoint=email_endpoint)
            for row in group:
                conn.execute(
                    """UPDATE patent.deadline_notification
                          SET status = %s, attempts = attempts + 1, sent_at = %s,
                              last_error_code = %s, updated_at = %s
                        WHERE notification_id = %s""",
                    (
                        "sent" if ok else "failed",
                        at.isoformat() if ok else None,
                        None if ok else "EMAIL_TRANSPORT_FAILED",
                        at.isoformat(),
                        row["notification_id"],
                    ),
                )
                if ok:
                    delivered += 1
                else:
                    failed += 1
            if ok:
                digest_sent += 1
    return {"delivered": delivered, "failed": failed, "digestEmails": digest_sent}


def docket_sweep(
    conn: Any,
    *,
    now: datetime | None = None,
    worker_id: str = "docket-sweep",
    transport: Any = None,
    email_endpoint: str | None = None,
    startup: bool = False,
    force: bool = False,
    max_commands: int = 50,
) -> dict[str, Any]:
    """DBOS-scheduled 5-minute sweep with startup catch-up and heartbeat alerts."""
    at = utc_now(now)
    heartbeat = conn.execute(
        "SELECT * FROM patent.docket_sweep_heartbeat WHERE worker_id = %s", (worker_id,)
    ).fetchone()
    stale_catch_up = False
    if heartbeat is not None:
        last = _as_datetime(heartbeat["last_sweep_at"])
        gap = (at - last).total_seconds() if last else 0.0
        if not startup and not force and gap < SCHEDULE_INTERVAL_SECONDS:
            return {
                "ran": False,
                "reason": "cadence_not_due",
                "lastSweepAt": last.isoformat() if last else None,
                "nextDueAt": (last + timedelta(seconds=SCHEDULE_INTERVAL_SECONDS)).isoformat() if last else None,
            }
        stale_catch_up = gap >= SCHEDULE_INTERVAL_SECONDS
        if gap > SCHEDULE_INTERVAL_SECONDS * 2:
            with conn.transaction():
                conn.execute(
                    """INSERT INTO patent.docket_sweep_alert
                         (alert_id, worker_id, code, detected_at, last_sweep_at, gap_seconds, details, created_at)
                       VALUES (gen_random_uuid(), %s, 'HEARTBEAT_MISSED', %s, %s, %s, %s, %s)""",
                    (
                        worker_id, at.isoformat(), last.isoformat() if last else None,
                        int(gap), Jsonb({"intervalSeconds": SCHEDULE_INTERVAL_SECONDS}), at.isoformat(),
                    ),
                )
            log.warning("docket.worker.heartbeat_missed worker=%s gap_seconds=%s", worker_id, int(gap))
    else:
        gap = None
    catch_up = bool(startup) or heartbeat is None or stale_catch_up

    commands = claim_docket_workflow_commands(conn, at, max_commands)
    commands_succeeded = 0
    commands_failed = 0
    command_processed = 0
    touched_apps: set[str] = set()
    for command in commands:
        try:
            if command["command_type"] == "docket.process_application":
                payload = command["payload"] if isinstance(command["payload"], dict) else {}
                application_id = str(payload.get("applicationId") or "")
                result = process_application(conn, application_id, at)
                if not result.get("processed") and result.get("skipped") == "advisory_lock":
                    finish_workflow_command(
                        conn, command["command_id"], "queued", at,
                        error_code="advisory_lock_busy",
                        available_at=at + timedelta(seconds=60),
                    )
                    command_processed += 1
                    continue
                touched_apps.add(application_id)
            finish_workflow_command(conn, command["command_id"], "succeeded", at)
            commands_succeeded += 1
        except Exception:
            log.warning("docket.worker.command_failed command_id=%s", command["command_id"])
            try:
                finish_workflow_command(conn, command["command_id"], "failed", at, error_code="COMMAND_EXECUTION_FAILED")
            except Exception:
                log.warning("docket.worker.command_finish_failed command_id=%s", command["command_id"])
            commands_failed += 1
        command_processed += 1

    applications = conn.execute(
        """SELECT DISTINCT a.application_id
             FROM patent.applications a
             JOIN patent.deadline_instances d ON d.application_id = a.application_id
            WHERE d.status IN ('armed', 'overdue')
            ORDER BY a.application_id"""
    ).fetchall()
    swept_apps = 0
    notifications_created = 0
    for row in applications:
        application_id = str(row["application_id"])
        if application_id in touched_apps:
            continue
        result = process_application(conn, application_id, at)
        if result.get("processed"):
            swept_apps += 1
            notifications_created += int(result.get("notificationsCreated") or 0)

    delivery = deliver_notifications(conn, at, transport=transport, email_endpoint=email_endpoint)
    with conn.transaction():
        conn.execute(
            """INSERT INTO patent.docket_sweep_heartbeat
                 (worker_id, last_sweep_at, last_started_at, status, catch_up, processed_count, updated_at)
               VALUES (%s, %s, %s, 'ok', %s, %s, %s)
               ON CONFLICT (worker_id) DO UPDATE
                 SET last_sweep_at = EXCLUDED.last_sweep_at,
                     last_started_at = EXCLUDED.last_started_at,
                     status = EXCLUDED.status,
                     catch_up = EXCLUDED.catch_up,
                     processed_count = EXCLUDED.processed_count,
                     updated_at = EXCLUDED.updated_at""",
            (worker_id, at.isoformat(), at.isoformat(), catch_up, swept_apps + command_processed, at.isoformat()),
        )
    log.info(
        "docket.worker.sweep_completed apps=%s commands=%s notifications=%s delivered=%s",
        swept_apps, len(commands), notifications_created, delivery.get("delivered", 0),
    )
    return {
        "ran": True,
        "catchUp": catch_up,
        "commandsClaimed": len(commands),
        "commandsSucceeded": commands_succeeded,
        "commandsFailed": commands_failed,
        "applicationsSwept": swept_apps,
        "notificationsCreated": notifications_created,
        "delivery": delivery,
        "sweptAt": at.isoformat(),
    }


run_docket_sweep = docket_sweep
