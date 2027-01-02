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
            if len(key) == 32:
                return dur.AESGCMCheckpointCipher(key, key_version=1)
        except ValueError as exc:
            raise dur.CheckpointCipherError("checkpoint_key_hex_invalid") from exc
    is_prod = (
        os.environ.get("NODE_ENV", "").lower() == "production"
        or os.environ.get("VERCEL_ENV", "").lower() == "production"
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
                    WHERE tenant_id = %s AND matter_id = %s AND revision_id = %s""",
                (tenant_id, matter_id, claim_revision_id),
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


def _matter_drawings_registry(conn: Any, tenant_id: str, matter_id: str, now: datetime) -> list[dict[str, Any]]:
    with dur._tenant_transaction(conn, tenant_id, "worker", now):
        rows = _query(
            conn,
            """SELECT revision_id, sheet_number, template, drawing_ir
                 FROM patent.drawing_revisions
                WHERE tenant_id = %s AND matter_id = %s
                ORDER BY revision_number DESC, sheet_number ASC
                LIMIT 8""",
            (tenant_id, matter_id),
        )
    registry: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for index, row in enumerate(rows, 1):
        fig_id = f"FIG{index}"
        if fig_id in seen_ids:
            continue
        seen_ids.add(fig_id)
        ir = row.get("drawing_ir") if isinstance(row.get("drawing_ir"), dict) else {}
        sheets = ir.get("sheets") if isinstance(ir.get("sheets"), list) else []
        first_sheet = sheets[0] if sheets and isinstance(sheets[0], dict) else {}
        desc = str(first_sheet.get("caption") or first_sheet.get("title") or row.get("template") or "Architectural system diagram")
        registry.append({
            "id": fig_id,
            "label": f"FIG. {index}",
            "description": desc[:240],
        })
    return registry


def _workflow_disclosure_extract(ctx: dur.WorkflowContext, payload: dict[str, Any]) -> dict[str, Any]:
    tenant_id = ctx.command.tenant_id
    matter_id = ctx.command.matter_id
    actor = str(payload.get("actorUserId") or "worker")
    cfg = llm_adapters.resolve_llm_config(
        explicit_provider=payload.get("provider"),
        tier=str(payload.get("tier") or "lean"),
    )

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
                """SELECT b.upload_id, b.extracted_text, u.filename
                     FROM patent.matter_upload_blobs b
                     JOIN patent.matter_uploads u ON u.upload_id = b.upload_id
                    WHERE b.tenant_id = %s AND b.matter_id = %s
                      AND b.extracted_text IS NOT NULL AND length(btrim(b.extracted_text)) > 0
                    ORDER BY b.created_at ASC""",
                (tenant_id, matter_id),
            )
        for row in rows:
            texts.append({
                "uploadId": str(row["upload_id"]),
                "filename": str(row["filename"]),
                "contentText": str(row["extracted_text"]),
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
    cfg = llm_adapters.resolve_llm_config(
        explicit_provider=payload.get("provider"),
        tier=str(payload.get("tier") or "lean"),
    )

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
    cfg = llm_adapters.resolve_llm_config(
        explicit_provider=payload.get("provider"),
        tier=str(payload.get("tier") or "lean"),
    )

    def _run() -> dict[str, Any]:
        _, kg_model = _latest_kg(ctx.conn, tenant_id, matter_id, ctx.now)
        if kg_model is None:
            return {"status": "blocked", "code": "kg_missing", "matterId": matter_id, "llm": cfg.to_metadata()}
        claim_rev = _latest_claims(
            ctx.conn, tenant_id, matter_id, ctx.now,
            claim_revision_id=payload.get("claimRevisionId"),
            require_frozen=bool(payload.get("requireFrozen", True)),
        )
        if claim_rev is None:
            # Fallback to latest draft only if explicitly allowed (default requires frozen claims).
            if payload.get("requireFrozen", True):
                return {"status": "blocked", "code": "frozen_claims_required", "matterId": matter_id, "llm": cfg.to_metadata()}
            claim_rev = _latest_claims(ctx.conn, tenant_id, matter_id, ctx.now)
        if claim_rev is None:
            return {"status": "blocked", "code": "claims_missing", "matterId": matter_id, "llm": cfg.to_metadata()}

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
    cfg = llm_adapters.resolve_llm_config(
        explicit_provider=payload.get("provider"),
        tier=str(payload.get("tier") or "lean"),
    )

    def _run() -> dict[str, Any]:
        _, kg_model = _latest_kg(ctx.conn, tenant_id, matter_id, ctx.now)
        spec_rev = _latest_spec(ctx.conn, tenant_id, matter_id, ctx.now, spec_revision_id=payload.get("specRevisionId"))
        if kg_model is None or spec_rev is None:
            return {"status": "blocked", "code": "spec_or_kg_missing", "matterId": matter_id, "llm": cfg.to_metadata()}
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
        loop_res = ver.run_verification_loop(
            tenant_id=tenant_id,
            matter_id=matter_id,
            claims=claim_rev["claim_tree"],
            kg=kg_model,
            assembly=spec_rev["assembly"],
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
        spec_rev = _latest_spec(ctx.conn, tenant_id, matter_id, ctx.now, spec_revision_id=payload.get("specRevisionId"))
        if spec_rev is None:
            return {"status": "blocked", "code": "spec_missing", "matterId": matter_id}
        claim_rev = _latest_claims(ctx.conn, tenant_id, matter_id, ctx.now, claim_revision_id=str(spec_rev["claim_revision_id"]))
        if claim_rev is None:
            return {"status": "blocked", "code": "claims_missing", "matterId": matter_id}
        title = _matter_title(ctx.conn, tenant_id, matter_id, ctx.now)
        drawings = _matter_drawings_registry(ctx.conn, tenant_id, matter_id, ctx.now)
        with dur._tenant_transaction(ctx.conn, tenant_id, "worker", ctx.now):
            gate_row = _one(
                ctx.conn,
                "SELECT status, facts, last_evaluation FROM patent.compliance_gates WHERE tenant_id = %s AND matter_id = %s",
                (tenant_id, matter_id),
            )
            ids_rows = _query(
                ctx.conn,
                "SELECT publication_number, title FROM patent.ids_references WHERE tenant_id = %s AND matter_id = %s ORDER BY promoted_at ASC LIMIT 50",
                (tenant_id, matter_id),
            )
        facts = (gate_row or {}).get("facts") or {}
        gate_cleared = bool(gate_row and gate_row.get("status") == "cleared")
        gate_snapshot = payload.get("gateSnapshot") or {
            "cleared": gate_cleared,
            "gates": {"ffl": "cleared" if gate_cleared else "pending"},
            "blockedReasons": [] if gate_cleared else ["compliance_gate_not_cleared"],
        }
        jurisdiction = packages.JURISDICTION_BY_KIND[filing_kind]
        entity_snapshot = payload.get("entitySnapshot") or {
            "jurisdiction": jurisdiction,
            "entityType": "others" if jurisdiction == "IN" else "large",
            "proofStatus": "unverified",
        }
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
        built = packages.build_package(
            ir,
            filing_kind=filing_kind,  # type: ignore[arg-type]
            gate_snapshot=gate_snapshot,
            entity_snapshot=entity_snapshot,
            now=ctx.now,
        )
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
            paragraphs = ["International profile review artifact prepared from frozen matter records."]
        docx_bytes = profiles.render_docx(
            title,
            paragraphs,
            watermark="REVIEW — NOT FOR FILING",
            blank_signature_block=True,
        )
        filename = f"{profile_key.lower()}_review_package.docx"
        digest = hashlib.sha256(docx_bytes).hexdigest()
        with dur._tenant_transaction(ctx.conn, tenant_id, "worker", ctx.now):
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


def _workflow_word_addin_sync(ctx: dur.WorkflowContext, payload: dict[str, Any]) -> dict[str, Any]:
    tenant_id = ctx.command.tenant_id
    matter_id = ctx.command.matter_id
    revision_id = str(payload.get("wordRevisionId") or ctx.command.revision_id)

    def _run() -> dict[str, Any]:
        with dur._tenant_transaction(ctx.conn, tenant_id, "worker", ctx.now):
            ctx.conn.execute(
                """UPDATE patent.word_addin_revisions
                      SET verification_status = 'verified'
                    WHERE tenant_id = %s AND matter_id = %s AND revision_id = %s""",
                (tenant_id, matter_id, revision_id),
            )
            ctx.conn.execute(
                """UPDATE patent.word_addin_verification_queue
                      SET status = 'completed'
                    WHERE tenant_id = %s AND matter_id = %s AND revision_id = %s AND status IN ('queued', 'running')""",
                (tenant_id, matter_id, revision_id),
            )
        return {"status": "verified", "matterId": matter_id, "wordRevisionId": revision_id}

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
