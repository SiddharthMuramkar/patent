import logging
from collections.abc import Callable
from typing import Any

from psycopg import Connection

log = logging.getLogger("patent_worker")
type JsonObject = dict[str, Any]
type Adapter = Callable[[JsonObject, JsonObject], None]

def scripted_adapter(intake: JsonObject, versions: JsonObject) -> None:
    """Exercise the pipeline locally without a model or any network call."""
    if (
        intake.get("dataClass") != "synthetic"
        or intake.get("syntheticAttestation") is not True
        or versions.get("intake") != "synthetic-intake-v1"
        or versions.get("prompt") != "scripted-v1"
    ):
        raise ValueError("unsupported_scripted_input")
    if not (
        all(element["confirmed"] for claim in intake["claims"] for element in claim["elements"])
        and all(excerpt["approved"] for excerpt in intake["excerpts"])
    ):
        raise ValueError("scripted_input_unconfirmed")

def run_once(conn: Connection[JsonObject], adapter: Adapter = scripted_adapter) -> bool:
    # Claim (and publish "running") in one short autocommit statement.
    job = conn.execute(
        """
        WITH candidate AS (
            SELECT id
              FROM patent.jobs
             WHERE status = 'queued' OR (status = 'running' AND lease_until <= now())
             ORDER BY created_at, id
             FOR UPDATE SKIP LOCKED
             LIMIT 1
        )
        UPDATE patent.jobs j
           SET status = 'running', stage = 'scripted', error_code = NULL,
               lease_token = gen_random_uuid(), lease_until = now() + interval '1 minute',
               updated_at = now()
          FROM candidate
         WHERE j.id = candidate.id
        RETURNING j.id, j.revision_id, j.lease_token
        """
    ).fetchone()
    if job is None:
        return False
    revision = conn.execute(
        "SELECT intake, versions FROM patent.revisions WHERE id = %s",
        (job["revision_id"],),
    ).fetchone()
    if revision is None:
        raise RuntimeError("worker_revision_missing")

    log.info("worker.job_running job=%s", job["id"])
    status, stage, code = "succeeded", "complete", None
    try:
        adapter(revision["intake"], revision["versions"])
    except Exception:
        status, stage, code = "failed", "scripted", "scripted_adapter_failed"

    saved = conn.execute(
        """
        UPDATE patent.jobs
           SET status = %s, stage = %s, error_code = %s,
               lease_token = NULL, lease_until = NULL, updated_at = now()
         WHERE id = %s AND lease_token = %s AND lease_until > now()
        """,
        (status, stage, code, job["id"], job["lease_token"]),
    ).rowcount
    if not saved:
        log.warning("worker.job_lease_lost job=%s", job["id"])
    elif code:
        log.warning("worker.job_failed job=%s code=%s", job["id"], code)
    else:
        log.info("worker.job_succeeded job=%s", job["id"])
    return True
