"""Per-matter split-key DEK custody and upload decryption, interoperable with web."""

from __future__ import annotations

import base64
from collections.abc import Mapping
import hashlib
import json
import os
from pathlib import Path
import re
import tempfile
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse
from urllib.request import Request, urlopen

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

WRAP_MAGIC = b"KMSW1"
AES_KEY_BYTES = 32
GCM_IV_BYTES = 12
GCM_TAG_BYTES = 16
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.IGNORECASE)


class UploadCryptoError(RuntimeError):
    pass


def local_dev_allowed() -> bool:
    return (
        os.environ.get("PATENT_ALLOW_LOCAL_DB") == "1"
        and all(os.environ.get(name, "").lower() != "production" for name in (
            "NODE_ENV", "VERCEL_ENV", "PATENT_ENV",
        ))
        and not os.environ.get("VERCEL")
        and not os.environ.get("RENDER")
    )


def _normalize_uuid(value: str) -> str:
    return str(value).strip().lower()


def _local_master_key() -> bytes:
    configured = os.environ.get("PATENT_LOCAL_KMS_MASTER_KEY_HEX", "").strip()
    if configured:
        if not re.fullmatch(r"[0-9a-fA-F]{64}", configured):
            raise UploadCryptoError("local_kms_master_key_invalid")
        return bytes.fromhex(configured)
    seed = os.environ.get("PATENT_LOCAL_DEV_SEED", "").strip() or "patent-studio-local-kms-master-v1"
    return hashlib.sha256(f"patent-local-kms-master-v1|{seed}".encode("utf-8")).digest()


def _wrap_aes_key(master: bytes, tenant_id: str, matter_id: str) -> bytes:
    return hashlib.sha256(
        b"patent-local-kms-v1" + master + f"{_normalize_uuid(tenant_id)}|{_normalize_uuid(matter_id)}".encode("utf-8"),
    ).digest()


def _wrap_aad(tenant_id: str, matter_id: str, key_version: int) -> bytes:
    return f"wrap|{_normalize_uuid(tenant_id)}|{_normalize_uuid(matter_id)}|{key_version}".encode("utf-8")


def _xor_bytes(left: bytes, right: bytes) -> bytes:
    if len(left) != len(right):
        raise UploadCryptoError("share_length_mismatch")
    return bytes(a ^ b for a, b in zip(left, right))


def _custody_dir() -> Path:
    configured = os.environ.get("PATENT_LOCAL_KEY_CUSTODY_DIR", "").strip()
    return Path(configured or os.path.join(tempfile.gettempdir(), "patent-studio-key-custody")).resolve()


def _share_path(matter_id: str, key_version: int) -> Path:
    if not UUID_RE.fullmatch(matter_id) or not isinstance(key_version, int) or isinstance(key_version, bool) or key_version < 1:
        raise UploadCryptoError("invalid_share_key")
    base = _custody_dir()
    target = (base / f"{_normalize_uuid(matter_id)}.v{key_version}.share").resolve()
    if target.parent != base:
        raise UploadCryptoError("invalid_share_path")
    return target


def kms_wrap_local(dek: bytes, tenant_id: str, matter_id: str, key_version: int) -> bytes:
    """Wrap a 32-byte DEK using the local KMSW1 envelope format (matches web/src/crypto.ts)."""
    if not local_dev_allowed():
        raise UploadCryptoError("external_key_custody_required")
    if len(dek) != AES_KEY_BYTES:
        raise UploadCryptoError("dek_must_be_32_bytes")
    iv = os.urandom(GCM_IV_BYTES)
    key = _wrap_aes_key(_local_master_key(), tenant_id, matter_id)
    sealed = AESGCM(key).encrypt(iv, dek, _wrap_aad(tenant_id, matter_id, key_version))
    ciphertext, tag = sealed[:-GCM_TAG_BYTES], sealed[-GCM_TAG_BYTES:]
    return WRAP_MAGIC + iv + tag + ciphertext


def kms_unwrap_local(wrapped: bytes, tenant_id: str, matter_id: str, key_version: int) -> bytes:
    if not local_dev_allowed():
        raise UploadCryptoError("external_key_custody_required")
    min_len = len(WRAP_MAGIC) + GCM_IV_BYTES + GCM_TAG_BYTES + AES_KEY_BYTES
    if len(wrapped) < min_len or not wrapped.startswith(WRAP_MAGIC):
        raise UploadCryptoError("invalid_wrapped_dek")
    iv_start = len(WRAP_MAGIC)
    tag_start = iv_start + GCM_IV_BYTES
    body_start = tag_start + GCM_TAG_BYTES
    iv = wrapped[iv_start:tag_start]
    tag = wrapped[tag_start:body_start]
    ciphertext = wrapped[body_start:]
    key = _wrap_aes_key(_local_master_key(), tenant_id, matter_id)
    try:
        dek = AESGCM(key).decrypt(iv, ciphertext + tag, _wrap_aad(tenant_id, matter_id, key_version))
    except (InvalidTag, ValueError) as exc:
        raise UploadCryptoError("kms_unwrap_failed") from exc
    if len(dek) != AES_KEY_BYTES:
        raise UploadCryptoError("kms_unwrap_failed")
    return dek


def provision_local_matter_dek(tenant_id: str, matter_id: str, key_version: int = 1) -> tuple[bytes, bytes]:
    """Create a local split-key DEK, write share_ext to PATENT_LOCAL_KEY_CUSTODY_DIR, return (dek, share_neon)."""
    if not local_dev_allowed():
        raise UploadCryptoError("external_key_custody_required")
    dek = os.urandom(AES_KEY_BYTES)
    wrapped = kms_wrap_local(dek, tenant_id, matter_id, key_version)
    share_neon = os.urandom(len(wrapped))
    share_ext = _xor_bytes(wrapped, share_neon)
    target = _share_path(matter_id, key_version)
    target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    target.write_bytes(share_ext)
    os.chmod(target, 0o600)
    return dek, share_neon


def _http_custody_endpoint() -> str | None:
    endpoint = os.environ.get("PATENT_KEY_CUSTODY_ENDPOINT", "").strip()
    if not endpoint:
        return None
    parsed = urlparse(endpoint)
    if parsed.username or parsed.password:
        raise UploadCryptoError("external_key_custody_credentials_in_url")
    is_local_http = (
        parsed.scheme == "http"
        and (parsed.hostname or "").lower() in {"127.0.0.1", "localhost", "::1"}
        and local_dev_allowed()
    )
    if parsed.scheme != "https" and not is_local_http:
        raise UploadCryptoError("external_key_custody_https_required")
    return endpoint.rstrip("/")


def _http_custody_request(method: str, endpoint: str, route: str, body: dict[str, Any] | None = None) -> dict[str, Any] | None:
    headers = {"Accept": "application/json", "Content-Type": "application/json"}
    token = os.environ.get("PATENT_KEY_CUSTODY_AUTH_TOKEN", "").strip()
    if token:
        headers["Authorization"] = f"Bearer {token}"
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = Request(f"{endpoint}{route}", data=data, headers=headers, method=method)
    try:
        with urlopen(req, timeout=10) as resp:
            raw = resp.read()
            return json.loads(raw.decode("utf-8")) if raw else {}
    except HTTPError as exc:
        if exc.code == 404 and method == "GET":
            return None
        raise UploadCryptoError("external_key_custody_request_failed") from exc
    except (URLError, TimeoutError, ValueError) as exc:
        raise UploadCryptoError("external_key_custody_unreachable") from exc


def _load_matter_dek(tenant_id: str, matter_id: str, key_version: int, share_neon: bytes) -> bytes:
    endpoint = _http_custody_endpoint()
    if endpoint is not None:
        share_resp = _http_custody_request("GET", endpoint, f"/shares/{_normalize_uuid(matter_id)}/{key_version}")
        if not share_resp or not isinstance(share_resp.get("share"), str):
            raise UploadCryptoError("external_share_missing")
        share_ext = base64.b64decode(share_resp["share"])
        wrapped = _xor_bytes(share_neon, share_ext)
        unwrap_resp = _http_custody_request("POST", endpoint, "/unwrap", {
            "tenantId": _normalize_uuid(tenant_id),
            "matterId": _normalize_uuid(matter_id),
            "keyVersion": key_version,
            "wrapped": base64.b64encode(wrapped).decode("ascii"),
        })
        if not unwrap_resp or not isinstance(unwrap_resp.get("dek"), str):
            raise UploadCryptoError("external_kms_unwrap_failed")
        dek = base64.b64decode(unwrap_resp["dek"])
        if len(dek) != AES_KEY_BYTES:
            raise UploadCryptoError("external_kms_unwrap_invalid")
        return dek
    if local_dev_allowed():
        target = _share_path(matter_id, key_version)
        if not target.is_file():
            raise UploadCryptoError("external_share_missing")
        share_ext = target.read_bytes()
        wrapped = _xor_bytes(share_neon, share_ext)
        return kms_unwrap_local(wrapped, tenant_id, matter_id, key_version)
    raise UploadCryptoError("external_key_custody_required")


def read_extracted_text(row: Mapping[str, Any], tenant_id: str, matter_id: str, *, synthetic: bool) -> str:
    """Return authenticated disclosure text using per-matter split-key DEK reconstruction."""
    version = row.get("key_version")
    scheme = row.get("encryption_scheme") or ("legacy_plaintext" if version == 1 and row.get("extracted_text") is not None else "")
    if scheme == "legacy_plaintext":
        if synthetic and local_dev_allowed():
            return str(row.get("extracted_text") or "")
        raise UploadCryptoError("upload_encryption_version_unsupported")
    if scheme != "matter_dek_v1":
        raise UploadCryptoError("upload_encryption_scheme_unsupported")
    if not isinstance(version, int) or isinstance(version, bool) or version < 1:
        raise UploadCryptoError("upload_encryption_version_unsupported")
    share_status = row.get("share_status")
    share_neon_raw = row.get("share_neon")
    if share_status not in ("active", "rotated") or not share_neon_raw:
        raise UploadCryptoError("matter_dek_erased_or_missing")
    aad = f"{tenant_id}|{matter_id}|{row['upload_id']}".lower().encode("utf-8")
    try:
        nonce = bytes(row["nonce"])
        tag = bytes(row["auth_tag"])
        ciphertext = bytes(row["ciphertext"])
        if len(nonce) != GCM_IV_BYTES or len(tag) != GCM_TAG_BYTES:
            raise UploadCryptoError("upload_envelope_invalid")
        dek = _load_matter_dek(tenant_id, matter_id, version, bytes(share_neon_raw))
        return AESGCM(dek).decrypt(nonce, ciphertext + tag, aad).decode("utf-8")
    except (InvalidTag, TypeError, ValueError) as exc:
        raise UploadCryptoError("upload_decryption_failed") from exc
