"""Persistent DBOS-style durability shim for the Phase 1 worker.

The real ``dbos`` package is not available in the offline runtime, so this
module implements the required durable-workflow semantics directly over the
application Postgres database while preserving the DBOS contract boundaries:
registration before launch, a transactional outbox with opaque workflow IDs,
a separate ``dbos`` system schema/role, pinned application versions, durable
step replay, DEK-encrypted checkpoints, exit-and-new-workflow HITL resume,
expand-only drain, and explicit operator cancel/requeue without forking.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable, Mapping
from contextlib import contextmanager
from dataclasses import dataclass, field
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import time
from typing import Any, Protocol
from urllib.parse import parse_qs, urlsplit
from uuid import UUID, uuid4

import psycopg
from psycopg import sql
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from pydantic import TypeAdapter

try:  # pydantic-ai is an existing worker dependency.
    from pydantic_ai import Agent, DeferredToolRequests, DeferredToolResults
    from pydantic_ai.models.instrumented import InstrumentationSettings
except ImportError:  # pragma: no cover - exercised only in minimal environments
    Agent = None  # type: ignore[assignment]
    DeferredToolRequests = None  # type: ignore[assignment]
    DeferredToolResults = None  # type: ignore[assignment]
    InstrumentationSettings = None  # type: ignore[assignment]


log = logging.getLogger("patent_worker")

MAX_WORKFLOW_PAYLOAD_BYTES = 2 * 1024 * 1024
MAX_CHECKPOINT_BYTES = 8 * 1024 * 1024
PHASE_PATTERN = re.compile(r"^[a-z][a-z0-9_]{0,40}$")
UUID_PATTERN = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
)
VERSION_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$")
IDENTIFIER_PATTERN = re.compile(r"^[a-z_][a-z0-9_]{0,62}$")
SAFE_TELEMETRY_FIELDS = frozenset({
    "matter_id", "revision_id", "phase", "turn_seq", "workflow_id", "command_id",
    "checkpoint_id", "status", "attempts", "application_version", "worker_id",
    "error_code", "model", "provider", "stage", "tier", "count", "deduplicated",
    "key_version", "step_name", "tenant_id", "duration_ms", "request_id",
    "code", "status_code", "warning_level", "token_count", "cost_usd",
    "retry_after_seconds", "reservation_id", "retry_attempt", "manual_resume_required",
})
CONTENT_TELEMETRY_KEYS = frozenset({
    "content", "prompt", "text", "messages", "message", "input", "output",
    "response", "body", "conversation", "state", "args", "arguments", "reason",
    "title", "invention", "description", "claims", "excerpt", "plaintext",
})


class DurabilityError(Exception):
    """Content-free durability failure with a stable code."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


class PayloadTooLargeError(DurabilityError):
    def __init__(self) -> None:
        super().__init__("workflow_payload_too_large")


class InvalidWorkflowIdError(DurabilityError):
    def __init__(self, code: str = "workflow_id_invalid") -> None:
        super().__init__(code)


class WorkflowRegistrationError(DurabilityError):
    def __init__(self, code: str = "workflow_registration_invalid") -> None:
        super().__init__(code)


class WorkflowNotLaunchedError(DurabilityError):
    def __init__(self) -> None:
        super().__init__("workflow_engine_not_launched")


class ActiveTurnConflict(DurabilityError):
    def __init__(self) -> None:
        super().__init__("active_turn_exists")


class PgauditConfigError(DurabilityError):
    def __init__(self, code: str = "pgaudit_configuration_invalid") -> None:
        super().__init__(code)


class ConnectionBudgetError(DurabilityError):
    def __init__(self) -> None:
        super().__init__("connection_budget_exceeded")


class TelemetryPrivacyError(DurabilityError):
    def __init__(self, code: str = "telemetry_privacy_violation") -> None:
        super().__init__(code)


class CheckpointCipherError(DurabilityError):
    def __init__(self, code: str = "checkpoint_cipher_error") -> None:
        super().__init__(code)


class DeferredToolResultsError(DurabilityError):
    def __init__(self, code: str = "deferred_tool_results_invalid") -> None:
        super().__init__(code)


class CommandStateError(DurabilityError):
    def __init__(self, code: str = "workflow_command_state_invalid") -> None:
        super().__init__(code)


# ---------------------------------------------------------------------------
# Custom JSON serialization (never pickle). Every payload is bounded < 2 MB.
# ---------------------------------------------------------------------------


class JsonWorkflowSerializer:
    """Deterministic UTF-8 JSON serializer with a hard payload size cap."""

    def serialize(self, value: Any) -> bytes:
        try:
            encoded = json.dumps(
                value, sort_keys=True, separators=(",", ":"), ensure_ascii=False,
            )
        except (TypeError, ValueError) as exc:
            raise DurabilityError("workflow_payload_not_json") from exc
        data = encoded.encode("utf-8")
        if len(data) >= MAX_WORKFLOW_PAYLOAD_BYTES:
            raise PayloadTooLargeError()
        return data

    def deserialize(self, data: bytes | bytearray | memoryview | str) -> Any:
        if isinstance(data, str):
            raw = data
        else:
            try:
                raw = bytes(data).decode("utf-8")
            except UnicodeDecodeError as exc:
                raise DurabilityError("workflow_payload_invalid_json") from exc
        try:
            return json.loads(raw)
        except json.JSONDecodeError as exc:
            raise DurabilityError("workflow_payload_invalid_json") from exc

    def dumps(self, value: Any) -> str:
        return self.serialize(value).decode("utf-8")

    def loads(self, data: str | bytes) -> Any:
        return self.deserialize(data)


def validate_workflow_id_parts(
    matter_id: str | UUID,
    revision_id: str | UUID,
    phase: str,
    turn_seq: int,
) -> str:
    try:
        matter = str(UUID(str(matter_id)))
        revision = str(UUID(str(revision_id)))
    except (ValueError, AttributeError) as exc:
        raise InvalidWorkflowIdError("workflow_identity_invalid") from exc
    if not isinstance(phase, str) or not PHASE_PATTERN.fullmatch(phase):
        raise InvalidWorkflowIdError("workflow_phase_invalid")
    if isinstance(turn_seq, bool) or not isinstance(turn_seq, int) or not 1 <= turn_seq <= 1_000_000_000:
        raise InvalidWorkflowIdError("workflow_turn_invalid")
    workflow_id = f"{matter}:{revision}:{phase}:{turn_seq}"
    if len(workflow_id) > 140:
        raise InvalidWorkflowIdError()
    return workflow_id


def parse_workflow_id(workflow_id: str) -> dict[str, Any]:
    parts = workflow_id.split(":")
    if len(parts) != 4:
        raise InvalidWorkflowIdError()
    matter_id, revision_id, phase, turn_seq = parts
    expected = validate_workflow_id_parts(matter_id, revision_id, phase, int(turn_seq) if turn_seq.isdigit() else 0)
    if expected != workflow_id:
        raise InvalidWorkflowIdError()
    return {
        "matter_id": matter_id,
        "revision_id": revision_id,
        "phase": phase,
        "turn_seq": int(turn_seq),
    }


# ---------------------------------------------------------------------------
# Pure-Python AES-256-GCM (stdlib only) for the checkpoint encryption hook.
# ---------------------------------------------------------------------------

_AES_SBOX = (
    0x63, 0x7C, 0x77, 0x7B, 0xF2, 0x6B, 0x6F, 0xC5, 0x30, 0x01, 0x67, 0x2B, 0xFE, 0xD7, 0xAB, 0x76,
    0xCA, 0x82, 0xC9, 0x7D, 0xFA, 0x59, 0x47, 0xF0, 0xAD, 0xD4, 0xA2, 0xAF, 0x9C, 0xA4, 0x72, 0xC0,
    0xB7, 0xFD, 0x93, 0x26, 0x36, 0x3F, 0xF7, 0xCC, 0x34, 0xA5, 0xE5, 0xF1, 0x71, 0xD8, 0x31, 0x15,
    0x04, 0xC7, 0x23, 0xC3, 0x18, 0x96, 0x05, 0x9A, 0x07, 0x12, 0x80, 0xE2, 0xEB, 0x27, 0xB2, 0x75,
    0x09, 0x83, 0x2C, 0x1A, 0x1B, 0x6E, 0x5A, 0xA0, 0x52, 0x3B, 0xD6, 0xB3, 0x29, 0xE3, 0x2F, 0x84,
    0x53, 0xD1, 0x00, 0xED, 0x20, 0xFC, 0xB1, 0x5B, 0x6A, 0xCB, 0xBE, 0x39, 0x4A, 0x4C, 0x58, 0xCF,
    0xD0, 0xEF, 0xAA, 0xFB, 0x43, 0x4D, 0x33, 0x85, 0x45, 0xF9, 0x02, 0x7F, 0x50, 0x3C, 0x9F, 0xA8,
    0x51, 0xA3, 0x40, 0x8F, 0x92, 0x9D, 0x38, 0xF5, 0xBC, 0xB6, 0xDA, 0x21, 0x10, 0xFF, 0xF3, 0xD2,
    0xCD, 0x0C, 0x13, 0xEC, 0x5F, 0x97, 0x44, 0x17, 0xC4, 0xA7, 0x7E, 0x3D, 0x64, 0x5D, 0x19, 0x73,
    0x60, 0x81, 0x4F, 0xDC, 0x22, 0x2A, 0x90, 0x88, 0x46, 0xEE, 0xB8, 0x14, 0xDE, 0x5E, 0x0B, 0xDB,
    0xE0, 0x32, 0x3A, 0x0A, 0x49, 0x06, 0x24, 0x5C, 0xC2, 0xD3, 0xAC, 0x62, 0x91, 0x95, 0xE4, 0x79,
    0xE7, 0xC8, 0x37, 0x6D, 0x8D, 0xD5, 0x4E, 0xA9, 0x6C, 0x56, 0xF4, 0xEA, 0x65, 0x7A, 0xAE, 0x08,
    0xBA, 0x78, 0x25, 0x2E, 0x1C, 0xA6, 0xB4, 0xC6, 0xE8, 0xDD, 0x74, 0x1F, 0x4B, 0xBD, 0x8B, 0x8A,
    0x70, 0x3E, 0xB5, 0x66, 0x48, 0x03, 0xF6, 0x0E, 0x61, 0x35, 0x57, 0xB9, 0x86, 0xC1, 0x1D, 0x9E,
    0xE1, 0xF8, 0x98, 0x11, 0x69, 0xD9, 0x8E, 0x94, 0x9B, 0x1E, 0x87, 0xE9, 0xCE, 0x55, 0x28, 0xDF,
    0x8C, 0xA1, 0x89, 0x0D, 0xBF, 0xE6, 0x42, 0x68, 0x41, 0x99, 0x2D, 0x0F, 0xB0, 0x54, 0xBB, 0x16,
)
_AES_RCON = (0x00, 0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1B, 0x36)


def _xtime(value: int) -> int:
    value <<= 1
    if value & 0x100:
        value ^= 0x11B
    return value & 0xFF


def _aes_expand_key(key: bytes) -> list[list[int]]:
    if len(key) != 32:
        raise CheckpointCipherError("aes_key_must_be_32_bytes")
    words: list[list[int]] = [list(key[i:i + 4]) for i in range(0, 32, 4)]
    for i in range(8, 60):
        temp = list(words[i - 1])
        if i % 8 == 0:
            temp = temp[1:] + temp[:1]
            temp = [_AES_SBOX[b] for b in temp]
            temp[0] ^= _AES_RCON[i // 8]
        elif i % 8 == 4:
            temp = [_AES_SBOX[b] for b in temp]
        words.append([words[i - 8][j] ^ temp[j] for j in range(4)])
    return [sum(words[round_ * 4:round_ * 4 + 4], []) for round_ in range(15)]


def _aes_encrypt_block(round_keys: list[list[int]], block: bytes) -> bytes:
    if len(block) != 16:
        raise CheckpointCipherError("aes_block_invalid")
    state = list(block)
    def add_round_key(round_index: int) -> None:
        key = round_keys[round_index]
        for i in range(16):
            state[i] ^= key[i]
    def sub_bytes() -> None:
        for i in range(16):
            state[i] = _AES_SBOX[state[i]]
    def shift_rows() -> None:
        original = list(state)
        for row in range(1, 4):
            for col in range(4):
                state[row + 4 * col] = original[row + 4 * ((col + row) % 4)]
    def mix_columns() -> None:
        for col in range(4):
            i = 4 * col
            a0, a1, a2, a3 = state[i:i + 4]
            state[i] = _xtime(a0 ^ a1) ^ a1 ^ a2 ^ a3
            state[i + 1] = _xtime(a1 ^ a2) ^ a2 ^ a3 ^ a0
            state[i + 2] = _xtime(a2 ^ a3) ^ a3 ^ a0 ^ a1
            state[i + 3] = _xtime(a3 ^ a0) ^ a0 ^ a1 ^ a2
    add_round_key(0)
    for round_index in range(1, 14):
        sub_bytes()
        shift_rows()
        mix_columns()
        add_round_key(round_index)
    sub_bytes()
    shift_rows()
    add_round_key(14)
    return bytes(state)


def _gf128_mul(x: int, y: int) -> int:
    z = 0
    v = y
    for i in range(128):
        if (x >> (127 - i)) & 1:
            z ^= v
        if v & 1:
            v = (v >> 1) ^ 0xE1000000000000000000000000000000
        else:
            v >>= 1
    return z


def _ghash(h: int, aad: bytes, ciphertext: bytes) -> int:
    def blocks(data: bytes):
        for offset in range(0, len(data), 16):
            chunk = data[offset:offset + 16]
            if len(chunk) < 16:
                chunk = chunk + b"\x00" * (16 - len(chunk))
            yield int.from_bytes(chunk, "big")
    x = 0
    for block in blocks(aad):
        x = _gf128_mul(x ^ block, h)
    for block in blocks(ciphertext):
        x = _gf128_mul(x ^ block, h)
    lengths = ((len(aad) * 8) << 64) | (len(ciphertext) * 8)
    x = _gf128_mul(x ^ lengths, h)
    return x


def _inc32(counter: bytes) -> bytes:
    value = (int.from_bytes(counter, "big") & ~0xFFFFFFFF) | (
        ((int.from_bytes(counter[-4:], "big") + 1) & 0xFFFFFFFF)
    )
    return value.to_bytes(16, "big")


class AES256GCM:
    """Minimal AES-256-GCM authenticated encryption (12-byte nonce, 16-byte tag)."""

    @staticmethod
    def encrypt(key: bytes, nonce: bytes, plaintext: bytes, aad: bytes) -> tuple[bytes, bytes]:
        if len(key) != 32:
            raise CheckpointCipherError("aes_key_must_be_32_bytes")
        if len(nonce) != 12:
            raise CheckpointCipherError("aes_nonce_must_be_12_bytes")
        round_keys = _aes_expand_key(key)
        h = int.from_bytes(_aes_encrypt_block(round_keys, b"\x00" * 16), "big")
        j0 = nonce + b"\x00\x00\x00\x01"
        counter = j0
        ciphertext = bytearray()
        for offset in range(0, len(plaintext), 16):
            counter = _inc32(counter)
            stream = _aes_encrypt_block(round_keys, counter)
            chunk = plaintext[offset:offset + 16]
            ciphertext.extend(a ^ b for a, b in zip(chunk, stream))
        ciphertext_bytes = bytes(ciphertext)
        s = _ghash(h, aad, ciphertext_bytes)
        tag_mask = int.from_bytes(_aes_encrypt_block(round_keys, j0), "big")
        tag = (s ^ tag_mask).to_bytes(16, "big")
        return ciphertext_bytes, tag

    @staticmethod
    def decrypt(key: bytes, nonce: bytes, ciphertext: bytes, tag: bytes, aad: bytes) -> bytes:
        if len(key) != 32:
            raise CheckpointCipherError("aes_key_must_be_32_bytes")
        if len(nonce) != 12 or len(tag) != 16:
            raise CheckpointCipherError("aes_envelope_invalid")
        round_keys = _aes_expand_key(key)
        h = int.from_bytes(_aes_encrypt_block(round_keys, b"\x00" * 16), "big")
        j0 = nonce + b"\x00\x00\x00\x01"
        s = _ghash(h, aad, ciphertext)
        tag_mask = int.from_bytes(_aes_encrypt_block(round_keys, j0), "big")
        expected = (s ^ tag_mask).to_bytes(16, "big")
        if not hmac.compare_digest(expected, tag):
            raise CheckpointCipherError("checkpoint_authentication_failed")
        counter = j0
        plaintext = bytearray()
        for offset in range(0, len(ciphertext), 16):
            counter = _inc32(counter)
            stream = _aes_encrypt_block(round_keys, counter)
            chunk = ciphertext[offset:offset + 16]
            plaintext.extend(a ^ b for a, b in zip(chunk, stream))
        return bytes(plaintext)


@dataclass(frozen=True)
class CheckpointEnvelope:
    nonce: bytes
    ciphertext: bytes
    auth_tag: bytes
    key_version: int = 1


class CheckpointCipher(Protocol):
    def encrypt(self, plaintext: bytes, aad: str) -> CheckpointEnvelope: ...
    def decrypt(self, nonce: bytes, ciphertext: bytes, auth_tag: bytes, aad: str) -> bytes: ...


class AESGCMCheckpointCipher:
    """DEK-encryption hook for encrypted Conversation/checkpoint rows."""

    def __init__(self, key: bytes, *, key_version: int = 1):
        if len(key) != 32:
            raise CheckpointCipherError("checkpoint_key_must_be_32_bytes")
        self._key = bytes(key)
        self.key_version = key_version

    def encrypt(self, plaintext: bytes, aad: str) -> CheckpointEnvelope:
        if len(plaintext) > MAX_CHECKPOINT_BYTES:
            raise DurabilityError("checkpoint_too_large")
        nonce = secrets.token_bytes(12)
        ciphertext, tag = AES256GCM.encrypt(self._key, nonce, plaintext, aad.encode("utf-8"))
        return CheckpointEnvelope(nonce=nonce, ciphertext=ciphertext, auth_tag=tag, key_version=self.key_version)

    def decrypt(self, nonce: bytes, ciphertext: bytes, auth_tag: bytes, aad: str) -> bytes:
        return AES256GCM.decrypt(self._key, nonce, ciphertext, auth_tag, aad.encode("utf-8"))


def checkpoint_aad(tenant_id: str, matter_id: str, revision_id: str, phase: str, turn_seq: int) -> str:
    return f"{tenant_id}|{matter_id}|{revision_id}|{phase}:{turn_seq}"


# ---------------------------------------------------------------------------
# Configuration guards: direct DBOS DSN vs pooled app DSN, pgaudit, pool math.
# ---------------------------------------------------------------------------


def validate_pgaudit_settings(settings: Mapping[str, str]) -> dict[str, str]:
    if not isinstance(settings, Mapping):
        raise PgauditConfigError("pgaudit_settings_mapping_required")
    normalized = {str(key): str(value).strip().lower() for key, value in settings.items()}
    if normalized.get("pgaudit.log_parameter") != "off":
        raise PgauditConfigError("pgaudit_log_parameter_must_be_off")
    if "pgaudit.log_statement" in normalized and normalized["pgaudit.log_statement"] != "on":
        raise PgauditConfigError("pgaudit_log_statement_must_be_on")
    allowed_log = normalized.get("pgaudit.log", "all, -misc")
    if any(part.strip() in {"none"} for part in allowed_log.split(",")):
        raise PgauditConfigError("pgaudit_log_must_be_enabled")
    return {
        "pgaudit.log_parameter": "off",
        "pgaudit.log_statement": normalized.get("pgaudit.log_statement", "on"),
        "pgaudit.log": allowed_log,
    }


def validate_connection_budget(
    *,
    worker_replicas: int,
    sys_db_pool_size: int,
    pooler_server_conns: int,
    max_connections: int,
) -> int:
    values = [worker_replicas, sys_db_pool_size, pooler_server_conns, max_connections]
    if any(isinstance(value, bool) or not isinstance(value, int) or value < 0 for value in values):
        raise ConnectionBudgetError()
    if worker_replicas < 1 or sys_db_pool_size < 5 or max_connections < 1:
        raise ConnectionBudgetError()
    required = (worker_replicas * sys_db_pool_size) + pooler_server_conns + 4
    if required >= max_connections:
        raise ConnectionBudgetError()
    return required


def _is_local_dev_allowed() -> bool:
    return (
        os.environ.get("PATENT_ALLOW_LOCAL_DB") == "1"
        and os.environ.get("NODE_ENV", "").lower() != "production"
        and os.environ.get("VERCEL_ENV", "").lower() != "production"
    )


def _validate_url(url: str, *, expected_role: str, pooled: bool) -> dict[str, Any]:
    try:
        parsed = urlsplit(url)
    except ValueError as exc:
        raise DurabilityError("database_url_invalid") from exc
    host = parsed.hostname or ""
    query = parse_qs(parsed.query)
    if _is_local_dev_allowed() and host in {"127.0.0.1", "localhost"}:
        if (
            parsed.scheme not in {"postgresql", "postgres"}
            or parsed.username != expected_role
            or not parsed.path.lstrip("/")
        ):
            raise DurabilityError("database_url_invalid")
        return {
            "host": host,
            "port": parsed.port or 5432,
            "dbname": parsed.path.lstrip("/"),
            "user": expected_role,
            "raw": url,
        }
    if (
        parsed.scheme != "postgresql"
        or parsed.username != expected_role
        or not parsed.password
        or not host.endswith(".neon.tech")
        or not parsed.path.lstrip("/")
        or query.get("sslmode") != ["verify-full"]
    ):
        raise DurabilityError("database_url_invalid")
    if pooled and "-pooler." not in host:
        raise DurabilityError("app_database_url_must_be_pooled")
    if not pooled and "-pooler." in host:
        raise DurabilityError("dbos_system_database_url_must_be_direct")
    return {
        "host": host,
        "port": parsed.port or 5432,
        "dbname": parsed.path.lstrip("/"),
        "user": expected_role,
        "raw": url,
    }


@dataclass(frozen=True)
class DurabilityConfig:
    application_version: str
    dbos_system_database_url: str
    app_database_url: str
    worker_id: str = "worker-1"
    worker_replicas: int = 1
    sys_db_pool_size: int = 5
    pooler_server_conns: int = 20
    max_connections: int = 100
    use_listen_notify: bool = True
    run_migrations: bool = False
    dbos_system_schema: str = "dbos"
    pgaudit: Mapping[str, str] = field(default_factory=lambda: {
        "pgaudit.log": "all, -misc",
        "pgaudit.log_statement": "on",
        "pgaudit.log_parameter": "off",
    })

    def validate(self) -> "DurabilityConfig":
        if not isinstance(self.application_version, str) or not VERSION_PATTERN.fullmatch(self.application_version):
            raise DurabilityError("application_version_invalid")
        if not isinstance(self.worker_id, str) or not self.worker_id.strip():
            raise DurabilityError("worker_id_required")
        if self.run_migrations is not False:
            raise DurabilityError("run_migrations_must_be_false")
        if self.use_listen_notify is not True:
            raise DurabilityError("use_listen_notify_must_be_true")
        if self.dbos_system_schema != "dbos":
            raise DurabilityError("dbos_system_schema_must_be_dbos")
        _validate_url(self.dbos_system_database_url, expected_role="dbos_worker", pooled=False)
        _validate_url(self.app_database_url, expected_role="patent_worker", pooled=True)
        validate_pgaudit_settings(self.pgaudit)
        validate_connection_budget(
            worker_replicas=self.worker_replicas,
            sys_db_pool_size=self.sys_db_pool_size,
            pooler_server_conns=self.pooler_server_conns,
            max_connections=self.max_connections,
        )
        return self


def migrate_dbos_schema(
    admin_dsn: str,
    *,
    schema: str = "dbos",
    application_role: str = "dbos_worker",
) -> list[str]:
    """Out-of-band admin DBOS.migrate equivalent.

    Creates the isolated ``dbos`` system schema/tables and grants the
    ``dbos_worker`` role DML only (no DDL, no application schema privileges).
    """
    if not IDENTIFIER_PATTERN.fullmatch(schema):
        raise DurabilityError("dbos_schema_invalid")
    if not IDENTIFIER_PATTERN.fullmatch(application_role):
        raise DurabilityError("dbos_role_invalid")
    statements = [
        sql.SQL("CREATE SCHEMA IF NOT EXISTS {}").format(sql.Identifier(schema)),
        sql.SQL(
            """
            CREATE TABLE IF NOT EXISTS {}.dbos_migrations (
                version bigint PRIMARY KEY,
                applied_at timestamptz NOT NULL DEFAULT now()
            )
            """
        ).format(sql.Identifier(schema)),
        sql.SQL(
            """
            CREATE TABLE IF NOT EXISTS {}.workflow_status (
                workflow_uuid text PRIMARY KEY,
                workflow_name text NOT NULL,
                status text NOT NULL,
                application_version text,
                input jsonb,
                output jsonb,
                created_at timestamptz NOT NULL DEFAULT now(),
                updated_at timestamptz NOT NULL DEFAULT now()
            )
            """
        ).format(sql.Identifier(schema)),
        sql.SQL(
            """
            CREATE TABLE IF NOT EXISTS {}.operation_outputs (
                workflow_uuid text NOT NULL,
                function_id integer NOT NULL,
                function_name text NOT NULL,
                output jsonb,
                created_at timestamptz NOT NULL DEFAULT now(),
                PRIMARY KEY (workflow_uuid, function_id)
            )
            """
        ).format(sql.Identifier(schema)),
        sql.SQL("INSERT INTO {}.dbos_migrations (version) VALUES (1) ON CONFLICT (version) DO NOTHING").format(
            sql.Identifier(schema)
        ),
        sql.SQL("REVOKE ALL ON SCHEMA {} FROM PUBLIC").format(sql.Identifier(schema)),
        sql.SQL("GRANT USAGE ON SCHEMA {} TO {}").format(
            sql.Identifier(schema), sql.Identifier(application_role)
        ),
        sql.SQL(
            "GRANT SELECT, INSERT, UPDATE ON {}.dbos_migrations, {}.workflow_status, {}.operation_outputs TO {}"
        ).format(
            sql.Identifier(schema), sql.Identifier(schema), sql.Identifier(schema),
            sql.Identifier(application_role),
        ),
        sql.SQL("REVOKE CREATE ON SCHEMA {} FROM {}").format(
            sql.Identifier(schema), sql.Identifier(application_role)
        ),
    ]
    with psycopg.connect(admin_dsn, autocommit=True) as admin:
        role_exists = admin.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (application_role,)).fetchone()
        if not role_exists:
            raise DurabilityError("dbos_role_missing")
        for statement in statements:
            admin.execute(statement)
    return [
        f"{schema}.dbos_migrations",
        f"{schema}.workflow_status",
        f"{schema}.operation_outputs",
    ]


# ---------------------------------------------------------------------------
# Content-free telemetry and HTTP instrumentation guard.
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class TelemetryPrivacyConfig:
    include_content: bool = False
    include_binary_content: bool = False
    include_model_request_parameters: bool = False
    instrument_httpx_capture_all: bool = False


def make_privacy_instrumentation_settings() -> Any:
    if InstrumentationSettings is None:
        raise TelemetryPrivacyError("instrumentation_unavailable")
    settings = InstrumentationSettings(include_content=False, include_binary_content=False)
    try:
        setattr(settings, "include_model_request_parameters", False)
    except AttributeError as exc:  # pragma: no cover - defensive version guard
        raise TelemetryPrivacyError("instrumentation_privacy_unsupported") from exc
    return settings


def instrument_httpx_safely(*, capture_all: bool = False) -> TelemetryPrivacyConfig:
    if capture_all:
        raise TelemetryPrivacyError("httpx_capture_all_forbidden")
    try:
        import logfire_api  # type: ignore[import-not-found]
    except ImportError:
        return TelemetryPrivacyConfig(instrument_httpx_capture_all=False)
    logfire_api.instrument_httpx(capture_all=False)
    return TelemetryPrivacyConfig(instrument_httpx_capture_all=False)


def instrument_httpx(*, capture_all: bool = False) -> TelemetryPrivacyConfig:
    return instrument_httpx_safely(capture_all=capture_all)


def configure_privacy_telemetry(*, agent_class: Any = None) -> TelemetryPrivacyConfig:
    """Apply global Logfire/OTel content-free settings and httpx guard."""
    settings = make_privacy_instrumentation_settings()
    target_agent = agent_class if agent_class is not None else Agent
    if target_agent is not None:
        target_agent.instrument_all(settings)
    config = instrument_httpx_safely(capture_all=False)
    log.info("worker.telemetry_configured include_content=False include_binary_content=False include_model_request_parameters=False capture_all=False")
    return config


class ContentFreeTelemetry:
    """In-memory + logger telemetry that only accepts opaque IDs and counts."""

    def __init__(self, name: str = "worker"):
        self.name = name
        self.events: list[dict[str, Any]] = []

    def record(self, event: str, **fields: Any) -> dict[str, Any]:
        if not isinstance(event, str) or not re.fullmatch(r"[a-z][a-z0-9_.]{0,80}", event):
            raise TelemetryPrivacyError("telemetry_event_invalid")
        safe: dict[str, Any] = {"event": event}
        for key, value in fields.items():
            if key in CONTENT_TELEMETRY_KEYS or key not in SAFE_TELEMETRY_FIELDS:
                continue
            if isinstance(value, (str, int, float, bool)) or value is None:
                if isinstance(value, str):
                    if len(value) > 160:
                        continue
                    safe[key] = value
                else:
                    safe[key] = value
        self.events.append(safe)
        log.info(
            "%s.%s %s",
            self.name,
            event,
            " ".join(f"{key}={safe[key]}" for key in sorted(safe) if key != "event"),
        )
        return safe


# ---------------------------------------------------------------------------
# Workflow declarations and execution.
# ---------------------------------------------------------------------------


@dataclass
class PausedWorkflow:
    deferred_requests: Any
    state: dict[str, Any] = field(default_factory=dict)
    conversation: Any = None
    pinned_versions: dict[str, Any] = field(default_factory=dict)


def pause_workflow(
    deferred_requests: Any,
    *,
    state: dict[str, Any] | None = None,
    conversation: Any = None,
    pinned_versions: dict[str, Any] | None = None,
) -> PausedWorkflow:
    return PausedWorkflow(
        deferred_requests=deferred_requests,
        state=dict(state or {}),
        conversation=conversation,
        pinned_versions=dict(pinned_versions or {}),
    )


@dataclass
class WorkflowOutcome:
    status: str
    command_id: str
    workflow_id: str
    application_version: str
    checkpoint_id: str | None = None
    deferred_request_ids: list[str] = field(default_factory=list)
    result: Any = None
    error_code: str | None = None


@dataclass
class WorkflowCommand:
    command_id: str
    tenant_id: str
    matter_id: str
    revision_id: str
    phase: str
    turn_seq: int
    workflow_id: str
    status: str
    application_version: str
    payload: dict[str, Any]
    payload_bytes: int
    attempts: int
    result: Any = None
    checkpoint_id: str | None = None


def _row_to_command(row: Mapping[str, Any]) -> WorkflowCommand:
    return WorkflowCommand(
        command_id=str(row["command_id"]),
        tenant_id=str(row["tenant_id"]),
        matter_id=str(row["matter_id"]),
        revision_id=str(row["revision_id"]),
        phase=str(row["phase"]),
        turn_seq=int(row["turn_seq"]),
        workflow_id=str(row["workflow_id"]),
        status=str(row["status"]),
        application_version=str(row["application_version"]),
        payload=row.get("payload") if isinstance(row.get("payload"), dict) else {},
        payload_bytes=int(row.get("payload_bytes") or 0),
        attempts=int(row.get("attempts") or 0),
        result=row.get("result"),
    )


def _resolve_now(now: Any = None) -> Any:
    from datetime import datetime, timezone

    if now is not None:
        if isinstance(now, datetime):
            return now if now.tzinfo else now.replace(tzinfo=timezone.utc)
        raise DurabilityError("now_must_be_datetime")
    env_value = os.environ.get("PATENT_TEST_NOW")
    if env_value:
        return datetime.fromisoformat(env_value.replace("Z", "+00:00"))
    return datetime.now(timezone.utc)


def _iso_datetime(value: Any) -> str | None:
    from datetime import datetime, timezone
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.astimezone(timezone.utc).isoformat()
    return str(value)


def _serialize_deferred_requests(value: Any) -> Any:
    if value is None:
        return None
    if DeferredToolRequests is not None and isinstance(value, DeferredToolRequests):
        return json.loads(TypeAdapter(DeferredToolRequests).dump_json(value))
    if isinstance(value, dict):
        return value
    raise DurabilityError("deferred_requests_invalid")


def _deserialize_deferred_requests(value: Any) -> Any:
    if value is None:
        return None
    if DeferredToolRequests is not None and isinstance(value, DeferredToolRequests):
        return value
    if DeferredToolRequests is None:
        return value
    try:
        return TypeAdapter(DeferredToolRequests).validate_json(json.dumps(value))
    except Exception as exc:
        raise DurabilityError("deferred_requests_invalid") from exc


def _serialize_deferred_results(value: Any) -> Any:
    if value is None:
        return None
    if DeferredToolResults is not None and isinstance(value, DeferredToolResults):
        return json.loads(TypeAdapter(DeferredToolResults).dump_json(value))
    if isinstance(value, dict):
        return value
    raise DurabilityError("deferred_results_invalid")


def _deserialize_deferred_results(value: Any) -> Any:
    if value is None:
        return None
    if DeferredToolResults is not None and isinstance(value, DeferredToolResults):
        return value
    if DeferredToolResults is None:
        return value
    try:
        return TypeAdapter(DeferredToolResults).validate_json(json.dumps(value))
    except Exception as exc:
        raise DurabilityError("deferred_results_invalid") from exc


def _deferred_request_ids(value: Any) -> list[str]:
    if value is None:
        return []
    if DeferredToolRequests is not None and isinstance(value, DeferredToolRequests):
        return [part.tool_call_id for part in list(value.calls) + list(value.approvals)]
    if isinstance(value, dict):
        ids: list[str] = []
        for key in ("calls", "approvals"):
            entries = value.get(key)
            if isinstance(entries, list):
                for entry in entries:
                    if isinstance(entry, dict) and isinstance(entry.get("tool_call_id"), str):
                        ids.append(entry["tool_call_id"])
        return ids
    return []


@contextmanager
def _tenant_transaction(conn: Any, tenant_id: str, user_id: str | None, now: Any):
    with conn.transaction():
        conn.execute(
            "SELECT set_config('app.tenant_id', %s, true), set_config('app.user_id', %s, true), set_config('app.now', %s, true)",
            (str(tenant_id), user_id or "system", now.isoformat()),
        )
        yield


class WorkflowContext:
    def __init__(
        self,
        durability: "DBOSDurability",
        conn: Any,
        command: WorkflowCommand,
        *,
        now: Any,
        deferred_results: Any = None,
        pinned_versions: dict[str, Any] | None = None,
        resume_state: dict[str, Any] | None = None,
        conversation: Any = None,
        lease_seconds: int = 30,
    ):
        self.durability = durability
        self.conn = conn
        self.command = command
        self.now = now
        self.payload = command.payload
        self.application_version = command.application_version
        self.worker_id = durability.worker_id
        self.deferred_results = deferred_results
        self.pinned_versions = dict(pinned_versions or {})
        self.resume_state = dict(resume_state or {})
        self.conversation = conversation
        self._lease_seconds = lease_seconds
        self._step_counter = 0

    def _heartbeat(self) -> None:
        try:
            with _tenant_transaction(self.conn, self.command.tenant_id, "worker", self.now):
                self.durability._query(
                    self.conn,
                    "UPDATE patent.workflow_commands SET lease_until = %s, updated_at = %s WHERE command_id = %s AND claim_token IS NOT NULL AND status = 'running'",
                    (
                        (self.now + __import__("datetime").timedelta(seconds=self._lease_seconds)).isoformat(),
                        self.now.isoformat(),
                        self.command.command_id,
                    ),
                )
        except Exception:
            # Heartbeat failures must not expose payload content or break replay;
            # the lease expiry + operator requeue path remains available.
            pass

    def run_step(self, name: str, fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
        if not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9_.:-]{1,120}", name):
            raise DurabilityError("workflow_step_name_invalid")
        self._heartbeat()
        with _tenant_transaction(self.conn, self.command.tenant_id, "worker", self.now):
            existing = self.durability._query(
                self.conn,
                "SELECT step_seq, status, output, error_code FROM patent.workflow_steps WHERE workflow_id = %s AND step_name = %s",
                (self.command.workflow_id, name),
                tenant_id=self.command.tenant_id,
            )
        if existing:
            row = existing[0]
            if row["status"] == "completed":
                return row["output"]
        self._step_counter += 1
        try:
            result = fn(*args, **kwargs)
            if asyncio.iscoroutine(result):
                result = _run_coroutine(result)
            serialized = self.durability.serializer.deserialize(self.durability.serializer.serialize(result))
        except Exception as exc:
            error_code = type(exc).__name__[:80]
            next_seq = (existing[0]["step_seq"] if existing else self._step_counter)
            with _tenant_transaction(self.conn, self.command.tenant_id, "worker", self.now):
                self.durability._query(
                    self.conn,
                    """
                    INSERT INTO patent.workflow_steps
                        (workflow_id, step_name, step_seq, tenant_id, matter_id, status, error_code, created_at, updated_at)
                    VALUES (%s, %s, %s, %s, %s, 'failed', %s, %s, %s)
                    ON CONFLICT (workflow_id, step_name) DO UPDATE
                      SET status = 'failed', error_code = EXCLUDED.error_code, updated_at = EXCLUDED.updated_at
                    """,
                    (
                        self.command.workflow_id, name, next_seq, self.command.tenant_id,
                        self.command.matter_id, error_code, self.now.isoformat(), self.now.isoformat(),
                    ),
                    tenant_id=self.command.tenant_id,
                )
            raise
        if existing:
            step_seq = existing[0]["step_seq"]
        else:
            with _tenant_transaction(self.conn, self.command.tenant_id, "worker", self.now):
                step_seq = self.durability._query(
                    self.conn,
                    "SELECT COALESCE(MAX(step_seq), 0) + 1 AS next FROM patent.workflow_steps WHERE workflow_id = %s",
                    (self.command.workflow_id,),
                    tenant_id=self.command.tenant_id,
                )[0]["next"]
        with _tenant_transaction(self.conn, self.command.tenant_id, "worker", self.now):
            self.durability._query(
                self.conn,
                """
                INSERT INTO patent.workflow_steps
                    (workflow_id, step_name, step_seq, tenant_id, matter_id, status, output, error_code, created_at, updated_at)
                VALUES (%s, %s, %s, %s, %s, 'completed', %s, NULL, %s, %s)
                ON CONFLICT (workflow_id, step_name) DO UPDATE
                  SET status = 'completed', output = EXCLUDED.output, error_code = NULL, updated_at = EXCLUDED.updated_at
                """,
                (
                    self.command.workflow_id, name, step_seq, self.command.tenant_id,
                    self.command.matter_id, Jsonb(serialized), self.now.isoformat(), self.now.isoformat(),
                ),
                tenant_id=self.command.tenant_id,
            )
        self.durability.telemetry.record(
            "step_completed", workflow_id=self.command.workflow_id, step_name=name,
            application_version=self.application_version,
        )
        return serialized

    step = run_step

    def save_checkpoint(self, data: dict[str, Any]) -> str:
        if self.durability.checkpoint_cipher is None:
            raise CheckpointCipherError("checkpoint_cipher_missing")
        return self.durability._save_checkpoint(
            self.conn,
            tenant_id=self.command.tenant_id,
            matter_id=self.command.matter_id,
            revision_id=self.command.revision_id,
            phase=self.command.phase,
            turn_seq=self.command.turn_seq,
            data=data,
            cipher=self.durability.checkpoint_cipher,
            now=self.now,
        )

    def load_checkpoint(self, checkpoint_id: str) -> dict[str, Any]:
        if self.durability.checkpoint_cipher is None:
            raise CheckpointCipherError("checkpoint_cipher_missing")
        return self.durability.load_checkpoint(
            self.conn, checkpoint_id, cipher=self.durability.checkpoint_cipher,
        )


def _run_coroutine(coro: Any) -> Any:
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(coro)
    if loop.is_running():
        raise DurabilityError("async_workflow_requires_sync_runner")
    return loop.run_until_complete(coro)


class DBOSDurability:
    """Register-before-launch durable workflow engine and DBOS-compatible shim."""

    def __init__(
        self,
        *,
        application_version: str,
        worker_id: str = "worker-1",
        serializer: JsonWorkflowSerializer | None = None,
        checkpoint_cipher: CheckpointCipher | None = None,
        telemetry: ContentFreeTelemetry | None = None,
        record_sql: bool = False,
    ):
        if not isinstance(application_version, str) or not VERSION_PATTERN.fullmatch(application_version):
            raise DurabilityError("application_version_invalid")
        self.application_version = application_version
        self.worker_id = worker_id
        self.serializer = serializer or JsonWorkflowSerializer()
        self.checkpoint_cipher = checkpoint_cipher
        self.telemetry = telemetry or ContentFreeTelemetry()
        self.record_sql = record_sql
        self.sql_trace: list[tuple[str, tuple[Any, ...]]] = []
        self._workflows: dict[str, Callable[[WorkflowContext, dict[str, Any]], Any]] = {}
        self._agents: dict[str, Any] = {}
        self._launched = False
        self._registered_at: float | None = None

    @property
    def launched(self) -> bool:
        return self._launched

    @property
    def registered_workflows(self) -> tuple[str, ...]:
        return tuple(sorted(self._workflows))

    def _query(
        self,
        conn: Any,
        query: str,
        params: tuple[Any, ...] = (),
        *,
        tenant_id: str | None = None,
    ) -> list[dict[str, Any]]:
        if self.record_sql:
            self.sql_trace.append((query, tuple(params)))
            if len(self.sql_trace) > 2000:
                del self.sql_trace[:1000]
        cursor = conn.execute(query, params)
        if cursor.description is None:
            return []
        rows = cursor.fetchall()
        if not rows:
            return []
        if isinstance(rows[0], dict):
            return list(rows)
        columns = [desc.name for desc in cursor.description]
        return [dict(zip(columns, row)) for row in rows]

    def register_workflow(
        self,
        name_or_fn: str | Callable[..., Any] | None = None,
        fn: Callable[..., Any] | None = None,
    ) -> Any:
        if self._launched:
            raise WorkflowRegistrationError("register_before_launch_required")
        if callable(name_or_fn) and fn is None:
            function = name_or_fn
            name = getattr(function, "__name__", "")
            self._store_workflow(name, function)
            return function
        name = name_or_fn if isinstance(name_or_fn, str) else None

        def decorator(function: Callable[..., Any]) -> Callable[..., Any]:
            if self._launched:
                raise WorkflowRegistrationError("register_before_launch_required")
            workflow_name = name or getattr(function, "__name__", "")
            self._store_workflow(workflow_name, function)
            return function

        if fn is not None:
            return decorator(fn)
        return decorator

    def workflow(self, name_or_fn: str | Callable[..., Any] | None = None) -> Any:
        return self.register_workflow(name_or_fn)

    def register(self, name: str, function: Callable[..., Any]) -> Callable[..., Any]:
        return self.register_workflow(name, function)

    def _store_workflow(self, name: str, function: Callable[..., Any]) -> None:
        if not isinstance(name, str) or not PHASE_PATTERN.fullmatch(name):
            raise WorkflowRegistrationError("workflow_name_invalid")
        if name in self._workflows:
            raise WorkflowRegistrationError("workflow_already_registered")
        self._workflows[name] = function
        self._registered_at = time.time()

    def register_agent(self, name: str, agent: Any) -> Any:
        if self._launched:
            raise WorkflowRegistrationError("register_before_launch_required")
        if not isinstance(name, str) or not PHASE_PATTERN.fullmatch(name):
            raise WorkflowRegistrationError("agent_name_invalid")
        self._agents[name] = agent
        return agent

    def launch(self) -> "DBOSDurability":
        if self._launched:
            return self
        self._launched = True
        self.telemetry.record(
            "engine_launched", application_version=self.application_version,
            worker_id=self.worker_id, count=len(self._workflows),
        )
        return self

    def require_launched(self) -> None:
        if not self._launched:
            raise WorkflowNotLaunchedError()

    def migrate(self, admin_dsn: str, *, schema: str = "dbos", application_role: str = "dbos_worker") -> list[str]:
        return migrate_dbos_schema(admin_dsn, schema=schema, application_role=application_role)

    def pin_application_version(
        self,
        conn: Any,
        *,
        git_sha: str = "synthetic",
        created_by: str = "worker",
        now: Any = None,
        version: str | None = None,
    ) -> str:
        at = _resolve_now(now)
        version_value = version or self.application_version
        rows = self._query(
            conn,
            "SELECT patent.pin_application_version(%s, %s, %s, %s) AS version",
            (version_value, git_sha, created_by, at.isoformat()),
        )
        return str(rows[0]["version"])

    def get_command(self, conn: Any, command_id: str) -> dict[str, Any] | None:
        try:
            UUID(str(command_id))
        except ValueError:
            return None
        rows = self._query(conn, "SELECT * FROM patent.get_workflow_command(%s)", (str(command_id),))
        return rows[0] if rows else None

    def drain_status(self, conn: Any, application_version: str | None = None) -> dict[str, Any]:
        version = application_version or self.application_version
        rows = self._query(conn, "SELECT patent.workflow_drain_status(%s) AS status", (version,))
        return rows[0]["status"] if rows else {}

    def enqueue_command(
        self,
        conn: Any,
        *,
        tenant_id: str,
        matter_id: str,
        revision_id: str,
        phase: str,
        turn_seq: int,
        payload: dict[str, Any] | None = None,
        application_version: str | None = None,
        now: Any = None,
    ) -> dict[str, Any]:
        at = _resolve_now(now)
        version = application_version or self.application_version
        workflow_id = validate_workflow_id_parts(matter_id, revision_id, phase, turn_seq)
        body = payload if payload is not None else {}
        if not isinstance(body, dict):
            raise DurabilityError("workflow_payload_must_be_object")
        payload_bytes = len(self.serializer.serialize(body))
        try:
            rows = self._query(
                conn,
                "SELECT * FROM patent.enqueue_workflow_command(%s, %s, %s, %s, %s, %s, %s, %s, %s)",
                (
                    str(tenant_id), str(matter_id), str(revision_id), phase, turn_seq,
                    version, Jsonb(body), payload_bytes, at.isoformat(),
                ),
            )
        except psycopg.Error as exc:
            if "active_turn_exists" in str(exc):
                raise ActiveTurnConflict() from exc
            raise DurabilityError("workflow_enqueue_failed") from exc
        row = rows[0]
        self.telemetry.record(
            "command_enqueued", command_id=str(row["command_id"]), workflow_id=str(row["workflow_id"]),
            status=str(row["status"]), deduplicated=bool(row["deduplicated"]),
            application_version=version, phase=phase, turn_seq=turn_seq,
        )
        return {
            "command_id": str(row["command_id"]),
            "workflow_id": str(row["workflow_id"]),
            "status": str(row["status"]),
            "deduplicated": bool(row["deduplicated"]),
            "application_version": version,
            "phase": phase,
            "turn_seq": turn_seq,
        }

    def delay_command(
        self,
        conn: Any,
        command_id: str,
        *,
        not_before: Any,
        now: Any = None,
    ) -> dict[str, Any]:
        at = _resolve_now(now)
        not_before_at = _resolve_now(not_before)
        rows = self._query(
            conn,
            "SELECT command_id, status, not_before FROM patent.delay_workflow_command(%s::uuid, %s::timestamptz, %s::timestamptz)",
            (str(command_id), not_before_at.isoformat(), at.isoformat()),
        )
        row = rows[0]
        self.telemetry.record(
            "command_delayed", command_id=str(row["command_id"]), status=str(row["status"]),
            retry_after_seconds=(not_before_at - at).total_seconds(),
        )
        return {
            "command_id": str(row["command_id"]),
            "status": str(row["status"]),
            "not_before": _iso_datetime(row["not_before"]),
        }

    def cancel_command(
        self,
        conn: Any,
        command_id: str,
        *,
        operator: str,
        reason: str,
        now: Any = None,
    ) -> dict[str, Any]:
        at = _resolve_now(now)
        rows = self._query(
            conn,
            "SELECT * FROM patent.cancel_workflow_command(%s, %s, %s, %s)",
            (str(command_id), operator, reason, at.isoformat()),
        )
        row = rows[0]
        self.telemetry.record(
            "command_cancelled", command_id=str(row["command_id"]), workflow_id=str(row["workflow_id"]),
            status=str(row["status"]),
        )
        return {
            "command_id": str(row["command_id"]),
            "status": str(row["status"]),
            "workflow_id": str(row["workflow_id"]),
        }

    def requeue_command(
        self,
        conn: Any,
        command_id: str,
        *,
        operator: str,
        target_application_version: str | None = None,
        now: Any = None,
    ) -> dict[str, Any]:
        at = _resolve_now(now)
        rows = self._query(
            conn,
            "SELECT * FROM patent.requeue_workflow_command(%s, %s, %s, %s)",
            (str(command_id), operator, target_application_version, at.isoformat()),
        )
        row = rows[0]
        self.telemetry.record(
            "command_requeued", command_id=str(row["command_id"]), workflow_id=str(row["workflow_id"]),
            status=str(row["status"]), application_version=str(row["application_version"]),
        )
        return {
            "command_id": str(row["command_id"]),
            "status": str(row["status"]),
            "workflow_id": str(row["workflow_id"]),
            "application_version": str(row["application_version"]),
        }

    def _save_checkpoint(
        self,
        conn: Any,
        *,
        tenant_id: str,
        matter_id: str,
        revision_id: str,
        phase: str,
        turn_seq: int,
        data: dict[str, Any],
        cipher: CheckpointCipher,
        now: Any,
    ) -> str:
        plaintext = self.serializer.serialize(data)
        aad = checkpoint_aad(tenant_id, matter_id, revision_id, phase, turn_seq)
        envelope = cipher.encrypt(plaintext, aad)
        digest = hashlib.sha256(plaintext).hexdigest()
        with _tenant_transaction(conn, tenant_id, "worker", now):
            rows = self._query(
                conn,
                """
                INSERT INTO patent.workflow_checkpoints
                    (tenant_id, matter_id, revision_id, phase, turn_seq, key_version,
                     nonce, ciphertext, auth_tag, aad, content_sha256, created_at, updated_at)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                ON CONFLICT (matter_id, revision_id, phase, turn_seq) DO UPDATE
                  SET key_version = EXCLUDED.key_version, nonce = EXCLUDED.nonce,
                      ciphertext = EXCLUDED.ciphertext, auth_tag = EXCLUDED.auth_tag,
                      aad = EXCLUDED.aad, content_sha256 = EXCLUDED.content_sha256,
                      updated_at = EXCLUDED.updated_at
                RETURNING checkpoint_id
                """,
                (
                    tenant_id, matter_id, revision_id, phase, turn_seq, envelope.key_version,
                    envelope.nonce, envelope.ciphertext, envelope.auth_tag, aad, digest,
                    now.isoformat(), now.isoformat(),
                ),
                tenant_id=tenant_id,
            )
        checkpoint_id = str(rows[0]["checkpoint_id"])
        self.telemetry.record(
            "checkpoint_saved", checkpoint_id=checkpoint_id, key_version=envelope.key_version,
            turn_seq=turn_seq, phase=phase,
        )
        return checkpoint_id

    def load_checkpoint(
        self,
        conn: Any,
        checkpoint_id: str,
        *,
        cipher: CheckpointCipher | None = None,
    ) -> dict[str, Any]:
        use_cipher = cipher or self.checkpoint_cipher
        if use_cipher is None:
            raise CheckpointCipherError("checkpoint_cipher_missing")
        rows = self._query(conn, "SELECT * FROM patent.get_workflow_checkpoint(%s)", (str(checkpoint_id),))
        if not rows:
            raise DurabilityError("checkpoint_not_found")
        row = rows[0]
        try:
            plaintext = use_cipher.decrypt(
                bytes(row["nonce"]), bytes(row["ciphertext"]), bytes(row["auth_tag"]), str(row["aad"]),
            )
        except CheckpointCipherError:
            raise
        except Exception as exc:
            raise CheckpointCipherError("checkpoint_decryption_failed") from exc
        if hashlib.sha256(plaintext).hexdigest() != row["content_sha256"]:
            raise CheckpointCipherError("checkpoint_digest_mismatch")
        try:
            return self.serializer.deserialize(plaintext)
        except DurabilityError as exc:
            raise CheckpointCipherError("checkpoint_payload_invalid") from exc

    def resume_from_pause(
        self,
        conn: Any,
        paused_command_id: str,
        *,
        decisions: Any,
        current_application_version: str | None = None,
        now: Any = None,
        worker_id: str | None = None,
    ) -> dict[str, Any]:
        """Synthesize DeferredToolResults and enqueue a fresh turn workflow."""
        self.require_launched()
        if self.checkpoint_cipher is None:
            raise CheckpointCipherError("checkpoint_cipher_missing")
        at = _resolve_now(now)
        target_version = current_application_version or self.application_version
        if not VERSION_PATTERN.fullmatch(target_version):
            raise DurabilityError("application_version_invalid")
        raw = self.get_command(conn, paused_command_id)
        if raw is None:
            raise CommandStateError("workflow_command_not_found")
        command = _row_to_command(raw)
        if command.status != "paused":
            raise CommandStateError("workflow_command_not_paused")
        result = raw.get("result") if isinstance(raw.get("result"), dict) else {}
        checkpoint_id = result.get("checkpointId") if isinstance(result, dict) else None
        if not isinstance(checkpoint_id, str):
            raise CheckpointCipherError("paused_checkpoint_missing")
        checkpoint_data = self.load_checkpoint(conn, checkpoint_id, cipher=self.checkpoint_cipher)
        deferred_requests = _deserialize_deferred_requests(checkpoint_data.get("deferredRequests"))
        if isinstance(decisions, DeferredToolResults):
            results = decisions
            if deferred_requests is not None and hasattr(deferred_requests, "remaining"):
                if deferred_requests.remaining(results) is not None:
                    raise DeferredToolResultsError("deferred_tool_results_incomplete")
        else:
            if not isinstance(decisions, Mapping):
                raise DeferredToolResultsError("deferred_tool_decisions_invalid")
            approvals = decisions.get("approvals") if isinstance(decisions.get("approvals"), Mapping) else {}
            calls = decisions.get("calls") if isinstance(decisions.get("calls"), Mapping) else {}
            metadata = decisions.get("metadata") if isinstance(decisions.get("metadata"), Mapping) else {}
            if deferred_requests is None or not hasattr(deferred_requests, "build_results"):
                raise DeferredToolResultsError("deferred_requests_missing")
            try:
                results = deferred_requests.build_results(
                    approvals=dict(approvals), calls=dict(calls), metadata=dict(metadata),
                )
            except Exception as exc:
                raise DeferredToolResultsError("deferred_tool_results_invalid") from exc
            if deferred_requests.remaining(results) is not None:
                raise DeferredToolResultsError("deferred_tool_results_incomplete")
        results_json = _serialize_deferred_results(results)
        new_turn = command.turn_seq + 1
        validate_workflow_id_parts(command.matter_id, command.revision_id, command.phase, new_turn)
        pinned_versions = checkpoint_data.get("pinnedVersions") if isinstance(checkpoint_data.get("pinnedVersions"), dict) else {}
        new_checkpoint_data = {
            "conversation": checkpoint_data.get("conversation"),
            "state": checkpoint_data.get("state") if isinstance(checkpoint_data.get("state"), dict) else {},
            "deferredRequests": None,
            "deferredResults": results_json,
            "pinnedVersions": pinned_versions,
            "resumeFromCommandId": command.command_id,
            "applicationVersion": target_version,
        }
        payload = {
            "checkpointId": None,
            "resumeFromCommandId": command.command_id,
            "pinnedVersions": pinned_versions,
        }
        with _tenant_transaction(conn, command.tenant_id, "web", at):
            existing = self._query(
                conn,
                """
                SELECT * FROM patent.workflow_commands
                 WHERE matter_id = %s AND revision_id = %s AND phase = %s AND turn_seq = %s
                """,
                (command.matter_id, command.revision_id, command.phase, new_turn),
                tenant_id=command.tenant_id,
            )
            if existing:
                existing_row = existing[0]
                existing_payload = existing_row.get("payload") if isinstance(existing_row.get("payload"), dict) else {}
                existing_checkpoint = existing_payload.get("checkpointId")
                self.telemetry.record(
                    "hitl_resume_deduplicated", command_id=str(existing_row["command_id"]),
                    workflow_id=str(existing_row["workflow_id"]), turn_seq=new_turn,
                )
                return {
                    "command_id": str(existing_row["command_id"]),
                    "tenant_id": command.tenant_id,
                    "matter_id": command.matter_id,
                    "revision_id": command.revision_id,
                    "phase": command.phase,
                    "turn_seq": new_turn,
                    "workflow_id": str(existing_row["workflow_id"]),
                    "status": str(existing_row["status"]),
                    "application_version": str(existing_row["application_version"]),
                    "checkpoint_id": existing_checkpoint if isinstance(existing_checkpoint, str) else None,
                    "pinned_versions": pinned_versions,
                    "deferred_tool_ids": _deferred_request_ids(deferred_requests),
                    "deduplicated": True,
                }
            new_checkpoint_id = self._save_checkpoint(
                conn,
                tenant_id=command.tenant_id,
                matter_id=command.matter_id,
                revision_id=command.revision_id,
                phase=command.phase,
                turn_seq=new_turn,
                data=new_checkpoint_data,
                cipher=self.checkpoint_cipher,
                now=at,
            )
            payload["checkpointId"] = new_checkpoint_id
            payload_bytes = len(self.serializer.serialize(payload))
            rows = self._query(
                conn,
                "SELECT * FROM patent.enqueue_workflow_command(%s, %s, %s, %s, %s, %s, %s, %s, %s)",
                (
                    command.tenant_id, command.matter_id, command.revision_id, command.phase, new_turn,
                    target_version, Jsonb(payload), payload_bytes, at.isoformat(),
                ),
            )
            enqueued = rows[0]
        self.telemetry.record(
            "hitl_resumed", command_id=str(enqueued["command_id"]), workflow_id=str(enqueued["workflow_id"]),
            phase=command.phase, turn_seq=new_turn, application_version=target_version,
            checkpoint_id=new_checkpoint_id, worker_id=worker_id or self.worker_id,
        )
        return {
            "command_id": str(enqueued["command_id"]),
            "tenant_id": command.tenant_id,
            "matter_id": command.matter_id,
            "revision_id": command.revision_id,
            "phase": command.phase,
            "turn_seq": new_turn,
            "workflow_id": str(enqueued["workflow_id"]),
            "status": str(enqueued["status"]),
            "application_version": target_version,
            "checkpoint_id": new_checkpoint_id,
            "pinned_versions": pinned_versions,
            "deferred_tool_ids": _deferred_request_ids(deferred_requests),
            "deduplicated": bool(enqueued["deduplicated"]),
            "resume_from_command_id": command.command_id,
        }

    def run_once(
        self,
        conn: Any,
        *,
        worker_id: str | None = None,
        lease_seconds: int = 30,
        now: Any = None,
    ) -> WorkflowOutcome | None:
        self.require_launched()
        at = _resolve_now(now)
        worker = worker_id or self.worker_id
        if not isinstance(lease_seconds, int) or not 1 <= lease_seconds <= 3600:
            raise DurabilityError("lease_seconds_invalid")
        claimed_rows = self._query(
            conn,
            "SELECT * FROM patent.claim_workflow_command(%s, %s, %s, %s)",
            (worker, self.application_version, lease_seconds, at.isoformat()),
        )
        if not claimed_rows:
            return None
        row = claimed_rows[0]
        command = _row_to_command(row)
        claim_token = str(row["claim_token"])
        self.telemetry.record(
            "command_claimed", command_id=command.command_id, workflow_id=command.workflow_id,
            attempts=command.attempts, application_version=self.application_version,
            worker_id=worker, phase=command.phase, turn_seq=command.turn_seq,
        )
        self._query(
            conn,
            "SELECT patent.transition_workflow_command(%s, %s, %s, %s, %s, %s, %s)",
            (command.command_id, claim_token, "running", None, None, None, at.isoformat()),
        )
        workflow_fn = self._workflows.get(command.phase)
        if workflow_fn is None:
            self._query(
                conn,
                "SELECT patent.transition_workflow_command(%s, %s, %s, %s, %s, %s, %s)",
                (
                    command.command_id, claim_token, "failed",
                    Jsonb({"errorCode": "workflow_not_registered"}), None, "workflow_not_registered",
                    at.isoformat(),
                ),
            )
            self.telemetry.record(
                "workflow_failed", command_id=command.command_id, workflow_id=command.workflow_id,
                error_code="workflow_not_registered", phase=command.phase,
            )
            return WorkflowOutcome(
                status="failed", command_id=command.command_id, workflow_id=command.workflow_id,
                application_version=self.application_version, error_code="workflow_not_registered",
            )
        try:
            deferred_results = None
            pinned_versions: dict[str, Any] = {}
            resume_state: dict[str, Any] = {}
            conversation = None
            payload = command.payload
            checkpoint_id = payload.get("checkpointId") if isinstance(payload, dict) else None
            if isinstance(checkpoint_id, str):
                checkpoint_data = self.load_checkpoint(conn, checkpoint_id, cipher=self.checkpoint_cipher)
                deferred_results = _deserialize_deferred_results(checkpoint_data.get("deferredResults"))
                pinned = checkpoint_data.get("pinnedVersions")
                pinned_versions = dict(pinned) if isinstance(pinned, dict) else {}
                resume_state = checkpoint_data.get("state") if isinstance(checkpoint_data.get("state"), dict) else {}
                conversation = checkpoint_data.get("conversation")
            elif isinstance(payload, dict) and isinstance(payload.get("pinnedVersions"), dict):
                pinned_versions = dict(payload["pinnedVersions"])
            context = WorkflowContext(
                self, conn, command, now=at, deferred_results=deferred_results,
                pinned_versions=pinned_versions, resume_state=resume_state,
                conversation=conversation, lease_seconds=lease_seconds,
            )
            result = workflow_fn(context, payload)
            if asyncio.iscoroutine(result):
                result = _run_coroutine(result)
        except Exception as exc:
            error_code = type(exc).__name__[:80]
            try:
                self._query(
                    conn,
                    "SELECT patent.transition_workflow_command(%s, %s, %s, %s, %s, %s, %s)",
                    (
                        command.command_id, claim_token, "failed",
                        Jsonb({"errorCode": error_code}), None, error_code, at.isoformat(),
                    ),
                )
            except Exception:
                pass
            self.telemetry.record(
                "workflow_failed", command_id=command.command_id, workflow_id=command.workflow_id,
                error_code=error_code, phase=command.phase,
            )
            return WorkflowOutcome(
                status="failed", command_id=command.command_id, workflow_id=command.workflow_id,
                application_version=self.application_version, error_code=error_code,
            )

        if isinstance(result, DeferredToolRequests if DeferredToolRequests is not None else ()):
            result = PausedWorkflow(deferred_requests=result)
        if isinstance(result, PausedWorkflow):
            if self.checkpoint_cipher is None:
                error_code = "checkpoint_cipher_missing"
                self._query(
                    conn,
                    "SELECT patent.transition_workflow_command(%s, %s, %s, %s, %s, %s, %s)",
                    (
                        command.command_id, claim_token, "failed",
                        Jsonb({"errorCode": error_code}), None, error_code, at.isoformat(),
                    ),
                )
                return WorkflowOutcome(
                    status="failed", command_id=command.command_id, workflow_id=command.workflow_id,
                    application_version=self.application_version, error_code=error_code,
                )
            try:
                deferred_json = _serialize_deferred_requests(result.deferred_requests)
            except DurabilityError as exc:
                deferred_json = None
                error_code = exc.code
                self._query(
                    conn,
                    "SELECT patent.transition_workflow_command(%s, %s, %s, %s, %s, %s, %s)",
                    (
                        command.command_id, claim_token, "failed",
                        Jsonb({"errorCode": error_code}), None, error_code, at.isoformat(),
                    ),
                )
                return WorkflowOutcome(
                    status="failed", command_id=command.command_id, workflow_id=command.workflow_id,
                    application_version=self.application_version, error_code=error_code,
                )
            checkpoint_data = {
                "conversation": result.conversation if result.conversation is not None else context.conversation,
                "state": result.state if result.state else context.resume_state,
                "deferredRequests": deferred_json,
                "deferredResults": None,
                "pinnedVersions": result.pinned_versions or context.pinned_versions or {},
                "applicationVersion": self.application_version,
                "workflowId": command.workflow_id,
                "turnSeq": command.turn_seq,
            }
            try:
                saved_checkpoint_id = self._save_checkpoint(
                    conn,
                    tenant_id=command.tenant_id,
                    matter_id=command.matter_id,
                    revision_id=command.revision_id,
                    phase=command.phase,
                    turn_seq=command.turn_seq,
                    data=checkpoint_data,
                    cipher=self.checkpoint_cipher,
                    now=at,
                )
                request_ids = _deferred_request_ids(result.deferred_requests)
                paused_result = {
                    "status": "paused",
                    "checkpointId": saved_checkpoint_id,
                    "deferredRequestIds": request_ids,
                    "pinnedVersions": checkpoint_data["pinnedVersions"],
                }
                self._query(
                    conn,
                    "SELECT patent.transition_workflow_command(%s, %s, %s, %s, %s, %s, %s)",
                    (
                        command.command_id, claim_token, "paused", Jsonb(paused_result),
                        None, None, at.isoformat(),
                    ),
                )
            except Exception as exc:
                error_code = type(exc).__name__[:80]
                self._query(
                    conn,
                    "SELECT patent.transition_workflow_command(%s, %s, %s, %s, %s, %s, %s)",
                    (
                        command.command_id, claim_token, "failed",
                        Jsonb({"errorCode": error_code}), None, error_code, at.isoformat(),
                    ),
                )
                self.telemetry.record(
                    "workflow_failed", command_id=command.command_id, workflow_id=command.workflow_id,
                    error_code=error_code, phase=command.phase,
                )
                return WorkflowOutcome(
                    status="failed", command_id=command.command_id, workflow_id=command.workflow_id,
                    application_version=self.application_version, error_code=error_code,
                )
            self.telemetry.record(
                "workflow_paused", command_id=command.command_id, workflow_id=command.workflow_id,
                checkpoint_id=saved_checkpoint_id, count=len(request_ids), phase=command.phase,
                turn_seq=command.turn_seq, application_version=self.application_version,
            )
            return WorkflowOutcome(
                status="paused", command_id=command.command_id, workflow_id=command.workflow_id,
                application_version=self.application_version, checkpoint_id=saved_checkpoint_id,
                deferred_request_ids=request_ids,
            )

        try:
            self.serializer.serialize(result)
        except DurabilityError as exc:
            error_code = exc.code
            self._query(
                conn,
                "SELECT patent.transition_workflow_command(%s, %s, %s, %s, %s, %s, %s)",
                (
                    command.command_id, claim_token, "failed",
                    Jsonb({"errorCode": error_code}), None, error_code, at.isoformat(),
                ),
            )
            return WorkflowOutcome(
                status="failed", command_id=command.command_id, workflow_id=command.workflow_id,
                application_version=self.application_version, error_code=error_code,
            )
        self._query(
            conn,
            "SELECT patent.transition_workflow_command(%s, %s, %s, %s, %s, %s, %s)",
            (
                command.command_id, claim_token, "completed", Jsonb(result if result is not None else {}),
                None, None, at.isoformat(),
            ),
        )
        self.telemetry.record(
            "workflow_completed", command_id=command.command_id, workflow_id=command.workflow_id,
            phase=command.phase, turn_seq=command.turn_seq,
            application_version=self.application_version,
        )
        return WorkflowOutcome(
            status="completed", command_id=command.command_id, workflow_id=command.workflow_id,
            application_version=self.application_version, result=result,
        )


__all__ = [
    "AES256GCM",
    "AESGCMCheckpointCipher",
    "ActiveTurnConflict",
    "CheckpointCipher",
    "CheckpointCipherError",
    "CheckpointEnvelope",
    "CommandStateError",
    "ConnectionBudgetError",
    "ContentFreeTelemetry",
    "DBOSDurability",
    "DeferredToolResultsError",
    "DurabilityConfig",
    "DurabilityError",
    "InvalidWorkflowIdError",
    "JsonWorkflowSerializer",
    "MAX_WORKFLOW_PAYLOAD_BYTES",
    "PausedWorkflow",
    "PayloadTooLargeError",
    "PgauditConfigError",
    "TelemetryPrivacyConfig",
    "TelemetryPrivacyError",
    "WorkflowCommand",
    "WorkflowContext",
    "WorkflowNotLaunchedError",
    "WorkflowOutcome",
    "WorkflowRegistrationError",
    "checkpoint_aad",
    "configure_privacy_telemetry",
    "instrument_httpx",
    "instrument_httpx_safely",
    "make_privacy_instrumentation_settings",
    "migrate_dbos_schema",
    "parse_workflow_id",
    "pause_workflow",
    "validate_connection_budget",
    "validate_pgaudit_settings",
    "validate_workflow_id_parts",
]
