"""Lightweight in-process HTTP JSON RPC server for worker-owned operations.

Allows serverless web routes to invoke drawing rendering (PDF/A-1b + Poppler
300-DPI TIFF + SVG handoff) and Word Add-in OOXML processing without ever
spawning local subprocesses inside Next.js.
"""

from __future__ import annotations

import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import logging
import os
import threading
from typing import Any

from . import drawing_render, word_addin

log = logging.getLogger("patent_worker.rpc")
MAX_RPC_BODY_BYTES = 32 * 1024 * 1024


def _verify_secret(provided: str | None, expected: str) -> bool:
    if not expected:
        return True
    if not provided:
        return False
    return hmac.compare_digest(provided.encode("utf-8"), expected.encode("utf-8"))


def create_rpc_server(
    host: str = "127.0.0.1",
    port: int = 8787,
    *,
    secret: str | None = None,
) -> ThreadingHTTPServer:
    expected_secret = secret if secret is not None else os.environ.get("PATENT_WORKER_RPC_SECRET", "").strip()
    is_prod = (
        os.environ.get("NODE_ENV", "").lower() == "production"
        or os.environ.get("VERCEL_ENV", "").lower() == "production"
        or os.environ.get("RENDER", "").lower() == "true"
        or os.environ.get("PATENT_ENV", "").lower() == "production"
    )
    non_loopback = host not in ("127.0.0.1", "localhost", "::1")
    if (is_prod or non_loopback) and not expected_secret:
        raise RuntimeError("worker_rpc_secret_required_in_production")

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            # Content-free access logging only.
            log.info("worker.rpc path=%s status=%s", self.path, args[1] if len(args) > 1 else "-")

        def _send_json(self, status: int, body: dict[str, Any]) -> None:
            raw = json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self) -> None:  # noqa: N802
            if self.path == "/health":
                self._send_json(200, {"ok": True, "service": "patent_worker_rpc"})
                return
            self._send_json(404, {"ok": False, "code": "NOT_FOUND"})

        def do_POST(self) -> None:  # noqa: N802
            provided = self.headers.get("X-Worker-Secret")
            if not _verify_secret(provided, expected_secret):
                self._send_json(401, {"ok": False, "code": "UNAUTHORIZED"})
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                self._send_json(400, {"ok": False, "code": "INVALID_CONTENT_LENGTH"})
                return
            if length <= 0 or length > MAX_RPC_BODY_BYTES:
                self._send_json(413 if length > MAX_RPC_BODY_BYTES else 400, {"ok": False, "code": "INVALID_BODY_SIZE"})
                return
            raw = self.rfile.read(length)
            try:
                payload = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                self._send_json(400, {"ok": False, "code": "INVALID_JSON"})
                return
            if not isinstance(payload, dict):
                self._send_json(400, {"ok": False, "code": "INVALID_PAYLOAD"})
                return

            if self.path == "/internal/drawing-render":
                result = drawing_render.dispatch_command(payload)
                self._send_json(200, result)
                return
            if self.path == "/internal/word-addin":
                result = word_addin._dispatch(payload)
                self._send_json(200, result)
                return
            self._send_json(404, {"ok": False, "code": "NOT_FOUND"})

    server = ThreadingHTTPServer((host, port), Handler)
    server.daemon_threads = True
    return server


def start_rpc_server_background(
    host: str = "127.0.0.1",
    port: int = 8787,
    *,
    secret: str | None = None,
) -> tuple[ThreadingHTTPServer, threading.Thread]:
    server = create_rpc_server(host, port, secret=secret)
    thread = threading.Thread(target=server.serve_forever, name="patent-worker-rpc", daemon=True)
    thread.start()
    log.info("worker.rpc_started host=%s port=%d", host, server.server_address[1])
    return server, thread


__all__ = ["create_rpc_server", "start_rpc_server_background"]
