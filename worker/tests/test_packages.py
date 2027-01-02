"""Real-Postgres + Python tests for Tier-1 filing packages, fees, deadlines and immutability."""

from __future__ import annotations

import copy
import hashlib
import json
import os
import sys
import unittest
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

import psycopg
from psycopg import sql
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "worker"))
from patent_worker import dual_docx, packages  # noqa: E402

ADMIN_URL = os.getenv("PATENT_TEST_ADMIN_DATABASE_URL")
NOW = datetime(2026, 3, 1, tzinfo=timezone.utc)


def base_ir(**overrides):
    payload = {
        "title": "Imaginary tabletop moon sorter",
        "abstract": "An imaginary tray catches felt pieces and stops them at a cushioned edge.",
        "sections": [
            {
                "id": "SEC.BACKGROUND",
                "heading": "Background",
                "kind": "background",
                "paragraphs": [{"id": "P.0001", "text": "A toy ramp feeds a felt piece into a tray (102)."}],
            },
            {
                "id": "SEC.DETAILS",
                "heading": "Detailed Description",
                "kind": "details",
                "paragraphs": [{"id": "P.0002", "text": "The tray edge includes a felt stop (104)."}],
            },
        ],
        "claims": [
            {
                "id": "CL.1",
                "number": 1,
                "text": "A toy with a striped ramp.",
                "elements": [{"id": "C1.E1", "text": "a striped ramp"}],
            }
        ],
        "references": [{"term": "tray", "numeral": 102}, {"term": "felt stop", "numeral": 104}],
        "applicant": {"name": "Synthetic Applicant", "nationality": "IN", "address": "1 Example Road"},
        "inventors": [{"name": "Synthetic Inventor", "residence": "1 Example Road", "nationality": "IN"}],
        "filing_date": "2026-02-01",
        "priority": {"date": "2026-02-01", "country": "IN"},
        "ids_references": [{"citation": "US-0000000-A1", "name": "Synthetic Reference"}],
        "sheet_count": 35,
    }
    payload.update(overrides)
    return payload


def cleared_gate(**extra):
    payload = {"cleared": True, "gates": {"ffl": "cleared", "entity": "verified"}, "blockedReasons": []}
    payload.update(extra)
    return payload


def indian_entity(**extra):
    payload = {
        "jurisdiction": "IN",
        "entityType": "startup",
        "proofStatus": "verified",
        "proofExpiresAt": "2026-12-31T00:00:00Z",
        "proofReference": "DPIIT-SYNTHETIC-0001",
    }
    payload.update(extra)
    return payload


def us_entity(**extra):
    payload = {
        "jurisdiction": "US",
        "entityType": "small",
        "proofStatus": "verified",
        "proofExpiresAt": "2026-12-31T00:00:00Z",
        "proofReference": "USPTO-SYNTHETIC-SMALL-0001",
    }
    payload.update(extra)
    return payload


class PackagePureTests(unittest.TestCase):
    def test_india_fee_schedule_worst_case_and_verified_tiers_with_surcharges(self):
        ir = dual_docx.CanonicalIR.model_validate(
            base_ir(
                sheet_count=35,
                claims=[
                    {
                        "id": f"CL.{n}",
                        "number": n,
                        "text": f"Claim {n}.",
                        "parent_nums": [1] if n > 1 else [],
                    }
                    for n in range(1, 13)
                ],
            )
        )
        estimate = packages.estimate_india_fees(
            ir,
            "IN_COMPLETE",
            indian_entity(optInEarlyPublication=True, optInExpeditedExam=True, foreignFilingPermitRequired=True),
            cleared_gate(),
            NOW,
        )
        self.assertEqual(estimate["feeScheduleVersion"], packages.FEE_SCHEDULE_VERSION)
        self.assertEqual(estimate["currency"], "INR")
        self.assertEqual(estimate["counts"]["excessSheets"], 5)
        self.assertEqual(estimate["counts"]["excessClaims"], 2)
        worst = {line["code"]: line for line in estimate["worstCase"]["lines"]}
        self.assertEqual(estimate["worstCase"]["tier"], "tier2")
        self.assertEqual(worst["form1"]["amount"], 8000)
        self.assertEqual(worst["excess_sheet"]["amount"], 5 * 800)
        self.assertEqual(worst["excess_claim"]["amount"], 2 * 1600)
        self.assertEqual(worst["form9"]["amount"], 12500)
        self.assertEqual(worst["form18a"]["amount"], 60000)
        self.assertEqual(worst["form25"]["amount"], 8000)
        self.assertEqual(
            estimate["worstCase"]["total"],
            8000 + 5 * 800 + 2 * 1600 + 12500 + 60000 + 8000,
        )
        verified = {line["code"]: line for line in estimate["verified"]["lines"]}
        self.assertEqual(estimate["verified"]["tier"], "tier1")
        self.assertEqual(estimate["verified"]["status"], "verified")
        self.assertEqual(verified["form1"]["amount"], 1600)
        self.assertEqual(verified["excess_sheet"]["amount"], 5 * 160)
        self.assertEqual(verified["excess_claim"]["amount"], 2 * 320)
        self.assertEqual(verified["form9"]["amount"], 2500)
        self.assertEqual(verified["form18a"]["amount"], 8000)
        self.assertEqual(verified["form25"]["amount"], 1600)
        self.assertTrue(estimate["form28Required"])
        self.assertTrue(estimate["rule7_3Exposure"])
        # Expired or missing proof falls back to Tier 2 verified tier.
        expired = packages.estimate_india_fees(
            ir,
            "IN_COMPLETE",
            indian_entity(proofExpiresAt="2026-01-01T00:00:00Z"),
            cleared_gate(),
            NOW,
        )
        self.assertEqual(expired["verified"]["tier"], "tier2")
        self.assertEqual(expired["verified"]["status"], "fallback_tier2")
        self.assertEqual(expired["verified"]["reason"], "proof_expired")
        unverified = packages.estimate_india_fees(
            ir, "IN_COMPLETE", indian_entity(proofStatus="unverified"), cleared_gate(), NOW
        )
        self.assertEqual(unverified["verified"]["tier"], "tier2")
        # Natural person receives Tier 1 automatically and needs no Form 28.
        natural = packages.estimate_india_fees(
            ir, "IN_PROVISIONAL", {"entityType": "natural_person"}, cleared_gate(), NOW
        )
        self.assertEqual(natural["verified"]["tier"], "tier1")
        self.assertEqual(natural["verified"]["reason"], "natural_person")
        self.assertFalse(natural["form28Required"])

    def test_us_fee_schedule_tiers_and_all_surcharges(self):
        claims = [
            {"id": f"CL.{n}", "number": n, "text": f"Claim {n}.", "parent_nums": [] if n <= 5 else [1]}
            for n in range(1, 23)
        ]
        claims[5]["multiple_dependent"] = True
        ir = dual_docx.CanonicalIR.model_validate(base_ir(claims=claims, filing_format="non_docx"))
        estimate = packages.estimate_us_fees(
            ir,
            "US_UTILITY",
            us_entity(entityType="micro"),
            cleared_gate(filingFormat="non_docx"),
            NOW,
        )
        self.assertEqual(estimate["currency"], "USD")
        self.assertEqual(estimate["counts"]["independentClaims"], 5)
        self.assertEqual(estimate["counts"]["excessIndependentClaims"], 2)
        self.assertEqual(estimate["counts"]["excessTotalClaims"], 2)
        self.assertTrue(estimate["counts"]["multipleDependent"])
        self.assertTrue(estimate["nonDocxSurcharge"])
        worst = {line["code"]: line for line in estimate["worstCase"]["lines"]}
        self.assertEqual(estimate["worstCase"]["tier"], "large")
        self.assertEqual(worst["excess_independent"]["amount"], 2 * 600)
        self.assertEqual(worst["excess_total_claim"]["amount"], 2 * 200)
        self.assertEqual(worst["multiple_dependent"]["amount"], 925)
        self.assertEqual(worst["non_docx_surcharge"]["amount"], 430)
        verified = {line["code"]: line for line in estimate["verified"]["lines"]}
        self.assertEqual(estimate["verified"]["tier"], "micro")
        self.assertEqual(verified["excess_independent"]["amount"], 2 * 120)
        self.assertEqual(verified["excess_total_claim"]["amount"], 2 * 40)
        self.assertEqual(verified["multiple_dependent"]["amount"], 185)
        self.assertEqual(verified["non_docx_surcharge"]["amount"], 86)
        # Provisional is exempt from excess claims and non-DOCX surcharge.
        provisional_ir = dual_docx.CanonicalIR.model_validate(
            base_ir(claims=claims[:1], filing_format="non_docx")
        )
        provisional = packages.estimate_us_fees(
            provisional_ir,
            "US_PROVISIONAL",
            us_entity(entityType="small"),
            cleared_gate(filingFormat="non_docx"),
            NOW,
        )
        self.assertFalse(provisional["nonDocxSurcharge"])
        plines = {line["code"]: line for line in provisional["verified"]["lines"]}
        self.assertEqual(plines["provisional_filing"]["amount"], 130)
        self.assertEqual(plines["non_docx_surcharge"]["amount"], 0)
        self.assertEqual(estimate["feeScheduleVersion"], packages.FEE_SCHEDULE_VERSION)
        expired = packages.estimate_us_fees(
            ir, "US_UTILITY", us_entity(proofExpiresAt="2026-01-01T00:00:00Z"), cleared_gate(), NOW
        )
        self.assertEqual(expired["verified"]["tier"], "large")
        self.assertEqual(expired["verified"]["status"], "fallback_large")

    def test_india_form_prefills_and_opt_ins(self):
        ir = dual_docx.CanonicalIR.model_validate(base_ir())
        built = packages.build_package(
            ir,
            filing_kind="IN_COMPLETE",
            gate_snapshot=cleared_gate(foreignFilingPermitRequired=True),
            entity_snapshot=indian_entity(optInEarlyPublication=True, optInExpeditedExam=True),
            now=NOW,
        )
        names = set(built.artifacts)
        for required in (
            "filing_clean.docx",
            "official_fees.json",
            "starter_deadlines.json",
            "starter_deadlines.ics",
            "filing_manifest.json",
            "forms/form_01.json",
            "forms/form_02.json",
            "forms/form_03.json",
            "forms/form_05.json",
            "forms/form_25.json",
            "forms/form_26.json",
            "forms/form_28.json",
            "forms/form_09.json",
            "forms/form_18a.json",
            "docket_reminders.json",
        ):
            self.assertIn(required, names)
        for name in [n for n in names if n.startswith("forms/")]:
            payload = json.loads(built.artifacts[name])
            self.assertEqual(payload["format"], "structured_prefill")
            self.assertFalse(payload["imitationLegalForm"])
            self.assertTrue(payload["signatureFieldsBlank"])
            self.assertTrue(all(value == "" for value in payload["signatureFields"].values()))
            self.assertNotIn("/Name/", built.artifacts[name].decode())
        form28 = json.loads(built.artifacts["forms/form_28.json"])
        self.assertTrue(form28["applicable"])
        self.assertEqual(form28["fields"]["proofReference"], "DPIIT-SYNTHETIC-0001")
        self.assertTrue(form28["fields"]["rule7_3DifferentialExposure"])
        reminders = json.loads(built.artifacts["docket_reminders.json"])["reminders"]
        self.assertEqual([item["form"] for item in reminders], ["Form 18", "Form 27"])
        # Without opt-ins, Forms 9 and 18A are absent.
        plain = packages.build_package(
            ir,
            filing_kind="IN_PROVISIONAL",
            gate_snapshot=cleared_gate(),
            entity_snapshot=indian_entity(),
            now=NOW,
        )
        self.assertNotIn("forms/form_09.json", plain.artifacts)
        self.assertNotIn("forms/form_18a.json", plain.artifacts)
        self.assertIn("forms/form_25.json", plain.artifacts)
        self.assertFalse(json.loads(plain.artifacts["forms/form_25.json"])["applicable"])
        # Startup proof requires Form 28; natural persons do not.
        self.assertTrue(json.loads(plain.artifacts["forms/form_28.json"])["applicable"])
        natural = packages.build_package(
            ir,
            filing_kind="IN_PROVISIONAL",
            gate_snapshot=cleared_gate(),
            entity_snapshot={"entityType": "natural_person"},
            now=NOW,
        )
        self.assertFalse(json.loads(natural.artifacts["forms/form_28.json"])["applicable"])

    def test_us_form_prefills_conditional_ids_drawings_and_idme_checklist(self):
        ir = dual_docx.CanonicalIR.model_validate(base_ir())
        built = packages.build_package(
            ir,
            filing_kind="US_UTILITY",
            gate_snapshot=cleared_gate(),
            entity_snapshot=us_entity(),
            now=NOW,
        )
        names = set(built.artifacts)
        for required in (
            "forms/aia_14_ads.json",
            "forms/decl_1_63.json",
            "forms/decl_1_64.json",
            "forms/sb_08_ids.json",
            "forms/sb_08c.json",
            "drawings_1_84.pdf",
            "checklists/id_me_checklist.json",
        ):
            self.assertIn(required, names)
        self.assertTrue(built.artifacts["drawings_1_84.pdf"].startswith(b"%PDF-1.4"))
        checklist = json.loads(built.artifacts["checklists/id_me_checklist.json"])
        self.assertFalse(checklist["automatedFilingAllowed"])
        self.assertTrue(any("Aug 2026 Patent Center direct-TIFF preview check" in step for step in checklist["steps"]))
        self.assertTrue(any("ID.me" in step for step in checklist["steps"]))
        self.assertNotIn("/Name/", built.artifacts["checklists/id_me_checklist.json"].decode())
        ads = json.loads(built.artifacts["forms/aia_14_ads.json"])
        self.assertEqual(ads["fields"]["applicationType"], "Utility Nonprovisional")
        self.assertIn("unsigned ads", ads["fields"]["unsignedAdsTransmittalNote"].lower())
        for name in [n for n in names if n.startswith("forms/")]:
            payload = json.loads(built.artifacts[name])
            self.assertTrue(payload["signatureFieldsBlank"])
            self.assertEqual(payload["signatureFields"]["signature"], "")
        # No IDS references => conditional SB/08 and SB/08c are omitted.
        no_refs = dual_docx.CanonicalIR.model_validate(base_ir(ids_references=[]))
        plain = packages.build_package(
            no_refs,
            filing_kind="US_PROVISIONAL",
            gate_snapshot=cleared_gate(),
            entity_snapshot=us_entity(),
            now=NOW,
        )
        self.assertNotIn("forms/sb_08_ids.json", plain.artifacts)
        self.assertNotIn("forms/sb_08c.json", plain.artifacts)
        self.assertIn("drawings_1_84.pdf", plain.artifacts)

    def test_signature_boundary_blocks_auto_s_signatures_dsc_esign_and_filing(self):
        ir = dual_docx.CanonicalIR.model_validate(base_ir())
        built = packages.build_package(
            ir,
            filing_kind="US_UTILITY",
            gate_snapshot=cleared_gate(),
            entity_snapshot=us_entity(),
            now=NOW,
        )
        packages.assert_signature_boundary(built.artifacts)
        # Filled signature field is rejected.
        bad_form = json.loads(built.artifacts["forms/decl_1_63.json"])
        bad_form["signatureFields"]["signature"] = "/John Doe/"
        tampered = dict(built.artifacts)
        tampered["forms/decl_1_63.json"] = packages._canonical_json_bytes(bad_form)
        with self.assertRaises(packages.SignatureBoundaryViolation) as caught:
            packages.assert_signature_boundary(tampered)
        self.assertIn("SIGNATURE_BOUNDARY_VIOLATION", json.dumps(caught.exception.findings))
        # Filled non-slash signature is also rejected.
        bad_form2 = json.loads(built.artifacts["forms/decl_1_63.json"])
        bad_form2["signatureFields"]["signature"] = "Jane Doe"
        bad_form2["signatureFields"]["date"] = "2026-03-01"
        tampered2 = dict(built.artifacts)
        tampered2["forms/decl_1_63.json"] = packages._canonical_json_bytes(bad_form2)
        with self.assertRaises(packages.SignatureBoundaryViolation):
            packages.assert_signature_boundary(tampered2)
        # Auto `/Name/` S-signature injected into DOCX XML is rejected.
        parts = dual_docx._read_parts(built.artifacts["filing_clean.docx"])
        document_xml = parts["word/document.xml"].decode("utf-8")
        document_xml = document_xml.replace("A toy with a striped ramp.", "A toy with a striped ramp. /Jane Doe/")
        parts["word/document.xml"] = document_xml.encode("utf-8")
        tampered3 = dict(built.artifacts)
        tampered3["filing_clean.docx"] = dual_docx._normalized_zip(parts)
        with self.assertRaises(packages.SignatureBoundaryViolation):
            packages.assert_signature_boundary(tampered3)
        # Automated signature/filing actions are permanently hard-blocked.
        for action in ("sign", "auto_sign", "s_signature", "dsc", "esign", "auto_file", "automated_filing", "submit_filing"):
            with self.assertRaises(packages.SignatureBoundaryViolation):
                packages.enforce_package_action(action)
        packages.enforce_package_action("review")
        packages.enforce_package_action("download")

    def test_starter_deadline_schedule_and_ics(self):
        ir = dual_docx.CanonicalIR.model_validate(base_ir(filing_date="2026-02-01", priority={"date": "2026-02-01"}))
        schedule = packages.build_deadline_schedule(
            ir, "IN_PROVISIONAL", indian_entity(), cleared_gate(foreignFilingPermitRequired=True)
        )
        self.assertTrue(schedule["readOnly"])
        self.assertEqual(schedule["generatedFrom"]["filingDate"], "2026-02-01")
        by_id = {item["id"]: item for item in schedule["items"]}
        self.assertEqual(by_id["in_complete_or_priority_12m"]["date"], "2027-02-01")
        self.assertEqual(by_id["in_section39_six_week_wait"]["date"], "2026-03-15")
        self.assertEqual(by_id["in_form25_disposal_21d"]["date"], "2026-02-22")
        ics = packages.build_ics(schedule, ir, "IN_PROVISIONAL")
        text = ics.decode("utf-8")
        self.assertTrue(ics.endswith(b"\r\n"))
        self.assertIn("BEGIN:VCALENDAR\r\n", text)
        self.assertIn("DTSTART;VALUE=DATE:20270201", text)
        self.assertEqual(text.count("BEGIN:VEVENT"), 3)
        self.assertNotIn("Imaginary tabletop moon sorter", text)
        self.assertEqual(ics, packages.build_ics(schedule, ir, "IN_PROVISIONAL"))
        # India complete: 31-month RFE clock for filings on/after 2024-03-15, 48 months before.
        complete = packages.build_deadline_schedule(
            dual_docx.CanonicalIR.model_validate(base_ir(filing_date="2026-02-01")),
            "IN_COMPLETE",
            indian_entity(),
            cleared_gate(),
        )
        rfe = {item["id"]: item for item in complete["items"]}["in_request_examination"]
        self.assertEqual(rfe["date"], "2028-09-01")
        working = {item["id"]: item for item in complete["items"]}["in_form27_working_statement"]
        self.assertFalse(working["scheduled"])
        self.assertIsNone(working["date"])
        legacy = packages.build_deadline_schedule(
            dual_docx.CanonicalIR.model_validate(base_ir(filing_date="2023-01-15", priority={"date": "2023-01-15"})),
            "IN_COMPLETE",
            indian_entity(),
            cleared_gate(),
        )
        legacy_rfe = {item["id"]: item for item in legacy["items"]}["in_request_examination"]
        self.assertEqual(legacy_rfe["date"], "2027-01-15")
        us_schedule = packages.build_deadline_schedule(
            dual_docx.CanonicalIR.model_validate(base_ir(filing_date="2026-04-10")),
            "US_PROVISIONAL",
            us_entity(),
            cleared_gate(),
        )
        us_by_id = {item["id"]: item for item in us_schedule["items"]}
        self.assertEqual(us_by_id["us_nonprovisional_12m"]["date"], "2027-04-10")
        self.assertEqual(us_by_id["us_foreign_filing_six_month_wait"]["date"], "2026-10-10")

    def test_manifest_hashes_versions_and_offline_byte_determinism(self):
        ir = dual_docx.CanonicalIR.model_validate(base_ir())
        first = packages.build_package(
            ir,
            filing_kind="US_UTILITY",
            gate_snapshot=cleared_gate(),
            entity_snapshot=us_entity(),
            now=NOW,
        )
        second = packages.build_package(
            ir,
            filing_kind="US_UTILITY",
            gate_snapshot=cleared_gate(),
            entity_snapshot=us_entity(),
            now=NOW,
        )
        self.assertEqual(first.artifacts, second.artifacts)
        self.assertEqual(first.manifest_sha256, second.manifest_sha256)
        packages.verify_manifest(first)
        manifest = first.manifest
        self.assertEqual(manifest["manifestVersion"], packages.PACKAGE_MANIFEST_VERSION)
        self.assertEqual(manifest["adapterVersion"], packages.ADAPTER_VERSION)
        self.assertEqual(manifest["ruleVersion"], packages.RULE_VERSION)
        self.assertEqual(manifest["feeScheduleVersion"], packages.FEE_SCHEDULE_VERSION)
        self.assertEqual(manifest["irRevisionHash"], dual_docx.ir_revision_hash(ir))
        self.assertEqual(manifest["gateSnapshot"], cleared_gate())
        self.assertEqual(manifest["entitySnapshot"], us_entity())
        self.assertTrue(manifest["signatureFieldsBlank"])
        self.assertTrue(manifest["humanSignatureRequired"])
        self.assertFalse(manifest["automatedFilingAllowed"])
        entries = {entry["name"]: entry for entry in manifest["artifacts"]}
        self.assertEqual(set(entries), set(first.artifacts) - {"filing_manifest.json"})
        for name, content in first.artifacts.items():
            if name == "filing_manifest.json":
                continue
            self.assertEqual(entries[name]["sha256"], hashlib.sha256(content).hexdigest())
            self.assertEqual(entries[name]["byteSize"], len(content))
        self.assertEqual(
            first.manifest_sha256,
            hashlib.sha256(packages._canonical_json_bytes(manifest)).hexdigest(),
        )
        self.assertEqual(
            first.artifacts["filing_manifest.json"],
            packages._canonical_json_bytes(manifest),
        )
        self.assertEqual(
            json.loads(first.artifacts["official_fees.json"])["worstCase"]["total"],
            first.fee_estimate["worstCase"]["total"],
        )
        # Tampered artifact fails manifest verification.
        tampered = copy.copy(first)
        tampered_artifacts = dict(first.artifacts)
        tampered_artifacts["official_fees.json"] = tampered_artifacts["official_fees.json"] + b" "
        object.__setattr__(tampered, "artifacts", tampered_artifacts)
        with self.assertRaises(packages.PackageBlocked):
            packages.verify_manifest(tampered)
        # Uncleared gate renders a blocked package but still seals artifacts.
        blocked = packages.build_package(
            ir,
            filing_kind="US_PROVISIONAL",
            gate_snapshot={"cleared": False, "gates": {}, "blockedReasons": ["ffl_undeclared"]},
            entity_snapshot=us_entity(),
            now=NOW,
        )
        self.assertEqual(blocked.initial_status, "blocked")

    def test_package_build_fails_closed_on_format_or_signature_violations(self):
        over_title = base_ir(title=" ".join(["word"] * 16))
        with self.assertRaises(packages.PackageBlocked) as caught:
            packages.build_package(
                over_title,
                filing_kind="IN_COMPLETE",
                gate_snapshot=cleared_gate(),
                entity_snapshot=indian_entity(),
                now=NOW,
            )
        self.assertIn("FORMAT_VIOLATION", json.dumps(caught.exception.findings))


@unittest.skipUnless(ADMIN_URL, "set PATENT_TEST_ADMIN_DATABASE_URL to an isolated test server's admin DSN")
class PackagePostgresTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if psycopg.conninfo.conninfo_to_dict(ADMIN_URL).get("host") not in {"localhost", "127.0.0.1"}:
            raise ValueError("Use a disposable localhost Postgres cluster.")
        cls.dbname = f"packages_{uuid4().hex}"
        with psycopg.connect(ADMIN_URL, autocommit=True) as admin:
            admin.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(cls.dbname)))
        cls.addClassCleanup(cls.drop_database)
        cls.owner = psycopg.connect(ADMIN_URL, dbname=cls.dbname, autocommit=True, row_factory=dict_row)
        cls.addClassCleanup(cls.owner.close)
        cls.owner.execute((ROOT / "db/bootstrap-roles.sql").read_text())
        cls.owner.execute("SET ROLE patent_schema")
        for migration in sorted((ROOT / "db/migrations").glob("*.sql")):
            cls.owner.execute(migration.read_text())
        cls.web = psycopg.connect(ADMIN_URL, dbname=cls.dbname, autocommit=True, row_factory=dict_row)
        cls.addClassCleanup(cls.web.close)
        cls.web.execute("SET ROLE patent_web")
        cls.worker = psycopg.connect(ADMIN_URL, dbname=cls.dbname, autocommit=True, row_factory=dict_row)
        cls.addClassCleanup(cls.worker.close)
        cls.worker.execute("SET ROLE patent_worker")

    @classmethod
    def drop_database(cls):
        with psycopg.connect(ADMIN_URL, autocommit=True) as admin:
            admin.execute(sql.SQL("DROP DATABASE {}").format(sql.Identifier(cls.dbname)))

    def make_owner(self, user_id: str):
        row = self.web.execute(
            "SELECT * FROM patent.provision_identity(%s, NULL, NULL, NULL, %s)",
            (user_id, NOW.isoformat()),
        ).fetchone()
        return row["tenant_id"], row["workos_org_id"], user_id

    def make_matter(self, conn, tenant_id: str, user_id: str, title: str = "Synthetic matter"):
        matter_id = str(uuid4())
        with conn.transaction():
            conn.execute(
                "SELECT set_config('app.tenant_id', %s, true), set_config('app.user_id', %s, true), "
                "set_config('app.now', %s, true)",
                (str(tenant_id), user_id, NOW.isoformat()),
            )
            conn.execute(
                "INSERT INTO patent.matters (matter_id, tenant_id, title, owner_user_id, created_by_user_id, created_at, updated_at) "
                "VALUES (%s, %s, %s, %s, %s, %s, %s)",
                (matter_id, tenant_id, title, user_id, user_id, NOW.isoformat(), NOW.isoformat()),
            )
            conn.execute(
                "INSERT INTO patent.matter_members (member_id, tenant_id, matter_id, user_id, role, is_external_guest, granted_by_user_id, created_at) "
                "VALUES (%s, %s, %s, %s, 'matter_lead', false, %s, %s)",
                (str(uuid4()), tenant_id, matter_id, user_id, user_id, NOW.isoformat()),
            )
        return matter_id

    def build(self, filing_kind="US_UTILITY", **kwargs):
        ir = dual_docx.CanonicalIR.model_validate(base_ir())
        return packages.build_package(
            ir,
            filing_kind=filing_kind,
            gate_snapshot=kwargs.pop("gate_snapshot", cleared_gate()),
            entity_snapshot=kwargs.pop("entity_snapshot", us_entity() if filing_kind.startswith("US") else indian_entity()),
            now=kwargs.pop("now", NOW),
            **kwargs,
        )

    def test_store_package_rls_immutability_lifecycle_and_staleness(self):
        tenant_a, _, user_a = self.make_owner(f"owner-a-{uuid4().hex[:6]}")
        tenant_b, _, user_b = self.make_owner(f"owner-b-{uuid4().hex[:6]}")
        matter_a = self.make_matter(self.web, tenant_a, user_a)
        matter_b = self.make_matter(self.web, tenant_b, user_b)
        built = self.build("US_UTILITY")
        package_id = packages.store_package(
            self.web,
            built,
            tenant_id=tenant_a,
            matter_id=matter_a,
            created_by_user_id=user_a,
            now=NOW,
        )
        with self.web.transaction():
            self.web.execute(
                "SELECT set_config('app.tenant_id', %s::text, true), set_config('app.user_id', %s, true), "
                "set_config('app.now', %s, true)",
                (str(tenant_a), user_a, NOW.isoformat()),
            )
            package = packages.get_package(self.web, package_id)
        self.assertIsNotNone(package)
        self.assertEqual(package["status"], "draft")
        self.assertEqual(package["manifest_sha256"], built.manifest_sha256)
        # Artifacts are retrievable as the owning member.
        with self.web.transaction():
            self.web.execute(
                "SELECT set_config('app.tenant_id', %s, true), set_config('app.user_id', %s, true), "
                "set_config('app.now', %s, true)",
                (str(tenant_a), user_a, NOW.isoformat()),
            )
            artifact = packages.get_artifact(self.web, package_id, "filing_clean.docx")
            self.assertIsNotNone(artifact)
            self.assertEqual(artifact["content_sha256"], hashlib.sha256(built.artifacts["filing_clean.docx"]).hexdigest())
            # Cross-tenant context cannot see the package or artifact.
            self.web.execute(
                "SELECT set_config('app.tenant_id', %s, true), set_config('app.user_id', %s, true)",
                (str(tenant_b), user_b),
            )
            self.assertIsNone(packages.get_package(self.web, package_id))
            self.assertIsNone(packages.get_artifact(self.web, package_id, "filing_clean.docx"))
            self.assertEqual(
                self.web.execute("SELECT count(*) AS n FROM patent.filing_packages").fetchone()["n"], 0
            )
        # Manifest immutability trigger rejects direct mutation.
        with self.web.transaction():
            self.web.execute(
                "SELECT set_config('app.tenant_id', %s, true), set_config('app.user_id', %s, true)",
                (str(tenant_a), user_a),
            )
            # Column-level grants deny manifest updates to web directly; the schema owner
            # also hits the DB immutability trigger.
            with self.assertRaises(psycopg.errors.InsufficientPrivilege):
                self.web.execute(
                    "UPDATE patent.filing_packages SET manifest = '{}'::jsonb WHERE package_id = %s",
                    (package_id,),
                )
        with self.owner.transaction():
            self.owner.execute(
                "SELECT set_config('app.tenant_id', %s, true), set_config('app.user_id', %s, true)",
                (str(tenant_a), user_a),
            )
            with self.assertRaises(psycopg.errors.ObjectNotInPrerequisiteState) as immutability:
                self.owner.execute(
                    "UPDATE patent.filing_packages SET manifest = '{}'::jsonb WHERE package_id = %s",
                    (package_id,),
                )
            self.assertIn("filing_package_immutable", str(immutability.exception))
        # Artifacts are append-only and roles cannot update/delete them.
        for statement in (
            "UPDATE patent.package_artifacts SET byte_size = 1 WHERE package_id = %s",
            "DELETE FROM patent.package_artifacts WHERE package_id = %s",
        ):
            with self.assertRaises(psycopg.errors.InsufficientPrivilege):
                with self.web.transaction():
                    self.web.execute(
                        "SELECT set_config('app.tenant_id', %s, true), set_config('app.user_id', %s, true)",
                        (str(tenant_a), user_a),
                    )
                    self.web.execute(statement, (package_id,))
        # Invalid lifecycle jump is rejected by the DB trigger.
        with self.assertRaises(psycopg.errors.ObjectNotInPrerequisiteState):
            with self.web.transaction():
                self.web.execute(
                    "SELECT set_config('app.tenant_id', %s, true), set_config('app.user_id', %s, true)",
                    (str(tenant_a), user_a),
                )
                self.web.execute(
                    "UPDATE patent.filing_packages SET status = 'filed' WHERE package_id = %s", (package_id,)
                )
        with self.assertRaises(packages.PackageError) as invalid:
            packages.transition_package(
                self.web, package_id, "filed", tenant_id=tenant_a, user_id=user_a, now=NOW
            )
        self.assertEqual(invalid.exception.code, "human_attestation_required")
        with self.assertRaises(packages.PackageError) as jump:
            packages.transition_package(
                self.web, package_id, "ready_for_human_filing", tenant_id=tenant_a, user_id=user_a, now=NOW
            )
        self.assertEqual(jump.exception.code, "invalid_package_transition")
        # Full lifecycle draft -> ready_for_human_signature -> ready_for_human_filing -> filed.
        packages.transition_package(
            self.web, package_id, "ready_for_human_signature", tenant_id=tenant_a, user_id=user_a, now=NOW
        )
        packages.transition_package(
            self.web, package_id, "ready_for_human_filing", tenant_id=tenant_a, user_id=user_a, now=NOW
        )
        with self.assertRaises(packages.PackageError):
            packages.transition_package(
                self.web, package_id, "filed", tenant_id=tenant_a, user_id=user_a, now=NOW
            )
        packages.transition_package(
            self.web,
            package_id,
            "filed",
            tenant_id=tenant_a,
            user_id=user_a,
            now=NOW,
            human_attested_by=user_a,
        )
        with self.web.transaction():
            self.web.execute(
                "SELECT set_config('app.tenant_id', %s, true), set_config('app.user_id', %s, true)",
                (str(tenant_a), user_a),
            )
            filed = packages.get_package(self.web, package_id)
        self.assertEqual(filed["status"], "filed")
        self.assertEqual(filed["human_attested_by"], user_a)
        self.assertIsNotNone(filed["human_attested_at"])
        # Filed package can be superseded; superseded is terminal.
        packages.transition_package(
            self.web, package_id, "superseded", tenant_id=tenant_a, user_id=user_a, now=NOW, reason="newer"
        )
        with self.assertRaises(psycopg.errors.ObjectNotInPrerequisiteState):
            with self.web.transaction():
                self.web.execute(
                    "SELECT set_config('app.tenant_id', %s, true), set_config('app.user_id', %s, true)",
                    (str(tenant_a), user_a),
                )
                self.web.execute(
                    "UPDATE patent.filing_packages SET status = 'draft' WHERE package_id = %s", (package_id,)
                )
        with self.web.transaction():
            self.web.execute(
                "SELECT set_config('app.tenant_id', %s, true), set_config('app.user_id', %s, true)",
                (str(tenant_a), user_a),
            )
            events = self.web.execute(
                "SELECT from_status, to_status FROM patent.package_lifecycle_events WHERE package_id = %s ORDER BY created_at, event_id",
                (package_id,),
            ).fetchall()
        self.assertEqual(
            sorted(event["to_status"] for event in events),
            sorted(["draft", "ready_for_human_signature", "ready_for_human_filing", "filed", "superseded"]),
        )

    def test_blocked_package_transitions_and_stale_invalidation_blocks_downloads(self):
        tenant_a, _, user_a = self.make_owner(f"owner-c-{uuid4().hex[:6]}")
        matter_a = self.make_matter(self.web, tenant_a, user_a)
        blocked = self.build(
            "IN_PROVISIONAL",
            gate_snapshot={"cleared": False, "gates": {}, "blockedReasons": ["ffl_missing"]},
        )
        self.assertEqual(blocked.initial_status, "blocked")
        package_id = packages.store_package(
            self.web,
            blocked,
            tenant_id=tenant_a,
            matter_id=matter_a,
            created_by_user_id=user_a,
            now=NOW,
        )
        with self.assertRaises(packages.PackageError) as cannot_skip:
            packages.transition_package(
                self.web, package_id, "ready_for_human_signature", tenant_id=tenant_a, user_id=user_a, now=NOW
            )
        self.assertEqual(cannot_skip.exception.code, "invalid_package_transition")
        packages.transition_package(
            self.web, package_id, "draft", tenant_id=tenant_a, user_id=user_a, now=NOW
        )
        # Changed gate facts invalidate the draft package; stale artifacts cannot be downloaded.
        invalidated = packages.supersede_stale_packages(
            self.web,
            tenant_id=tenant_a,
            matter_id=matter_a,
            user_id=user_a,
            versions={
                "adapter_version": packages.ADAPTER_VERSION,
                "rule_version": packages.RULE_VERSION,
                "fee_schedule_version": packages.FEE_SCHEDULE_VERSION,
            },
            gate_snapshot=cleared_gate(),
            entity_snapshot=indian_entity(),
            now=NOW,
        )
        self.assertEqual(invalidated[0]["packageId"], package_id)
        self.assertEqual(invalidated[0]["reason"], "gate_facts_changed")
        with self.web.transaction():
            self.web.execute(
                "SELECT set_config('app.tenant_id', %s, true), set_config('app.user_id', %s, true)",
                (str(tenant_a), user_a),
            )
            stale = packages.get_package(self.web, package_id)
            self.assertEqual(stale["status"], "superseded")
            self.assertEqual(stale["invalidation_reason"], "gate_facts_changed")
            self.assertIsNone(packages.get_artifact(self.web, package_id, "filing_clean.docx"))
            events = self.web.execute(
                "SELECT from_status, to_status, reason FROM patent.package_lifecycle_events WHERE package_id = %s ORDER BY created_at, event_id",
                (package_id,),
            ).fetchall()
        self.assertTrue(
            any(event["to_status"] == "superseded" and event["reason"] == "gate_facts_changed" for event in events)
        )
        # Version bumps also invalidate a matching package.
        fresh = self.build("IN_COMPLETE")
        fresh_id = packages.store_package(
            self.web,
            fresh,
            tenant_id=tenant_a,
            matter_id=matter_a,
            created_by_user_id=user_a,
            now=NOW,
        )
        version_invalidated = packages.supersede_stale_packages(
            self.web,
            tenant_id=tenant_a,
            matter_id=matter_a,
            user_id=user_a,
            versions={
                "adapter_version": "tier1-package-adapters-v2",
                "rule_version": packages.RULE_VERSION,
                "fee_schedule_version": packages.FEE_SCHEDULE_VERSION,
            },
            gate_snapshot=cleared_gate(),
            entity_snapshot=indian_entity(),
            now=NOW,
        )
        self.assertEqual([row["packageId"] for row in version_invalidated], [fresh_id])
        self.assertEqual(version_invalidated[0]["reason"], "adapter_version_changed")
        # Unchanged snapshots leave a package current.
        current = self.build("US_PROVISIONAL")
        current_id = packages.store_package(
            self.web,
            current,
            tenant_id=tenant_a,
            matter_id=matter_a,
            created_by_user_id=user_a,
            now=NOW,
        )
        self.assertEqual(
            packages.supersede_stale_packages(
                self.web,
                tenant_id=tenant_a,
                matter_id=matter_a,
                user_id=user_a,
                versions={
                    "adapter_version": packages.ADAPTER_VERSION,
                    "rule_version": packages.RULE_VERSION,
                    "fee_schedule_version": packages.FEE_SCHEDULE_VERSION,
                },
                gate_snapshot=cleared_gate(),
                entity_snapshot=us_entity(),
                now=NOW,
            ),
            [],
        )
        with self.web.transaction():
            self.web.execute(
                "SELECT set_config('app.tenant_id', %s, true), set_config('app.user_id', %s, true)",
                (str(tenant_a), user_a),
            )
            self.assertEqual(packages.get_package(self.web, current_id)["status"], "draft")
            self.assertIsNotNone(packages.get_artifact(self.web, current_id, "filing_clean.docx"))

    def test_eval_ledger_fixture_lifecycle_signoff_and_tier_result_sql_caps(self):
        # Unprivileged patent_web must be denied platform-global eval ledger RPCs.
        with self.assertRaises(psycopg.errors.InsufficientPrivilege):
            with self.web.transaction():
                self.web.execute(
                    "SELECT patent.reserve_eval_spend('phase1-evals-2026-01', 'T0', 't0', %s, 0, false, %s)",
                    (str(uuid4()), NOW.isoformat()),
                )
        with self.assertRaises(psycopg.errors.InsufficientPrivilege):
            with self.web.transaction():
                self.web.execute(
                    "SELECT patent.register_eval_fixture('EVAL-UNAUTHORIZED-9100', 'phase1-evals-2026-01', 'ADVERSARIAL_JUDGE', 'T2', %s, %s)",
                    (Jsonb({"synthetic": True}), NOW.isoformat()),
                )

        def expect_error(sql_text, params, fragment):
            with self.assertRaises(psycopg.Error) as caught:
                with self.owner.transaction():
                    self.owner.execute(sql_text, params)
            self.assertIn(fragment, str(caught.exception))

        expect_error(
            "SELECT patent.reserve_eval_spend('phase1-evals-2026-01', 'T0', 't0', %s, 1, false, %s)",
            (str(uuid4()), NOW.isoformat()),
            "t0_must_cost_zero",
        )
        with self.owner.transaction():
            self.owner.execute(
                "SELECT patent.reserve_eval_spend('phase1-evals-2026-01', 'T0', 't0', %s, 0, false, %s)",
                (str(uuid4()), NOW.isoformat()),
            )
            self.owner.execute(
                "SELECT patent.reserve_eval_spend('phase1-evals-2026-01', 'T1', 'night-1', %s, 2400, false, %s)",
                (str(uuid4()), NOW.isoformat()),
            )
        expect_error(
            "SELECT patent.reserve_eval_spend('phase1-evals-2026-01', 'T1', 'night-1', %s, 200, false, %s)",
            (str(uuid4()), NOW.isoformat()),
            "t1_nightly_cap_exceeded",
        )
        with self.owner.transaction():
            self.owner.execute(
                "SELECT patent.reserve_eval_spend('phase1-evals-2026-01', 'T2', 'rc-1', %s, 7400, false, %s)",
                (str(uuid4()), NOW.isoformat()),
            )
        expect_error(
            "SELECT patent.reserve_eval_spend('phase1-evals-2026-01', 'T2', 'rc-1', %s, 200, false, %s)",
            (str(uuid4()), NOW.isoformat()),
            "t2_rc_cap_exceeded",
        )
        # T2 operator rerun requires a prior run and is allowed once.
        expect_error(
            "SELECT patent.reserve_eval_spend('phase1-evals-2026-01', 'T2', 'rc-2', %s, 100, true, %s)",
            (str(uuid4()), NOW.isoformat()),
            "t2_rerun_requires_prior_run",
        )
        with self.owner.transaction():
            self.owner.execute(
                "SELECT patent.reserve_eval_spend('phase1-evals-2026-01', 'T2', 'rc-2', %s, 100, false, %s)",
                (str(uuid4()), NOW.isoformat()),
            )
            self.owner.execute(
                "SELECT patent.reserve_eval_spend('phase1-evals-2026-01', 'T2', 'rc-2', %s, 100, true, %s)",
                (str(uuid4()), NOW.isoformat()),
            )
        expect_error(
            "SELECT patent.reserve_eval_spend('phase1-evals-2026-01', 'T2', 'rc-2', %s, 100, true, %s)",
            (str(uuid4()), NOW.isoformat()),
            "t2_rerun_cap_exceeded",
        )
        # Fixture lifecycle and never-reused IDs.
        fixture_id = "EVAL-ADVERSARIAL_JUDGE-9101"
        with self.owner.transaction():
            self.owner.execute(
                "SELECT patent.register_eval_fixture(%s, 'phase1-evals-2026-01', 'ADVERSARIAL_JUDGE', 'T2', %s, %s)",
                (fixture_id, Jsonb({"synthetic": True}), NOW.isoformat()),
            )
        expect_error(
            "SELECT patent.register_eval_fixture(%s, 'phase1-evals-2026-01', 'ADVERSARIAL_JUDGE', 'T2', %s, %s)",
            (fixture_id, Jsonb({"synthetic": True}), NOW.isoformat()),
            "fixture_id_reused",
        )
        expect_error(
            "SELECT patent.register_eval_fixture('EVAL-NEGATIVE_CONTROL-9102', 'phase1-evals-2026-01', 'NEGATIVE_CONTROL', 'T2', %s, %s)",
            (Jsonb({"synthetic": False}), NOW.isoformat()),
            "synthetic_metadata_required",
        )
        expect_error(
            "SELECT patent.transition_eval_fixture(%s, 'active', NULL, %s)",
            (fixture_id, NOW.isoformat()),
            "invalid_fixture_lifecycle",
        )
        with self.owner.transaction():
            self.owner.execute("SELECT patent.transition_eval_fixture(%s, 'calibrated', NULL, %s)", (fixture_id, NOW.isoformat()))
            self.owner.execute("SELECT patent.transition_eval_fixture(%s, 'active', NULL, %s)", (fixture_id, NOW.isoformat()))
        expect_error(
            "SELECT patent.record_eval_signoff(%s, 'phase1-evals-2026-01', 'Synthetic Owner', 'Synthetic Owner', 'Reviewer Two', 'Synthetic Practitioner', 'REG-1', 'US', 'rubric-2026-01', %s, %s)",
            (fixture_id, NOW.isoformat(), "2026-12-31T00:00:00Z"),
            "dual_review_required",
        )
        expect_error(
            "SELECT patent.record_eval_signoff(%s, 'phase1-evals-2026-01', 'Synthetic Owner', 'Reviewer One', 'Reviewer Two', 'Synthetic Practitioner', 'REG-1', 'US', 'rubric-2026-01', %s, %s)",
            (fixture_id, NOW.isoformat(), "2027-06-01T00:00:00Z"),
            "signoff_expiry_invalid",
        )
        with self.owner.transaction():
            self.owner.execute(
                "SELECT patent.record_eval_signoff(%s, 'phase1-evals-2026-01', 'Synthetic Owner', 'Reviewer One', 'Reviewer Two', 'Synthetic Practitioner', 'REG-1', 'US', 'rubric-2026-01', %s, %s)",
                (fixture_id, NOW.isoformat(), "2026-12-31T00:00:00Z"),
            )
        # Eval tier result caps and stability gate.
        expect_error(
            "SELECT patent.record_eval_tier_result('phase1-evals-2026-01', 'T0', 'evals-runner-v1', 'passed', 1, %s, 1, %s, %s, %s)",
            (Jsonb({"structuredOnly": True, "deterministic": True}), NOW.isoformat(), NOW.isoformat(), "2026-12-31T00:00:00Z"),
            "t0_spend_must_be_zero",
        )
        stable = {"structuredOnly": True, "deterministic": True, "bandAgreement": 100, "falsePasses": 0, "falseBlocks": 0}
        expect_error(
            "SELECT patent.record_eval_tier_result('phase1-evals-2026-01', 'T1', 'evals-runner-v1', 'passed', 2, %s, 100, %s, %s, %s)",
            (Jsonb(stable), NOW.isoformat(), NOW.isoformat(), "2026-12-31T00:00:00Z"),
            "stability_gate_not_met",
        )
        with self.owner.transaction():
            for tier, repeats, spend in (("T0", 1, 0), ("T1", 3, 900), ("T2", 3, 1650)):
                self.owner.execute(
                    "SELECT patent.record_eval_tier_result('phase1-evals-2026-01', %s, 'evals-runner-v1', 'passed', %s, %s, %s, %s, %s, %s)",
                    (tier, repeats, Jsonb(stable), spend, NOW.isoformat(), NOW.isoformat(), "2026-12-31T00:00:00Z"),
                )

    def test_worker_role_respects_forced_rls_and_cannot_mutate_manifests(self):
        tenant_a, _, user_a = self.make_owner(f"owner-d-{uuid4().hex[:6]}")
        matter_a = self.make_matter(self.web, tenant_a, user_a)
        built = self.build("US_UTILITY")
        # Worker without tenant context sees nothing.
        self.assertEqual(
            self.worker.execute("SELECT count(*) AS n FROM patent.filing_packages").fetchone()["n"], 0
        )
        package_id = packages.store_package(
            self.worker,
            built,
            tenant_id=tenant_a,
            matter_id=matter_a,
            created_by_user_id=user_a,
            now=NOW,
        )
        with self.worker.transaction():
            self.worker.execute(
                "SELECT set_config('app.tenant_id', %s, true), set_config('app.user_id', %s, true)",
                (str(tenant_a), "worker"),
            )
            self.assertEqual(
                self.worker.execute(
                    "SELECT status FROM patent.filing_packages WHERE package_id = %s", (package_id,)
                ).fetchone()["status"],
                "draft",
            )
            self.assertTrue(
                self.worker.execute(
                    "SELECT count(*) AS n FROM patent.package_artifacts WHERE package_id = %s", (package_id,)
                ).fetchone()["n"]
                >= 8
            )
            with self.assertRaises(psycopg.errors.InsufficientPrivilege):
                self.worker.execute(
                    "UPDATE patent.filing_packages SET manifest_sha256 = %s WHERE package_id = %s",
                    ("0" * 64, package_id),
                )


if __name__ == "__main__":
    unittest.main()
