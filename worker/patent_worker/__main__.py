import logging
import os
import time
from urllib.parse import parse_qs, unquote, urlsplit

import psycopg
from psycopg.rows import dict_row

from patent_worker.worker import run_once

log = logging.getLogger("patent_worker")

def database_parameters() -> dict[str, str | int]:
    url = urlsplit(os.environ["PATENT_WORKER_DATABASE_URL"])
    host = url.hostname or ""
    if (
        url.scheme != "postgresql"
        or url.username != "patent_worker"
        or not url.password
        or not host.endswith(".neon.tech")
        or "-pooler." not in host
        or parse_qs(url.query).get("sslmode") != ["verify-full"]
        or not url.path[1:]
    ):
        raise ValueError("invalid_worker_database_config")
    # Construct fixed options rather than passing arbitrary URI options to libpq.
    return {
        "host": host,
        "port": url.port or 5432,
        "dbname": unquote(url.path[1:]),
        "user": "patent_worker",
        "password": unquote(url.password),
        "sslmode": "verify-full",
        "sslrootcert": "system",
        "gssencmode": "disable",
        "channel_binding": "require",
        "connect_timeout": 5,
    }

def poll_queue(parameters: dict[str, str | int], *, max_idle_seconds: int) -> None:
    delay = 0
    polls = idle = claimed = failures = 0
    window_started = time.monotonic()
    while True:
        # Don't leave a database connection open while idle. Long idle waits
        # allow Neon compute to suspend, unlike permanent 10-second polling.
        next_delay = 0
        try:
            with psycopg.connect(
                **parameters, autocommit=True, row_factory=dict_row, prepare_threshold=None,
            ) as conn:
                polls += 1
                if run_once(conn):
                    claimed += 1
                else:
                    idle += 1
                    next_delay = min(max(1, delay * 2), max_idle_seconds)
        except psycopg.Error:
            failures += 1
            log.warning("worker.database_connection_failed")
            next_delay = min(max(1, delay * 2), max_idle_seconds)

        now = time.monotonic()
        if delay != next_delay or now - window_started >= 60:
            log.info(
                "worker.queue_poll window_seconds=%.1f polls=%d idle=%d claimed=%d failures=%d next_poll_seconds=%d",
                now - window_started, polls, idle, claimed, failures, next_delay,
            )
            polls = idle = claimed = failures = 0
            window_started = now
        delay = next_delay
        if delay:
            time.sleep(delay)


def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    try:
        parameters = database_parameters()
    except (KeyError, ValueError):
        log.error("worker.database_configuration_invalid")
        return 2
    try:
        max_idle_seconds = int(os.environ.get("PATENT_WORKER_IDLE_MAX_SECONDS", "900"))
        if not 1 <= max_idle_seconds <= 3600:
            raise ValueError
    except ValueError:
        log.error("worker.poll_configuration_invalid")
        return 2
    try:
        poll_queue(parameters, max_idle_seconds=max_idle_seconds)
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
