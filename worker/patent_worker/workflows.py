"""Unified Phase 1-3 durable matter workflow registrations for DBOSDurability.

Registers all matter workflow phases before ``DBOSDurability.launch()``:
  - ``disclosure_extract``  — extract span-anchored KG nodes & pending hypotheses
  - ``claim_generate``      — generate fee-aware candidate Claim Tree from eligible KG
  - ``draft_spec``          — slot-based grounded drafting + Layer 1/2 verification
  - ``verify_spec``         — re-verify an edited specification revision
  - ``render_package``      — assemble deterministic Dual-DOCX + IN/US filing package
  - ``render_drawing``      — render Track A vector PDF/A-1b + 300-DPI TIFF preflight
  - ``profile_package``     — render international profile artifacts (PCT/EPO/CN/JP/KR)
  - ``word_addin_sync``     — verify queued Word Add-in revisions and emit findings
"""

from __future__ import annotations

import base64
from datetime import datetime, timezone
import hashlib
import logging
import os
import re
from typing import Any
from uuid import uuid4

from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from . import (
    claim_tree as ct,
    dbos_durability as dur,
    drawing_render,
    dual_docx,
    kg as kgmod,
    llm_adapters,
    packages,
    profiles,
    slot_drafting as sd,
    upload_crypto,
    verification as ver,
)

log = logging.getLogger("patent_worker.workflows")

DEFAULT_APPLICATION_VERSION = "patent-worker-v1"
REGISTERED_WORKFLOW_PHASES = (
    "disclosure_extract",
    "claim_generate",
    "draft_spec",
    "verify_spec",
    "render_package",
    "render_drawing",
    "profile_package",
    "word_addin_sync",
)


def _checkpoint_cipher() -> dur.AESGCMCheckpointCipher:
    raw_hex = os.environ.get("PATENT_CHECKPOINT_KEY_HEX", "").strip()
    if raw_hex:
        try:
            key = bytes.fromhex(raw_hex)
            if len(key) != 32:
                raise ValueError("checkpoint_key_wrong_length")
            return dur.AESGCMCheckpointCipher(key, key_version=1)
        except ValueError as exc:
            raise dur.CheckpointCipherError("checkpoint_key_hex_invalid") from exc
    is_prod = (
        os.environ.get("NODE_ENV", "").lower() == "production"
        or os.environ.get("VERCEL_ENV", "").lower() == "production"
        or os.environ.get("RENDER", "").lower() == "true"
        or os.environ.get("PATENT_ENV", "").lower() == "production"
    )
    if is_prod:
        raise dur.CheckpointCipherError("checkpoint_key_required_in_production")
    # Deterministic non-production key derived from env or local default.
    seed = os.environ.get("PATENT_LOCAL_DEV_SEED", "patent-studio-local-dev-checkpoint-key-v1").encode("utf-8")
    return dur.AESGCMCheckpointCipher(hashlib.sha256(seed).digest(), key_version=1)


def _query(conn: Any, sql_text: str, params: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(sql_text, params)
        return list(cur.fetchall()) if cur.description else []


def _one(conn: Any, sql_text: str, params: tuple[Any, ...] = ()) -> dict[str, Any] | None:
    rows = _query(conn, sql_text, params)
    return rows[0] if rows else None


def _workflow_llm_config(ctx: dur.WorkflowContext, payload: dict[str, Any]) -> llm_adapters.LlmRuntimeConfig:
    # Runtime selection is server-owned. Pin provider/model before work so replay can
    # never silently switch from a previously selected live provider to synthetic.
    current = llm_adapters.resolve_llm_config(tier=str(payload.get("tier") or "lean"))
    pinned = ctx.run_step("pin_llm_runtime", current.to_metadata)
    if pinned != current.to_metadata():
        raise RuntimeError("llm_runtime_changed_since_workflow_started")
    return current


def _latest_kg(conn: Any, tenant_id: str, matter_id: str, now: datetime) -> tuple[str | None, kgmod.DisclosureKG | None]:
    with dur._tenant_transaction(conn, tenant_id, "worker", now):
        row = _one(
            conn,
            """SELECT revision_id, document
                 FROM patent.kg_revisions
                WHERE tenant_id = %s AND matter_id = %s
                ORDER BY created_seq DESC, created_at DESC
                LIMIT 1""",
            (tenant_id, matter_id),
        )
    if not row:
        return None, None
    return str(row["revision_id"]), kgmod.kg_from_document(row["document"])


def _latest_claims(
    conn: Any,
    tenant_id: str,
    matter_id: str,
    now: datetime,
    *,
    claim_revision_id: str | None = None,
    require_frozen: bool = False,
) -> dict[str, Any] | None:
    with dur._tenant_transaction(conn, tenant_id, "worker", now):
        if claim_revision_id:
            return _one(
                conn,
                """SELECT revision_id, revision_number, claim_tree, content_hash, status, is_frozen
                     FROM patent.claim_revisions
                    WHERE tenant_id = %s AND matter_id = %s AND revision_id = %s
                      AND (NOT %s OR (is_frozen AND status = 'frozen'))""",
                (tenant_id, matter_id, claim_revision_id, require_frozen),
            )
        if require_frozen:
            return _one(
                conn,
                """SELECT revision_id, revision_number, claim_tree, content_hash, status, is_frozen
                     FROM patent.claim_revisions
                    WHERE tenant_id = %s AND matter_id = %s AND is_frozen = true AND status = 'frozen'
                    ORDER BY revision_number DESC, created_at DESC
                    LIMIT 1""",
                (tenant_id, matter_id),
            )
        return _one(
            conn,
            """SELECT revision_id, revision_number, claim_tree, content_hash, status, is_frozen
                 FROM patent.claim_revisions
                WHERE tenant_id = %s AND matter_id = %s
                ORDER BY revision_number DESC, created_at DESC
                LIMIT 1""",
            (tenant_id, matter_id),
        )


def _latest_spec(
    conn: Any,
    tenant_id: str,
    matter_id: str,
    now: datetime,
    *,
    spec_revision_id: str | None = None,
) -> dict[str, Any] | None:
    with dur._tenant_transaction(conn, tenant_id, "worker", now):
        if spec_revision_id:
            return _one(
                conn,
                """SELECT spec_revision_id, claim_revision_id, assembly, content_hash, baseline_id, status
                     FROM patent.spec_revisions
                    WHERE tenant_id = %s AND matter_id = %s AND spec_revision_id = %s""",
                (tenant_id, matter_id, spec_revision_id),
            )
        return _one(
            conn,
            """SELECT spec_revision_id, claim_revision_id, assembly, content_hash, baseline_id, status
                 FROM patent.spec_revisions
                WHERE tenant_id = %s AND matter_id = %s
                ORDER BY created_seq DESC, created_at DESC
                LIMIT 1""",
            (tenant_id, matter_id),
        )


def _matter_title(conn: Any, tenant_id: str, matter_id: str, now: datetime) -> str:
    with dur._tenant_transaction(conn, tenant_id, "worker", now):
        row = _one(
            conn,
            "SELECT title FROM patent.matters WHERE tenant_id = %s AND matter_id = %s",
            (tenant_id, matter_id),
        )
    return str((row or {}).get("title") or "Patent Specification Draft")


def _latest_drawing(conn: Any, tenant_id: str, matter_id: str, now: datetime) -> dict[str, Any] | None:
    with dur._tenant_transaction(conn, tenant_id, "worker", now):
        return _one(conn, """SELECT revision_id, profile, template, drawing_ir, pdfa, pdf_sha256, sheet_count
            FROM patent.drawing_revisions WHERE tenant_id = %s AND matter_id = %s
            ORDER BY revision_number DESC LIMIT 1""", (tenant_id, matter_id))


def _drawing_registry(row: dict[str, Any] | None) -> list[dict[str, Any]]:
    if not row:
        return []
    ir = row.get("drawing_ir") or {}
    sheets = ir.get("sheets") if isinstance(ir.get("sheets"), list) else []
    registry = []
    for index in range(1, int(row["sheet_count"]) + 1):
        sheet = sheets[index - 1] if index <= len(sheets) else {}
        desc = str(sheet.get("caption") or sheet.get("title") or row.get("template") or "Technical diagram")
        registry.append({"id": f"FIG{index}", "label": str(sheet.get("figureLabel") or f"FIG. {index}"), "description": desc[:240]})
    return registry


def _matter_drawings_registry(conn: Any, tenant_id: str, matter_id: str, now: datetime) -> list[dict[str, Any]]:
    return _drawing_registry(_latest_drawing(conn, tenant_id, matter_id, now))


def _workflow_disclosure_extract(ctx: dur.WorkflowContext, payload: dict[str, Any]) -> dict[str, Any]:
    tenant_id = ctx.command.tenant_id
    matter_id = ctx.command.matter_id
    actor = str(payload.get("actorUserId") or "worker")
    cfg = _workflow_llm_config(ctx, payload)

    def _run() -> dict[str, Any]:
        parent_rev_id, existing_kg = _latest_kg(ctx.conn, tenant_id, matter_id, ctx.now)
        texts: list[dict[str, Any]] = []
        # Include any inline texts passed in payload.
        for item in payload.get("texts") or []:
            if isinstance(item, dict) and str(item.get("contentText") or item.get("text") or "").strip():
                texts.append(item)
        # Also load extracted text from patent.matter_upload_blobs + matter_uploads.
        with dur._tenant_transaction(ctx.conn, tenant_id, "worker", ctx.now):
            rows = _query(
                ctx.conn,
                """SELECT b.upload_id, b.ciphertext, b.nonce, b.auth_tag, b.key_version,
                          b.encryption_scheme, b.extracted_text, u.filename,
                          s.share_neon, s.status AS share_status
                     FROM patent.matter_upload_blobs b
                     JOIN patent.matter_uploads u ON u.upload_id = b.upload_id
                     LEFT JOIN patent.matter_dek_shares s
                       ON s.tenant_id = b.tenant_id AND s.matter_id = b.matter_id AND s.key_version = b.key_version
                    WHERE b.tenant_id = %s AND b.matter_id = %s
                      AND b.extraction_status = 'extracted'
                    ORDER BY b.created_at ASC""",
                (tenant_id, matter_id),
            )
        for row in rows:
            extracted = upload_crypto.read_extracted_text(row, tenant_id, matter_id, synthetic=cfg.synthetic_demo)
            if extracted.strip():
                texts.append({
                    "uploadId": str(row["upload_id"]),
                    "filename": str(row["filename"]),
                    "contentText": extracted,
                })

        if not texts and existing_kg is None:
            return {
                "status": "no_sources",
                "matterId": matter_id,
                "nodesCount": 0,
                "hypothesesCount": 0,
                "llm": cfg.to_metadata(),
            }

        kg_model, questions = llm_adapters.extract_kg_from_texts(texts, existing_kg)
        # Only persist if hash differs from existing parent revision.
        new_hash = kgmod.kg_revision_hash(kg_model)
        existing_hash = kgmod.kg_revision_hash(existing_kg) if existing_kg is not None else None
        if new_hash == existing_hash and parent_rev_id is not None:
            revision_id = parent_rev_id
        else:
            persisted = kgmod.create_kg_revision(
                ctx.conn,
                tenant_id=tenant_id,
                matter_id=matter_id,
                kg=kg_model,
                actor_user_id=actor,
                now=ctx.now,
                parent_revision_id=parent_rev_id,
                event_type="disclosure_extract_workflow",
            )
            revision_id = str(persisted["revisionId"])

        return {
            "status": "extracted",
            "matterId": matter_id,
            "kgRevisionId": revision_id,
            "revisionHash": new_hash,
            "sourcesCount": len(kg_model.sources),
            "nodesCount": len(kg_model.nodes),
            "eligibleNodesCount": len(kg_model.eligible_nodes()),
            "hypothesesCount": len(kg_model.hypotheses),
            "questionsCount": len(questions),
            "llm": cfg.to_metadata(),
        }

    return ctx.run_step("extract_kg", _run)


def _workflow_claim_generate(ctx: dur.WorkflowContext, payload: dict[str, Any]) -> dict[str, Any]:
    tenant_id = ctx.command.tenant_id
    matter_id = ctx.command.matter_id
    actor = str(payload.get("actorUserId") or "worker")
    jurisdictions = payload.get("jurisdictions") or list(ct.DEFAULT_JURISDICTIONS)
    cfg = _workflow_llm_config(ctx, payload)

    def _run() -> dict[str, Any]:
        _, kg_model = _latest_kg(ctx.conn, tenant_id, matter_id, ctx.now)
        if kg_model is None:
            return {"status": "blocked", "code": "kg_missing", "matterId": matter_id, "llm": cfg.to_metadata()}
        generated = ct.generate_claim_tree(
            kg_model,
            jurisdictions=list(jurisdictions),
            fee_acknowledgment=payload.get("feeAcknowledgment"),
            max_claims=payload.get("maxClaims"),
        )
        tree = generated["tree"]
        if not tree.get("claims"):
            return {
                "status": "blocked",
                "code": "no_eligible_evidence",
                "findings": generated.get("findings", []),
                "matterId": matter_id,
                "llm": cfg.to_metadata(),
            }
        prev = _latest_claims(ctx.conn, tenant_id, matter_id, ctx.now)
        parent_id = str(prev["revision_id"]) if prev else None
        saved = ct.persist_claim_draft(
            ctx.conn,
            tenant_id=tenant_id,
            matter_id=matter_id,
            tree=tree,
            actor_user_id=actor,
            now=ctx.now,
            parent_revision_id=parent_id,
            fee_acknowledgment=payload.get("feeAcknowledgment"),
        )
        return {
            "status": "generated",
            "matterId": matter_id,
            "claimRevisionId": str(saved["revisionId"]),
            "revisionNumber": int(saved["revisionNumber"]),
            "contentHash": saved["contentHash"],
            "claimCount": len(tree["claims"]),
            "validationPassed": bool(generated.get("passed")),
            "findingsCount": len(generated.get("findings", [])),
            "llm": cfg.to_metadata(),
        }

    return ctx.run_step("generate_claims", _run)


def _workflow_draft_spec(ctx: dur.WorkflowContext, payload: dict[str, Any]) -> dict[str, Any]:
    tenant_id = ctx.command.tenant_id
    matter_id = ctx.command.matter_id
    actor = str(payload.get("actorUserId") or "worker")
    cfg = _workflow_llm_config(ctx, payload)

    def _run() -> dict[str, Any]:
        _, kg_model = _latest_kg(ctx.conn, tenant_id, matter_id, ctx.now)
        if kg_model is None:
            return {"status": "blocked", "code": "kg_missing", "matterId": matter_id, "llm": cfg.to_metadata()}
        claim_rev = _latest_claims(
            ctx.conn, tenant_id, matter_id, ctx.now,
            claim_revision_id=payload.get("claimRevisionId"),
            require_frozen=True,
        )
        if claim_rev is None:
            return {"status": "blocked", "code": "frozen_claims_required", "matterId": matter_id, "llm": cfg.to_metadata()}

        drawings = _matter_drawings_registry(ctx.conn, tenant_id, matter_id, ctx.now)
        adapter = llm_adapters.create_slot_adapter(
            cfg,
            conn=ctx.conn,
            tenant_id=tenant_id,
            matter_id=matter_id,
            revision_id=ctx.command.revision_id,
        )
        drafted = sd.draft_specification(
            adapter,
            claim_rev["claim_tree"],
            kg_model,
            drawings=drawings or None,
        )
        assembly = drafted["assembly"]
        # Attach explicit engine metadata so UI transparently badges Synthetic Demo vs Live ZDR.
        assembly["engineMetadata"] = cfg.to_metadata()
        assembly["contentHash"] = hashlib.sha256(sd.canonical_json({
            key: value for key, value in assembly.items() if key != "contentHash"
        }).encode("utf-8")).hexdigest()
        persisted = sd.persist_spec_revision(
            ctx.conn,
            tenant_id=tenant_id,
            matter_id=matter_id,
            assembly=assembly,
            claim_revision_id=str(claim_rev["revision_id"]),
            actor_user_id=actor,
            now=ctx.now,
            status="blocked" if drafted.get("blocked") else "draft",
        )
        judges = llm_adapters.create_rubric_judges(
            cfg,
            conn=ctx.conn,
            tenant_id=tenant_id,
            matter_id=matter_id,
            revision_id=ctx.command.revision_id,
        )
        title = _matter_title(ctx.conn, tenant_id, matter_id, ctx.now)
        loop_res = ver.run_verification_loop(
            tenant_id=tenant_id,
            matter_id=matter_id,
            claims=claim_rev["claim_tree"],
            kg=kg_model,
            assembly=assembly,
            drafter_family=cfg.drafter_family,
            judges=judges,
            title=title,
            conn=ctx.conn,
            actor_user_id=actor,
            now=ctx.now,
            claim_revision_id=str(claim_rev["revision_id"]),
            spec_revision_id=str(persisted["specRevisionId"]),
            max_rounds=3,
        )
        return {
            "status": loop_res["status"],
            "matterId": matter_id,
            "claimRevisionId": str(claim_rev["revision_id"]),
            "specRevisionId": str(loop_res.get("specRevisionId") or persisted["specRevisionId"]),
            "specHash": loop_res.get("specHash"),
            "runId": loop_res.get("runId"),
            "reportId": (loop_res.get("latestReport") or {}).get("reportId"),
            "verdict": (loop_res.get("latestReport") or {}).get("verdict"),
            "escalationCode": loop_res.get("escalationCode"),
            "llm": cfg.to_metadata(),
        }

    return ctx.run_step("draft_and_verify", _run)


def _workflow_verify_spec(ctx: dur.WorkflowContext, payload: dict[str, Any]) -> dict[str, Any]:
    tenant_id = ctx.command.tenant_id
    matter_id = ctx.command.matter_id
    actor = str(payload.get("actorUserId") or "worker")
    cfg = _workflow_llm_config(ctx, payload)

    def _run() -> dict[str, Any]:
        _, kg_model = _latest_kg(ctx.conn, tenant_id, matter_id, ctx.now)
        spec_rev = _latest_spec(ctx.conn, tenant_id, matter_id, ctx.now, spec_revision_id=payload.get("specRevisionId"))
        if kg_model is None or spec_rev is None:
            return {"status": "blocked", "code": "spec_or_kg_missing", "matterId": matter_id, "llm": cfg.to_metadata()}
        existing_engine = spec_rev["assembly"].get("engineMetadata") or {}
        if existing_engine and existing_engine.get("provider") != cfg.provider:
            return {"status": "blocked", "code": "spec_engine_changed", "matterId": matter_id, "llm": cfg.to_metadata()}
        claim_rev = _latest_claims(ctx.conn, tenant_id, matter_id, ctx.now, claim_revision_id=str(spec_rev["claim_revision_id"]))
        if claim_rev is None:
            return {"status": "blocked", "code": "claims_missing", "matterId": matter_id, "llm": cfg.to_metadata()}
        judges = llm_adapters.create_rubric_judges(
            cfg,
            conn=ctx.conn,
            tenant_id=tenant_id,
            matter_id=matter_id,
            revision_id=ctx.command.revision_id,
        )
        title = _matter_title(ctx.conn, tenant_id, matter_id, ctx.now)
        assembly = {**spec_rev["assembly"], "contentHash": spec_rev["content_hash"]}
        loop_res = ver.run_verification_loop(
            tenant_id=tenant_id,
            matter_id=matter_id,
            claims=claim_rev["claim_tree"],
            kg=kg_model,
            assembly=assembly,
            drafter_family=cfg.drafter_family,
            judges=judges,
            title=title,
            conn=ctx.conn,
            actor_user_id=actor,
            now=ctx.now,
            claim_revision_id=str(claim_rev["revision_id"]),
            spec_revision_id=str(spec_rev["spec_revision_id"]),
            max_rounds=3,
        )
        return {
            "status": loop_res["status"],
            "matterId": matter_id,
            "specRevisionId": str(loop_res.get("specRevisionId") or spec_rev["spec_revision_id"]),
            "runId": loop_res.get("runId"),
            "reportId": (loop_res.get("latestReport") or {}).get("reportId"),
            "verdict": (loop_res.get("latestReport") or {}).get("verdict"),
            "llm": cfg.to_metadata(),
        }

    return ctx.run_step("verify_spec", _run)


def _assembly_to_canonical_ir(
    *,
    title: str,
    assembly: dict[str, Any],
    claim_tree: dict[str, Any],
    applicant: dict[str, Any],
    inventors: list[dict[str, Any]],
    drawings: list[dict[str, Any]],
    ids_references: list[dict[str, Any]],
    now: datetime,
) -> dual_docx.CanonicalIR:
    sections: list[dict[str, Any]] = []
    abstract_parts: list[str] = []
    p_counter = 0
    for s_idx, sec in enumerate(assembly.get("sections") or [], 1):
        kind = str(sec.get("kind") or "details")
        if kind == "abstract":
            for para in sec.get("paragraphs") or []:
                text = str(para.get("text") or "").strip()
                if text:
                    abstract_parts.append(text)
            continue
        ir_kind = kind if kind in ("background", "summary", "details", "drawings") else "other"
        paras = []
        for para in sec.get("paragraphs") or []:
            text = str(para.get("text") or "").strip()
            if not text:
                continue
            p_counter += 1
            paras.append({"id": f"P.{p_counter:04d}", "text": text})
        if paras:
            sections.append({
                "id": f"SEC.{s_idx:02d}",
                "heading": str(sec.get("heading") or "Detailed Description").splitlines()[0][:180],
                "kind": ir_kind,
                "paragraphs": paras,
            })
    if not sections:
        sections.append({
            "id": "SEC.01",
            "heading": "Detailed Description",
            "kind": "details",
            "paragraphs": [{"id": "P.0001", "text": "Disclosed technical architecture for human review."}],
        })
    ir_claims = []
    for c in claim_tree.get("claims") or []:
        num = int(c.get("number") or 1)
        parent_nums = []
        for pid in c.get("parentIds") or []:
            m = re.search(r"(\d+)", str(pid))
            if m:
                parent_nums.append(int(m.group(1)))
        ir_claims.append({
            "id": f"CL.{num}",
            "number": num,
            "text": str(c.get("text") or f"Claim {num}."),
            "elements": [
                {"id": str(el.get("id") or f"C{num}.E{ei}"), "text": str(el.get("text") or "element")}
                for ei, el in enumerate(c.get("elements") or [], 1)
            ],
            "multiple_dependent": bool(c.get("multipleDependent", False)),
            "parent_nums": parent_nums,
        })
    ir_drawings = [
        {
            "id": str(d.get("id") or f"FIG{i}"),
            "label": str(d.get("label") or f"FIG. {i}"),
            "description": str(d.get("description") or ""),
        }
        for i, d in enumerate(drawings, 1)
    ]
    return dual_docx.CanonicalIR.model_validate({
        "ir_version": "canonical-ir-v1",
        "revision": 1,
        "title": title[:280],
        "abstract": " ".join(abstract_parts)[:3500] or "Technical disclosure prepared for human review.",
        "sections": sections,
        "claims": ir_claims,
        "drawings": ir_drawings,
        "applicant": applicant or {"name": "Applicant on Record", "nationality": "US", "address": "On File"},
        "inventors": inventors or [{"name": "Inventor on Record", "residence": "On File", "nationality": "US"}],
        "filing_date": now.date().isoformat(),
        "ids_references": ids_references,
        "timestamp": now.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    })


def _workflow_render_package(ctx: dur.WorkflowContext, payload: dict[str, Any]) -> dict[str, Any]:
    tenant_id = ctx.command.tenant_id
    matter_id = ctx.command.matter_id
    actor = str(payload.get("actorUserId") or "worker")
    filing_kind = str(payload.get("filingKind") or "US_UTILITY")
    if filing_kind not in packages.FILING_KINDS:
        return {"status": "failed", "code": "invalid_filing_kind", "matterId": matter_id}

    def _run() -> dict[str, Any]:
        spec_rev = _latest_spec(ctx.conn, tenant_id, matter_id, ctx.now)
        if spec_rev is None:
            return {"status": "blocked", "code": "spec_missing", "matterId": matter_id}
        if payload.get("specRevisionId") and str(payload["specRevisionId"]) != str(spec_rev["spec_revision_id"]):
            return {"status": "blocked", "code": "stale_spec_revision", "matterId": matter_id}
        claim_rev = _latest_claims(ctx.conn, tenant_id, matter_id, ctx.now, require_frozen=True)
        if claim_rev is None or str(claim_rev["revision_id"]) != str(spec_rev["claim_revision_id"]):
            return {"status": "blocked", "code": "frozen_claims_required", "matterId": matter_id}
        title = _matter_title(ctx.conn, tenant_id, matter_id, ctx.now)
        drawing = _latest_drawing(ctx.conn, tenant_id, matter_id, ctx.now)
        drawings = _drawing_registry(drawing)
        with dur._tenant_transaction(ctx.conn, tenant_id, "worker", ctx.now):
            gate_row = _one(
                ctx.conn,
                "SELECT status, facts, last_evaluation, last_evaluated_at FROM patent.compliance_gates WHERE tenant_id = %s AND matter_id = %s",
                (tenant_id, matter_id),
            )
            latest_verification = _one(
                ctx.conn,
                """SELECT v.status, r.spec_hash FROM patent.verification_runs v
                     LEFT JOIN patent.verification_rounds r ON r.run_id = v.run_id AND r.round_no = v.current_round
                    WHERE v.tenant_id = %s AND v.matter_id = %s AND v.spec_revision_id = %s
                    ORDER BY v.created_at DESC, v.updated_at DESC, v.run_id DESC LIMIT 1""",
                (tenant_id, matter_id, str(spec_rev["spec_revision_id"])),
            )
            ids_rows = _query(
                ctx.conn,
                "SELECT publication_number, title FROM patent.ids_references WHERE tenant_id = %s AND matter_id = %s ORDER BY promoted_at ASC LIMIT 50",
                (tenant_id, matter_id),
            )
        evaluation = (gate_row or {}).get("last_evaluation") or {}
        if not gate_row or gate_row.get("status") != "cleared" or evaluation.get("blocked") is not False:
            return {"status": "blocked", "code": "compliance_gate_not_cleared", "matterId": matter_id}
        if (not latest_verification or latest_verification.get("status") != "passed"
                or latest_verification.get("spec_hash") != spec_rev["content_hash"]):
            return {"status": "blocked", "code": "spec_verification_required", "matterId": matter_id}
        facts = gate_row.get("facts") or {}
        evaluated_at = gate_row.get("last_evaluated_at")
        if not isinstance(evaluated_at, datetime):
            return {"status": "blocked", "code": "compliance_evaluation_missing", "matterId": matter_id}
        gate_snapshot = {
            "cleared": True, "gates": {"ffl": "cleared"}, "blockedReasons": [],
            "sourceSpecRevisionId": str(spec_rev["spec_revision_id"]),
            "sourceSpecHash": spec_rev["content_hash"],
            "sourceClaimRevisionId": str(claim_rev["revision_id"]),
            "sourceComplianceEvaluatedAt": evaluated_at.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        }
        jurisdiction = packages.JURISDICTION_BY_KIND[filing_kind]
        entity_snapshot = {
            "jurisdiction": jurisdiction,
            "entityType": "others" if jurisdiction == "IN" else "large",
            "proofStatus": "unverified",
        }
        stored_entity = (evaluation.get("entityStatus") or {}).get("india" if jurisdiction == "IN" else "us") or {}
        valid_until = stored_entity.get("validUntil")
        if stored_entity.get("verified") is True and isinstance(valid_until, str):
            try:
                expiry = datetime.fromisoformat(valid_until.replace("Z", "+00:00"))
                if expiry > datetime.now(timezone.utc):
                    entity_snapshot.update({
                        "entityType": stored_entity["status"],
                        "proofStatus": "verified",
                        "proofExpiresAt": valid_until,
                    })
            except (ValueError, TypeError, KeyError):
                pass
        applicants = facts.get("applicants") if isinstance(facts.get("applicants"), list) else []
        inventors = facts.get("inventors") if isinstance(facts.get("inventors"), list) else []
        first_applicant = applicants[0] if applicants and isinstance(applicants[0], dict) else {}
        ir = _assembly_to_canonical_ir(
            title=title,
            assembly=spec_rev["assembly"],
            claim_tree=claim_rev["claim_tree"],
            applicant={
                "name": str(first_applicant.get("name") or "Applicant on Record"),
                "nationality": str(first_applicant.get("jurisdiction") or jurisdiction),
                "address": "Address on file",
            },
            inventors=[
                {
                    "name": str(inv.get("name") or f"Inventor {idx}"),
                    "residence": str(inv.get("residenceCountry") or jurisdiction),
                    "nationality": str(inv.get("domicileCountry") or inv.get("residenceCountry") or jurisdiction),
                }
                for idx, inv in enumerate(inventors, 1) if isinstance(inv, dict)
            ],
            drawings=drawings,
            ids_references=[
                {"citation": str(r.get("publication_number") or "REF"), "name": str(r.get("title") or "Reference")}
                for r in ids_rows
            ],
            now=ctx.now,
        )
        drawings_pdf = None
        if drawing:
            expected_profile = "INDIA" if jurisdiction == "IN" else "US"
            if drawing["profile"] != expected_profile:
                return {"status": "blocked", "code": "drawing_profile_mismatch", "matterId": matter_id}
            drawings_pdf = bytes(drawing["pdfa"])
            if hashlib.sha256(drawings_pdf).hexdigest() != drawing["pdf_sha256"]:
                return {"status": "blocked", "code": "drawing_digest_mismatch", "matterId": matter_id}
        try:
            built = packages.build_package(
                ir,
                filing_kind=filing_kind,  # type: ignore[arg-type]
                gate_snapshot=gate_snapshot,
                entity_snapshot=entity_snapshot,
                now=ctx.now,
                drawings_pdf=drawings_pdf,
            )
        except packages.PackageBlocked as exc:
            return {"status": "blocked", "code": exc.code, "matterId": matter_id}
        package_id = packages.store_package(
            ctx.conn,
            built,
            tenant_id=tenant_id,
            matter_id=matter_id,
            created_by_user_id=actor,
            now=ctx.now,
        )
        return {
            "status": built.initial_status,
            "packageId": package_id,
            "filingKind": filing_kind,
            "jurisdiction": jurisdiction,
            "manifestSha256": built.manifest_sha256,
            "artifactCount": len(built.artifacts),
            "matterId": matter_id,
        }

    return ctx.run_step("render_package", _run)


def _workflow_render_drawing(ctx: dur.WorkflowContext, payload: dict[str, Any]) -> dict[str, Any]:
    tenant_id = ctx.command.tenant_id
    matter_id = ctx.command.matter_id
    actor = str(payload.get("actorUserId") or "worker")

    def _run() -> dict[str, Any]:
        req = dict(payload.get("request") or payload)
        if "command" not in req:
            req["command"] = "track_a_build"
        res = drawing_render.dispatch_command(req)
        if not res.get("ok"):
            return {
                "status": "blocked",
                "code": str(res.get("code") or "DRAWING_RENDER_FAILED"),
                "violations": res.get("violations", []),
                "matterId": matter_id,
            }
        # Persist revision when track_a / track_a_build produced pdfaBase64 + svg.
        if payload.get("persist", True) and res.get("pdfaBase64"):
            import json as _json

            pdf_bytes = base64.b64decode(res["pdfaBase64"])
            svg_text = str(res.get("svg") or (res.get("svgs") or [""])[0] or "<svg xmlns='http://www.w3.org/2000/svg'/>")
            raw_ir = res.get("ir") if isinstance(res.get("ir"), dict) else res.get("canonicalIr")
            if isinstance(raw_ir, str):
                ir_obj = _json.loads(raw_ir)
                ir_canonical = raw_ir
            elif isinstance(raw_ir, dict):
                ir_obj = raw_ir
                ir_canonical = profiles.canonical_json(ir_obj)
            else:
                ir_obj = {}
                ir_canonical = "{}"
            ir_sha = str(res.get("irSha256") or hashlib.sha256(ir_canonical.encode("utf-8")).hexdigest())
            svg_sha = hashlib.sha256(svg_text.encode("utf-8")).hexdigest()
            pdf_sha = str(res.get("pdfSha256") or hashlib.sha256(pdf_bytes).hexdigest())
            profile = str(req.get("profile") or "US")
            if profile not in ("US", "PCT", "INDIA"):
                profile = "US"
            with dur._tenant_transaction(ctx.conn, tenant_id, actor, ctx.now):
                next_row = _one(
                    ctx.conn,
                    "SELECT COALESCE(MAX(revision_number), 0) + 1 AS next_num FROM patent.drawing_revisions WHERE tenant_id = %s AND matter_id = %s",
                    (tenant_id, matter_id),
                )
                rev_num = int((next_row or {}).get("next_num") or 1)
                inserted = _one(
                    ctx.conn,
                    """INSERT INTO patent.drawing_revisions
                         (tenant_id, matter_id, revision_number, track, sheet_number, sheet_count,
                          template, profile, drawing_ir, ir_canonical, ir_sha256, svg, svg_sha256,
                          pdfa, pdf_sha256, preflight, created_by_user_id, created_at)
                       VALUES (%s, %s, %s, 'A', 1, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                       RETURNING revision_id""",
                    (
                        tenant_id, matter_id, rev_num,
                        max(1, len(req.get("sheets") or [1])),
                        str((req.get("sheets") or [{}])[0].get("template") or "block_architecture"),
                        profile, Jsonb(ir_obj), ir_canonical, ir_sha,
                        svg_text, svg_sha, pdf_bytes, pdf_sha,
                        Jsonb(res.get("preflight") or {}), actor, ctx.now.isoformat(),
                    ),
                )
                return {
                    "status": "rendered",
                    "drawingRevisionId": str(inserted["revision_id"]) if inserted else None,
                    "revisionNumber": rev_num,
                    "pdfSha256": pdf_sha,
                    "irSha256": ir_sha,
                    "preflight": res.get("preflight") or {},
                    "matterId": matter_id,
                }
        return {"status": "rendered", "matterId": matter_id, "pdfSha256": res.get("pdfSha256")}

    return ctx.run_step("render_drawing", _run)


def _workflow_profile_package(ctx: dur.WorkflowContext, payload: dict[str, Any]) -> dict[str, Any]:
    tenant_id = ctx.command.tenant_id
    matter_id = ctx.command.matter_id
    package_id = str(payload.get("packageId") or "")
    profile_key = str(payload.get("profileKey") or "PCT")

    def _run() -> dict[str, Any]:
        if not package_id:
            return {"status": "failed", "code": "package_id_required", "matterId": matter_id}
        title = _matter_title(ctx.conn, tenant_id, matter_id, ctx.now)
        spec_rev = _latest_spec(ctx.conn, tenant_id, matter_id, ctx.now)
        paragraphs = []
        if spec_rev and isinstance(spec_rev.get("assembly"), dict):
            for sec in spec_rev["assembly"].get("sections") or []:
                for para in sec.get("paragraphs") or []:
                    text = str(para.get("text") or "").strip()
                    if text:
                        paragraphs.append(text)
        if not paragraphs:
            return {"status": "blocked", "code": "spec_missing", "matterId": matter_id}
        docx_bytes = profiles.render_docx(
            title,
            paragraphs,
            watermark="REVIEW — NOT FOR FILING",
            blank_signature_block=True,
        )
        filename = f"{profile_key.lower()}_review_package.docx"
        digest = hashlib.sha256(docx_bytes).hexdigest()
        with dur._tenant_transaction(ctx.conn, tenant_id, "worker", ctx.now):
            parent = _one(ctx.conn, "SELECT package_id FROM patent.profile_packages WHERE tenant_id=%s AND matter_id=%s AND package_id=%s", (tenant_id, matter_id, package_id))
            if not parent:
                return {"status": "blocked", "code": "profile_package_missing", "matterId": matter_id}
            row = _one(
                ctx.conn,
                """INSERT INTO patent.profile_package_artifacts
                     (tenant_id, matter_id, package_id, filename, content_type, byte_size, content_sha256, content_bytes, created_at)
                   VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
                   RETURNING artifact_id""",
                (
                    tenant_id, matter_id, package_id, filename,
                    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                    len(docx_bytes), digest, docx_bytes, ctx.now.isoformat(),
                ),
            )
        return {
            "status": "rendered",
            "artifactId": str(row["artifact_id"]) if row else None,
            "packageId": package_id,
            "filename": filename,
            "contentSha256": digest,
            "byteSize": len(docx_bytes),
        }

    return ctx.run_step("render_profile_artifact", _run)


_WORD_PLACEHOLDER_RE = re.compile(r"\b(?:TODO|TBD|FIXME)\b|\[INSERT\b", re.IGNORECASE)
_WORD_NUMBER_RE = re.compile(r"\b\d+(?:\.\d+)?\b")


def _active_word_blocks(spec: Any) -> list[dict[str, Any]]:
    if not isinstance(spec, dict):
        return []
    blocks = spec.get("blocks")
    if not isinstance(blocks, list):
        return []
    return [b for b in blocks if isinstance(b, dict) and not b.get("tombstone")]


def _word_block_text(block: dict[str, Any]) -> str:
    kind = str(block.get("kind") or "")
    if kind == "table":
        rows = block.get("rows")
        if not isinstance(rows, list):
            return ""
        return " ".join(str(cell) for row in rows if isinstance(row, list) for cell in row)
    return str(block.get("text") or "")


def _workflow_word_addin_sync(ctx: dur.WorkflowContext, payload: dict[str, Any]) -> dict[str, Any]:
    tenant_id = ctx.command.tenant_id
    matter_id = ctx.command.matter_id
    revision_id = str(payload.get("wordRevisionId") or ctx.command.revision_id)

    def _run() -> dict[str, Any]:
        with dur._tenant_transaction(ctx.conn, tenant_id, "worker", ctx.now):
            anchor_rows = _query(
                ctx.conn,
                """SELECT anchor_tag, status
                     FROM patent.word_addin_anchors
                    WHERE tenant_id = %s AND matter_id = %s AND status = 'active'""",
                (tenant_id, matter_id),
            )
            active_anchors = {str(r["anchor_tag"]) for r in anchor_rows}

            kg_row = _one(
                ctx.conn,
                """SELECT document FROM patent.kg_revisions
                    WHERE tenant_id = %s AND matter_id = %s
                    ORDER BY created_seq DESC, created_at DESC LIMIT 1""",
                (tenant_id, matter_id),
            )
            kg_numbers: set[str] = set()
            has_kg = False
            if kg_row and isinstance(kg_row.get("document"), dict):
                kg_doc = kgmod.kg_from_document(kg_row["document"])
                has_kg = len(kg_doc.nodes) > 0
                for node in kg_doc.nodes:
                    kg_numbers.update(_WORD_NUMBER_RE.findall(f"{node.label} {getattr(node, 'quote', '')}"))

            def _verify_one(rev_id: str) -> dict[str, Any]:
                findings_to_add: list[dict[str, str]] = []
                rev = _one(
                    ctx.conn,
                    """SELECT revision_id, parent_revision_id, edit_mode, spec, ir_hash, verification_status
                         FROM patent.word_addin_revisions
                        WHERE tenant_id = %s AND matter_id = %s AND revision_id = %s""",
                    (tenant_id, matter_id, rev_id),
                )
                if not rev:
                    ctx.conn.execute(
                        """UPDATE patent.word_addin_verification_queue
                              SET status = 'completed'
                            WHERE tenant_id = %s AND matter_id = %s AND revision_id = %s AND status IN ('queued', 'claimed')""",
                        (tenant_id, matter_id, rev_id),
                    )
                    return {
                        "status": "blocked",
                        "code": "word_revision_not_found",
                        "matterId": matter_id,
                        "wordRevisionId": rev_id,
                        "findingsCount": 0,
                    }

                parent_spec: dict[str, Any] | None = None
                if rev.get("parent_revision_id"):
                    parent_row = _one(
                        ctx.conn,
                        """SELECT spec FROM patent.word_addin_revisions
                            WHERE tenant_id = %s AND matter_id = %s AND revision_id = %s""",
                        (tenant_id, matter_id, str(rev["parent_revision_id"])),
                    )
                    if parent_row and isinstance(parent_row.get("spec"), dict):
                        parent_spec = parent_row["spec"]

                blocks = _active_word_blocks(rev.get("spec"))
                parent_blocks = _active_word_blocks(parent_spec) if parent_spec else []
                parent_by_id = {str(b.get("id")): b for b in parent_blocks if b.get("id")}
                parent_numbers: set[str] = set()
                for pb in parent_blocks:
                    parent_numbers.update(_WORD_NUMBER_RE.findall(_word_block_text(pb)))

                seen_ids: set[str] = set()
                for block in blocks:
                    anchor_tag = str(block.get("id") or "")
                    kind = str(block.get("kind") or "")
                    if not anchor_tag:
                        continue
                    if anchor_tag in seen_ids:
                        findings_to_add.append({
                            "anchor_tag": anchor_tag,
                            "rule_id": "word.anchor_integrity",
                            "severity": "blocking",
                            "message": f"Duplicate anchor tag {anchor_tag} found in revision.",
                        })
                    seen_ids.add(anchor_tag)
                    if active_anchors and anchor_tag not in active_anchors:
                        findings_to_add.append({
                            "anchor_tag": anchor_tag,
                            "rule_id": "word.anchor_integrity",
                            "severity": "blocking",
                            "message": f"Anchor tag {anchor_tag} is not registered as active for this matter.",
                        })
                    text = _word_block_text(block).strip()
                    if kind not in ("image", "drawing_anchor") and not text:
                        findings_to_add.append({
                            "anchor_tag": anchor_tag,
                            "rule_id": "word.anchor_empty_content",
                            "severity": "blocking",
                            "message": f"Block {anchor_tag} contains empty content.",
                        })
                        continue
                    if _WORD_PLACEHOLDER_RE.search(text):
                        findings_to_add.append({
                            "anchor_tag": anchor_tag,
                            "rule_id": "word.placeholder_text",
                            "severity": "blocking",
                            "message": f"Block {anchor_tag} contains unresolved placeholder text.",
                        })
                    if str(rev.get("edit_mode") or "") == "phase2" and kind in ("claim", "claim_element"):
                        parent_block = parent_by_id.get(anchor_tag)
                        if parent_block is None or _word_block_text(parent_block).strip() != text:
                            findings_to_add.append({
                                "anchor_tag": anchor_tag,
                                "rule_id": "word.claim_freeze_drift",
                                "severity": "blocking",
                                "message": f"Frozen claim block {anchor_tag} cannot be altered in Phase 2 review mode.",
                            })
                    if has_kg and kind == "description_paragraph":
                        parent_block = parent_by_id.get(anchor_tag)
                        if parent_block is None or _word_block_text(parent_block).strip() != text:
                            block_nums = set(_WORD_NUMBER_RE.findall(text))
                            novel_nums = sorted(block_nums - parent_numbers - kg_numbers)
                            if novel_nums:
                                findings_to_add.append({
                                    "anchor_tag": anchor_tag,
                                    "rule_id": "word.numeric_grounding_review",
                                    "severity": "warning",
                                    "message": f"Verify new numeric values ({', '.join(novel_nums[:5])}) against grounded KG sources.",
                                })

                # Deduplicate inserts so retried workflow steps remain idempotent.
                inserted = 0
                for item in findings_to_add:
                    existing = _one(
                        ctx.conn,
                        """SELECT finding_id FROM patent.word_addin_findings
                            WHERE tenant_id = %s AND matter_id = %s AND revision_id = %s
                              AND anchor_tag = %s AND rule_id = %s
                            LIMIT 1""",
                        (tenant_id, matter_id, rev_id, item["anchor_tag"], item["rule_id"]),
                    )
                    if existing:
                        continue
                    ctx.conn.execute(
                        """INSERT INTO patent.word_addin_findings
                             (finding_id, tenant_id, matter_id, revision_id, anchor_tag, rule_id,
                              severity, message, status, waiver_action_id, created_at, updated_at)
                           VALUES (%s, %s, %s, %s, %s, %s, %s, %s, 'open', NULL, %s, %s)""",
                        (
                            str(uuid4()), tenant_id, matter_id, rev_id,
                            item["anchor_tag"], item["rule_id"], item["severity"], item["message"],
                            ctx.now.isoformat(), ctx.now.isoformat(),
                        ),
                    )
                    inserted += 1

                has_blocking = any(item["severity"] == "blocking" for item in findings_to_add)
                new_status = "blocked" if has_blocking else "passed"
                ctx.conn.execute(
                    """UPDATE patent.word_addin_revisions
                          SET verification_status = %s
                        WHERE tenant_id = %s AND matter_id = %s AND revision_id = %s
                          AND verification_status IN ('queued', 'blocked', 'passed')""",
                    (new_status, tenant_id, matter_id, rev_id),
                )
                ctx.conn.execute(
                    """UPDATE patent.word_addin_verification_queue
                          SET status = 'completed'
                        WHERE tenant_id = %s AND matter_id = %s AND revision_id = %s
                          AND status IN ('queued', 'claimed')""",
                    (tenant_id, matter_id, rev_id),
                )
                return {
                    "status": new_status,
                    "code": "word_revision_blocked" if has_blocking else "word_revision_verified",
                    "matterId": matter_id,
                    "wordRevisionId": rev_id,
                    "findingsCount": len(findings_to_add),
                    "insertedFindings": inserted,
                }

            primary_result = _verify_one(revision_id)
            processed_ids: set[str] = {revision_id}
            drained = 0
            while True:
                queued_rows = _query(
                    ctx.conn,
                    """SELECT revision_id
                         FROM patent.word_addin_verification_queue
                        WHERE tenant_id = %s AND matter_id = %s AND status = 'queued'
                        ORDER BY created_at ASC, job_id ASC""",
                    (tenant_id, matter_id),
                )
                pending_ids = [
                    str(r["revision_id"]) for r in queued_rows
                    if str(r["revision_id"]) not in processed_ids
                ]
                if not pending_ids:
                    break
                for pending_id in pending_ids:
                    processed_ids.add(pending_id)
                    _verify_one(pending_id)
                    drained += 1

            if drained > 0:
                primary_result["drainedQueuedRevisions"] = drained
            return primary_result

    return ctx.run_step("verify_word_addin_revision", _run)


def build_workflow_engine(
    *,
    application_version: str = DEFAULT_APPLICATION_VERSION,
    worker_id: str = "patent-worker-1",
    checkpoint_cipher: dur.CheckpointCipher | None = None,
) -> dur.DBOSDurability:
    """Create, register all unified matter workflows, and launch a DBOSDurability engine."""
    engine = dur.DBOSDurability(
        application_version=application_version,
        worker_id=worker_id,
        checkpoint_cipher=checkpoint_cipher or _checkpoint_cipher(),
    )
    engine.register("disclosure_extract", _workflow_disclosure_extract)
    engine.register("claim_generate", _workflow_claim_generate)
    engine.register("draft_spec", _workflow_draft_spec)
    engine.register("verify_spec", _workflow_verify_spec)
    engine.register("render_package", _workflow_render_package)
    engine.register("render_drawing", _workflow_render_drawing)
    engine.register("profile_package", _workflow_profile_package)
    engine.register("word_addin_sync", _workflow_word_addin_sync)
    engine.launch()
    return engine


__all__ = [
    "DEFAULT_APPLICATION_VERSION",
    "REGISTERED_WORKFLOW_PHASES",
    "build_workflow_engine",
]
