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

def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    try:
        parameters = database_parameters()
    except (KeyError, ValueError):
        log.error("worker.database_configuration_invalid")
        return 2
    backoff = 1
    while True:
        try:
            with psycopg.connect(
                **parameters, autocommit=True, row_factory=dict_row, prepare_threshold=None,
            ) as conn:
                while True:
                    processed = run_once(conn)
                    if processed:
                        backoff = 1
                    else:
                        time.sleep(backoff)
                        backoff = min(backoff * 2, 10)
        except psycopg.Error:
            log.warning("worker.database_connection_failed")
            time.sleep(backoff)
            backoff = min(backoff * 2, 10)
        except KeyboardInterrupt:
            return 0

if __name__ == "__main__":
    raise SystemExit(main())
