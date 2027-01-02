"""Unified multi-queue Patent Studio worker entrypoint.

Polls and processes all background queues in one resilient process:
  - ``legacy``    — legacy ``patent.jobs`` drafting queue
  - ``workflows`` — unified Phase 1-3 durable ``patent.workflow_commands`` queue
  - ``docket``    — 5-minute docket sweep & ``patent.docket_workflow_commands`` outbox
  - ``all``       — runs all queues together (default)

Optionally starts the in-process worker HTTP RPC server (``--rpc-port``) so web
routes can invoke drawing rendering and Word Add-in OOXML operations without
ever spawning subprocesses inside Next.js.
"""

from __future__ import annotations

import argparse
import logging
import os
import signal
import sys
import time
from typing import Any, Sequence
from urllib.parse import parse_qs, unquote, urlsplit

import psycopg
from psycopg.rows import dict_row

from . import docket_sweep as docket_mod
from . import llm_adapters
from . import rpc_server
from . import search_adapters
from . import worker as legacy_worker
from . import workflows

log = logging.getLogger("patent_worker")


def is_local_dev_allowed() -> bool:
    return (
        os.environ.get("PATENT_ALLOW_LOCAL_DB") == "1"
        and os.environ.get("NODE_ENV", "").lower() != "production"
        and os.environ.get("VERCEL_ENV", "").lower() != "production"
        and os.environ.get("RENDER", "").lower() != "true"
        and os.environ.get("PATENT_ENV", "").lower() != "production"
    )


def database_parameters(raw_url: str | None = None, *, search: bool = False) -> dict[str, Any]:
    key = "PATENT_SEARCH_DATABASE_URL" if search else "PATENT_WORKER_DATABASE_URL"
    roles = {"search_worker"} if search else {"patent_worker", "drafting_worker"}
    dsn = raw_url if raw_url is not None else os.environ[key]
    url = urlsplit(dsn)
    host = url.hostname or ""
    dbname = unquote(url.path[1:]) if url.path.startswith("/") else ""

    if is_local_dev_allowed() and host in {"127.0.0.1", "localhost"}:
        if (
            url.scheme not in {"postgresql", "postgres"}
            or url.username not in roles
            or not dbname
        ):
            raise ValueError("invalid_worker_database_config")
        params: dict[str, Any] = {
            "host": host,
            "port": url.port or 5432,
            "dbname": dbname,
            "user": url.username,
            "connect_timeout": 5,
        }
        if url.password:
            params["password"] = unquote(url.password)
        sslmode = parse_qs(url.query).get("sslmode", ["disable"])[0]
        params["sslmode"] = sslmode if sslmode in {"disable", "prefer", "require", "verify-full"} else "disable"
        return params

    if (
        url.scheme != "postgresql"
        or url.username not in roles
        or not url.password
        or not host.endswith(".neon.tech")
        or "-pooler." not in host
        or parse_qs(url.query).get("sslmode") != ["verify-full"]
        or not dbname
    ):
        raise ValueError("invalid_worker_database_config")
    # Construct fixed options rather than passing arbitrary URI options to libpq.
    return {
        "host": host,
        "port": url.port or 5432,
        "dbname": dbname,
        "user": url.username,
        "password": unquote(url.password),
        "sslmode": "verify-full",
        "sslrootcert": "system",
        "gssencmode": "disable",
        "channel_binding": "require",
        "connect_timeout": 5,
    }


def run_single_cycle(
    conn: Any,
    *,
    mode: str,
    engine: Any | None = None,
    worker_id: str = "patent-worker-1",
    startup_docket: bool = False,
    force_docket: bool = False,
) -> dict[str, Any]:
    """Run one non-blocking sweep across the selected queues and return work counts."""
    legacy_claimed = 0
    workflow_claimed = 0
    docket_ran = False

    if mode in ("all", "legacy"):
        if legacy_worker.run_once(conn):
            legacy_claimed += 1

    if mode in ("all", "workflows") and engine is not None:
        outcome = engine.run_once(conn, worker_id=worker_id)
        if outcome is not None:
            workflow_claimed += 1

    if mode in ("all", "docket"):
        res = docket_mod.docket_sweep(
            conn,
            worker_id=f"{worker_id}-docket",
            startup=startup_docket,
            force=force_docket,
        )
        docket_ran = bool(res.get("ran"))

    return {
        "legacyClaimed": legacy_claimed,
        "workflowClaimed": workflow_claimed,
        "docketRan": docket_ran,
        "didWork": bool(legacy_claimed or workflow_claimed or docket_ran),
    }


def poll_queue(
    parameters: dict[str, Any],
    *,
    mode: str = "all",
    max_idle_seconds: int = 30,
    poll_interval_ms: int = 500,
    application_version: str = workflows.DEFAULT_APPLICATION_VERSION,
    worker_id: str = "patent-worker-1",
    once: bool = False,
    search_parameters: dict[str, Any] | None = None,
) -> int:
    engine = (
        workflows.build_workflow_engine(application_version=application_version, worker_id=worker_id)
        if mode in ("all", "workflows")
        else None
    )
    stop_requested = False

    def _handle_signal(signum: int, _frame: Any) -> None:
        nonlocal stop_requested
        stop_requested = True
        log.info("worker.shutdown_signal signal=%d", signum)

    if not once:
        for sig in (signal.SIGINT, signal.SIGTERM):
            try:
                signal.signal(sig, _handle_signal)
            except ValueError:
                pass

    delay_s = 0.0
    base_sleep_s = max(0.1, poll_interval_ms / 1000.0)
    polls = idle = claimed = failures = 0
    window_started = time.monotonic()
    first_cycle = True

    llm_meta = llm_adapters.resolve_llm_config().to_metadata()
    log.info(
        "worker.started mode=%s application_version=%s engine_mode=%s synthetic_demo=%s",
        mode, application_version, llm_meta["engineMode"], llm_meta["syntheticDemo"],
    )

    while not stop_requested:
        next_delay_s = 0.0
        try:
            with psycopg.connect(
                **parameters, autocommit=True, row_factory=dict_row, prepare_threshold=None,
            ) as conn:
                if first_cycle and engine is not None:
                    try:
                        engine.pin_application_version(conn, git_sha=os.environ.get("GIT_SHA", "local"), created_by=worker_id)
                    except psycopg.Error:
                        log.warning("worker.pin_application_version_skipped")
                polls += 1
                summary = run_single_cycle(
                    conn,
                    mode=mode,
                    engine=engine,
                    worker_id=worker_id,
                    startup_docket=first_cycle,
                    force_docket=once and mode == "docket",
                )
                first_cycle = False
                if mode in ("all", "search") and search_parameters is not None:
                    with psycopg.connect(**search_parameters, autocommit=True, prepare_threshold=None) as search_conn:
                        if search_adapters.run_search_once(search_conn):
                            summary["didWork"] = True
                            claimed += 1
                if summary["didWork"]:
                    claimed += summary["legacyClaimed"] + summary["workflowClaimed"] + (1 if summary["docketRan"] else 0)
                else:
                    idle += 1
                    next_delay_s = min(max(base_sleep_s, delay_s * 2 if delay_s else base_sleep_s), float(max_idle_seconds))
        except psycopg.Error:
            failures += 1
            log.warning("worker.database_connection_failed")
            next_delay_s = min(max(1.0, delay_s * 2 if delay_s else 1.0), float(max_idle_seconds))

        if once:
            return 0 if failures == 0 else 1

        now = time.monotonic()
        if delay_s != next_delay_s or now - window_started >= 60:
            log.info(
                "worker.queue_poll mode=%s window_seconds=%.1f polls=%d idle=%d claimed=%d failures=%d next_poll_seconds=%.2f",
                mode, now - window_started, polls, idle, claimed, failures, next_delay_s,
            )
            polls = idle = claimed = failures = 0
            window_started = now
        delay_s = next_delay_s
        if delay_s > 0 and not stop_requested:
            # Sleep in short slices so SIGTERM drains promptly.
            end = time.monotonic() + delay_s
            while not stop_requested and time.monotonic() < end:
                time.sleep(min(0.25, max(0.0, end - time.monotonic())))

    log.info("worker.stopped mode=%s", mode)
    return 0


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="patent_worker", description="Patent Studio unified worker")
    parser.add_argument("--mode", choices=("all", "legacy", "workflows", "docket", "search"), default=os.environ.get("PATENT_WORKER_MODE", "all"))
    parser.add_argument("--once", action="store_true", help="Run one cycle across selected queues and exit.")
    parser.add_argument("--poll-interval-ms", type=int, default=int(os.environ.get("PATENT_WORKER_POLL_MS", "500")))
    parser.add_argument("--max-idle-seconds", type=int, default=int(os.environ.get("PATENT_WORKER_IDLE_MAX_SECONDS", "30")))
    parser.add_argument("--application-version", default=os.environ.get("PATENT_APPLICATION_VERSION", workflows.DEFAULT_APPLICATION_VERSION))
    parser.add_argument("--worker-id", default=os.environ.get("PATENT_WORKER_ID", "patent-worker-1"))
    parser.add_argument("--rpc-port", type=int, default=int(os.environ.get("PATENT_WORKER_RPC_PORT", "0")))
    parser.add_argument("--rpc-host", default=os.environ.get("PATENT_WORKER_RPC_HOST", "127.0.0.1"))
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    args = _build_parser().parse_args(argv)
    try:
        parameters = database_parameters()
        search_parameters = None
        if args.mode in ("all", "search") and os.environ.get("PATENT_SEARCH_DATABASE_URL"):
            search_parameters = database_parameters(search=True)
        if args.mode == "search" and search_parameters is None:
            raise ValueError("search_database_configuration_missing")
    except (KeyError, ValueError):
        log.error("worker.database_configuration_invalid")
        return 2
    if not 1 <= args.max_idle_seconds <= 3600 or not 50 <= args.poll_interval_ms <= 60_000:
        log.error("worker.poll_configuration_invalid")
        return 2

    server = None
    if args.rpc_port > 0:
        server, _ = rpc_server.start_rpc_server_background(host=args.rpc_host, port=args.rpc_port)
    try:
        return poll_queue(
            parameters,
            mode=args.mode,
            max_idle_seconds=args.max_idle_seconds,
            poll_interval_ms=args.poll_interval_ms,
            application_version=args.application_version,
            worker_id=args.worker_id,
            once=args.once,
            search_parameters=search_parameters,
        )
    except KeyboardInterrupt:
        return 0
    finally:
        if server is not None:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
