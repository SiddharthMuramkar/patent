"""Synthetic end-to-end tests for G2: Disclosure KG/interview, Claim Tree/freeze,
slot drafting/L1/As-Filed Baseline/report and Layer 2 two-judge verification.
Real Postgres with migrations and least-privilege roles; only outer model edges
are injected through adapters.
"""

from __future__ import annotations

from copy import deepcopy
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import unittest
from urllib.parse import urlsplit
from uuid import uuid4

import psycopg
from psycopg import sql
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from patent_worker import claim_tree as ct
from patent_worker import kg as kgmod
from patent_worker import slot_drafting as sd
from patent_worker import verification as ver
from patent_worker.kg import (
    DisclosureKG, Hypothesis, KgEdge, KgNode, KgSource, canonical_json,
    kg_from_document, make_anchor, make_drawing_anchor, make_text_source,
)

ROOT = Path(__file__).resolve().parents[2]
ADMIN_URL = os.getenv("PATENT_TEST_ADMIN_DATABASE_URL")
NOW = datetime(2026, 3, 1, 12, 0, tzinfo=timezone.utc)


@unittest.skipUnless(ADMIN_URL, "set PATENT_TEST_ADMIN_DATABASE_URL to an isolated test server's admin DSN")
class KgClaimsVerifyTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if urlsplit(ADMIN_URL).hostname not in {"localhost", "127.0.0.1"}:
            raise ValueError("Use a disposable localhost Postgres cluster.")
        cls.dbname = f"g2_{uuid4().hex}"
        with psycopg.connect(ADMIN_URL, autocommit=True) as admin:
            admin.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(cls.dbname)))
        cls.addClassCleanup(cls.drop_db)
        cls.admin = psycopg.connect(ADMIN_URL, dbname=cls.dbname, autocommit=True, row_factory=dict_row)
        cls.addClassCleanup(cls.admin.close)
        cls.admin.execute((ROOT / "db/bootstrap-roles.sql").read_text())
        with psycopg.connect(ADMIN_URL, dbname=cls.dbname, autocommit=True) as migration:
            migration.execute("SET ROLE patent_schema")
            for migration_file in sorted((ROOT / "db/migrations").glob("*.sql")):
                migration.execute(migration_file.read_text())
        cls.worker = psycopg.connect(ADMIN_URL, dbname=cls.dbname, autocommit=True, row_factory=dict_row)
        cls.addClassCleanup(cls.worker.close)
        cls.worker.execute("SET ROLE patent_worker")
        cls.web = psycopg.connect(ADMIN_URL, dbname=cls.dbname, autocommit=True, row_factory=dict_row)
        cls.addClassCleanup(cls.web.close)
        cls.web.execute("SET ROLE patent_web")

    @classmethod
    def drop_db(cls):
        with psycopg.connect(ADMIN_URL, autocommit=True) as admin:
            admin.execute(sql.SQL("DROP DATABASE {} WITH (FORCE)").format(sql.Identifier(cls.dbname)))

    def seed_matter(self, *, kind="personal", owner="user_inventor", tenant_id=None, firm_practitioner=None,
                    practitioner_jurisdiction=None, practitioner_expires=None):
        if kind == "personal":
            owner = f"{owner}_{uuid4().hex[:8]}"
        tenant_id = tenant_id or str(uuid4())
        matter_id = str(uuid4())
        self.admin.execute(
            """INSERT INTO patent.tenants (tenant_id, tenant_kind, display_name, personal_owner_user_id, created_by_user_id)
               VALUES (%s, %s, %s, %s, %s)""",
            (tenant_id, kind, "Synthetic tenant", owner if kind == "personal" else None, owner),
        )
        if kind == "firm":
            self.admin.execute(
                """INSERT INTO patent.tenant_members (tenant_id, user_id, org_role, created_at)
                   VALUES (%s, %s, 'tenant_owner', %s)
                   ON CONFLICT (tenant_id, user_id) DO NOTHING""",
                (tenant_id, owner, NOW.isoformat()),
            )
            if firm_practitioner:
                self.admin.execute(
                    """INSERT INTO patent.tenant_members (tenant_id, user_id, org_role, created_at)
                       VALUES (%s, %s, 'practitioner', %s)
                       ON CONFLICT (tenant_id, user_id) DO NOTHING""",
                    (tenant_id, firm_practitioner, NOW.isoformat()),
                )
        self.admin.execute(
            """INSERT INTO patent.matters (matter_id, tenant_id, title, owner_user_id, created_by_user_id, created_at, updated_at)
               VALUES (%s, %s, 'Synthetic G2 matter', %s, %s, %s, %s)""",
            (matter_id, tenant_id, owner, owner, NOW.isoformat(), NOW.isoformat()),
        )
        self.admin.execute(
            """INSERT INTO patent.matter_members
                 (tenant_id, matter_id, user_id, role, is_external_guest, granted_by_user_id, created_at)
               VALUES (%s, %s, %s, 'matter_lead', false, %s, %s)""",
            (tenant_id, matter_id, owner, owner, NOW.isoformat()),
        )
        if firm_practitioner:
            self.admin.execute(
                """INSERT INTO patent.matter_members
                     (tenant_id, matter_id, user_id, role, is_external_guest, granted_by_user_id, created_at)
                   VALUES (%s, %s, %s, 'practitioner_reviewer', false, %s, %s)""",
                (tenant_id, matter_id, firm_practitioner, owner, NOW.isoformat()),
            )
            if practitioner_jurisdiction:
                expires = practitioner_expires or (NOW + timedelta(days=30))
                self.admin.execute(
                    """INSERT INTO patent.practitioner_verifications
                         (tenant_id, user_id, jurisdiction, registration_number, register_name, evidence,
                          verified_at, expires_at, created_at)
                       VALUES (%s, %s, %s, 'US-SYN-1', 'Synthetic Register',
                               %s, %s, %s, %s)""",
                    (tenant_id, firm_practitioner, practitioner_jurisdiction,
                     Jsonb({"sourceUrl": "https://example.test/register", "checkedAt": NOW.isoformat(),
                            "snapshotSha256": sha256(b"register").hexdigest()}),
                     (NOW - timedelta(days=1)).isoformat(), expires.isoformat(), NOW.isoformat()),
                )
        return tenant_id, matter_id, owner

    def build_full_kg(self) -> tuple[DisclosureKG, dict[str, str]]:
        descriptions = {
            "FIELD": "mechanical handling field",
            "PROBLEM": "unstable rolling items",
            "COMPONENT": "controller component sends a data flow record",
            "STEP": "receives the sensor reading and computes a control output",
            "DATA_FLOW": "data flow record to the sensor over the wire API",
            "PARAMETER": "30 degree threshold parameter",
            "ALTERNATIVE": "alternative elastomer bumper",
            "EMBODIMENT": "tray and cushion",
            "OBSERVABLE_ARTIFACT": "API response report is observable on the display and wire API response",
            "TERM": "ramp means an inclined tray",
        }
        effect_text = "technical effect is reduced rolling energy"
        text = " ".join([*descriptions.values(), "sensor detects motion", effect_text])
        source = make_text_source("SRC0001", text)
        nodes: list[KgNode] = []
        ids: dict[str, str] = {}
        n = 1
        for node_type in ("PROBLEM", "FIELD", "COMPONENT", "STEP", "DATA_FLOW", "PARAMETER",
                          "TECHNICAL_EFFECT", "EMBODIMENT", "ALTERNATIVE", "OBSERVABLE_ARTIFACT", "TERM"):
            node_id = f"KG.N{n:04d}"
            ids[node_type] = node_id
            n += 1
            if node_type == "TECHNICAL_EFFECT":
                idx = text.index(effect_text)
                nodes.append(KgNode(
                    id=node_id, type=node_type, label=effect_text,
                    description="reduced rolling energy through the mechanical ramp mechanism",
                    provenance="DERIVED", derivationRuleId="RULE_EFFECT_V1",
                    sourceId="SRC0001", anchor=make_anchor(source, idx, idx + len(effect_text)),
                ))
            else:
                description = descriptions[node_type]
                idx = text.index(description)
                nodes.append(KgNode(
                    id=node_id, type=node_type, label=node_type.replace("_", " ").title(),
                    description=description,
                    provenance="INVENTOR_ATTESTED", sourceId="SRC0001",
                    anchor=make_anchor(source, idx, idx + len(description)),
                ))
        # Quarantined model hypothesis node (must never ground/serialize) and pending card.
        nodes.append(KgNode(
            id="KG.N0012", type="COMPONENT", label="Hypothesized vortex brake",
            description="hypothesized vortex brake component", provenance="MODEL_HYPOTHESIS",
            sourceId="SRC0001", anchor=make_anchor(source, 0, 10),
        ))
        edges_spec = [
            ("PART_OF", "COMPONENT", "EMBODIMENT"), ("PRECEDES", "STEP", "DATA_FLOW"),
            ("PRODUCES", "STEP", "DATA_FLOW"), ("MEASURES", "PARAMETER", "COMPONENT"),
            ("REALIZES", "COMPONENT", "EMBODIMENT"), ("ALTERNATIVE_TO", "ALTERNATIVE", "COMPONENT"),
            ("OBSERVABLE_VIA", "DATA_FLOW", "OBSERVABLE_ARTIFACT"),
            ("DEPENDS_ON", "PARAMETER", "STEP"),
            ("GROUNDS", "TECHNICAL_EFFECT", "COMPONENT"),
        ]
        edges: list[KgEdge] = []
        for index, (edge_type, left, right) in enumerate(edges_spec, 1):
            edges.append(KgEdge(
                id=f"KG.E{index:04d}", type=edge_type,
                fromNodeId=ids[left], toNodeId=ids[right],
                provenance="DERIVED", derivationRuleId="RULE_EDGE_V1",
            ))
        hypothesis = Hypothesis(
            id="HYP0001", label="Model vortex brake", description="model proposed vortex brake",
            nodeType="COMPONENT", status="pending",
        )
        kg = DisclosureKG(sources=[source], nodes=nodes, edges=edges, hypotheses=[hypothesis])
        return kg, ids

    def test_kg_canonical_determinism_anchor_quarantine_export_and_ratification(self):
        kg, ids = self.build_full_kg()
        # All 11 node types and 9 edge types are represented.
        self.assertEqual(len({node.type for node in kg.nodes} - {"MODEL_HYPOTHESIS"}), 11)
        self.assertEqual(len({edge.type for edge in kg.edges}), 9)
        # Canonical JSON sorted keys, deterministic hash independent of list order.
        reordered = DisclosureKG(
            schemaVersion="disclosure-kg-v1", sources=list(reversed(kg.sources)),
            nodes=list(reversed(kg.nodes)), edges=list(reversed(kg.edges)),
            hypotheses=list(kg.hypotheses),
        )
        self.assertEqual(kg.revision_hash(), reordered.revision_hash())
        self.assertEqual(kg.canonical_json(), canonical_json(json.loads(kg.canonical_json())))
        self.assertEqual(len(kg.revision_hash()), 64)
        # Exact anchors and hash-validated immutable sources.
        source = kg.sources[0]
        for node in kg.nodes:
            if node.anchor and node.anchor.kind == "text":
                self.assertLessEqual(node.anchor.end, len(source.contentText or ""))
                self.assertIsInstance(source.contentText[node.anchor.start:node.anchor.end], str)
        with self.assertRaises(Exception):
            KgSource.model_validate(
                {"sourceId": "SRC0009", "kind": "text", "contentSha256": "0" * 64, "contentText": "abc"}
            )
        with self.assertRaises(Exception):
            KgNode(id="KG.N0099", type="COMPONENT", label="bad", description="bad",
                   provenance="INVENTOR_ATTESTED", sourceId="SRC0001",
                   anchor=make_anchor(source, 0, 999999))
        with self.assertRaises(Exception):
            KgNode(id="KG.N0098", type="COMPONENT", label="bad", description="bad", provenance="DERIVED")
        # Eligibility and quarantine: only the three provenance states count; MODEL never.
        eligible_ids = kg.eligible_node_ids()
        self.assertIn(ids["PROBLEM"], eligible_ids)
        self.assertNotIn("KG.N0012", eligible_ids)
        self.assertEqual(len(kg.eligible_edges()), 9)
        self.assertTrue(kg.export_state()["exportBlocked"] is False)
        artifact = kg.filing_artifact()
        self.assertEqual(artifact["document"]["hypotheses"], [])
        self.assertNotIn("KG.N0012", [node["id"] for node in artifact["document"]["nodes"]])
        self.assertNotIn("MODEL_HYPOTHESIS", json.dumps(artifact))
        self.assertNotIn("HYP0001", json.dumps(artifact))
        # Zero eligible links hard-blocks export.
        quarantined = DisclosureKG(
            sources=kg.sources,
            nodes=[n for n in kg.nodes if n.id == "KG.N0012"],
            edges=[], hypotheses=[kg.hypotheses[0]],
        )
        self.assertTrue(quarantined.export_state()["exportBlocked"])
        with self.assertRaises(kgmod.KGExportBlocked):
            quarantined.filing_artifact()
        # Silence never ratifies.
        self.assertEqual(kg.hypotheses[0].status, "pending")
        silent = kgmod.resolve_silence(kg)
        self.assertEqual(silent.hypotheses[0].status, "pending")
        self.assertNotIn("HYP0001", [n.id for n in silent.eligible_nodes()])
        # Explicit accept creates INVENTOR_RATIFIED_PROPOSAL node + audit.
        accepted, audits = kgmod.ratify_hypothesis(
            kg, "HYP0001", "accept", actor_user_id="user_inventor", now=NOW, reason="accepted synthetic card",
        )
        self.assertEqual(accepted.hypotheses[0].status, "accepted")
        ratified = [n for n in accepted.nodes if n.provenance == "INVENTOR_RATIFIED_PROPOSAL"]
        self.assertEqual(len(ratified), 1)
        self.assertTrue(kgmod.is_eligible_provenance(ratified[0].provenance))
        self.assertEqual(audits[0]["eventType"], "hypothesis_accepted")
        # Reject and edit audit trails.
        rejected, reject_audits = kgmod.ratify_hypothesis(
            kg, "HYP0001", "reject", actor_user_id="user_inventor", now=NOW, reason="not believed",
        )
        self.assertEqual(rejected.hypotheses[0].status, "rejected")
        self.assertEqual(reject_audits[0]["eventType"], "hypothesis_rejected")
        edited, edit_audits = kgmod.ratify_hypothesis(
            kg, "HYP0001", "edit", actor_user_id="user_inventor", now=NOW,
            edited={"label": "Edited vortex brake", "description": "inventor edited description"},
            reason="inventor correction",
        )
        self.assertEqual(edited.hypotheses[0].status, "edited")
        self.assertEqual(edit_audits[0]["eventType"], "hypothesis_edited")
        self.assertEqual(
            [n.description for n in edited.nodes if n.provenance == "INVENTOR_RATIFIED_PROPOSAL"],
            ["inventor edited description"],
        )
        with self.assertRaises(kgmod.KgError):
            kgmod.ratify_hypothesis(edited, "HYP0001", "accept", actor_user_id="user_inventor", now=NOW)

    def test_kg_db_revision_immutability_invalidation_binding_and_export_gate(self):
        tenant_id, matter_id, actor = self.seed_matter()
        kg, ids = self.build_full_kg()
        revision = kgmod.create_kg_revision(
            self.worker, tenant_id=tenant_id, matter_id=matter_id, kg=kg,
            actor_user_id=actor, now=NOW,
        )
        self.assertEqual(revision["revisionHash"], kg.revision_hash())
        self.assertFalse(revision["exportBlocked"])
        # Append-only revision/source/audit rejected even for superuser connection.
        with self.assertRaises(Exception):
            self.admin.execute("UPDATE patent.kg_revisions SET revision_hash = %s WHERE revision_id = %s",
                               ("0" * 64, revision["revisionId"]))
        with self.assertRaises(Exception):
            self.admin.execute("DELETE FROM patent.kg_revisions WHERE revision_id = %s", (revision["revisionId"],))
        with self.assertRaises(Exception):
            self.admin.execute("DELETE FROM patent.kg_audit_events")
        # Unknown source reuse with different content conflicts.
        conflicting = DisclosureKG(
            sources=[make_text_source("SRC0001", "different text")], nodes=[], edges=[], hypotheses=[],
        )
        with self.assertRaises(kgmod.KgError):
            kgmod.create_kg_revision(
                self.worker, tenant_id=tenant_id, matter_id=matter_id, kg=conflicting,
                actor_user_id=actor, now=NOW,
            )
        # Register spec binding and seed a slot, then edit KG node evidence.
        binding = kgmod.register_spec_binding(
            self.worker, tenant_id=tenant_id, matter_id=matter_id, slot_id="details-01",
            claim_element_id="C1.E1", kg_revision_id=revision["revisionId"],
            kg_node_ids=[ids["COMPONENT"]], actor_user_id=actor, now=NOW,
        )
        self.assertEqual(len(binding["evidenceFingerprint"]), 64)
        self.admin.execute(
            """INSERT INTO patent.spec_slots
                 (tenant_id, matter_id, slot_id, kind, heading, status, content, created_at, updated_at)
               VALUES (%s, %s, 'details-01', 'details', 'Detailed Description', 'accepted', %s, %s, %s)""",
            (tenant_id, matter_id, Jsonb({"claimElementIds": ["C1.E1"]}), NOW.isoformat(), NOW.isoformat()),
        )
        # Change the client component evidence description in a new revision.
        changed_nodes = [
            node.model_copy(update={"description": "completely different mechanism description"})
            if node.id == ids["COMPONENT"] else node
            for node in kg.nodes
        ]
        changed_kg = DisclosureKG(sources=kg.sources, nodes=changed_nodes, edges=kg.edges, hypotheses=kg.hypotheses)
        revised = kgmod.create_kg_revision(
            self.worker, tenant_id=tenant_id, matter_id=matter_id, kg=changed_kg,
            actor_user_id=actor, now=NOW,
        )
        self.assertTrue(revised["exportBlocked"])
        self.assertIn("CLAIM_GROUNDING_EVIDENCE_CHANGED", revised["blockReasons"])
        self.assertIn({"slotId": "details-01", "claimElementId": "C1.E1"}, revised["staleBindings"])
        gate = kgmod.kg_export_gate(self.worker, tenant_id, matter_id, actor, NOW)
        self.assertTrue(gate["exportBlocked"])
        binding_row = self.admin.execute(
            "SELECT status, stale_reason FROM patent.kg_spec_bindings WHERE binding_id = %s",
            (binding["bindingId"],),
        ).fetchone()
        self.assertEqual(binding_row, {"status": "stale", "stale_reason": "KG_EVIDENCE_CHANGED"})
        slot_row = self.admin.execute(
            "SELECT status FROM patent.spec_slots WHERE matter_id = %s AND slot_id = 'details-01'",
            (matter_id,),
        ).fetchone()
        self.assertEqual(slot_row["status"], "blocked_stale")
        # Hypothesis decision persists a new revision + audit trail.
        decided = kgmod.persist_hypothesis_decision(
            self.worker, tenant_id=tenant_id, matter_id=matter_id, base_kg=changed_kg,
            hypothesis_id="HYP0001", decision="accept", actor_user_id=actor, now=NOW,
            reason="explicit human accept",
        )
        audit_rows = self.admin.execute(
            "SELECT event_type, subject_id FROM patent.kg_audit_events WHERE matter_id = %s ORDER BY created_at, event_type",
            (matter_id,),
        ).fetchall()
        self.assertTrue(any(row["event_type"] == "kg_hypothesis_decision" for row in audit_rows))
        self.assertTrue(any(row["event_type"] == "hypothesis_accepted" and row["subject_id"] == "HYP0001" for row in audit_rows))
        self.assertIsNotNone(decided["revision"]["revisionHash"])

    def test_interview_hitl_pause_resume_gap_waiver_blocking_and_confirm(self):
        tenant_id, matter_id, actor = self.seed_matter()
        source = make_text_source("SRC0001", "A controller component reads sensor data.")
        node = KgNode(
            id="KG.N0001", type="COMPONENT", label="Controller", description="controller component",
            provenance="INVENTOR_ATTESTED", sourceId="SRC0001",
            anchor=make_anchor(source, 2, 24),
        )
        kg = DisclosureKG(sources=[source], nodes=[node], edges=[], hypotheses=[])
        revision = kgmod.create_kg_revision(
            self.worker, tenant_id=tenant_id, matter_id=matter_id, kg=kg,
            actor_user_id=actor, now=NOW,
        )
        session = kgmod.create_interview_session(
            self.worker, tenant_id=tenant_id, matter_id=matter_id,
            kg_revision_id=revision["revisionId"], actor_user_id=actor,
            now=NOW, question_budget=8,
        )
        turn = kgmod.worker_open_interview_turn(
            self.worker, tenant_id=tenant_id, matter_id=matter_id,
            session_id=session["sessionId"], actor_user_id=actor, now=NOW,
        )
        self.assertTrue(turn["paused"])
        self.assertEqual(turn["status"], "awaiting_human")
        self.assertLessEqual(len(turn["questions"]), 8)
        self.assertGreaterEqual(len(turn["questions"]), 5)
        self.assertEqual(len(turn["cards"]), 0)
        keys = [question["questionKey"] for question in turn["questions"]]
        # HITL pause persisted as an awaiting_human session and turn.
        stored = self.admin.execute(
            "SELECT status, turn FROM patent.kg_interview_sessions WHERE session_id = %s",
            (session["sessionId"],),
        ).fetchone()
        self.assertEqual(stored, {"status": "awaiting_human", "turn": 1})
        # Resume with explicit "I don't know" answers -> open Coverage Gaps.
        response = {
            "answers": [{"checklistKey": key, "answer": "I don't know"} for key in keys],
        }
        resumed = kgmod.resume_interview_turn(
            self.worker, tenant_id=tenant_id, matter_id=matter_id,
            session_id=session["sessionId"], response=response,
            actor_user_id=actor, now=NOW + timedelta(minutes=5),
        )
        self.assertEqual(resumed["status"], "awaiting_human")
        self.assertEqual(resumed["turn"], 2)
        gaps = self.admin.execute(
            "SELECT gap_id, checklist_key, status, dependent_slots FROM patent.kg_coverage_gaps WHERE session_id = %s ORDER BY checklist_key",
            (session["sessionId"],),
        ).fetchall()
        self.assertEqual(len(gaps), len(keys))
        self.assertTrue(all(row["status"] == "open" for row in gaps))
        # Exit blocked while open coverage gaps remain.
        blocked_confirm = kgmod.confirm_interview_advance(
            self.worker, tenant_id=tenant_id, matter_id=matter_id,
            session_id=session["sessionId"], actor_user_id=actor,
            now=NOW + timedelta(minutes=6),
        )
        self.assertFalse(blocked_confirm["advanced"])
        self.assertEqual(blocked_confirm["error"], "blocking_gaps_remain")
        # Waiving a gap keeps dependent specification slots visibly blocked.
        background_gap = next(row for row in gaps if row["checklist_key"] == "problem_field")
        waived = kgmod.waive_coverage_gap(
            self.worker, tenant_id=tenant_id, matter_id=matter_id,
            session_id=session["sessionId"], gap_id=background_gap["gap_id"],
            reason="Inventor explicitly accepts background gap", actor_user_id=actor,
            now=NOW + timedelta(minutes=7),
        )
        self.assertEqual(waived["status"], "waived")
        self.assertIn("background", waived["blockedSlots"])
        slot = self.admin.execute(
            "SELECT status FROM patent.spec_slots WHERE matter_id = %s AND slot_id = 'background'",
            (matter_id,),
        ).fetchone()
        self.assertEqual(slot["status"], "blocked_stale")
        # Waive remaining gaps and explicitly confirm advancing; blocked slots remain visible.
        for row in gaps:
            if row["gap_id"] == background_gap["gap_id"]:
                continue
            kgmod.waive_coverage_gap(
                self.worker, tenant_id=tenant_id, matter_id=matter_id,
                session_id=session["sessionId"], gap_id=row["gap_id"],
                reason="Explicit synthetic waiver", actor_user_id=actor,
                now=NOW + timedelta(minutes=8),
            )
        blocked_slots = kgmod.blocked_dependent_slots(
            self.worker, tenant_id=tenant_id, matter_id=matter_id,
            session_id=session["sessionId"], actor_user_id=actor, now=NOW + timedelta(minutes=8),
        )
        self.assertIn("background", blocked_slots)
        confirmed = kgmod.confirm_interview_advance(
            self.worker, tenant_id=tenant_id, matter_id=matter_id,
            session_id=session["sessionId"], actor_user_id=actor, now=NOW + timedelta(minutes=9),
        )
        self.assertTrue(confirmed["advanced"])
        self.assertEqual(confirmed["status"], "advanced")
        self.assertIn("background", confirmed["exitState"]["blockedSlots"])
        audit_types = {
            row["event_type"] for row in self.admin.execute(
                "SELECT event_type FROM patent.kg_audit_events WHERE matter_id = %s", (matter_id,),
            ).fetchall()
        }
        self.assertTrue({"interview_awaiting_human", "coverage_gap_opened", "coverage_gap_waived",
                         "interview_advanced"} <= audit_types)
        # Answering with text creates explicit INVENTOR_ATTESTED evidence and can close gaps.
        session2 = kgmod.create_interview_session(
            self.worker, tenant_id=tenant_id, matter_id=matter_id,
            kg_revision_id=revision["revisionId"], actor_user_id=actor, now=NOW, question_budget=2,
        )
        turn2 = kgmod.worker_open_interview_turn(
            self.worker, tenant_id=tenant_id, matter_id=matter_id,
            session_id=session2["sessionId"], actor_user_id=actor, now=NOW,
        )
        self.assertEqual(len(turn2["questions"]), 2)
        first_key = turn2["questions"][0]["questionKey"]
        answered = kgmod.resume_interview_turn(
            self.worker, tenant_id=tenant_id, matter_id=matter_id,
            session_id=session2["sessionId"],
            response={"answers": [{"checklistKey": first_key, "text": "Inventor supplied field description"}]},
            actor_user_id=actor, now=NOW + timedelta(minutes=2),
        )
        self.assertNotEqual(answered["kgRevisionId"], revision["revisionId"])
        latest_doc = self.admin.execute(
            "SELECT document FROM patent.kg_revisions WHERE revision_id = %s",
            (answered["kgRevisionId"],),
        ).fetchone()["document"]
        latest = kg_from_document(latest_doc)
        self.assertTrue(any(node.provenance == "INVENTOR_ATTESTED" and "Inventor supplied" in node.description
                            for node in latest.nodes))

    def test_claim_tree_generation_budgets_supplied_verbatim_freeze_and_post_freeze_impacts(self):
        kg, ids = self.build_full_kg()
        generated = ct.generate_claim_tree(kg)
        self.assertTrue(generated["passed"], generated["findings"])
        claims = generated["claims"]
        self.assertTrue(any(c["type"] == "method" and c["isIndependent"] for c in claims))
        self.assertTrue(any(c["type"] == "system" and c["isIndependent"] for c in claims))
        self.assertLessEqual(len(claims), 10)
        for claim in claims:
            self.assertEqual(claim["id"], f"C{claim['number']}")
            for element in claim["elements"]:
                self.assertEqual(claim["text"][element["start"]:element["end"]], element["text"])
                self.assertTrue(any(link in kg.eligible_node_ids() for link in element["kgNodeIds"]))
        self.assertTrue(any(f["code"] == "RESTRICTION_RISK_MULTIPLE_FAMILIES" and f["severity"] == "warning"
                            for f in generated["findings"]))
        # Fee caps: 11 claims requires explicit fee acknowledgment.
        tree = ct.normalize_claim_tree(generated["tree"])
        extra_claims = list(tree.claims)
        base_dep = next(claim for claim in tree.claims if not claim.isIndependent)
        while len(extra_claims) < 11:
            num = len(extra_claims) + 1
            clone = base_dep.model_copy(deep=True)
            clone.id = f"C{num}"
            clone.number = num
            for idx, element in enumerate(clone.elements, 1):
                element.id = f"C{num}.E{idx}"
            clone.parentIds = ["C1"]
            extra_claims.append(clone)
        big = ct.ClaimTree(claims=extra_claims)
        blocked = ct.validate_claim_tree(big, kg)
        self.assertFalse(blocked["passed"])
        self.assertTrue(any(f["code"] == "INDIA_TOTAL_CLAIMS_EXCEEDED" and f["severity"] == "hard_block"
                            for f in blocked["findings"]))
        acked = ct.validate_claim_tree(big, kg, fee_acknowledgment={"acknowledged": True, "byUserId": "u"})
        self.assertTrue(acked["passed"], acked["hardBlocks"])
        self.assertTrue(any(f["code"] == "INDIA_TOTAL_CLAIMS_EXCEEDED" and f["severity"] == "warning"
                            for f in acked["findings"]))
        # Multiple-dependent disallowed by default.
        supplied = [
            "A method comprising: receiving an API sensor reading; computing a control output on the display.",
            "The method of claim 1 or 2, wherein the controller component sends a data flow record.",
        ]
        multi = ct.parse_supplied_claims(supplied, kg)
        self.assertTrue(any(f["code"] == "MULTIPLE_DEPENDENT_DISALLOWED" for f in multi["findings"]))
        multi_allowed = ct.validate_claim_tree(multi["tree"], kg, allow_multiple_dependent=True)
        self.assertFalse(any(f["code"] == "MULTIPLE_DEPENDENT_DISALLOWED" for f in multi_allowed["findings"]))
        # Verbatim supplied-claim fast path: exact text preserved, spans exact, deps extracted.
        odd_text = "A method comprising: receiving a sensor reading;  computing a control output. "
        imported = ct.parse_supplied_claims(
            {"claims": [{"text": odd_text, "type": "method"},
                        {"text": "The method of claim 1, wherein the controller component sends a data flow record."}]},
            kg,
        )
        self.assertTrue(imported["verbatimPreserved"])
        self.assertEqual(imported["claims"][0]["text"], odd_text)
        self.assertEqual(imported["claims"][1]["parentIds"], ["C1"])
        self.assertEqual(imported["hash"], ct.claim_tree_hash(imported["tree"]))
        for claim in imported["claims"]:
            for element in claim["elements"]:
                self.assertEqual(claim["text"][element["start"]:element["end"]], element["text"])
        # Targeted gap for an ungrounded supplied element (only a MODEL_HYPOTHESIS link).
        gap_import = ct.parse_supplied_claims(
            {"claims": [{"text": "A system comprising: a quantum flux capacitor.", "type": "system",
                         "elements": [{"kgNodeIds": ["KG.N0012"]}]}]},
            kg,
        )
        self.assertFalse(gap_import["passed"])
        gap = next(f for f in gap_import["findings"] if f["code"] == "GROUNDING_GAP")
        self.assertEqual(gap["targetId"], "C1.E1")
        self.assertEqual(gap["targetedGap"]["elementId"], "C1.E1")

        # Claim Freeze gate checks.
        passing_gate = ct.claim_freeze_gate(
            generated["tree"], kg,
            gate_checks={
                "detectability": {"claims": [
                    {"claimId": "C1", "score": 0.80, "tag": "wire_api_observable"},
                    {"claimId": "C2", "score": 0.75, "tag": "mixed"},
                ]},
                "dividedInfringement": {"singleActorClean": True, "dividedActorsCount": 1},
            },
        )
        self.assertTrue(passing_gate["passed"], passing_gate["hardBlocks"])
        self.assertTrue(passing_gate["advisories"] == [] or isinstance(passing_gate["advisories"], list))
        soft_gate = ct.claim_freeze_gate(
            generated["tree"], kg,
            gate_checks={"detectability": {"claims": [{"claimId": "C1", "score": 0.60, "tag": "wire_api_observable"}]}},
        )
        self.assertFalse(soft_gate["passed"])
        self.assertTrue(any(f["code"] == "DETECTABILITY_SOFT_TIER" for f in soft_gate["hardBlocks"]))
        waived_gate = ct.claim_freeze_gate(
            generated["tree"], kg,
            gate_checks={"detectability": {"claims": [{"claimId": "C1", "score": 0.60, "tag": "wire_api_observable"}]}},
            waiver={"tier": "detectability_soft", "reason": "Inventor acknowledged soft detectability"},
        )
        self.assertTrue(waived_gate["passed"])
        prohibited = deepcopy(generated["tree"])
        prohibited["claims"][0]["text"] = "A method comprising: a financial transaction settlement."
        prohibited["claims"][0]["elements"][0]["text"] = "a financial transaction settlement"
        prohibited["claims"][0]["elements"][0]["start"] = len("A method comprising: ")
        prohibited["claims"][0]["elements"][0]["end"] = prohibited["claims"][0]["elements"][0]["start"] + len(prohibited["claims"][0]["elements"][0]["text"])
        hard_prohibited = ct.claim_freeze_gate(prohibited, kg, gate_checks={
            "detectability": {"claims": [{"claimId": "C1", "score": 0.9, "tag": "wire_api_observable"}]},
        })
        self.assertFalse(hard_prohibited["passed"])
        self.assertTrue(any(f["ruleId"] == "PROHIBITED_CATEGORY" for f in hard_prohibited["hardBlocks"]))
        # DB: freeze immutable Claim Revision, post-freeze draft impacts only affected slot.
        tenant_id, matter_id, actor = self.seed_matter()
        kg_rev = kgmod.create_kg_revision(
            self.worker, tenant_id=tenant_id, matter_id=matter_id, kg=kg, actor_user_id=actor, now=NOW,
        )
        self.admin.execute(
            """INSERT INTO patent.spec_slots
                 (tenant_id, matter_id, slot_id, kind, heading, status, content, created_at, updated_at)
               VALUES
                 (%s, %s, 'details-01', 'details', 'Detailed Description', 'accepted', %s, %s, %s),
                 (%s, %s, 'details-02', 'details', 'Detailed Description', 'accepted', %s, %s, %s)""",
            (tenant_id, matter_id, Jsonb({"claimElementIds": ["C1.E1"]}), NOW.isoformat(), NOW.isoformat(),
             tenant_id, matter_id, Jsonb({"claimElementIds": ["C2.E1"]}), NOW.isoformat(), NOW.isoformat()),
        )
        frozen = ct.freeze_claim_revision_db(
            self.worker, tenant_id=tenant_id, matter_id=matter_id, tree=generated["tree"], kg=kg,
            actor_user_id=actor, now=NOW,
            gate_checks={
                "detectability": {"claims": [{"claimId": "C1", "score": 0.8, "tag": "wire_api_observable"}]},
                "dividedInfringement": {"singleActorClean": True, "dividedActorsCount": 1},
            },
            require_human_confirmation=True,
        )
        self.assertTrue(frozen["isFrozen"])
        self.assertEqual(len(frozen["contentHash"]), 64)
        with self.assertRaises(Exception):
            self.admin.execute(
                "UPDATE patent.claim_revisions SET claim_tree = '{}'::jsonb WHERE revision_id = %s",
                (frozen["revisionId"],),
            )
        with self.assertRaises(Exception):
            self.admin.execute("DELETE FROM patent.claim_revisions WHERE revision_id = %s", (frozen["revisionId"],))
        with self.assertRaises(Exception):
            ct.freeze_claim_revision_db(
                self.worker, tenant_id=tenant_id, matter_id=matter_id, tree=generated["tree"], kg=kg,
                actor_user_id=actor, now=NOW,
                gate_checks={"detectability": {"claims": [{"claimId": "C1", "score": 0.3, "tag": "wire_api_observable"}]}},
                require_human_confirmation=False,
            )
        # Post-freeze edit: modify only C2.E1; reuse element spans/text safely.
        edited_tree = deepcopy(generated["tree"])
        target_claim = next(claim for claim in edited_tree["claims"] if any(e["id"] == "C2.E1" for e in claim["elements"]))
        element = next(e for e in target_claim["elements"] if e["id"] == "C2.E1")
        old_text = element["text"]
        new_element_text = old_text + " updated"
        claim_text = target_claim["text"]
        target_claim["text"] = claim_text[:element["start"]] + new_element_text + claim_text[element["end"]:]
        element["text"] = new_element_text
        element["end"] = element["start"] + len(new_element_text)
        post = ct.edit_frozen_claim_revision_db(
            self.worker, tenant_id=tenant_id, matter_id=matter_id,
            base_revision_id=frozen["revisionId"], new_tree=edited_tree,
            actor_user_id=actor, now=NOW + timedelta(minutes=1),
        )
        self.assertTrue(post["requiresRefreeze"])
        self.assertEqual(post["status"], "draft")
        self.assertEqual(post["impactedSlots"], ["details-02"])
        self.assertEqual(post["retainedSlots"], ["details-01"])
        slot_statuses = {
            row["slot_id"]: row["status"] for row in self.admin.execute(
                "SELECT slot_id, status FROM patent.spec_slots WHERE matter_id = %s ORDER BY slot_id", (matter_id,)
            ).fetchall()
        }
        self.assertEqual(slot_statuses, {"details-01": "accepted", "details-02": "needs_redraft"})
        # Draft is not frozen; a fresh human freeze seals a new revision.
        refrozen = ct.freeze_claim_revision_db(
            self.worker, tenant_id=tenant_id, matter_id=matter_id, tree=edited_tree, kg=kg,
            actor_user_id=actor, now=NOW + timedelta(minutes=2),
            gate_checks={
                "detectability": {"claims": [{"claimId": "C1", "score": 0.8, "tag": "wire_api_observable"}]},
                "dividedInfringement": {"singleActorClean": True, "dividedActorsCount": 1},
            },
            parent_revision_id=frozen["revisionId"], require_human_confirmation=True,
        )
        self.assertTrue(refrozen["isFrozen"])
        self.assertNotEqual(refrozen["contentHash"], frozen["contentHash"])
        self.assertEqual(kg_rev["revisionId"], kgmod.kg_export_gate(
            self.worker, tenant_id, matter_id, actor, NOW)["currentRevisionId"])

    # ------------------------------------------------------------------
    # Slot drafting and Layer 1.
    # ------------------------------------------------------------------
    def _drafting_fixture(self):
        text = (
            "The ramp handles rolling items. The processor is configured to dynamically pace rolling items. "
            "The tray catches rolling items. The cushion reduces rolling energy. "
            "Repeated reductions lower rolling energy from the cushion. An API response report is observable."
        )
        source = make_text_source("SRC0001", text)
        def anchor_for(sub: str):
            idx = text.index(sub)
            return make_anchor(source, idx, idx + len(sub))
        nodes = [
            KgNode(id="KG.N0001", type="FIELD", label="Field", description="mechanical ramp handling",
                   provenance="INVENTOR_ATTESTED", sourceId="SRC0001", anchor=anchor_for("The ramp handles rolling items")),
            KgNode(id="KG.N0002", type="PROBLEM", label="Problem", description="rolling items destabilize the ramp",
                   provenance="INVENTOR_ATTESTED", sourceId="SRC0001", anchor=anchor_for("rolling items")),
            KgNode(id="KG.N0003", type="STEP", label="Tray step", description="the tray catches rolling items",
                   provenance="INVENTOR_ATTESTED", sourceId="SRC0001", anchor=anchor_for("The tray catches rolling items")),
            KgNode(id="KG.N0004", type="COMPONENT", label="Cushion", description="the cushion reduces rolling energy",
                   provenance="INVENTOR_ATTESTED", sourceId="SRC0001", anchor=anchor_for("The cushion reduces rolling energy")),
            KgNode(id="KG.N0005", type="DATA_FLOW", label="Report flow", description="API response report is observable",
                   provenance="INVENTOR_ATTESTED", sourceId="SRC0001", anchor=anchor_for("An API response report is observable")),
            KgNode(id="KG.N0006", type="TECHNICAL_EFFECT", label="Effect",
                   description="reduced rolling energy from the cushion",
                   provenance="DERIVED", derivationRuleId="RULE_EFFECT_V1"),
        ]
        kg = DisclosureKG(sources=[source], nodes=nodes, edges=[], hypotheses=[])
        claim_defs = [
            ("C1", 1, "method", "A method comprising: the tray catches rolling items; the cushion reduces rolling energy.",
             True, [], [("C1.E1", "the tray catches rolling items", ["KG.N0003"]),
                        ("C1.E2", "the cushion reduces rolling energy", ["KG.N0004"])]),
            ("C2", 2, "system", "A system comprising: an API response report is observable; the cushion reduces rolling energy.",
             True, [], [("C2.E1", "an API response report is observable", ["KG.N0005"]),
                        ("C2.E2", "the cushion reduces rolling energy", ["KG.N0004"])]),
            ("C3", 3, "method", "The method of claim 1, wherein reduced rolling energy from the cushion.",
             False, ["C1"], [("C3.E1", "reduced rolling energy from the cushion", ["KG.N0006"])]),
        ]
        claims_list = []
        for claim_id, number, claim_type, claim_text, independent, parents, elements in claim_defs:
            built_elements = []
            for element_id, element_text, links in elements:
                start = claim_text.index(element_text)
                built_elements.append({
                    "id": element_id, "text": element_text, "start": start,
                    "end": start + len(element_text), "kgNodeIds": links,
                })
            claims_list.append({
                "id": claim_id, "number": number, "type": claim_type, "text": claim_text,
                "isIndependent": independent, "parentIds": parents, "source": "generated",
                "multipleDependent": False, "elements": built_elements,
            })
        return kg, {"schemaVersion": "claim-tree-v1", "claims": claims_list}

    @staticmethod
    def _paraphrase(text: str) -> str:
        words = text.split()
        return "The disclosed implementation provides " + " mechanically ".join(words) + " in a grounded arrangement."

    def _scripted_slot_adapter(self, log: list):
        class Adapter:
            def slot(self, context, *, retry):
                log.append({"slotId": context["slot_id"], "kind": context["kind"], "retry": retry,
                            "evidenceIds": [entry["id"] for entry in context.get("evidence", [])],
                            "hasClaims": bool(context.get("claims")),
                            "plainKeys": sorted(context.keys())})
                slot_id = context["slot_id"]
                kind = context["kind"]
                if kind in ("summary", "abstract"):
                    description = context["description"]
                    if not description:
                        return {"slot_id": slot_id, "paragraphs": [], "questions": [
                            {"text": "What accepted description should the summary derive from?"}]}
                    first = description[0]
                    return {"slot_id": slot_id, "questions": [], "paragraphs": [{
                        "text": f"The disclosure summarized from accepted description paragraph {first['paragraphId']}.",
                        "evidence_refs": list(first["evidenceRefs"]),
                        "figure_refs": list(first.get("figureRefs", [])),
                        "paragraph_refs": [first["paragraphId"]],
                    }]}
                if kind == "drawings":
                    evidence = context["evidence"][0]["id"] if context["evidence"] else None
                    return {"slot_id": slot_id, "questions": [], "paragraphs": [{
                        "text": "A diagram shows the ramp tray and cushion arrangement.",
                        "evidence_refs": [evidence] if evidence else [],
                        "figure_refs": list(context.get("figure_ids", []))[:1],
                        "paragraph_refs": [],
                    }]}
                if kind == "background":
                    evidence = next((entry["id"] for entry in context["evidence"]
                                     if entry["type"] in ("FIELD", "PROBLEM")), None)
                    field_entry = next((entry for entry in context["evidence"]
                                        if entry["type"] in ("FIELD", "PROBLEM")), None)
                    text = self_paraphrase(field_entry["description"] if field_entry else "technical background")
                    return {"slot_id": slot_id, "questions": [], "paragraphs": [{
                        "text": text, "evidence_refs": [evidence], "figure_refs": [], "paragraph_refs": [],
                    }]}
                element_id = context["element_ids"][0]
                claim = next(c for c in context["claims"] if any(e["id"] == element_id for e in c["elements"]))
                element = next(e for e in claim["elements"] if e["id"] == element_id)
                linked = element["kgNodeIds"][0]
                evidence = next((entry for entry in context["evidence"] if entry["id"] == linked), None)
                text = self_paraphrase(evidence["description"] if evidence else element["text"])
                return {"slot_id": slot_id, "questions": [], "paragraphs": [{
                    "text": text, "evidence_refs": [linked], "figure_refs": [], "paragraph_refs": [],
                }]}
        def self_paraphrase(text: str) -> str:
            return KgClaimsVerifyTests._paraphrase(text)
        return Adapter()

    def test_slot_drafting_order_refs_retry_no_prose_evidence_and_spec_edit(self):
        kg, claims = self._drafting_fixture()
        log: list = []
        adapter = self._scripted_slot_adapter(log)
        result = sd.draft_specification(
            adapter, claims, kg,
            drawings=[{"id": "D1", "label": "Figure 1", "description": "side view of ramp"}],
        )
        self.assertFalse(result["blocked"], result["blockedReason"])
        assembly = result["assembly"]
        kinds = [section["kind"] for section in assembly["sections"]]
        self.assertEqual(kinds[0], "background")
        self.assertEqual(kinds[1], "drawings")
        self.assertEqual(kinds[-2:], ["summary", "abstract"])
        self.assertEqual([p["number"] for s in assembly["sections"] for p in s["paragraphs"]],
                         [f"[{i:04d}]" for i in range(1, assembly["paragraphCount"] + 1)])
        # Summary and abstract context had no raw KG/claims and derive from description paragraphs.
        summary_logs = [entry for entry in log if entry["slotId"] in ("summary", "abstract")]
        self.assertEqual(len(summary_logs), 2)
        self.assertTrue(all(entry["evidenceIds"] == [] and entry["hasClaims"] is False for entry in summary_logs))
        for section in assembly["sections"]:
            if section["kind"] in ("summary", "abstract"):
                for paragraph in section["paragraphs"]:
                    self.assertTrue(paragraph["paragraphRefs"])
                    self.assertTrue(paragraph["evidenceRefs"])
        # Earlier model prose is never independent evidence.
        bad_context = sd.SlotContext(
            slot_id="details-99", kind="details", heading="Detailed Description",
            element_ids=("C1.E1",), claim_ids=("C1",),
            claims=tuple(claims["claims"]), evidence=tuple(), allowed_evidence_ids=frozenset({"KG.N0003"}),
            drawings=(), figure_ids=frozenset(), accepted_paragraph_ids=frozenset({"details-01-p01"}),
            description_paragraphs=tuple(), description=tuple(),
        )
        with self.assertRaises(sd.InvalidSlot) as raised:
            sd.validate_slot_output({
                "slot_id": "details-99",
                "paragraphs": [{"text": "Grounded prose.", "evidence_refs": ["details-01-p01"],
                                "paragraph_refs": [], "figure_refs": []}],
                "questions": [],
            }, bad_context)
        self.assertEqual(raised.exception.code, "model_prose_as_evidence")
        with self.assertRaises(sd.InvalidSlot) as raised_hyp:
            sd.validate_slot_output({
                "slot_id": "details-99",
                "paragraphs": [{"text": "Grounded prose.", "evidence_refs": ["HYP0001"],
                                "paragraph_refs": [], "figure_refs": []}],
                "questions": [],
            }, bad_context)
        self.assertEqual(raised_hyp.exception.code, "model_hypothesis_reference")
        # Malformed response retry: exactly 1 retry per call, and persistent malformed blocks.
        calls = {"n": 0}
        class Flaky:
            def slot(self, context, *, retry):
                calls["n"] += 1
                if calls["n"] == 1:
                    return {"slot_id": context["slot_id"], "paragraphs": [], "questions": []}
                return {"slot_id": context["slot_id"], "questions": [], "paragraphs": [{
                    "text": "A grounded paragraph references eligible evidence.",
                    "evidence_refs": ["KG.N0001"], "figure_refs": [], "paragraph_refs": [],
                }]}
        single_context = sd._context_for_slot(
            {"slotId": "background", "kind": "background", "heading": "Background",
             "elementIds": [], "claimIds": [], "evidenceIds": []},
            [], [], sd._eligible_evidence_payload(kg), kg.eligible_node_ids(), [], {},
            description_paragraphs=[], accepted_paragraph_ids=set(),
        )
        block, attempts = sd.draft_slot(Flaky(), single_context)
        self.assertEqual((calls["n"], attempts), (2, 2))
        calls["n"] = 0
        class AlwaysBad:
            def slot(self, context, *, retry):
                calls["n"] += 1
                return {"slot_id": context["slot_id"], "paragraphs": [{"text": "bad", "evidence_refs": [], "figure_refs": [], "paragraph_refs": []}], "questions": []}
        with self.assertRaises(sd.SlotDraftError) as error:
            sd.draft_slot(AlwaysBad(), single_context)
        self.assertEqual(error.exception.attempts, 2)
        self.assertEqual(calls["n"], 2)
        # Summary derivation violation rejected.
        summary_context = sd._context_for_slot(
            {"slotId": "summary", "kind": "summary", "heading": "Summary", "elementIds": [], "claimIds": [], "evidenceIds": []},
            [], [], sd._eligible_evidence_payload(kg), kg.eligible_node_ids(), [], {},
            description_paragraphs=[p for s in assembly["sections"] if s["kind"] == "details" for p in s["paragraphs"]],
            accepted_paragraph_ids={p["paragraphId"] for s in assembly["sections"] for p in s["paragraphs"]},
        )
        with self.assertRaises(sd.InvalidSlot) as bad_summary:
            sd.validate_slot_output({
                "slot_id": "summary",
                "paragraphs": [{"text": "Unsupported summary.", "evidence_refs": ["KG.N0005"],
                                "paragraph_refs": ["details-01-p01"], "figure_refs": []}],
                "questions": [],
            }, summary_context)
        self.assertEqual(bad_summary.exception.code, "description_derivation_violation")
        # Persist spec and spec-only edit preserving Claim Freeze.
        tenant_id, matter_id, actor = self.seed_matter()
        kg_rev = kgmod.create_kg_revision(self.worker, tenant_id=tenant_id, matter_id=matter_id, kg=kg,
                                         actor_user_id=actor, now=NOW)
        frozen = ct.freeze_claim_revision_db(
            self.worker, tenant_id=tenant_id, matter_id=matter_id, tree=claims, kg=kg,
            actor_user_id=actor, now=NOW,
            gate_checks={
                "detectability": {"claims": [{"claimId": "C1", "score": 0.8, "tag": "wire_api_observable"}]},
                "dividedInfringement": {"singleActorClean": True, "dividedActorsCount": 1},
            },
        )
        spec = sd.persist_spec_revision(
            self.worker, tenant_id=tenant_id, matter_id=matter_id, assembly=assembly,
            claim_revision_id=frozen["revisionId"], actor_user_id=actor, now=NOW,
        )
        edit = sd.edit_spec_revision_db(
            self.worker, tenant_id=tenant_id, matter_id=matter_id,
            base_spec_revision_id=spec["specRevisionId"], plan=result["plan"],
            edits=[{
                "slotId": "details-01",
                "paragraphs": [{
                    "text": "Edited specification paragraph grounded in the shelf mechanism.",
                    "evidenceRefs": ["KG.N0003"], "figureRefs": [], "paragraphRefs": [],
                }],
            }],
            actor_user_id=actor, now=NOW + timedelta(minutes=1),
        )
        self.assertTrue(edit["claimFreezePreserved"])
        self.assertEqual(edit["claimRevisionId"], frozen["revisionId"])
        self.assertEqual(edit["modifiedSlotIds"], ["details-01"])
        self.assertIn("details-02", edit["unaffectedSlotIds"])
        slot_statuses = {
            row["slot_id"]: row["status"] for row in self.admin.execute(
                "SELECT slot_id, status FROM patent.spec_slots WHERE matter_id = %s", (matter_id,)
            ).fetchall()
        }
        self.assertEqual(slot_statuses["details-01"], "needs_reverify")
        self.assertEqual(slot_statuses["details-02"], "accepted")
        claim_row = self.admin.execute(
            "SELECT content_hash, is_frozen FROM patent.claim_revisions WHERE revision_id = %s",
            (frozen["revisionId"],),
        ).fetchone()
        self.assertTrue(claim_row["is_frozen"])
        self.assertEqual(claim_row["content_hash"], frozen["contentHash"])
        self.assertEqual(kg_rev["revisionId"], kgmod.kg_export_gate(
            self.worker, tenant_id, matter_id, actor, NOW)["currentRevisionId"])

    def test_layer1_checks_thresholds_functional_terms_model_hypothesis_and_trace(self):
        kg, claims = self._drafting_fixture()
        log: list = []
        adapter = self._scripted_slot_adapter(log)
        result = sd.draft_specification(adapter, claims, kg)
        assembly = result["assembly"]
        l1 = ver.run_layer1(kg, claims, assembly)
        self.assertTrue(l1["passed"], l1["hardBlocks"])
        self.assertIn("KG.N0006", l1["technicalEffectTrace"])
        self.assertTrue(l1["technicalEffectTrace"]["KG.N0006"])
        trace = l1["evidenceTraceMap"]
        self.assertIn("KG.N0003", trace)
        self.assertIn("C1.E1", trace)
        self.assertIn("details-01-p01", trace)
        # Normalized 5-gram overlap thresholds: warn >=0.30, trigger >=0.50.
        claim_text = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi"
        tokens = claim_text.split()
        claim_ngrams = [" ".join(tokens[i:i + 5]) for i in range(len(tokens) - 4)]
        warn_spec = " ".join(claim_ngrams[:3]) + " filler words between unrelated terms"
        overlap_warn = ver.claim_parroting_overlap([{"id": "C1", "text": claim_text}], warn_spec)
        self.assertGreaterEqual(overlap_warn["score"], 0.30)
        self.assertLess(overlap_warn["score"], 0.50)
        warn_report = ver.run_layer1(kg, [{"id": "C1", "text": claim_text}], {
            **assembly,
            "fullText": assembly["fullText"] + " " + warn_spec,
        })
        self.assertTrue(any(f["code"] == "CLAIM_PARROTING_OVERLAP" and f["severity"] == "warning"
                            for f in warn_report["findings"]))
        trigger_spec = " ".join(claim_ngrams[0:5])
        overlap_trigger = ver.claim_parroting_overlap([{"id": "C1", "text": claim_text}], trigger_spec)
        self.assertGreaterEqual(overlap_trigger["score"], 0.50)
        self.assertTrue(overlap_trigger["triggered"])
        trigger_report = ver.run_layer1(kg, [{"id": "C1", "text": claim_text}], {**assembly, "fullText": trigger_spec})
        self.assertTrue(any(f["code"] == "CLAIM_PARROTING_OVERLAP" and f["severity"] == "hard_block"
                            for f in trigger_report["findings"]))
        # MODEL_HYPOTHESIS refs never ground.
        hyp_assembly = deepcopy(assembly)
        hyp_assembly["sections"][0]["paragraphs"][0]["evidenceRefs"] = ["HYP0001", "KG.N0012"]
        hyp_l1 = ver.run_layer1(kg, claims, hyp_assembly)
        self.assertTrue(any(f["code"] == "MODEL_HYPOTHESIS_REFERENCE" and f["severity"] == "hard_block"
                            for f in hyp_l1["findings"]))
        self.assertTrue(any(f["code"] == "INELIGIBLE_EVIDENCE_REFERENCE" for f in hyp_l1["findings"]))
        self.assertTrue(ver.scan_model_hypothesis_references({"nested": {"provenance": "MODEL_HYPOTHESIS"}}))
        # Unmapped functional term.
        functional_claim = [{
            "id": "C1", "number": 1, "type": "method", "text": "A method comprising: a processor configured to dynamically allocate quantum flux.",
            "isIndependent": True, "parentIds": [], "source": "supplied", "multipleDependent": False,
            "elements": [{"id": "C1.E1", "text": "a processor configured to dynamically allocate quantum flux",
                          "start": 18, "end": 76, "kgNodeIds": ["KG.N0003"]}],
        }]
        unmapped = ver.unmapped_functional_terms(functional_claim, assembly, kg)
        self.assertTrue(unmapped["unmapped"])
        mapped_assembly = deepcopy(assembly)
        mapped_assembly["sections"][-1]["paragraphs"].append({
            "paragraphId": "details-99-p01", "number": "[9999]",
            "text": "The processor dynamically allocate quantum flux using the grounded mechanism.",
            "evidenceRefs": ["KG.N0003"], "figureRefs": [], "paragraphRefs": [],
        })
        mapped = ver.unmapped_functional_terms(functional_claim, mapped_assembly, kg)
        self.assertFalse(mapped["unmapped"])
        # Antecedent/support failure and formatting/length failures.
        bad_claim = [{
            "id": "C1", "number": 1, "type": "method", "text": "A method comprising: a quantum flux capacitor; the widget measures it.",
            "isIndependent": True, "parentIds": [], "source": "supplied", "multipleDependent": False,
            "elements": [{"id": "C1.E1", "text": "a quantum flux capacitor", "start": 18, "end": 41, "kgNodeIds": ["KG.N0003"]}],
        }]
        bad_l1 = ver.run_layer1(kg, bad_claim, {**assembly, "fullText": assembly["fullText"] + " " + "word " * 151},
                                title=" ".join(["Title"] * 16))
        codes = {f["code"] for f in bad_l1["findings"]}
        self.assertIn("CLAIM_SUPPORT_MISSING", codes)
        self.assertIn("ANTECEDENT_MISSING", codes)
        format_assembly = deepcopy(assembly)
        format_assembly["sections"][-1]["paragraphs"][0]["text"] = " ".join(["word"] * 151)
        format_assembly["sections"][-1]["paragraphs"][0]["number"] = "[9999]"
        format_findings = ver.formatting_length_checks(format_assembly, claims, title=" ".join(["T"] * 16))
        format_codes = {f["code"] for f in format_findings}
        self.assertIn("ABSTRACT_TOO_LONG", format_codes)
        self.assertIn("PARAGRAPH_NUMBERING_INVALID", format_codes)
        self.assertIn("TITLE_TOO_LONG", format_codes)
        # Technical effect trace missing.
        no_effect_assembly = deepcopy(assembly)
        for section in no_effect_assembly["sections"]:
            for paragraph in section["paragraphs"]:
                paragraph["evidenceRefs"] = ["KG.N0001"] if paragraph["evidenceRefs"] else []
        effect_findings = ver.run_layer1(kg, claims, no_effect_assembly)["findings"]
        self.assertTrue(any(f["code"] == "TECHNICAL_EFFECT_TRACE_MISSING" for f in effect_findings))

    def test_as_filed_baseline_added_matter_resolution_and_canonical_reports(self):
        baseline_ir = {
            "claims": [{"id": "C1", "elements": [
                {"id": "C1.E1", "text": "a tray catches rolling items"},
                {"id": "C1.E2", "text": "a cushion reduces rolling energy"},
            ]}],
            "specification": {"paragraphs": [
                {"id": "p1", "text": "The tray catches rolling items and the cushion reduces rolling energy."},
            ]},
        }
        digest = ver.baseline_hash(baseline_ir)
        self.assertEqual(len(digest), 64)
        draft_same = deepcopy(baseline_ir)
        same_audit = ver.audit_added_matter(baseline_ir, draft_same)
        self.assertFalse(same_audit["hasAddedMatter"])
        draft_added = deepcopy(baseline_ir)
        draft_added["specification"]["paragraphs"].append({
            "id": "p2", "text": "The apparatus additionally includes a self-levelling gyroscopic stabilizer with laser alignment.",
        })
        draft_added["claims"][0]["elements"].append({
            "id": "C1.E3", "text": "a self-levelling gyroscopic stabilizer with laser alignment",
        })
        added_audit = ver.audit_added_matter(baseline_ir, draft_added)
        self.assertTrue(added_audit["hasAddedMatter"])
        self.assertTrue(any(f["code"] == "ADDED_MATTER" for f in added_audit["findings"]))
        priority_baseline = {"ir": baseline_ir, "priorityClaiming": True}
        blocked_gate = ver.evaluate_priority_export_gate(baseline=priority_baseline, draft=draft_added)
        self.assertTrue(blocked_gate["exportBlocked"])
        self.assertFalse(blocked_gate["exportAllowed"])
        non_priority_gate = ver.evaluate_priority_export_gate(
            baseline={"ir": baseline_ir, "priorityClaiming": False}, draft=draft_added,
        )
        self.assertTrue(non_priority_gate["exportAllowed"])
        resolved_gate = ver.evaluate_priority_export_gate(
            baseline=priority_baseline, draft=draft_added,
            resolution={"decision": "non_priority_new_matter", "practitionerUserId": "prac_1",
                        "reason": "Split into non-priority new matter"},
        )
        self.assertTrue(resolved_gate["exportAllowed"])
        self.assertTrue(resolved_gate["asNonPriorityNewMatter"])
        invalid_gate = ver.evaluate_priority_export_gate(
            baseline=priority_baseline, draft=draft_added,
            resolution={"decision": "non_priority_new_matter", "practitionerUserId": "", "reason": ""},
        )
        self.assertTrue(invalid_gate["exportBlocked"])
        # DB baseline immutable.
        tenant_id, matter_id, actor = self.seed_matter()
        sealed = ver.seal_as_filed_baseline_db(
            self.worker, tenant_id=tenant_id, matter_id=matter_id, kind="provisional",
            ir=baseline_ir, priority_claiming=True, actor_user_id=actor, now=NOW,
        )
        self.assertEqual(sealed["sha256"], ver.baseline_hash(baseline_ir))
        sealed_again = ver.seal_as_filed_baseline_db(
            self.worker, tenant_id=tenant_id, matter_id=matter_id, kind="provisional",
            ir=baseline_ir, priority_claiming=True, actor_user_id=actor, now=NOW,
        )
        self.assertEqual(sealed_again["baselineId"], sealed["baselineId"])
        with self.assertRaises(Exception):
            self.admin.execute("UPDATE patent.as_filed_baselines SET sha256 = %s WHERE baseline_id = %s",
                               ("0" * 64, sealed["baselineId"]))
        with self.assertRaises(Exception):
            self.admin.execute("DELETE FROM patent.as_filed_baselines WHERE baseline_id = %s", (sealed["baselineId"],))
        # Practitioner record requirement for resolution.
        firm_tenant, firm_matter, owner = self.seed_matter(
            kind="firm", owner="firm_owner", firm_practitioner="firm_prac",
            practitioner_jurisdiction="US",
        )
        firm_baseline = ver.seal_as_filed_baseline_db(
            self.worker, tenant_id=firm_tenant, matter_id=firm_matter, kind="priority",
            ir=baseline_ir, priority_claiming=True, actor_user_id=owner, now=NOW,
        )
        draft_hash = ver.baseline_hash(draft_added)
        with self.assertRaises(ver.VerificationError):
            ver.record_added_matter_resolution_db(
                self.worker, tenant_id=firm_tenant, matter_id=firm_matter,
                baseline_id=firm_baseline["baselineId"], draft_hash=draft_hash,
                decision="non_priority_new_matter", reason="Unverified cannot record",
                actor_user_id=owner, jurisdiction="US", now=NOW,
            )
        resolution = ver.record_added_matter_resolution_db(
            self.worker, tenant_id=firm_tenant, matter_id=firm_matter,
            baseline_id=firm_baseline["baselineId"], draft_hash=draft_hash,
            decision="non_priority_new_matter", reason="Verified practitioner split",
            actor_user_id="firm_prac", jurisdiction="US", now=NOW,
        )
        self.assertEqual(resolution["decision"], "non_priority_new_matter")
        resolution_row = self.admin.execute(
            "SELECT decision, practitioner_user_id FROM patent.added_matter_resolutions WHERE resolution_id = %s",
            (resolution["resolutionId"],),
        ).fetchone()
        self.assertEqual(resolution_row, {"decision": "non_priority_new_matter", "practitioner_user_id": "firm_prac"})
        # Canonical review report persisted even blocked, rendered, and lifecycle updated.
        finding = {
            "ruleId": "CLAIM_GROUNDING", "targetId": "C1.E1", "code": "GROUNDING_GAP",
            "severity": "hard_block", "message": "Element is ungrounded.",
        }
        report_run_id = str(uuid4())
        report1 = ver.build_review_report(
            run_id=report_run_id, matter_id=matter_id, round_no=1, stage="CLAIM_FREEZE",
            verdict="BLOCKED", findings=[finding],
            questions=[{"questionId": "q1", "text": "Which evidence supports C1.E1?"}],
            judges=[], disagreements=[], waivers=[], fix_tasks=[],
            escalations=[{"code": "HUMAN_REVIEW", "message": "Blocked run still reports."}],
            evidence_trace_map={"C1.E1": {"kind": "claim_element", "refs": ["KG.N0003"]}},
        )
        self.assertTrue(report1["blocked"])
        self.assertEqual(report1["verdict"], "BLOCKED")
        self.assertEqual(len(report1["reportHash"]), 64)
        self.assertEqual(report1["findings"][0]["signature"],
                         {"ruleId": "CLAIM_GROUNDING", "targetId": "C1.E1", "code": "GROUNDING_GAP"})
        rendered = ver.render_review_report(report1)
        self.assertIn("Review Report — BLOCKED", rendered)
        self.assertIn("CLAIM_GROUNDING / C1.E1 / GROUNDING_GAP", rendered)
        self.assertIn("Which evidence supports C1.E1?", rendered)
        persisted = ver.persist_review_report(
            self.worker, tenant_id=tenant_id, matter_id=matter_id, report=report1,
            actor_user_id=actor, now=NOW,
        )
        self.assertEqual(persisted["reportHash"], report1["reportHash"])
        # Second round resolves the finding and waives a new one.
        lifecycle = ver.update_finding_lifecycle(
            report1["findings"], [], round_no=2, waived_signatures=set(), stale_targets=set(),
        )
        self.assertEqual(lifecycle[0]["status"], "resolved")
        self.assertEqual(lifecycle[0]["resolvedRound"], 2)
        new_finding = {
            "ruleId": "DETECTABILITY", "targetId": "tree", "code": "DETECTABILITY_SOFT_TIER",
            "severity": "soft_block", "message": "Soft detectability waived.",
        }
        waived_signature = "DETECTABILITY|tree|DETECTABILITY_SOFT_TIER"
        lifecycle2 = ver.update_finding_lifecycle(
            report1["findings"], [new_finding], round_no=2,
            waived_signatures={waived_signature}, stale_targets=set(),
        )
        by_sig = {item["signatureKey"]: item for item in lifecycle2}
        self.assertEqual(by_sig["CLAIM_GROUNDING|C1.E1|GROUNDING_GAP"]["status"], "resolved")
        self.assertEqual(by_sig[waived_signature]["status"], "waived")
        report2 = ver.build_review_report(
            run_id=report_run_id, matter_id=matter_id, round_no=2, stage="FIX_LOOP",
            verdict="PASS", findings=lifecycle2, judges=[{
                "judgeId": "judge_struct", "kind": "StructuredJudge", "family": "openai",
                "temperature": 0.0, "rubricVersion": ver.RUBRIC_VERSION,
                "axes": [{"axis": "detectability", "score": 0.8, "band": "pass", "rationale": "observable"}],
            }], disagreements=[], waivers=[{"waiverId": str(uuid4()), "axis": "detectability",
                                            "tier": "detectability_soft", "mode": "A",
                                            "verifiedPractitioner": False, "reason": "audited ack"}],
            evidence_trace_map=report1["evidenceTraceMap"],
        )
        ver.persist_review_report(
            self.worker, tenant_id=tenant_id, matter_id=matter_id, report=report2,
            actor_user_id=actor, now=NOW + timedelta(minutes=1),
        )
        stored_report = self.admin.execute(
            "SELECT stage, verdict, blocked, report_hash, canonical_json FROM patent.review_reports WHERE report_id = %s",
            (persisted["reportId"],),
        ).fetchone()
        self.assertEqual(stored_report["stage"], "CLAIM_FREEZE")
        self.assertTrue(stored_report["blocked"])
        self.assertEqual(stored_report["report_hash"], report1["reportHash"])
        lifecycles = {
            row["signature_key"]: row["status"] for row in self.admin.execute(
                "SELECT signature_key, status FROM patent.review_finding_lifecycles WHERE run_id = %s",
                (report_run_id,),
            ).fetchall()
        }
        self.assertEqual(lifecycles["CLAIM_GROUNDING|C1.E1|GROUNDING_GAP"], "resolved")
        self.assertEqual(lifecycles[waived_signature], "waived")
        with self.assertRaises(Exception):
            self.admin.execute("UPDATE patent.review_reports SET verdict = 'PASS'")

    # ------------------------------------------------------------------
    # Layer 2 rubrics, cross-family judges, waivers and fix loop.
    # ------------------------------------------------------------------
    def test_layer2_all_rubric_axes_and_cross_family_judge_gating(self):
        # Detectability tags and thresholds.
        pass_detect = ver.evaluate_axis_with_judge(
            "detectability",
            {"score": 0.8, "rationale": "observable API", "claims": [
                {"claimId": "C1", "score": 0.72, "tag": "wire_api_observable"},
                {"claimId": "C2", "score": 0.50, "tag": "server_blackbox"},
                {"claimId": "C3", "score": 0.70, "tag": "client_ui_binary"},
            ]}, {}, judge_kind="StructuredJudge",
        )
        self.assertEqual(pass_detect["band"], "pass")
        soft_detect = ver.evaluate_axis_with_judge(
            "detectability",
            {"score": 0.6, "rationale": "soft", "claims": [
                {"claimId": "C1", "score": 0.69, "tag": "mixed"},
            ]}, {}, judge_kind="StructuredJudge",
        )
        self.assertEqual(soft_detect["band"], "soft")
        self.assertEqual(soft_detect["requiresWaiverTier"], "detectability_soft")
        hard_detect = ver.evaluate_axis_with_judge(
            "detectability",
            {"score": 0.9, "rationale": "blackbox", "claims": [
                {"claimId": "C1", "score": 0.95, "tag": "server_blackbox"},
            ]}, {}, judge_kind="StructuredJudge",
        )
        self.assertEqual(hard_detect["band"], "hard")
        low_retained = ver.evaluate_axis_with_judge(
            "detectability",
            {"score": 0.8, "rationale": "retained claim below floor", "claims": [
                {"claimId": "C1", "score": 0.8, "tag": "wire_api_observable"},
                {"claimId": "C2", "score": 0.49, "tag": "wire_api_observable"},
            ]}, {}, judge_kind="StructuredJudge",
        )
        self.assertEqual(low_retained["band"], "hard")
        # Divided infringement hard blocks and Akamai factual basis + judge confirmation.
        self.assertEqual(ver.evaluate_axis_with_judge(
            "divided_infringement", {"score": 0.9, "rationale": "x"},
            {"dividedInfringement": {"singleActorClean": False, "dividedActorsCount": 1}},
            judge_kind="StructuredJudge")["band"], "hard")
        self.assertEqual(ver.evaluate_axis_with_judge(
            "divided_infringement", {"score": 0.9, "rationale": "x"},
            {"dividedInfringement": {"singleActorClean": True, "dividedActorsCount": 2}},
            judge_kind="StructuredJudge")["band"], "hard")
        akamai = {"dividedInfringement": {
            "singleActorClean": True, "dividedActorsCount": 2,
            "akamaiAttribution": {"theory": "direction_control",
                                  "specificationBasis": "spec para 12 describes control", "judgeConfirmed": True},
        }}
        self.assertEqual(ver.evaluate_axis_with_judge(
            "divided_infringement", {"score": 0.9, "rationale": "x"}, akamai,
            judge_kind="StructuredJudge")["band"], "pass")
        no_basis = deepcopy(akamai)
        no_basis["dividedInfringement"]["akamaiAttribution"]["specificationBasis"] = ""
        self.assertEqual(ver.evaluate_axis_with_judge(
            "divided_infringement", {"score": 0.9, "rationale": "x"}, no_basis,
            judge_kind="StructuredJudge")["band"], "hard")
        # Eligibility thresholds + statutory checks.
        for score, expected in ((0.75, "pass"), (0.74, "soft"), (0.60, "soft"), (0.59, "hard")):
            self.assertEqual(ver.evaluate_axis_with_judge(
                "eligibility", {"score": score, "rationale": "x"}, {},
                judge_kind="StructuredJudge")["band"], expected)
        self.assertEqual(ver.evaluate_axis_with_judge(
            "eligibility", {"score": 0.95, "rationale": "business"},
            {"eligibility": {"purelyBusinessMentalMath": True}},
            judge_kind="StructuredJudge")["band"], "hard")
        self.assertEqual(ver.evaluate_axis_with_judge(
            "eligibility", {"score": 0.95, "rationale": "generic processor+memory"},
            {"eligibility": {"practicalApplicationBeyondGeneric": False}},
            judge_kind="StructuredJudge")["band"], "hard")
        self.assertEqual(ver.evaluate_axis_with_judge(
            "eligibility", {"score": 0.95, "rationale": "India 10(4) missing"},
            {"eligibility": {"india10_4StepByStep": False}},
            judge_kind="StructuredJudge")["band"], "hard")
        # Enablement.
        self.assertEqual(ver.evaluate_axis_with_judge(
            "enablement", {"score": 0.75, "rationale": "ok"}, {},
            judge_kind="StructuredJudge")["band"], "pass")
        self.assertEqual(ver.evaluate_axis_with_judge(
            "enablement", {"score": 0.74, "rationale": "low"}, {},
            judge_kind="StructuredJudge")["band"], "hard")
        self.assertEqual(ver.evaluate_axis_with_judge(
            "enablement", {"score": 0.95, "rationale": "unmapped"},
            {"enablement": {"unmappedFunctionalTermsCount": 1}},
            judge_kind="StructuredJudge")["band"], "hard")
        self.assertEqual(ver.evaluate_axis_with_judge(
            "enablement", {"score": 0.95, "rationale": "critical gap"},
            {"enablement": {"criticalUndueExperimentationGaps": 1}},
            judge_kind="StructuredJudge")["band"], "hard")
        self.assertEqual(ver.evaluate_axis_with_judge(
            "enablement", {"score": 0.95, "rationale": "ungrounded"},
            {"enablement": {"ungroundedMechanismElements": ["C1.E1"]}},
            judge_kind="StructuredJudge")["band"], "hard")
        # Anti-parroting & Art. 123(2).
        self.assertEqual(ver.evaluate_axis_with_judge(
            "anti_parroting", {"score": 0.8, "rationale": "grounded"},
            {"antiParroting": {"mechanismBeyondClaimText": True, "overlapScore": 0.2}},
            judge_kind="StructuredJudge")["band"], "pass")
        self.assertEqual(ver.evaluate_axis_with_judge(
            "anti_parroting", {"score": 0.8, "rationale": "no mechanism"},
            {"antiParroting": {"mechanismBeyondClaimText": False}},
            judge_kind="StructuredJudge")["band"], "hard")
        self.assertEqual(ver.evaluate_axis_with_judge(
            "anti_parroting", {"score": 0.8, "rationale": "mech low"},
            {"antiParroting": {"mechanismJudgeScore": 0.74}},
            judge_kind="StructuredJudge")["band"], "hard")
        ungrounded_hard = ver.evaluate_axis_with_judge(
            "anti_parroting", {"score": 0.85, "rationale": "ungrounded"},
            {"antiParroting": {"ungroundedLimitationsCount": 1}},
            judge_kind="StructuredJudge",
        )
        self.assertEqual(ungrounded_hard["band"], "hard")
        prompt = ver.evaluate_axis_with_judge(
            "anti_parroting", {"score": 0.85, "rationale": "needs sign-off"},
            {"antiParroting": {"ungroundedLimitationsCount": 1,
                               "disposition": "PROPOSED_REQUIRING_INVENTOR_SIGN_OFF"}},
            judge_kind="StructuredJudge",
        )
        self.assertEqual(prompt["band"], "hard")
        self.assertTrue(prompt["ratificationPrompt"])
        ratified = ver.evaluate_axis_with_judge(
            "anti_parroting", {"score": 0.85, "rationale": "ratified"},
            {"antiParroting": {"ungroundedLimitationsCount": 1,
                               "disposition": "PROPOSED_REQUIRING_INVENTOR_SIGN_OFF",
                               "inventorRatifiedIntoKg": True}},
            judge_kind="StructuredJudge",
        )
        self.assertEqual(ratified["band"], "pass")

        # Cross-family two-judge panel.
        def make_judge(kind, judge_id, family, score_map, *, temperature=0.0, rubric_version=ver.RUBRIC_VERSION,
                       claims=None, flags=None, fail_axis=None):
            calls = {"n": 0}
            def evaluator(axis, payload):
                calls["n"] += 1
                if axis == fail_axis:
                    raise RuntimeError("model timeout")
                result = {"score": score_map[axis], "rationale": f"{judge_id} rationale for {axis}"}
                if claims is not None:
                    result["claims"] = claims
                if flags is not None:
                    result["flags"] = flags
                return result
            cls = ver.StructuredJudge if kind == "StructuredJudge" else ver.LLMJudge
            return cls(judge_id, f"model-{family}", family, evaluator, rubric_version=rubric_version,
                       temperature=temperature)
        pass_scores = {axis: 0.85 for axis in ver.AXES}
        structured = make_judge("StructuredJudge", "judge_a", "openai", pass_scores,
                                claims=[{"claimId": "C1", "score": 0.8, "tag": "wire_api_observable"}])
        llm = make_judge("LLMJudge", "judge_b", "anthropic", pass_scores,
                         claims=[{"claimId": "C1", "score": 0.82, "tag": "wire_api_observable"}])
        passed = ver.run_layer2([structured, llm], drafter_family="google", payload={
            "detectability": {"claims": [{"claimId": "C1", "score": 0.8, "tag": "wire_api_observable"}]},
            "dividedInfringement": {"singleActorClean": True, "dividedActorsCount": 1},
            "eligibility": {}, "enablement": {"unmappedFunctionalTermsCount": 0},
            "antiParroting": {"overlapScore": 0.0, "mechanismBeyondClaimText": True},
        })
        self.assertEqual(passed["status"], "passed")
        self.assertEqual(len(passed["judgeRecords"]), 2)
        self.assertTrue(all("rationale" in axis for record in passed["judgeRecords"] for axis in record["axes"]))
        # Drafter family exclusion.
        same_family = make_judge("LLMJudge", "judge_c", "google", pass_scores,
                                 claims=[{"claimId": "C1", "score": 0.8, "tag": "wire_api_observable"}])
        excluded = ver.run_layer2([structured, same_family], drafter_family="google", payload={})
        self.assertEqual(excluded["status"], "awaiting_human")
        self.assertEqual(excluded["escalationCode"], "CROSS_FAMILY_VIOLATION")
        # Both judges same family rejected.
        twin = make_judge("LLMJudge", "judge_d", "openai", pass_scores,
                          claims=[{"claimId": "C1", "score": 0.8, "tag": "wire_api_observable"}])
        self.assertEqual(ver.run_layer2([structured, twin], drafter_family="google", payload={})["escalationCode"],
                         "CROSS_FAMILY_VIOLATION")
        # Temperature, rubric pin, missing judge, extra third judge, LLM rationale.
        hot = make_judge("LLMJudge", "judge_hot", "anthropic", pass_scores, temperature=0.2,
                         claims=[{"claimId": "C1", "score": 0.8, "tag": "wire_api_observable"}])
        self.assertEqual(ver.run_layer2([structured, hot], drafter_family="google", payload={})["escalationCode"],
                         "JUDGE_TEMPERATURE_NONZERO")
        old_rubric = make_judge("LLMJudge", "judge_old", "anthropic", pass_scores,
                                rubric_version="old-v0",
                                claims=[{"claimId": "C1", "score": 0.8, "tag": "wire_api_observable"}])
        self.assertEqual(ver.run_layer2([structured, old_rubric], drafter_family="google", payload={})["escalationCode"],
                         "RUBRIC_VERSION_MISMATCH")
        single = ver.run_layer2([structured], drafter_family="google", payload={})
        self.assertEqual(single["status"], "awaiting_human")
        self.assertEqual(single["escalationCode"], "MISSING_JUDGE")
        third = make_judge("LLMJudge", "judge_e", "mistral", pass_scores,
                           claims=[{"claimId": "C1", "score": 0.8, "tag": "wire_api_observable"}])
        self.assertEqual(ver.run_layer2([structured, llm, third], drafter_family="google", payload={})["escalationCode"],
                         "TOO_MANY_JUDGES")
        no_reason = ver.LLMJudge("judge_empty", "m", "anthropic",
                                 lambda axis, payload: {"score": 0.9, "rationale": ""})
        no_reason_result = ver.run_layer2([structured, no_reason], drafter_family="google", payload={})
        self.assertEqual(no_reason_result["status"], "awaiting_human")
        # Disagreement never averages or auto-passes; missing evaluation escalates.
        disagree_scores = {**pass_scores, "eligibility": 0.85}
        other_scores = {**pass_scores, "eligibility": 0.65}
        disagree_a = make_judge("StructuredJudge", "judge_f", "openai", disagree_scores,
                                claims=[{"claimId": "C1", "score": 0.8, "tag": "wire_api_observable"}])
        disagree_b = make_judge("LLMJudge", "judge_g", "anthropic", other_scores,
                                claims=[{"claimId": "C1", "score": 0.8, "tag": "wire_api_observable"}])
        disagreed = ver.run_layer2([disagree_a, disagree_b], drafter_family="google", payload={
            "detectability": {"claims": [{"claimId": "C1", "score": 0.8, "tag": "wire_api_observable"}]},
            "dividedInfringement": {"singleActorClean": True, "dividedActorsCount": 1},
            "eligibility": {}, "enablement": {}, "antiParroting": {"mechanismBeyondClaimText": True},
        })
        self.assertEqual(disagreed["status"], "awaiting_human")
        self.assertEqual(disagreed["escalationCode"], "JUDGE_DISAGREEMENT")
        self.assertTrue(disagreed["disagreements"])
        timeout_judge = make_judge("LLMJudge", "judge_h", "anthropic", pass_scores,
                                   claims=[{"claimId": "C1", "score": 0.8, "tag": "wire_api_observable"}],
                                   fail_axis="enablement")
        timeout = ver.run_layer2([structured, timeout_judge], drafter_family="google", payload={})
        self.assertEqual(timeout["status"], "awaiting_human")
        self.assertEqual(timeout["escalationCode"], "MISSING_JUDGE")
        # Minimum-score gating: both pass scores required; no averaging.
        both_soft = make_judge("LLMJudge", "judge_i", "anthropic", {**pass_scores, "eligibility": 0.65},
                               claims=[{"claimId": "C1", "score": 0.8, "tag": "wire_api_observable"}])
        soft_structured = make_judge("StructuredJudge", "judge_j", "openai", {**pass_scores, "eligibility": 0.62},
                                     claims=[{"claimId": "C1", "score": 0.8, "tag": "wire_api_observable"}])
        soft_panel = ver.run_layer2([soft_structured, both_soft], drafter_family="google", payload={
            "detectability": {"claims": [{"claimId": "C1", "score": 0.8, "tag": "wire_api_observable"}]},
            "dividedInfringement": {"singleActorClean": True, "dividedActorsCount": 1},
            "eligibility": {}, "enablement": {}, "antiParroting": {"mechanismBeyondClaimText": True},
        })
        self.assertEqual(soft_panel["status"], "soft_tier")
        self.assertEqual(soft_panel["axes"]["eligibility"]["band"], "soft")

    def test_waiver_authority_postgres_and_audit(self):
        # Mode A personal tenant.
        personal_tenant, personal_matter, inventor = self.seed_matter()
        with self.worker.transaction():
            kgmod.set_tenant_context(self.worker, personal_tenant, inventor, NOW)
            row = kgmod._one(
                self.worker,
                """SELECT waiver_id, mode, verified_practitioner, authority_action_id
                     FROM patent.record_soft_tier_waiver(NULL, %s, 'detectability', 'detectability_soft', 'US', %s, '{}'::jsonb, %s)""",
                (personal_matter, "Inventor acknowledged soft detectability", NOW.isoformat()),
            )
            self.assertEqual(row["mode"], "A")
            self.assertFalse(row["verified_practitioner"])
            self.assertIsNone(row["authority_action_id"])
        with self.assertRaises(Exception) as legal:
            with self.worker.transaction():
                kgmod.set_tenant_context(self.worker, personal_tenant, inventor, NOW)
                kgmod._one(
                    self.worker,
                    """SELECT * FROM patent.record_soft_tier_waiver(NULL, %s, 'eligibility_101_3k', 'eligibility_101_3k_soft', 'US', %s, '{}'::jsonb, %s)""",
                    (personal_matter, "Mode A legal waiver", NOW.isoformat()),
                )
        self.assertIn("mode_a_legal_waiver_forbidden", str(legal.exception))
        with self.assertRaises(Exception) as hard:
            with self.worker.transaction():
                kgmod.set_tenant_context(self.worker, personal_tenant, inventor, NOW)
                kgmod._one(
                    self.worker,
                    """SELECT * FROM patent.record_soft_tier_waiver(NULL, %s, 'detectability', 'detectability_hard', 'US', %s, '{}'::jsonb, %s)""",
                    (personal_matter, "Hard block cannot be waived", NOW.isoformat()),
                )
        self.assertIn("hard_block_not_waivable", str(hard.exception))
        # Mode B firm with verified practitioner, tenant owner, and unverified member.
        firm_tenant, firm_matter, owner = self.seed_matter(
            kind="firm", owner="firm_owner", firm_practitioner="firm_prac",
            practitioner_jurisdiction="US", practitioner_expires=NOW + timedelta(days=5),
        )
        expires = NOW + timedelta(days=5)
        self.admin.execute(
            """INSERT INTO patent.tenant_members (tenant_id, user_id, org_role, created_at)
               VALUES (%s, 'unverified_member', 'member', %s) ON CONFLICT DO NOTHING""",
            (firm_tenant, NOW.isoformat()),
        )
        self.admin.execute(
            """INSERT INTO patent.matter_members
                 (tenant_id, matter_id, user_id, role, is_external_guest, granted_by_user_id, created_at)
               VALUES (%s, %s, 'unverified_member', 'inventor_attester', false, %s, %s)""",
            (firm_tenant, firm_matter, owner, NOW.isoformat()),
        )
        # Owner (tenant_owner) cannot waive legal-risk soft tier.
        with self.assertRaises(Exception) as owner_error:
            with self.worker.transaction():
                kgmod.set_tenant_context(self.worker, firm_tenant, owner, NOW)
                kgmod._one(
                    self.worker,
                    """SELECT * FROM patent.record_soft_tier_waiver(NULL, %s, 'eligibility_101_3k', 'eligibility_101_3k_soft', 'US', %s, '{}'::jsonb, %s)""",
                    (firm_matter, "Owner legal waiver", NOW.isoformat()),
                )
        self.assertIn("tenant_owner_forbidden", str(owner_error.exception))
        # Unverified member cannot waive legal-risk soft tier.
        with self.assertRaises(Exception) as unverified_error:
            with self.worker.transaction():
                kgmod.set_tenant_context(self.worker, firm_tenant, "unverified_member", NOW)
                kgmod._one(
                    self.worker,
                    """SELECT * FROM patent.record_soft_tier_waiver(NULL, %s, 'eligibility_101_3k', 'eligibility_101_3k_soft', 'US', %s, '{}'::jsonb, %s)""",
                    (firm_matter, "Unverified legal waiver", NOW.isoformat()),
                )
        self.assertIn("verified_practitioner_required", str(unverified_error.exception))
        # Verified US practitioner can waive legal-risk soft tier with reasoned audit.
        with self.worker.transaction():
            kgmod.set_tenant_context(self.worker, firm_tenant, "firm_prac", NOW)
            legal_row = kgmod._one(
                self.worker,
                """SELECT waiver_id, mode, verified_practitioner, authority_action_id
                     FROM patent.record_soft_tier_waiver(NULL, %s, 'eligibility_101_3k', 'eligibility_101_3k_soft', 'US', %s, %s, %s)""",
                (firm_matter, "Practitioner reasoned legal waiver", Jsonb({"claimId": "C1"}), NOW.isoformat()),
            )
            self.assertEqual(legal_row["mode"], "B")
            self.assertTrue(legal_row["verified_practitioner"])
            self.assertIsNotNone(legal_row["authority_action_id"])
        # Wrong jurisdiction fails.
        with self.assertRaises(Exception) as jurisdiction_error:
            with self.worker.transaction():
                kgmod.set_tenant_context(self.worker, firm_tenant, "firm_prac", NOW)
                kgmod._one(
                    self.worker,
                    """SELECT * FROM patent.record_soft_tier_waiver(NULL, %s, 'eligibility_101_3k', 'eligibility_101_3k_soft', 'IN', %s, '{}'::jsonb, %s)""",
                    (firm_matter, "Wrong jurisdiction waiver", NOW.isoformat()),
                )
        self.assertIn("verified_practitioner_required", str(jurisdiction_error.exception))
        # Expired verification fails (clock injection).
        with self.assertRaises(Exception) as expiry_error:
            with self.worker.transaction():
                kgmod.set_tenant_context(self.worker, firm_tenant, "firm_prac", expires + timedelta(minutes=1))
                kgmod._one(
                    self.worker,
                    """SELECT * FROM patent.record_soft_tier_waiver(NULL, %s, 'eligibility_101_3k', 'eligibility_101_3k_soft', 'US', %s, '{}'::jsonb, %s)""",
                    (firm_matter, "Expired waiver", (expires + timedelta(minutes=1)).isoformat()),
                )
        self.assertIn("verified_practitioner_required", str(expiry_error.exception))
        # Mode B detectability soft allowed for unverified inventor attester ack, and verified practitioner.
        with self.worker.transaction():
            kgmod.set_tenant_context(self.worker, firm_tenant, "unverified_member", NOW)
            det_row = kgmod._one(
                self.worker,
                """SELECT waiver_id, mode, verified_practitioner FROM patent.record_soft_tier_waiver(NULL, %s, 'detectability', 'detectability_soft', 'US', %s, '{}'::jsonb, %s)""",
                (firm_matter, "Inventor attester detectability acknowledgment", NOW.isoformat()),
            )
            self.assertEqual(det_row["mode"], "B")
            self.assertFalse(det_row["verified_practitioner"])
        stored = self.admin.execute(
            "SELECT axis, tier, mode, verified_practitioner, reason FROM patent.verification_waivers WHERE waiver_id = %s",
            (legal_row["waiver_id"],),
        ).fetchone()
        self.assertEqual(stored["axis"], "eligibility_101_3k")
        self.assertTrue(stored["verified_practitioner"])
        self.assertIn("reasoned", stored["reason"])
        action = self.admin.execute(
            "SELECT action_type, actor_user_id FROM patent.practitioner_authority_actions WHERE action_id = %s",
            (legal_row["authority_action_id"],),
        ).fetchone()
        self.assertEqual(action, {"action_type": "legal_risk_soft_tier_waiver", "actor_user_id": "firm_prac"})
        with self.assertRaises(Exception):
            self.admin.execute("DELETE FROM patent.verification_waivers")
        self.assertIsNotNone(self.admin.execute(
            "SELECT 1 FROM patent.audit_events WHERE event_type = 'verification_soft_tier_waiver' AND subject_id = %s",
            (str(legal_row["waiver_id"]),),
        ).fetchone())

    # ------------------------------------------------------------------
    # Loop tests: real Postgres, frozen claim hash and judge adapters.
    # ------------------------------------------------------------------
    def _loop_fixture(self, *, firm=False):
        if firm:
            tenant_id, matter_id, actor = self.seed_matter(
                kind="firm", owner="firm_owner", firm_practitioner="firm_prac",
                practitioner_jurisdiction="US",
            )
            freeze_actor = "firm_prac"
        else:
            tenant_id, matter_id, actor = self.seed_matter()
            freeze_actor = actor
        kg, ids = self.build_full_kg()
        kg_rev = kgmod.create_kg_revision(
            self.worker, tenant_id=tenant_id, matter_id=matter_id, kg=kg,
            actor_user_id=freeze_actor if firm else actor, now=NOW,
        )
        claims_tree = ct.generate_claim_tree(kg)["tree"]
        frozen = ct.freeze_claim_revision_db(
            self.worker, tenant_id=tenant_id, matter_id=matter_id, tree=claims_tree, kg=kg,
            actor_user_id=freeze_actor, now=NOW,
            gate_checks={
                "detectability": {"claims": [{"claimId": "C1", "score": 0.8, "tag": "wire_api_observable"}]},
                "dividedInfringement": {"singleActorClean": True, "dividedActorsCount": 1},
            },
        )
        return tenant_id, matter_id, freeze_actor, kg, claims_tree, frozen

    def _spec_fixture(self, kg):
        # Build a passing slot drafting result for loop tests.
        claims_result = ct.generate_claim_tree(kg)
        log: list = []
        # Use a local adapter that paraphrases and links each element's first KG node.
        class Adapter:
            def slot(self, context, *, retry):
                slot_id = context["slot_id"]
                kind = context["kind"]
                if kind in ("summary", "abstract"):
                    first = context["description"][0]
                    return {"slot_id": slot_id, "questions": [], "paragraphs": [{
                        "text": f"Summary derived from accepted paragraph {first['paragraphId']}.",
                        "evidence_refs": list(first["evidenceRefs"]),
                        "figure_refs": [], "paragraph_refs": [first["paragraphId"]],
                    }]}
                if kind == "background":
                    entry = next((e for e in context["evidence"] if e["type"] in ("FIELD", "PROBLEM")),
                                 context["evidence"][0])
                    return {"slot_id": slot_id, "questions": [], "paragraphs": [{
                        "text": KgClaimsVerifyTests._paraphrase(entry["description"]),
                        "evidence_refs": [entry["id"]], "figure_refs": [], "paragraph_refs": [],
                    }]}
                element_id = context["element_ids"][0]
                claim = next(c for c in context["claims"] if any(e["id"] == element_id for e in c["elements"]))
                element = next(e for e in claim["elements"] if e["id"] == element_id)
                linked = element["kgNodeIds"][0]
                entry = next(e for e in context["evidence"] if e["id"] == linked)
                return {"slot_id": slot_id, "questions": [], "paragraphs": [{
                    "text": KgClaimsVerifyTests._paraphrase(entry["description"]),
                    "evidence_refs": [linked], "figure_refs": [], "paragraph_refs": [],
                }]}
        result = sd.draft_specification(Adapter(), claims_tree := claims_result["tree"], kg)
        return claims_tree, result["assembly"]

    def _failing_judge(self, axis_scores_by_call, *, family="openai", kind="StructuredJudge",
                       claims=None, flags=None):
        # axis_scores_by_call: dict axis -> list of (score, extra) per call or single value.
        state = {"calls": {}}
        def evaluator(axis, payload):
            count = state["calls"].get(axis, 0) + 1
            state["calls"][axis] = count
            mapping = axis_scores_by_call.get(axis, 0.85)
            if isinstance(mapping, list):
                value = mapping[min(count - 1, len(mapping) - 1)]
            else:
                value = mapping
            if isinstance(value, tuple):
                score, extra = value
            else:
                score, extra = value, {}
            result = {"score": score, "rationale": f"{family}-{kind} rationale axis={axis} call={count}"}
            if isinstance(extra, dict):
                result.update(extra)
            if claims is not None:
                result["claims"] = claims
                result.setdefault("rationale", f"{family} rationale")
            if flags is not None:
                result["flags"] = flags
            return result
        cls = ver.StructuredJudge if kind == "StructuredJudge" else ver.LLMJudge
        return cls(f"{kind}_{family}", f"model-{family}", family, evaluator)

    def _repair_adapter(self, edits_log=None, *, mutate_claims=False, edit_slot="details-01"):
        class Repair:
            def __init__(self):
                self.counter = 0
                self.contexts = []
            def repair(self, context, *, round_no):
                self.contexts.append(deepcopy(context))
                self.counter += 1
                assembly = context["assembly"]
                section = next(s for s in assembly["sections"] if s["slotId"] == edit_slot)
                original = section["paragraphs"][0]
                new_text = original["text"] + f" iterative refinement marker {self.counter}."
                patch = {"edits": [{"slotId": edit_slot, "paragraphs": [{
                    "text": new_text,
                    "evidenceRefs": list(original["evidenceRefs"]),
                    "figureRefs": list(original.get("figureRefs", [])),
                    "paragraphRefs": list(original.get("paragraphRefs", [])),
                }]}]}
                if mutate_claims:
                    patch["claims"] = {"schemaVersion": "claim-tree-v1", "claims": []}
                if edits_log is not None:
                    edits_log.append({"round": round_no, "patch": deepcopy(patch)})
                return patch
        return Repair()

    def _noop_repair_adapter(self):
        class Noop:
            def repair(self, context, *, round_no):
                assembly = context["assembly"]
                section = next(s for s in assembly["sections"] if s["slotId"] == "details-01")
                paragraph = section["paragraphs"][0]
                return {"edits": [{"slotId": "details-01", "paragraphs": [{
                    "text": paragraph["text"],
                    "evidenceRefs": list(paragraph["evidenceRefs"]),
                    "figureRefs": list(paragraph.get("figureRefs", [])),
                    "paragraphRefs": list(paragraph.get("paragraphRefs", [])),
                }]}]}
        return Noop()

    def test_layer2_fix_loop_pass_round_three_typed_fixes_and_preserved_blocks(self):
        tenant_id, matter_id, actor, kg, claims_tree, frozen = self._loop_fixture()
        _, assembly = self._spec_fixture(kg)
        # Judges return eligibility soft in call 1, anti-parroting hard in call 2, pass in call 3.
        structured = self._failing_judge({
            "eligibility": [(0.65, {}), (0.85, {}), (0.85, {})],
            "anti_parroting": [(0.85, {}), (0.85, {"mechanismScore": 0.60}), (0.85, {})],
        }, family="openai", kind="StructuredJudge",
            claims=[{"claimId": "C1", "score": 0.80, "tag": "wire_api_observable"}])
        llm = self._failing_judge({
            "eligibility": [(0.64, {}), (0.86, {}), (0.86, {})],
            "anti_parroting": [(0.86, {}), (0.86, {"mechanismScore": 0.61}), (0.86, {})],
        }, family="anthropic", kind="LLMJudge",
            claims=[{"claimId": "C1", "score": 0.82, "tag": "wire_api_observable"}])
        edits: list = []
        repair = self._repair_adapter(edits)
        result = ver.run_verification_loop(
            tenant_id=tenant_id, matter_id=matter_id, claims=claims_tree, kg=kg,
            assembly=assembly, drafter_family="google", judges=[structured, llm],
            repair_adapter=repair, conn=self.worker, actor_user_id=actor, now=NOW,
            claim_revision_id=frozen["revisionId"], baseline=None,
        )
        self.assertEqual(result["status"], "passed", result["latestReport"])
        self.assertEqual(result["rounds"], 3)
        self.assertIsNone(result["escalationCode"])
        self.assertEqual(result["frozenClaimHash"], frozen["contentHash"])
        self.assertIsNotNone(result["latestReport"])
        self.assertEqual(result["latestReport"]["verdict"], "PASS")
        self.assertEqual(result["specRevisionId"], result["specRevisionId"])
        # Round rows, judge records and typed fix classes persisted.
        rounds = self.admin.execute(
            "SELECT round_no, verdict, fix_tasks, judge_records, spec_hash FROM patent.verification_rounds WHERE run_id = %s ORDER BY round_no",
            (result["runId"],),
        ).fetchall()
        self.assertEqual(len(rounds), 3)
        round1_tasks = rounds[0]["fix_tasks"]
        self.assertTrue(any(task["fixClass"] == "ELIGIBILITY_EVIDENCE" for task in round1_tasks))
        round2_tasks = rounds[1]["fix_tasks"]
        self.assertTrue(any(task["fixClass"] == "SPEC_SUPPORT" for task in round2_tasks))
        self.assertEqual(rounds[2]["verdict"], "PASS")
        self.assertEqual(len(rounds[2]["judge_records"]), 2)
        self.assertTrue(all(any("rationale" in axis for axis in rec["axes"]) for rec in rounds[2]["judge_records"]))
        # Accepted unaffected block preserved; only edited slot changed across rounds.
        original_background = next(
            s for s in assembly["sections"] if s["slotId"] == "background"
        )["paragraphs"][0]["text"]
        final_background = next(
            s for s in result["assembly"]["sections"] if s["slotId"] == "background"
        )["paragraphs"][0]["text"]
        self.assertEqual(original_background, final_background)
        final_details = next(
            s for s in result["assembly"]["sections"] if s["slotId"] == "details-01"
        )["paragraphs"][0]["text"]
        self.assertIn("iterative refinement marker", final_details)
        # Frozen claim revision untouched in DB.
        frozen_row = self.admin.execute(
            "SELECT content_hash, is_frozen, claim_tree FROM patent.claim_revisions WHERE revision_id = %s",
            (frozen["revisionId"],),
        ).fetchone()
        self.assertTrue(frozen_row["is_frozen"])
        self.assertEqual(frozen_row["content_hash"], frozen["contentHash"])
        run_row = self.admin.execute(
            "SELECT status, current_round, report_id, escalation_code FROM patent.verification_runs WHERE run_id = %s",
            (result["runId"],),
        ).fetchone()
        self.assertEqual(run_row["status"], "passed")
        self.assertEqual(run_row["current_round"], 3)
        self.assertIsNotNone(run_row["report_id"])
        # Final report contains judges, rationales, scores and full trace map.
        latest_report = self.admin.execute(
            "SELECT report, report_hash FROM patent.review_reports WHERE report_id = %s",
            (run_row["report_id"],),
        ).fetchone()
        stored = latest_report["report"]
        self.assertEqual(stored["verdict"], "PASS")
        self.assertEqual(len(stored["judges"]), 2)
        self.assertTrue(all(judge["axes"] for judge in stored["judges"]))
        self.assertIn("KG.N0001", stored["evidenceTraceMap"])

    def test_layer2_loop_escalations_waiver_and_no_direct_frozen_claim_edits(self):
        tenant_id, matter_id, actor, kg, claims_tree, frozen = self._loop_fixture()
        _, assembly = self._spec_fixture(kg)
        pass_claims = [{"claimId": "C1", "score": 0.80, "tag": "wire_api_observable"}]
        # Judge disagreement escalates awaiting_human.
        a = self._failing_judge({"eligibility": 0.85}, family="openai", kind="StructuredJudge", claims=pass_claims)
        b = self._failing_judge({"eligibility": 0.65}, family="anthropic", kind="LLMJudge", claims=pass_claims)
        disagreement = ver.run_verification_loop(
            tenant_id=tenant_id, matter_id=matter_id, claims=claims_tree, kg=kg,
            assembly=assembly, drafter_family="google", judges=[a, b],
            repair_adapter=self._repair_adapter(), conn=self.worker, actor_user_id=actor, now=NOW,
            claim_revision_id=frozen["revisionId"],
        )
        self.assertEqual(disagreement["status"], "awaiting_human")
        self.assertEqual(disagreement["escalationCode"], "JUDGE_DISAGREEMENT")
        self.assertEqual(disagreement["latestReport"]["verdict"], "AWAITING_HUMAN")
        self.assertTrue(disagreement["latestReport"]["disagreements"])
        # Missing judge escalates.
        missing = ver.run_verification_loop(
            tenant_id=tenant_id, matter_id=matter_id, claims=claims_tree, kg=kg,
            assembly=assembly, drafter_family="google", judges=[a],
            conn=self.worker, actor_user_id=actor, now=NOW,
            claim_revision_id=frozen["revisionId"],
        )
        self.assertEqual(missing["status"], "awaiting_human")
        self.assertEqual(missing["escalationCode"], "MISSING_JUDGE")
        # Ratification prompt escalates.
        rat_a = self._failing_judge({}, family="openai", kind="StructuredJudge", claims=pass_claims)
        rat_b = self._failing_judge({"anti_parroting": (0.85, {"flags": {"ungroundedLimitationsCount": 1}})},
                                    family="anthropic", kind="LLMJudge", claims=pass_claims)
        ratification = ver.run_verification_loop(
            tenant_id=tenant_id, matter_id=matter_id, claims=claims_tree, kg=kg,
            assembly=assembly, drafter_family="google", judges=[rat_a, rat_b],
            conn=self.worker, actor_user_id=actor, now=NOW,
            claim_revision_id=frozen["revisionId"],
            payload_overrides={"antiParroting": {
                "ungroundedLimitationsCount": 0,
                "disposition": "PROPOSED_REQUIRING_INVENTOR_SIGN_OFF",
                "inventorRatifiedIntoKg": False,
            }},
        )
        self.assertEqual(ratification["status"], "awaiting_human")
        self.assertEqual(ratification["escalationCode"], "RATIFICATION_REQUIRED")
        # No-op repair revision rejected and escalates NO_PROGRESS.
        hard_a = self._failing_judge({"eligibility": 0.40}, family="openai", kind="StructuredJudge", claims=pass_claims)
        hard_b = self._failing_judge({"eligibility": 0.42}, family="anthropic", kind="LLMJudge", claims=pass_claims)
        noop = ver.run_verification_loop(
            tenant_id=tenant_id, matter_id=matter_id, claims=claims_tree, kg=kg,
            assembly=assembly, drafter_family="google", judges=[hard_a, hard_b],
            repair_adapter=self._noop_repair_adapter(), conn=self.worker, actor_user_id=actor,
            now=NOW, claim_revision_id=frozen["revisionId"],
        )
        self.assertEqual(noop["status"], "awaiting_human")
        self.assertEqual(noop["escalationCode"], "NO_PROGRESS")
        self.assertEqual(noop["latestReport"]["verdict"], "AWAITING_HUMAN")
        # Recurring blocker (same signature in 2 rounds) escalates.
        rec_a = self._failing_judge({"eligibility": 0.40}, family="openai", kind="StructuredJudge", claims=pass_claims)
        rec_b = self._failing_judge({"eligibility": 0.42}, family="anthropic", kind="LLMJudge", claims=pass_claims)
        recurring = ver.run_verification_loop(
            tenant_id=tenant_id, matter_id=matter_id, claims=claims_tree, kg=kg,
            assembly=assembly, drafter_family="google", judges=[rec_a, rec_b],
            repair_adapter=self._repair_adapter(), conn=self.worker, actor_user_id=actor,
            now=NOW, claim_revision_id=frozen["revisionId"],
        )
        self.assertEqual(recurring["status"], "awaiting_human")
        self.assertEqual(recurring["escalationCode"], "RECURRING_BLOCKER")
        self.assertEqual(recurring["rounds"], 2)
        # Round cap exhaustion with different blocker each round.
        cap_a = self._failing_judge({
            "eligibility": [0.40, 0.85, 0.85],
            "enablement": [0.85, 0.50, 0.85],
            "anti_parroting": [0.85, 0.85, (0.85, {"mechanismScore": 0.50})],
        }, family="openai", kind="StructuredJudge", claims=pass_claims)
        cap_b = self._failing_judge({
            "eligibility": [0.42, 0.86, 0.86],
            "enablement": [0.86, 0.52, 0.86],
            "anti_parroting": [0.86, 0.86, (0.86, {"mechanismScore": 0.51})],
        }, family="anthropic", kind="LLMJudge", claims=pass_claims)
        cap = ver.run_verification_loop(
            tenant_id=tenant_id, matter_id=matter_id, claims=claims_tree, kg=kg,
            assembly=assembly, drafter_family="google", judges=[cap_a, cap_b],
            repair_adapter=self._repair_adapter(), conn=self.worker, actor_user_id=actor,
            now=NOW, claim_revision_id=frozen["revisionId"],
        )
        self.assertEqual(cap["status"], "awaiting_human")
        self.assertEqual(cap["escalationCode"], "ROUND_CAP_EXHAUSTED")
        self.assertEqual(cap["rounds"], 3)
        # Cost cap exhaustion.
        cost_a = self._failing_judge({"eligibility": 0.40}, family="openai", kind="StructuredJudge", claims=pass_claims)
        cost_b = self._failing_judge({"eligibility": 0.42}, family="anthropic", kind="LLMJudge", claims=pass_claims)
        cost = ver.run_verification_loop(
            tenant_id=tenant_id, matter_id=matter_id, claims=claims_tree, kg=kg,
            assembly=assembly, drafter_family="google", judges=[cost_a, cost_b],
            repair_adapter=self._repair_adapter(), conn=self.worker, actor_user_id=actor,
            now=NOW, claim_revision_id=frozen["revisionId"],
            cost_cap=0.15, judge_cost=0.1, repair_cost=0.1,
        )
        self.assertEqual(cost["status"], "awaiting_human")
        self.assertEqual(cost["escalationCode"], "COST_CAP_EXHAUSTED")
        # Direct model edits to frozen claims are rejected and recorded.
        mut_repair = self._repair_adapter(mutate_claims=True)
        mut_a = self._failing_judge({"eligibility": [(0.40, {}), (0.85, {})]},
                                    family="openai", kind="StructuredJudge", claims=pass_claims)
        mut_b = self._failing_judge({"eligibility": [(0.42, {}), (0.86, {})]},
                                    family="anthropic", kind="LLMJudge", claims=pass_claims)
        mutating = ver.run_verification_loop(
            tenant_id=tenant_id, matter_id=matter_id, claims=claims_tree, kg=kg,
            assembly=assembly, drafter_family="google", judges=[mut_a, mut_b],
            repair_adapter=mut_repair, conn=self.worker, actor_user_id=actor,
            now=NOW, claim_revision_id=frozen["revisionId"],
        )
        self.assertEqual(mutating["status"], "passed")
        rejection = self.admin.execute(
            """SELECT 1 FROM patent.review_reports
                WHERE run_id = %s AND report::text LIKE '%%FROZEN_CLAIM_MUTATION_REJECTED%%' LIMIT 1""",
            (mutating["runId"],),
        ).fetchone()
        self.assertIsNotNone(rejection)
        frozen_row = self.admin.execute(
            "SELECT content_hash FROM patent.claim_revisions WHERE revision_id = %s",
            (frozen["revisionId"],),
        ).fetchone()
        self.assertEqual(frozen_row["content_hash"], frozen["contentHash"])
        # Waiver recorded through Postgres authority RPC and reflected in canonical report.
        firm_tenant, firm_matter, practitioner, firm_kg, firm_claims, firm_frozen = self._loop_fixture(firm=True)
        _, firm_assembly = self._spec_fixture(firm_kg)
        soft_a = self._failing_judge({"eligibility": 0.65}, family="openai", kind="StructuredJudge", claims=pass_claims)
        soft_b = self._failing_judge({"eligibility": 0.64}, family="anthropic", kind="LLMJudge", claims=pass_claims)
        waived = ver.run_verification_loop(
            tenant_id=firm_tenant, matter_id=firm_matter, claims=firm_claims, kg=firm_kg,
            assembly=firm_assembly, drafter_family="google", judges=[soft_a, soft_b],
            conn=self.worker, actor_user_id=practitioner, now=NOW,
            claim_revision_id=firm_frozen["revisionId"],
            waiver_requests=[{
                "axis": "eligibility_101_3k", "tier": "eligibility_101_3k_soft",
                "jurisdiction": "US", "reason": "Verified practitioner eligibility soft-tier waiver",
                "details": {"axis": "eligibility"}, "actorUserId": practitioner,
            }],
        )
        self.assertEqual(waived["status"], "passed", waived["latestReport"])
        self.assertTrue(waived["latestReport"]["waivers"])
        waiver_row = self.admin.execute(
            "SELECT axis, tier, mode, verified_practitioner, reason FROM patent.verification_waivers WHERE run_id = %s",
            (waived["runId"],),
        ).fetchone()
        self.assertEqual(waiver_row["axis"], "eligibility_101_3k")
        self.assertTrue(waiver_row["verified_practitioner"])
        self.assertEqual(waiver_row["mode"], "B")
        report_waiver = waived["latestReport"]["waivers"][0]
        self.assertEqual(report_waiver["waiverId"], str(waiver_row and self.admin.execute(
            "SELECT waiver_id FROM patent.verification_waivers WHERE run_id = %s", (waived["runId"],)
        ).fetchone()["waiver_id"]))

    def test_rls_cross_tenant_denial_on_new_tables(self):
        tenant_a, matter_a, actor_a = self.seed_matter()
        tenant_b, matter_b, actor_b = self.seed_matter()
        kg, _ = self.build_full_kg()
        rev = kgmod.create_kg_revision(self.worker, tenant_id=tenant_a, matter_id=matter_a, kg=kg,
                                       actor_user_id=actor_a, now=NOW)
        # Worker role under tenant B context cannot read tenant A revisions or write cross-tenant.
        with self.web.transaction():
            kgmod.set_tenant_context(self.web, tenant_b, actor_b, NOW)
            rows = self.web.execute(
                "SELECT revision_id FROM patent.kg_revisions WHERE revision_id = %s", (rev["revisionId"],),
            ).fetchall()
            self.assertEqual(rows, [])
        with self.assertRaises(Exception):
            with self.web.transaction():
                kgmod.set_tenant_context(self.web, tenant_b, actor_b, NOW)
                self.web.execute(
                    """INSERT INTO patent.kg_audit_events
                         (tenant_id, matter_id, event_type, actor_user_id, details, created_at)
                       VALUES (%s, %s, 'forged', %s, '{}'::jsonb, %s)""",
                    (tenant_a, matter_a, actor_b, NOW.isoformat()),
                )
        # Unscoped runtime reads return zero rows.
        unscoped = self.worker.execute("SELECT revision_id FROM patent.kg_revisions").fetchall()
        self.assertEqual(unscoped, [])


if __name__ == "__main__":
    unittest.main()
