"""Synthetic tests for Phase 3 international profile pure helpers and schema."""

from __future__ import annotations

import base64
import os
from pathlib import Path
import unittest
from urllib.parse import urlsplit
from uuid import uuid4

import psycopg
from psycopg import sql
from psycopg.rows import dict_row

from patent_worker import profiles


ROOT = Path(__file__).resolve().parents[2]
ADMIN_URL = os.getenv("PATENT_TEST_ADMIN_DATABASE_URL")

PDFA1B = (
    b"%PDF-1.4\n% synthetic PDF/A-1b fixture\n"
    b'<x:xmpmeta><rdf:Description pdfaid:part="1" pdfaid:conformance="B"/></x:xmpmeta>\n%%EOF\n'
)
ST26 = (
    b'<?xml version="1.0" encoding="UTF-8"?>\n'
    b'<SequenceListing standard="ST.26"><Sequence id="1"/></SequenceListing>\n'
)


def ir_claims_two_part():
    return [{
        "id": "C1", "number": 1, "type": "independent",
        "text": "A device comprising a housing (10), characterised in that the latch is spring-loaded.",
        "referenceSigns": ["10"],
    }]


def pct_ir():
    return {
        "irRevisionId": "ir-pct-py-001",
        "sourceLanguage": "en",
        "filingRoute": "pct",
        "title": "Synthetic folding ramp",
        "abstract": "A synthetic folding ramp folds flat for transport.",
        "description": "The synthetic folding ramp has a hinge.\n\nThe hinge locks when deployed.",
        "claims": [{
            "id": "C1", "number": 1, "type": "independent",
            "text": "A method of folding a synthetic ramp comprising releasing a latch (10).",
            "referenceSigns": ["10"],
        }],
        "drawings": [{"figureId": "FIG.1", "caption": "Front view of the synthetic folding ramp.", "referenceSigns": ["10"]}],
        "applicants": [{"name": "Synthetic Applicant", "residenceState": "US"}],
        "inventors": [{"name": "Synthetic Inventor", "residenceState": "US"}],
        "internationalApplication": {
            "pctApplicationNumber": "PCT/US2026/000001", "internationalFilingDate": "2026-01-10",
            "ro": "RO/US", "isa": "ISA/US",
        },
        "filingDate": "2026-01-10",
        "priorityDate": "2025-01-10",
    }


def epo_ir():
    claims = ir_claims_two_part()
    base = {
        "title": "Synthetic folding ramp",
        "abstract": "A synthetic folding ramp folds flat for transport.",
        "description": "The synthetic folding ramp has a hinge.\n\nThe hinge locks when deployed.",
        "claims": claims,
        "drawings": [{"figureId": "FIG.1", "caption": "Front view of the synthetic folding ramp.", "referenceSigns": ["10"]}],
    }
    return {
        "irRevisionId": "ir-ep-py-001",
        "sourceLanguage": "en",
        "filingRoute": "pct",
        "internationalApplication": {
            "pctApplicationNumber": "PCT/US2026/000001", "internationalFilingDate": "2026-01-10",
        },
        "applicants": [{"name": "Synthetic US Applicant", "residenceState": "US"}],
        "inventors": [{"name": "Synthetic Inventor", "residenceState": "US"}],
        "filingDate": "2026-01-10",
        "priorityDate": "2025-01-10",
        "asFiledBaseline": dict(base),
        **base,
    }


def cn_ir():
    return {
        "irRevisionId": "ir-cn-py-001",
        "sourceLanguage": "en",
        "filingRoute": "pct",
        "title": "Synthetic folding ramp",
        "abstract": "A synthetic folding ramp folds flat for transport.",
        "description": "The synthetic folding ramp has a hinge.",
        "claims": [{
            "id": "C1", "number": 1, "type": "independent",
            "text": "A method of folding a synthetic ramp comprising releasing a latch (10).",
            "referenceSigns": ["10"],
        }],
        "drawings": [{"figureId": "FIG.1", "caption": "Front view of the synthetic folding ramp.", "referenceSigns": ["10"]}],
        "applicants": [{"name": "Synthetic Applicant", "residenceState": "US"}],
        "inventors": [{"name": "Synthetic Inventor", "residenceState": "US"}],
        "internationalApplication": {
            "pctApplicationNumber": "PCT/US2026/000002", "internationalFilingDate": "2026-01-10",
        },
        "priorityDate": "2025-01-10",
        "ffl": {"cnArt19": "cleared", "evidenceSha256": "a" * 64},
    }


def jp_multi_ir():
    return {
        "irRevisionId": "ir-jp-py-001",
        "sourceLanguage": "en",
        "filingRoute": "pct",
        "title": "Synthetic folding ramp",
        "abstract": "A synthetic folding ramp.",
        "description": "A synthetic folding ramp has a hinge.",
        "claims": [
            {"id": "C1", "number": 1, "type": "independent", "text": "A folding ramp comprising a hinge.", "referenceSigns": ["10"]},
            {"id": "C2", "number": 2, "type": "dependent", "text": "The ramp of claim 1, comprising a latch.", "dependsOn": ["C1"]},
            {"id": "C3", "number": 3, "type": "dependent", "text": "The ramp of claim 1 or 2, comprising a spring.", "dependsOn": ["C1", "C2"]},
            {"id": "C4", "number": 4, "type": "dependent", "text": "The ramp of claim 1 or 3, comprising a stop.", "dependsOn": ["C1", "C3"]},
        ],
        "applicants": [{"name": "Synthetic Applicant", "residenceState": "US"}],
        "inventors": [{"name": "Synthetic Inventor", "residenceState": "US"}],
        "internationalApplication": {
            "pctApplicationNumber": "PCT/US2026/000003", "internationalFilingDate": "2026-01-10",
        },
    }


class ProfileHelperTests(unittest.TestCase):
    def test_deterministic_docx_and_text_extraction(self):
        first = profiles.render_docx(
            "Claims (PCT Rule 6)", ["1. A synthetic claim."], watermark="REFERENCE DRAFT",
            blank_signature_block=True,
        )
        second = profiles.render_docx(
            "Claims (PCT Rule 6)", ["1. A synthetic claim."], watermark="REFERENCE DRAFT",
            blank_signature_block=True,
        )
        self.assertEqual(first, second)
        self.assertTrue(first.startswith(b"PK\x03\x04"))
        text = profiles.docx_text(first)
        self.assertIn("REFERENCE DRAFT", text)
        self.assertIn("Claims (PCT Rule 6)", text)
        self.assertIn("1. A synthetic claim.", text)
        self.assertTrue(any(line.startswith("Signature:") for line in text))
        different = profiles.render_docx("Claims", ["different"])
        self.assertNotEqual(first, different)

    def test_canonical_segments_and_hash_are_deterministic(self):
        ir = pct_ir()
        segments = profiles.canonical_segments(ir)
        self.assertEqual([segment["id"] for segment in segments[:2]], ["SEG.TITLE", "SEG.ABSTRACT"])
        self.assertIn("SEG.CLAIM.C1", [segment["id"] for segment in segments])
        reordered = {key: ir[key] for key in reversed(list(ir.keys()))}
        self.assertEqual(profiles.canonical_ir_hash(ir), profiles.canonical_ir_hash(reordered))
        self.assertRegex(profiles.canonical_ir_hash(ir), r"^[0-9a-f]{64}$")

    def test_local_currency_fee_estimator_and_optional_fx(self):
        expected_currencies = {
            "pct-chapter-i-en": "CHF", "epo": "EUR", "cn-national-phase": "CNY",
            "jp-national-phase": "JPY", "kr-national-phase": "KRW",
        }
        for profile_key, currency in expected_currencies.items():
            schedule = profiles.DEFAULT_FEE_SCHEDULES[profile_key]
            estimate = profiles.estimate_official_fees(schedule, {
                "pageCount": 40, "claimCount": 18, "designatedStateCount": 5,
                "ro": "RO/IB", "isa": "ISA/EP", "verifiedEntityEvidence": True,
                "jurisdiction": "CN" if profile_key.startswith("cn") else "JP" if profile_key.startswith("jp") else "KR" if profile_key.startswith("kr") else "EP",
            })
            self.assertEqual(estimate["currency"], currency)
            self.assertTrue(estimate["excludesAgentAndAttorneyFees"])
            self.assertEqual(estimate["excludedFeeCategories"], ["agent_fees", "attorney_fees"])
            self.assertGreater(estimate["tiers"]["worstCase"]["total"], 0)
            self.assertLessEqual(estimate["tiers"]["verified"]["total"], estimate["tiers"]["worstCase"]["total"])
            self.assertIsNone(estimate["fx"])
        with_fx = profiles.estimate_official_fees(
            profiles.DEFAULT_FEE_SCHEDULES["cn-national-phase"],
            {"pageCount": 35, "claimCount": 12},
            fx={"rateToUsd": 0.14, "capturedAt": "2026-01-15T12:00:00Z"},
        )
        self.assertEqual(with_fx["currency"], "CNY")
        self.assertEqual(with_fx["fx"]["capturedAt"], "2026-01-15T12:00:00Z")
        self.assertGreater(with_fx["fx"]["worstCaseUsd"], 0)
        with self.assertRaises(profiles.ProfileBlocked) as context:
            profiles.estimate_official_fees(
                profiles.DEFAULT_FEE_SCHEDULES["jp-national-phase"],
                {"claimCount": 2},
                fx={"rateToUsd": 0.01, "capturedAt": "not-a-date"},
            )
        self.assertEqual(context.exception.code, "invalid_fx_timestamp")

    def test_pct_pair_matrix_deadlines_and_complete_package(self):
        for ro in profiles.PCT_RO_OPTIONS:
            for isa in profiles.PCT_ISA_OPTIONS:
                entry = profiles.PCT_RO_ISA_MATRIX[ro][isa]
                self.assertIn(entry[0], (True, False))
                if not entry[0]:
                    with self.assertRaises(profiles.ProfileBlocked) as context:
                        profiles.validate_pct_ro_isa_pair(ro, isa)
                    self.assertEqual(context.exception.code, "pct_ro_isa_pair_ineligible")
        with self.assertRaises(profiles.ProfileBlocked) as context:
            profiles.validate_pct_ro_isa_pair("RO/US", None)
        self.assertEqual(context.exception.code, "pct_ro_isa_requires_pinned_pair")
        self.assertEqual(profiles.validate_pct_ro_isa_pair("RO/IB", "ISA/EP")[0], "RO/IB")
        deadlines = {item["code"]: item["date"] for item in profiles.compute_pct_deadlines("2026-01-10", "2025-01-10")}
        self.assertEqual(deadlines["priority_period"], "2026-01-10")
        self.assertEqual(deadlines["international_publication"], "2026-07-10")
        self.assertEqual(deadlines["national_phase_entry_30m"], "2027-07-10")
        drawing = {
            "fileName": "fig1.pdf", "pdfaConformance": "PDF/A-1b",
            "contentBase64": base64.b64encode(PDFA1B).decode("ascii"),
            "sha256": profiles.sha256_hex(PDFA1B),
        }
        sequence = {
            "standard": "ST.26", "fileName": "seq.xml",
            "contentBase64": base64.b64encode(ST26).decode("ascii"),
            "sha256": profiles.sha256_hex(ST26),
        }
        built = profiles.build_pct_chapter_i_package(
            pct_ir(), ro="RO/US", isa="ISA/US", verification_id="verification-pct-1",
            drawings=[drawing], sequence_listing=sequence, page_count=34, entity_verified=True,
        )
        names = [artifact["name"] for artifact in built["artifacts"]]
        for required in (
            "pct-ro-101-draft.json", "pct-rule-6-claims.docx", "pct-rule-8-abstract.docx",
            "pct-rule-11-physical.docx", "drawings/fig1.pdf", "sequence-listing/seq.xml",
            "pct-fee-estimate.json", "pct-deadlines.json", "epct-checklist.json",
        ):
            self.assertIn(required, names)
        drawing_artifact = next(a for a in built["artifacts"] if a["name"] == "drawings/fig1.pdf")
        self.assertEqual(drawing_artifact["content"], PDFA1B)
        self.assertTrue(drawing_artifact["passThrough"])
        self.assertFalse(drawing_artifact["transformed"])
        seq_artifact = next(a for a in built["artifacts"] if a["name"] == "sequence-listing/seq.xml")
        self.assertEqual(seq_artifact["content"], ST26)
        manifest = built["manifest"]
        self.assertFalse(manifest["epctCredentialsStored"])
        self.assertFalse(manifest["epctSubmissionAutomated"])
        self.assertTrue(manifest["zeroAutonomousFiling"])
        self.assertEqual(manifest["signatures"], "blank")
        self.assertEqual(manifest["feeEstimate"]["currency"], "CHF")
        self.assertEqual(built["manifestSha256"], profiles.hash_canonical(manifest))
        self.assertTrue(any("never stored" in item["note"] for item in manifest["epctChecklist"]))
        # Negative controls: non-English source, ineligible pair, non-PDF/A drawing.
        with self.assertRaises(profiles.ProfileBlocked) as source_error:
            profiles.build_pct_chapter_i_package({**pct_ir(), "sourceLanguage": "fr"}, ro="RO/IB", isa="ISA/EP", verification_id="v")
        self.assertEqual(source_error.exception.code, "pct_english_source_required")
        bad_drawing = {**drawing, "pdfaConformance": "PDF/A-2b"}
        with self.assertRaises(profiles.ProfileBlocked) as drawing_error:
            profiles.validate_drawing_passthrough([bad_drawing])
        self.assertEqual(drawing_error.exception.code, "drawing_pdfa1b_required")
        bad_sequence = {**sequence, "standard": "ST.25"}
        with self.assertRaises(profiles.ProfileBlocked) as seq_error:
            profiles.validate_st26_passthrough(bad_sequence)
        self.assertEqual(seq_error.exception.code, "st26_standard_required")

    def test_epo_linters_art123_representative_translation_myepo_and_package(self):
        # Representative gate.
        no_rep = profiles.evaluate_epo_representative_gate([{"residenceState": "US"}], None)
        self.assertEqual(no_rep["findings"][0]["code"], "EPO_ART_133_2_REPRESENTATIVE_REQUIRED")
        invalid_rep = profiles.evaluate_epo_representative_gate(
            [{"residenceState": "US"}], {"isEuropeanPatentAttorney": False, "credentialActive": False},
        )
        self.assertEqual(invalid_rep["findings"][0]["code"], "EPO_ART_134_EUROPEAN_PATENT_ATTORNEY_REQUIRED")
        valid_rep = {"userId": "ep_attr", "name": "EPA", "isEuropeanPatentAttorney": True, "credentialActive": True}
        self.assertTrue(profiles.evaluate_epo_representative_gate([{"residenceState": "US"}], valid_rep)["ok"])
        self.assertTrue(profiles.evaluate_epo_representative_gate([{"residenceState": "DE"}], None)["ok"])
        self.assertIn("DE", profiles.EPC_CONTRACTING_STATES)

        # Rule 43 linters.
        one_part = [{"id": "C1", "number": 1, "type": "independent", "text": "A device comprising a housing (10) and a latch."}]
        two_part = ir_claims_two_part()
        bare = [{"id": "C1", "number": 1, "type": "independent", "text": "A device comprising a housing 10, characterised in that it folds."}]
        german = [{"id": "C1", "number": 1, "type": "independent", "text": "Vorrichtung mit Gehäuse (10), dadurch gekennzeichnet, dass eine Feder vorgesehen ist."}]
        french = [{"id": "C1", "number": 1, "type": "independent", "text": "Dispositif comprenant un boîtier (10), caractérisé en ce que le loquet est sollicité."}]
        self.assertEqual(profiles.lint_epo_rule43_1(one_part)[0]["code"], "EPO_RULE_43_1_TWO_PART_MISSING")
        self.assertEqual(profiles.lint_epo_rule43_1(two_part), [])
        self.assertEqual(profiles.lint_epo_rule43_1(german), [])
        self.assertEqual(profiles.lint_epo_rule43_1(french), [])
        self.assertEqual(profiles.lint_epo_rule43_7(two_part, ["10"]), [])
        self.assertTrue(any(
            finding["code"] == "EPO_RULE_43_7_UNPARENTHESIZED_REFERENCE_SIGN"
            for finding in profiles.lint_epo_rule43_7(bare, ["10"])
        ))
        self.assertTrue(profiles.run_epo_claim_linters(two_part, ["10"])["ok"])

        # Art. 123(2) zero-waiver audit.
        ir = epo_ir()
        clean_audit = profiles.audit_epo_added_matter(ir, ir["asFiledBaseline"])
        self.assertTrue(clean_audit["ok"])
        self.assertTrue(clean_audit["zeroWaiver"])
        added = {**ir, "description": ir["description"] + "\n\nA newly added carbon fibre layer is present."}
        added_audit = profiles.audit_epo_added_matter(added, ir["asFiledBaseline"])
        self.assertFalse(added_audit["ok"])
        self.assertTrue(all(not finding["waiverAllowed"] for finding in added_audit["findings"]))
        missing_baseline = profiles.audit_epo_added_matter({key: value for key, value in ir.items() if key != "asFiledBaseline"})
        self.assertEqual(missing_baseline["findings"][0]["code"], "BASELINE_MISSING")

        # Route, translation pass-through, MyEPO scopes and T0 eval hook.
        self.assertEqual(profiles.validate_epo_route("euro_direct", "en", {"filingRoute": "direct"}), ("euro_direct", "EN"))
        self.assertEqual(profiles.validate_epo_route("euro_pct", "fr", ir), ("euro_pct", "FR"))
        with self.assertRaises(profiles.ProfileBlocked) as route_error:
            profiles.validate_epo_route("euro_pct", "EN", {"filingRoute": "direct"})
        self.assertEqual(route_error.exception.code, "euro_pct_requires_pct_application")
        with self.assertRaises(profiles.ProfileBlocked) as translation_error:
            profiles.validate_epo_translations([], "en", "FR")
        self.assertEqual(translation_error.exception.code, "EPO_AUTO_TRANSLATION_FORBIDDEN")
        with self.assertRaises(profiles.ProfileBlocked) as machine_error:
            profiles.validate_epo_translations(
                [{"language": "FR", "humanTranslated": False, "machineTranslated": True, "contentBase64": "aGVsbG8="}],
                "en", "FR",
            )
        self.assertEqual(machine_error.exception.code, "EPO_AUTO_TRANSLATION_FORBIDDEN")
        human = profiles.validate_epo_translations(
            [{"language": "FR", "humanTranslated": True, "contentBase64": "aGVsbG8="}], "en", "FR",
        )
        self.assertEqual(len(human), 1)
        self.assertTrue(human[0]["passThrough"])
        self.assertEqual(profiles.validate_myepo_scopes(profiles.MYEPO_READ_ONLY_SCOPES), list(profiles.MYEPO_READ_ONLY_SCOPES))
        for forbidden in ("myepo:online-filing:write", "myepo:submit", "myepo:write", "epo:online-filing"):
            with self.assertRaises(profiles.ProfileBlocked) as scope_error:
                profiles.validate_myepo_scopes(["openid", "myepo:read", forbidden])
            self.assertEqual(scope_error.exception.code, "myepo_scope_forbidden")
        t0 = profiles.run_ep_t0_eval_suite()
        self.assertEqual(t0["tier"], "T0")
        self.assertEqual(t0["failed"], 0)
        self.assertEqual(t0["passed"], t0["total"])

        # EPO package helper with Form 1001/1200, EPO DOCX, POA blank signature, drawings, FR translation, EUR fees.
        drawing = {
            "fileName": "fig1.pdf", "pdfaConformance": "PDF/A-1b",
            "contentBase64": base64.b64encode(PDFA1B).decode("ascii"),
        }
        built = profiles.build_epo_package(
            ir, route_kind="euro_pct", language="FR", verification_id="verification-ep-1",
            attestation_id="att-1", ep_practitioner_user_id="ep_attr", ep_credential_id="cred-1",
            audit=clean_audit,
            drawings=[drawing],
            translation_artifacts=[{"name": "fr.txt", "language": "FR", "humanTranslated": True, "contentBase64": "aGVsbG8="}],
            representative=valid_rep,
        )
        names = [artifact["name"] for artifact in built["artifacts"]]
        for required in (
            "epo-form-1001-draft.json", "epo-form-1200-draft.json", "epo-application.docx",
            "epo-poa.docx", "drawings/fig1.pdf", "translations/fr.txt", "epo-fee-estimate.json",
        ):
            self.assertIn(required, names)
        poa = next(a for a in built["artifacts"] if a["name"] == "epo-poa.docx")
        self.assertTrue(any(line.startswith("Signature:") for line in profiles.docx_text(poa["content"])))
        self.assertEqual(built["feeEstimate"]["currency"], "EUR")
        self.assertTrue(built["manifest"]["art123_2"]["zeroWaiver"])
        self.assertFalse(built["manifest"]["autoTranslation"])
        self.assertFalse(built["manifest"]["myepo"]["tokensAtRest"])
        self.assertEqual(built["manifest"]["signatures"], "blank")

    def test_cn_jp_kr_national_phase_gating_linters_kit_and_bundle(self):
        ir = cn_ir()
        self.assertTrue(profiles.validate_national_phase_source_ir(ir)["ok"])
        with self.assertRaises(profiles.ProfileBlocked) as non_english:
            profiles.validate_national_phase_source_ir({**ir, "sourceLanguage": "zh-CN"})
        self.assertEqual(non_english.exception.code, "NATIONAL_PHASE_ENGLISH_SOURCE_REQUIRED")
        with self.assertRaises(profiles.ProfileBlocked) as paris:
            profiles.validate_national_phase_source_ir({**ir, "filingRoute": "direct", "internationalApplication": None})
        self.assertEqual(paris.exception.code, "PARIS_ROUTE_DIRECT_FORBIDDEN")
        with self.assertRaises(profiles.ProfileBlocked) as no_pct:
            profiles.validate_national_phase_source_ir({**ir, "internationalApplication": None})
        self.assertEqual(no_pct.exception.code, "NATIONAL_PHASE_REQUIRES_PCT_ROUTE")
        self.assertEqual(profiles.check_cn_art19_secrecy_gate(ir)["status"], "cleared")
        self.assertEqual(profiles.check_cn_art19_secrecy_gate({**ir, "ffl": {"cnArt19": "not_required"}})["status"], "not_required")
        for ffl in ({"cnArt19": "pending"}, {}, {"cnArt19": "cleared"}):
            with self.assertRaises(profiles.ProfileBlocked) as gate_error:
                profiles.check_cn_art19_secrecy_gate({**ir, "ffl": ffl})
            self.assertEqual(gate_error.exception.code, "CN_ART19_SECRECY_EXAMINATION_REQUIRED")

        self.assertEqual(profiles.lint_cn_two_part_claims([
            {"id": "C1", "number": 1, "type": "independent", "text": "一种折叠坡道，其特征在于，包括铰链。"},
        ]), [])
        self.assertEqual(profiles.lint_cn_two_part_claims([
            {"id": "C1", "number": 1, "type": "independent", "text": "一种折叠坡道，包括铰链。"},
        ])[0]["code"], "CN_TWO_PART_MISSING")
        multi = jp_multi_ir()["claims"]
        self.assertEqual(profiles.lint_jp_kr_multi_dependent(multi[:3], "JP"), [])
        jp_findings = profiles.lint_jp_kr_multi_dependent(multi, "JP")
        self.assertEqual(jp_findings[0]["code"], "JP_MULTI_MULTI_DEPENDENT")
        self.assertEqual(jp_findings[0]["claimId"], "C4")
        self.assertEqual(profiles.lint_jp_kr_multi_dependent(multi, "KR")[0]["code"], "KR_MULTI_MULTI_DEPENDENT")

        kit_result = profiles.build_translation_kit(
            ir, handoff_id="handoff-py-1", matter_id="matter-py-1", jurisdiction="CN",
            profile_key="cn-national-phase", profile_version="2026.1",
            local_agent_grant_id="grant-1", local_agent_user_id="local_agent_cn",
        )
        kit = kit_result["kit"]
        self.assertEqual(kit["targetLanguage"], "zh-CN")
        self.assertEqual(kit["sourceLanguage"], "en")
        self.assertEqual(kit["localAgentAuthority"], "CN Art. 18")
        self.assertFalse(kit["autonomousFiling"])
        self.assertTrue(kit["translationAttestationRequired"])
        self.assertTrue(kit["referenceDraftExcludedFromFilingBundle"])
        self.assertEqual(kit_result["kitSha256"], profiles.hash_canonical(kit))
        segment_map = {}
        for segment in kit["segments"]:
            if segment["kind"] == "claim":
                segment_map[segment["segmentId"]] = "一种合成坡道折叠方法，包括释放闩锁(10)，其特征在于，所述闩锁在展开时锁定。"
            else:
                segment_map[segment["segmentId"]] = f"中文译文：{segment['sourceText']}"
        self.assertEqual(profiles.check_segment_coverage(kit["segments"], segment_map), [])
        self.assertTrue(profiles.check_segment_coverage(kit["segments"], {**segment_map, "EXTRA": "x"}))
        self.assertTrue(profiles.check_structural_parity(ir, kit, segment_map)["ok"])
        bad_sign_map = {**segment_map, kit["segments"][4]["segmentId"]: "一种合成坡道折叠方法，其特征在于，所述闩锁展开时锁定。"}
        # Locate the claim segment explicitly to avoid assumptions about paragraph count.
        claim_segment = next(segment for segment in kit["segments"] if segment["kind"] == "claim")
        bad_sign_map = {**segment_map, claim_segment["segmentId"]: "一种合成坡道折叠方法，其特征在于，所述闩锁展开时锁定。"}
        bad_parity = profiles.check_structural_parity(ir, kit, bad_sign_map)
        self.assertFalse(bad_parity["ok"])
        self.assertTrue(any(item["code"] == "STRUCTURAL_PARITY_REFERENCE_SIGN_MISSING" for item in bad_parity["findings"]))

        translation_hash = profiles.compute_translation_hash(segment_map)
        attestation = {
            "attestationId": "att-py-1", "uploadId": "upload-py-1",
            "attestedByUserId": "local_agent_cn", "statement": "I translated and attest this text.",
            "targetLanguage": "zh-CN", "translationSha256": translation_hash,
            "sourceIrSha256": profiles.canonical_ir_hash(ir), "handoffId": "handoff-py-1",
            "attestedAt": "2026-01-15T12:00:00Z", "attestationSha256": "a" * 64,
        }
        reference_draft = profiles.build_watermarked_reference_draft(ir, handoff_id="handoff-py-1", jurisdiction="CN")
        self.assertFalse(reference_draft["insideFilingBundle"])
        self.assertTrue(reference_draft["excludedFromFilingBundle"])
        self.assertIn("REFERENCE DRAFT — NOT FOR FILING — OUTSIDE FILING BUNDLE", reference_draft["watermark"])
        drawing = {
            "fileName": "fig1.pdf", "pdfaConformance": "PDF/A-1b",
            "contentBase64": base64.b64encode(PDFA1B).decode("ascii"),
        }
        bundle = profiles.build_national_filing_bundle(
            ir, jurisdiction="CN", handoff_id="handoff-py-1", kit=kit, segment_map=segment_map,
            translation_sha256=translation_hash, attestation=attestation,
            local_agent_grant_id="grant-1", local_agent_user_id="local_agent_cn",
            verification_id="verification-cn-1", drawings=[drawing],
            reference_draft_sha256=reference_draft["sha256"],
        )
        names = [artifact["name"] for artifact in bundle["artifacts"]]
        for required in (
            "local-agent-claims-CN.docx", "local-agent-description-CN.docx",
            "drawings/fig1.pdf", "translation-segments.json", "translation-attestation.json",
            "cn-fee-estimate.json",
        ):
            self.assertIn(required, names)
        self.assertFalse(any("reference" in name for name in names))
        manifest = bundle["manifest"]
        self.assertTrue(manifest["zeroAutonomousFiling"])
        self.assertEqual(manifest["filingChannel"], "local_agent_human_submission")
        self.assertEqual(manifest["localAgentAuthority"], "CN Art. 18")
        self.assertEqual(manifest["feeEstimate"]["currency"], "CNY")
        self.assertTrue(manifest["referenceDraft"]["excludedFromFilingBundle"])
        self.assertFalse(manifest["referenceDraft"]["insideFilingBundle"])
        self.assertEqual(manifest["referenceDraft"]["sha256"], reference_draft["sha256"])
        self.assertEqual(bundle["manifestSha256"], profiles.hash_canonical(manifest))
        # JP multi-dependent claims blocked by local linter inside bundle validation.
        jp_kit = profiles.build_translation_kit(
            jp_multi_ir(), handoff_id="handoff-jp-py", matter_id="matter-py-1", jurisdiction="JP",
            profile_key="jp-national-phase", profile_version="2026.1", local_agent_grant_id="grant-jp",
        )["kit"]
        jp_map = {segment["segmentId"]: f"日本語訳：{segment['sourceText']}" for segment in jp_kit["segments"]}
        jp_map[next(segment for segment in jp_kit["segments"] if segment["kind"] == "claim")["segmentId"]] = "ヒンジ(10)を備える坡道。"
        jp_hash = profiles.compute_translation_hash(jp_map)
        with self.assertRaises(profiles.ProfileBlocked) as jp_error:
            profiles.build_national_filing_bundle(
                jp_multi_ir(), jurisdiction="JP", handoff_id="handoff-jp-py", kit=jp_kit, segment_map=jp_map,
                translation_sha256=jp_hash,
                attestation={
                    "translationSha256": jp_hash, "sourceIrSha256": profiles.canonical_ir_hash(jp_multi_ir()),
                    "handoffId": "handoff-jp-py", "targetLanguage": "ja", "attestationSha256": "b" * 64,
                },
                local_agent_grant_id="grant-jp", local_agent_user_id="local_agent_jp",
                verification_id="verification-jp-1",
            )
        self.assertEqual(jp_error.exception.code, "LOCAL_LINTER_FAILED")


@unittest.skipUnless(ADMIN_URL, "set PATENT_TEST_ADMIN_DATABASE_URL to an isolated test server's admin DSN")
class ProfileSchemaTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if urlsplit(ADMIN_URL).hostname not in {"localhost", "127.0.0.1"}:
            raise ValueError("Use a disposable localhost Postgres cluster.")
        cls.dbname = f"profiles_{uuid4().hex}"
        with psycopg.connect(ADMIN_URL, autocommit=True) as admin:
            admin.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(cls.dbname)))
        cls.addClassCleanup(cls.drop_test_database)
        cls.owner = psycopg.connect(ADMIN_URL, dbname=cls.dbname, autocommit=True, row_factory=dict_row)
        cls.addClassCleanup(cls.owner.close)
        cls.owner.execute((ROOT / "db/bootstrap-roles.sql").read_text())
        cls.owner.execute("SET ROLE patent_schema")
        for migration in sorted((ROOT / "db/migrations").glob("*.sql")):
            cls.owner.execute(migration.read_text())
        cls.worker = psycopg.connect(ADMIN_URL, dbname=cls.dbname, autocommit=True, row_factory=dict_row)
        cls.addClassCleanup(cls.worker.close)
        cls.worker.execute("SET ROLE patent_worker")

    @classmethod
    def drop_test_database(cls):
        with psycopg.connect(ADMIN_URL, autocommit=True) as admin:
            admin.execute(sql.SQL("DROP DATABASE {}").format(sql.Identifier(cls.dbname)))

    def test_profile_catalog_is_seeded_disabled_and_tenant_tables_force_rls(self):
        profiles_rows = self.worker.execute(
            "SELECT profile_key, profile_version, enabled FROM patent.international_profiles ORDER BY profile_key"
        ).fetchall()
        self.assertEqual(len(profiles_rows), 5)
        self.assertEqual({row["profile_key"] for row in profiles_rows}, {
            "pct-chapter-i-en", "epo", "cn-national-phase", "jp-national-phase", "kr-national-phase",
        })
        self.assertTrue(all(row["enabled"] is False for row in profiles_rows))
        schedules = self.worker.execute(
            "SELECT schedule_id, currency FROM patent.profile_fee_schedules ORDER BY schedule_id"
        ).fetchall()
        self.assertEqual(len(schedules), 5)
        self.assertEqual({row["currency"] for row in schedules}, {"CHF", "EUR", "CNY", "JPY", "KRW"})
        rls_rows = self.worker.execute(
            """SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
                 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'patent' AND c.relkind = 'r'
                  AND EXISTS (SELECT 1 FROM pg_attribute a
                               WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)
                  AND (c.relname LIKE 'profile_%' OR c.relname = 'international_practitioner_credentials')
                ORDER BY c.relname"""
        ).fetchall()
        self.assertGreaterEqual(len(rls_rows), 15)
        for row in rls_rows:
            self.assertTrue(row["relrowsecurity"], row["relname"])
            self.assertTrue(row["relforcerowsecurity"], row["relname"])
        token_columns = self.worker.execute(
            """SELECT table_name, column_name FROM information_schema.columns
                WHERE table_schema = 'patent' AND table_name LIKE '%profile%'
                  AND (column_name ILIKE '%token%' OR column_name ILIKE '%secret%')"""
        ).fetchall()
        self.assertEqual(token_columns, [])
        self.assertFalse(self.worker.execute(
            "SELECT patent.is_international_practitioner_active('user_none', 'EP', now()) AS active"
        ).fetchone()["active"])
        # Runtime worker can read catalog but cannot mutate it.
        with self.assertRaises(psycopg.errors.InsufficientPrivilege):
            self.worker.execute("UPDATE patent.international_profiles SET enabled = true")


if __name__ == "__main__":
    unittest.main()
