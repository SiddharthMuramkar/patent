import logging
import os
from collections.abc import Callable
from copy import deepcopy
from typing import TypeVar

from psycopg import Connection
from psycopg.types.json import Jsonb
from pydantic import ValidationError

from .draft import (
    DraftAdapter, InvalidDraft, JsonObject, PROMPT_V1, PROMPT_V2, WIRE_SCHEMA_V1, accepted_block, accepted_outline,
    outline_context, slot_context, slot_plan,
)
from .docx_export import ExportBlocked, render_docx
from .inference import CONTEXT_LIMIT, LIVE_MODE, InferencePaused, configured_adapter
from .review import review_report

log = logging.getLogger("patent_worker")
T = TypeVar("T")


class LeaseLost(Exception):
    pass


class DraftFailed(Exception):
    def __init__(self, stage: str, code: str, *, blocked: bool = True, paused: bool = False,
                 paragraph_id: str | None = None):
        self.stage = stage
        self.code = code
        self.paragraph_id = paragraph_id
        self.status = "paused" if paused else "blocked" if blocked else "failed"


def run_once(conn: Connection[JsonObject], adapter: DraftAdapter | None = None, *, lease_seconds: int = 60) -> bool:
    """Claim one background job. Persist only accepted output and fixed diagnostic codes."""
    if not conn.autocommit or lease_seconds < 1:
        raise ValueError("worker_requires_autocommit_and_positive_lease")
    runtime_mode = os.getenv("PATENT_INFERENCE_MODE", "scripted")
    legacy_pin = "scripted" if adapter is not None else (
        runtime_mode if runtime_mode in ("scripted", LIVE_MODE) else None
    )
    # Claim, pin legacy jobs, and publish "running" in one short autocommit statement.
    job = conn.execute(
        """
        WITH candidate AS (
            SELECT j.id, r.versions->>'prompt' = 'grounded-draft-v1' AS legacy
              FROM patent.jobs j JOIN patent.revisions r ON r.id = j.revision_id
             WHERE j.status = 'queued' OR (j.status = 'running' AND j.lease_until <= clock_timestamp())
             ORDER BY j.created_at, j.id
             FOR UPDATE OF j SKIP LOCKED
             LIMIT 1
        )
        UPDATE patent.jobs j
           SET status = 'running', stage = CASE WHEN j.stage = 'queued' THEN 'outline' ELSE j.stage END,
               error_code = NULL, lease_token = gen_random_uuid(),
               draft_adapter = COALESCE(j.draft_adapter, CASE WHEN candidate.legacy THEN %s END),
               lease_until = clock_timestamp() + make_interval(secs => %s),
               updated_at = clock_timestamp()
          FROM candidate
         WHERE j.id = candidate.id
        RETURNING j.id, j.revision_id, j.lease_token, j.draft_adapter
        """,
        (legacy_pin, lease_seconds),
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
    try:
        draft_job(conn, job, revision, adapter, runtime_mode=runtime_mode, lease_seconds=lease_seconds)
    except LeaseLost:
        log.warning("worker.job_lease_lost job=%s", job["id"])
    return True


def draft_job(conn: Connection[JsonObject], job: JsonObject, revision: JsonObject,
              adapter: DraftAdapter | None, *, runtime_mode: str, lease_seconds: int) -> None:
    saved = conn.execute(
        "SELECT outline, blocks, attempts FROM patent.drafts WHERE job_id = %s", (job["id"],),
    ).fetchone()
    outline = saved["outline"] if saved else None
    blocks = saved["blocks"] if saved else {}
    attempts = saved["attempts"] if saved else {}

    def publish(stage: str, *, checkpoint: bool = False, report: JsonObject | None = None,
                status: str = "running", code: str | None = None, artifact: bytes | None = None) -> None:
        with conn.transaction():
            # Lock/fence the job before touching its checkpoint. No adapter call
            # happens in this transaction. Review and terminal state are atomic.
            current = conn.execute(
                """
                UPDATE patent.jobs
                   SET status = %s, stage = %s, error_code = %s, updated_at = clock_timestamp(),
                       lease_token = CASE WHEN %s = 'running' THEN lease_token ELSE NULL END,
                       lease_until = CASE WHEN %s = 'running'
                           THEN clock_timestamp() + make_interval(secs => %s) ELSE NULL END
                 WHERE id = %s AND status = 'running' AND lease_token = %s
                   AND lease_until > clock_timestamp()
                """,
                (status, stage, code, status, status, lease_seconds, job["id"], job["lease_token"]),
            ).rowcount
            if current != 1:
                raise LeaseLost
            if checkpoint or report is not None:
                conn.execute(
                    """
                    INSERT INTO patent.drafts (job_id, outline, blocks, attempts, report)
                    VALUES (%s, %s, %s, %s, %s)
                    ON CONFLICT (job_id) DO UPDATE SET outline = EXCLUDED.outline, blocks = EXCLUDED.blocks,
                        attempts = EXCLUDED.attempts, report = EXCLUDED.report
                    """,
                    (job["id"], Jsonb(outline) if outline is not None else None,
                     Jsonb(blocks), Jsonb(attempts), Jsonb(report) if report is not None else None),
                )

            if artifact is not None:
                conn.execute(
                    "INSERT INTO patent.docx_exports (revision_id, contents) VALUES (%s, %s)",
                    (job["revision_id"], artifact),
                )

    def generate(stage: str, send: Callable[[bool], object], validate: Callable[[object], T]) -> T:
        previous = attempts.get(stage, {})
        count = previous.get("count", 0)
        last_error = previous.get("lastInvalid")
        last_paragraph = previous.get("paragraphId")
        while count < 2:
            publish(stage)
            count += 1
            try:
                result = validate(send(count == 2))
            except ValidationError:
                last_error = "malformed_outline" if stage == "outline" else "malformed_block"
                last_paragraph = None
            except InvalidDraft as error:
                last_error = str(error)
                last_paragraph = error.paragraph_id
            except InferencePaused as error:
                code = str(error)
                raise DraftFailed(stage, code, paused=code != CONTEXT_LIMIT) from None
            except Exception:
                # Outage/adapter failure is not invalid output: don't retry it here.
                raise DraftFailed(stage, "scripted_adapter_failed", paused=True) from None
            else:
                attempts[stage] = {"count": count, "lastInvalid": None}
                return result
            attempts[stage] = {"count": count, "lastInvalid": last_error,
                               **({"paragraphId": last_paragraph} if last_paragraph else {})}
            publish(stage, checkpoint=True)
        raise DraftFailed(stage, last_error or "malformed_block", paragraph_id=last_paragraph)

    intake = revision["intake"]
    failure = None
    versions = revision["versions"]
    prompt = versions.get("prompt")
    v2 = prompt == PROMPT_V2
    frozen_mode = versions.get("inference") if v2 else job["draft_adapter"]
    try:
        if (intake.get("dataClass") != "synthetic" or intake.get("syntheticAttestation") is not True
                or revision["versions"].get("intake") != (
                    "synthetic-intake-v2" if intake.get("drawings") else "synthetic-intake-v1"
                )
                or not (
                    (prompt == PROMPT_V1 and "schema" not in versions and "inference" not in versions)
                    or (v2 and versions.get("schema") == WIRE_SCHEMA_V1
                        and frozen_mode in ("scripted", LIVE_MODE))
                )):
            raise DraftFailed("outline", "unsupported_scripted_input", blocked=False)
        selected = adapter if adapter is not None else configured_adapter(
            conn, job, prompt=prompt, frozen_mode=frozen_mode, runtime_mode=runtime_mode,
        )
        context = outline_context(intake)
        scopes = {source["id"]: source["answerTo"]["elementId"] for source in context.sources
                  if source.get("answerTo")} if v2 else {}
        if outline is None:
            outline = generate("outline", lambda retry: selected.outline(deepcopy(context), retry=retry),
                               lambda value: accepted_outline(value, context, strict_labels=v2))
            publish("outline", checkpoint=True)
        description: list[JsonObject] = []
        for slot in slot_plan(outline):
            slot_id = slot["slotId"]
            if slot_id not in blocks:
                if slot["kind"] in ("summary", "abstract") and (
                    not description or any(block["questions"] for block in blocks.values())
                ):
                    break
                scoped = slot_context(slot, context, description, scope_answers=v2)
                blocks[slot_id] = generate(
                    slot_id, lambda retry: selected.slot(deepcopy(scoped), retry=retry),
                    lambda value: accepted_block(value, scoped, registry=context.drawings,
                                                 strict_labels=v2, answer_scopes=scopes),
                )
                publish(slot_id, checkpoint=True)
            if slot["kind"] == "details":
                description.extend(blocks[slot_id]["paragraphs"])
    except DraftFailed as error:
        failure = error

    report = review_report(intake, outline, blocks, None if failure is None else {
        "code": failure.code, "severity": "block", "slotId": failure.stage,
        **({"paragraphId": failure.paragraph_id} if failure.paragraph_id else {}),
    })
    status = failure.status if failure else "blocked" if report["outcome"] == "blocked" else "succeeded"
    code = failure.code if failure else None
    stage = failure.stage if failure else "review"
    artifact = None
    if status == "succeeded":
        try:
            drawing_files = ()
            if intake.get("drawings"):
                frozen_files = conn.execute(
                    "SELECT drawing_files FROM patent.revisions WHERE id = %s", (job["revision_id"],),
                ).fetchone()
                drawing_files = frozen_files["drawing_files"] if frozen_files else ()
            artifact = render_docx(intake, revision["versions"], report, drawing_files)
        except ExportBlocked as error:
            code = str(error)
            stage = "export"
            status = "blocked"
            report["outcome"] = "blocked"
            report["findings"].append({"code": code, "severity": "block"})
    publish(stage, report=report, status=status, code=code, artifact=artifact)
    log.info("worker.job_finished job=%s status=%s code=%s", job["id"], status, code)
