import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { Pool } from "pg";
import type { UserIdentity } from "../src/access";
import { canonicalDisclosureKG, makeDisclosureOperations, makeTextSource, normalizeDisclosureKG } from "../src/disclosure-kg";
import {
  canonicalClaimTree, claimFreezeGate, claimTreeHash, generateClaimTree, impactedSlots,
  makeClaimTreeOperations, parseSuppliedClaims, validateClaimTree,
} from "../src/claim-tree";
import { makeTenancyOperations } from "../src/tenancy";

const adminUrl = () => {
  const url = new URL(process.env.PATENT_TEST_ADMIN_DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname), "Use a disposable localhost Postgres cluster.");
  return url;
};
type Identity = UserIdentity & { id: string };

test("fee-aware Claim Tree, verbatim supplied-claim fast path, Claim Freeze and post-freeze scoped invalidation", { timeout: 120_000 }, async (t) => {
  const url = adminUrl();
  const name = `patent_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: url.toString(), ssl: false });
  await admin.query(await readFile(new URL("../../db/bootstrap-roles.sql", import.meta.url), "utf8"));
  await admin.query(`CREATE DATABASE "${name}" OWNER patent_schema`);
  const dsn = (role: string) => {
    const roleUrl = new URL(url);
    roleUrl.pathname = `/${name}`;
    roleUrl.username = role;
    roleUrl.password = "";
    return roleUrl.toString();
  };
  const adminDb = new Pool({ connectionString: dsn("postgres"), ssl: false });
  const schema = new Pool({ connectionString: dsn("patent_schema"), ssl: false });
  const web = new Pool({ connectionString: dsn("patent_web"), ssl: false });
  const worker = new Pool({ connectionString: dsn("patent_worker"), ssl: false });
  t.after(async () => {
    await Promise.allSettled([web.end(), schema.end(), worker.end(), adminDb.end()]);
    try {
      await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  });
  for (const file of (await readdir(new URL("../../db/migrations/", import.meta.url))).filter((f) => f.endsWith(".sql")).sort()) {
    await schema.query(await readFile(new URL(`../../db/migrations/${file}`, import.meta.url), "utf8"));
  }

  const clock = new Date("2026-04-02T10:00:00.000Z");
  const now = () => clock;
  const identities = new Map<string, Identity>();
  let currentUser = "";
  const asUser = async <T>(identity: Identity, run: () => Promise<T>): Promise<T> => {
    currentUser = identity.id;
    identities.set(currentUser, identity);
    return run();
  };
  const readIdentity = async () => identities.get(currentUser) ?? null;
  const tenancy = makeTenancyOperations(web, readIdentity, { now });
  const disclosure = makeDisclosureOperations(web, readIdentity, { now });
  const claims = makeClaimTreeOperations(web, readIdentity, { now });

  const inventor: Identity = { id: "user_claim_inventor", email: "claim-inventor@example.test", emailVerified: true };
  const other: Identity = { id: "user_claim_other", email: "claim-other@example.test", emailVerified: true };
  const sourceText = [
    "mechanical ramp handling", "unstable rolling items", "controller component sends data flow",
    "tray catches rolling items", "cushion reduces rolling energy", "30 degree threshold parameter",
    "tray and cushion", "alternative elastomer bumper", "API response report observable on display",
    "ramp means an inclined tray",
  ].join(" ");
  const source = makeTextSource("SRC0001", sourceText);
  const anchor = (substring: string) => {
    const start = sourceText.indexOf(substring);
    assert.ok(start >= 0, substring);
    return { kind: "text" as const, sourceId: "SRC0001", start, end: start + substring.length };
  };
  const nodeDefs: Array<[string, any, string]> = [
    ["FIELD", "FIELD", "mechanical ramp handling"], ["PROBLEM", "PROBLEM", "unstable rolling items"],
    ["COMPONENT", "COMPONENT", "controller component sends data flow"], ["STEP", "STEP", "tray catches rolling items"],
    ["DATA_FLOW", "DATA_FLOW", "controller component sends data flow"], ["PARAMETER", "PARAMETER", "30 degree threshold parameter"],
    ["EMBODIMENT", "EMBODIMENT", "tray and cushion"], ["ALTERNATIVE", "ALTERNATIVE", "alternative elastomer bumper"],
    ["OBSERVABLE_ARTIFACT", "OBSERVABLE_ARTIFACT", "API response report observable on display"],
    ["TERM", "TERM", "ramp means an inclined tray"],
  ];
  const ids = new Map<string, string>();
  const nodes = nodeDefs.map(([, type, description], index) => {
    const id = `KG.N${String(index + 1).padStart(4, "0")}`;
    ids.set(type, id);
    return {
      id, type, label: type, description,
      provenance: "INVENTOR_ATTESTED" as const, sourceId: "SRC0001", anchor: anchor(description),
    };
  });
  nodes.push({
    id: "KG.N0011", type: "COMPONENT" as any, label: "Hypothesized", description: "quarantined model component",
    provenance: "MODEL_HYPOTHESIS" as any, sourceId: "SRC0001",
    anchor: { kind: "text", sourceId: "SRC0001", start: 0, end: 10 },
  } as any);
  nodes.push({
    id: "KG.N0012", type: "TECHNICAL_EFFECT" as any, label: "Effect",
    description: "reduced rolling energy through the cushion",
    provenance: "DERIVED" as any, derivationRuleId: "RULE_EFFECT_V1",
  } as any);
  const kg = normalizeDisclosureKG({
    schemaVersion: "disclosure-kg-v1", sources: [source], nodes, edges: [],
    hypotheses: [{ id: "HYP0001", label: "Hyp", description: "model proposal", nodeType: "COMPONENT", status: "pending" }],
  });
  const passingChecks = {
    detectability: { claims: [{ claimId: "C1", score: 0.82, tag: "wire_api_observable" }] },
    dividedInfringement: { singleActorClean: true, dividedActorsCount: 1 },
  };

  await t.test("validates numbering, dependencies, types, spans, grounding, fee budgets, supplied verbatim claims and freeze gate", () => {
    const generated = generateClaimTree(kg);
    assert.equal(generated.passed, true, JSON.stringify(generated.findings));
    const tree = generated.tree as any;
    assert.ok(tree.claims.some((claim: any) => claim.type === "method" && claim.isIndependent));
    assert.ok(tree.claims.some((claim: any) => claim.type === "system" && claim.isIndependent));
    assert.ok(tree.claims.length <= 10);
    for (const claim of tree.claims) {
      assert.equal(claim.id, `C${claim.number}`);
      for (const element of claim.elements) {
        assert.equal(claim.text.slice(element.start, element.end), element.text);
        const eligible = new Set(kg.nodes.filter((n) => n.provenance !== "MODEL_HYPOTHESIS").map((n) => n.id));
        assert.ok(element.kgNodeIds.some((id: string) => eligible.has(id)));
      }
    }
    assert.ok((generated.findings as any[]).some((finding: any) =>
      finding.code === "RESTRICTION_RISK_MULTIPLE_FAMILIES" && finding.severity === "warning"));
    // Fee caps: 11 claims require explicit acknowledgment; US independent > 3 also blocked.
    const bigClaims = structuredClone(tree.claims);
    const base = bigClaims.find((claim: any) => !claim.isIndependent);
    while (bigClaims.length < 11) {
      const number = bigClaims.length + 1;
      const clone = structuredClone(base);
      clone.id = `C${number}`;
      clone.number = number;
      clone.parentIds = ["C1"];
      clone.elements.forEach((element: any, index: number) => { element.id = `C${number}.E${index + 1}`; });
      bigClaims.push(clone);
    }
    const blocked = validateClaimTree({ schemaVersion: "claim-tree-v1", claims: bigClaims }, kg);
    assert.equal(blocked.passed, false);
    assert.ok(blocked.hardBlocks.some((finding) => finding.code === "INDIA_TOTAL_CLAIMS_EXCEEDED"));
    const acked = validateClaimTree({ schemaVersion: "claim-tree-v1", claims: bigClaims }, kg, {
      feeAcknowledgment: { acknowledged: true, byUserId: inventor.id },
    });
    assert.equal(acked.passed, true);
    assert.ok(acked.findings.some((finding) => finding.code === "INDIA_TOTAL_CLAIMS_EXCEEDED" && finding.severity === "warning"));
    // Multiple dependent disallowed by default, allowed explicitly.
    const supplied = [
      "A method comprising: receiving an API sensor reading; computing a control output on the display.",
      "The method of claim 1 or 2, wherein the controller component sends a data flow record.",
    ];
    const parsedMulti = parseSuppliedClaims(supplied, kg);
    assert.ok((parsedMulti.findings as any[]).some((finding: any) => finding.code === "MULTIPLE_DEPENDENT_DISALLOWED"));
    const allowedMulti = validateClaimTree(parsedMulti.tree, kg, { allowMultipleDependent: true });
    assert.ok(!allowedMulti.findings.some((finding) => finding.code === "MULTIPLE_DEPENDENT_DISALLOWED"));
    // Verbatim supplied-claim preservation + deterministic extraction.
    const odd = "A method comprising: tray catches rolling items;  cushion reduces rolling energy. ";
    const imported = parseSuppliedClaims({
      claims: [
        { text: odd, type: "method" },
        { text: "The method of claim 1, wherein the controller component sends data flow." },
      ],
    }, kg);
    assert.equal(imported.verbatimPreserved, true);
    assert.equal((imported.claims as any[])[0].text, odd);
    assert.deepEqual((imported.claims as any[])[1].parentIds, ["C1"]);
    for (const claim of imported.claims as any[]) {
      for (const element of claim.elements) {
        assert.equal(claim.text.slice(element.start, element.end), element.text);
      }
    }
    assert.equal(imported.hash, claimTreeHash(imported.tree));
    const gapImport = parseSuppliedClaims({
      claims: [{
        text: "A system comprising: a quantum flux capacitor.", type: "system",
        elements: [{ kgNodeIds: ["KG.N0011"] }],
      }],
    }, kg);
    assert.equal(gapImport.passed, false);
    const gap = (gapImport.findings as any[]).find((finding) => finding.code === "GROUNDING_GAP");
    assert.equal(gap.targetId, "C1.E1");
    assert.equal(gap.targetedGap.elementId, "C1.E1");
    // Freeze gate hard blocks and soft-tier waiver.
    const passing = claimFreezeGate(tree, kg, { gateChecks: passingChecks });
    assert.equal(passing.passed, true, JSON.stringify(passing.hardBlocks));
    const structural = structuredClone(tree);
    structural.claims[0].number = 4;
    assert.ok((claimFreezeGate(structural, kg, { gateChecks: passingChecks }).hardBlocks as any[])
      .some((finding: any) => finding.ruleId === "CLAIM_NUMBERING"));
    const prohibited = structuredClone(tree);
    prohibited.claims[0].text = "A method comprising: a financial transaction settlement.";
    prohibited.claims[0].elements = [{
      id: "C1.E1", text: "a financial transaction settlement",
      start: "A method comprising: ".length,
      end: "A method comprising: ".length + "a financial transaction settlement".length,
      kgNodeIds: ["KG.N0001"],
    }];
    assert.ok((claimFreezeGate(prohibited, kg, { gateChecks: passingChecks }).hardBlocks as any[])
      .some((finding: any) => finding.ruleId === "PROHIBITED_CATEGORY"));
    const undetected = claimFreezeGate(tree, kg, {
      gateChecks: { detectability: { claims: [{ claimId: "C1", score: 0.40, tag: "server_blackbox" }] } },
    });
    assert.ok((undetected.hardBlocks as any[]).some((finding: any) => finding.code === "DETECTABILITY_HARD_BLOCK"));
    const soft = claimFreezeGate(tree, kg, {
      gateChecks: { detectability: { claims: [{ claimId: "C1", score: 0.60, tag: "wire_api_observable" }] } },
    });
    assert.equal(soft.passed, false);
    assert.ok((soft.hardBlocks as any[]).some((finding: any) => finding.code === "DETECTABILITY_SOFT_TIER"));
    const waived = claimFreezeGate(tree, kg, {
      gateChecks: { detectability: { claims: [{ claimId: "C1", score: 0.60, tag: "wire_api_observable" }] } },
      waiver: { tier: "detectability_soft", reason: "Inventor acknowledged soft detectability" },
    });
    assert.equal(waived.passed, true);
    const divided = claimFreezeGate(tree, kg, {
      gateChecks: {
        ...passingChecks,
        dividedInfringement: { singleActorClean: true, dividedActorsCount: 2 },
      },
    });
    assert.ok((divided.hardBlocks as any[]).some((finding: any) => finding.code === "DIVIDED_INFRINGEMENT_HARD_BLOCK"));
    const akamai = claimFreezeGate(tree, kg, {
      gateChecks: {
        ...passingChecks,
        dividedInfringement: {
          singleActorClean: true, dividedActorsCount: 2,
          akamaiAttribution: { theory: "direction_control", specificationBasis: "spec para 5", judgeConfirmed: true },
        },
      },
    });
    assert.equal(akamai.passed, true);
    // Scoped impact helper.
    const edited = structuredClone(tree);
    const claim2 = edited.claims.find((claim: any) => claim.id === "C2")!;
    claim2.elements[0].text = `${claim2.elements[0].text} changed`;
    claim2.elements[0].end = claim2.elements[0].start + claim2.elements[0].text.length;
    claim2.text = `${claim2.text} `;
    const impacts = impactedSlots(tree, edited, [
      { slotId: "details-01", claimElementIds: ["C1.E1"] },
      { slotId: "details-02", claimElementIds: ["C2.E1"] },
    ]);
    assert.deepEqual(impacts.impactedSlots, ["details-02"]);
    assert.deepEqual(impacts.retainedSlots, ["details-01"]);
  });

  await t.test("real Postgres Claim Freeze seals immutable revisions, audits soft-tier waiver and scopes post-freeze impacts", async () => {
    const matterRes = await asUser(inventor, () => tenancy.createMatter({ title: "Synthetic claim matter" }));
    assert.equal(matterRes.status, 201);
    const matterId = (await matterRes.json()).matterId as string;
    const otherMatter = await asUser(other, () => tenancy.createMatter({ title: "Other claim matter" }));
    const otherMatterId = (await otherMatter.json()).matterId as string;
    const kgRevision = await asUser(inventor, () => disclosure.createRevision(matterId, { kg }));
    assert.equal(kgRevision.status, 201);
    assert.equal((await asUser(inventor, () => disclosure.createRevision(otherMatterId, { kg }))).status, 404);
    assert.equal((await asUser(other, () => disclosure.createRevision(otherMatterId, { kg }))).status, 201);
    const generated = generateClaimTree(kg);
    assert.equal(generated.passed, true);
    const persistDraft = await asUser(inventor, () => claims.generate(matterId, {
      persist: true, feeAcknowledgment: { acknowledged: true, byUserId: inventor.id },
    }));
    assert.equal(persistDraft.status, 201);
    const draftBody = await persistDraft.json();
    assert.equal(draftBody.revision.status, "draft");
    assert.equal(draftBody.revision.contentHash, claimTreeHash(generated.tree));
    // Supplied claim fast path preserves verbatim text and persists only when grounded.
    const suppliedResult = await asUser(inventor, () => claims.importSupplied(matterId, {
      claims: [
        { text: "A method comprising: tray catches rolling items; cushion reduces rolling energy.", type: "method" },
        { text: "The method of claim 1, wherein the controller component sends data flow." },
      ],
    }));
    assert.equal(suppliedResult.status, 200);
    const suppliedBody = await suppliedResult.json();
    assert.equal(suppliedBody.verbatimPreserved, true);
    assert.equal((suppliedBody.claims as any[])[0].text,
      "A method comprising: tray catches rolling items; cushion reduces rolling energy.");
    // Human freeze confirmation is mandatory.
    const unconfirmed = await asUser(inventor, () => claims.freeze(matterId, {
      claimTree: generated.tree, gateChecks: passingChecks, confirmHumanFreeze: false,
    }));
    assert.equal(unconfirmed.status, 422);
    // Hard block prevents sealing and writes no revision.
    const hardBlocked = await asUser(inventor, () => claims.freeze(matterId, {
      claimTree: generated.tree,
      gateChecks: { detectability: { claims: [{ claimId: "C1", score: 0.3, tag: "server_blackbox" }] } },
      confirmHumanFreeze: true,
    }));
    assert.equal(hardBlocked.status, 409);
    const beforeFreeze = await adminDb.query("SELECT count(*)::int AS count FROM patent.claim_revisions WHERE matter_id = $1", [matterId]);
    assert.equal(beforeFreeze.rows[0].count, 1);
    // Soft detectability acknowledged by Mode A inventor with audited waiver.
    const softFrozen = await asUser(inventor, () => claims.freeze(matterId, {
      claimTree: generated.tree,
      gateChecks: { detectability: { claims: [{ claimId: "C1", score: 0.62, tag: "wire_api_observable" }] } },
      waiverRequest: { jurisdiction: "US", reason: "Inventor acknowledged soft detectability", details: { axis: "detectability" } },
      confirmHumanFreeze: true,
    }));
    assert.equal(softFrozen.status, 201);
    const softBody = await softFrozen.json();
    assert.equal(softBody.isFrozen, true);
    assert.equal(softBody.waiver.tier, "detectability_soft");
    assert.equal(softBody.waiver.mode, "A");
    const waiverRow = await adminDb.query(
      "SELECT mode, verified_practitioner, tier, reason FROM patent.verification_waivers WHERE waiver_id = $1",
      [softBody.waiver.waiverId],
    );
    assert.deepEqual(waiverRow.rows[0], {
      mode: "A", verified_practitioner: false, tier: "detectability_soft",
      reason: "Inventor acknowledged soft detectability",
    });
    // Passing freeze seals immutable content-hashed Claim Revision.
    const frozenRes = await asUser(inventor, () => claims.freeze(matterId, {
      claimTree: generated.tree, gateChecks: passingChecks, confirmHumanFreeze: true,
    }));
    assert.equal(frozenRes.status, 201);
    const frozenBody = await frozenRes.json();
    assert.equal(frozenBody.isFrozen, true);
    assert.equal(frozenBody.contentHash, claimTreeHash(generated.tree));
    await assert.rejects(adminDb.query(
      "UPDATE patent.claim_revisions SET claim_tree = '{}'::jsonb WHERE revision_id = $1", [frozenBody.revisionId],
    ));
    await assert.rejects(adminDb.query("DELETE FROM patent.claim_revisions WHERE revision_id = $1", [frozenBody.revisionId]));
    await assert.rejects(adminDb.query("DELETE FROM patent.claim_elements"));
    await assert.rejects(adminDb.query("UPDATE patent.claim_freeze_events SET content_hash = $1", ["0".repeat(64)]));
    const elementRows = await adminDb.query(
      "SELECT element_id, claim_id, start_offset, end_offset, eligible_link_count FROM patent.claim_elements WHERE revision_id = $1 ORDER BY element_id",
      [frozenBody.revisionId],
    );
    assert.ok(elementRows.rows.length >= 2);
    assert.ok(elementRows.rows.every((row) => row.eligible_link_count >= 1));
    const latest = await asUser(inventor, () => claims.getLatest(matterId));
    assert.equal(latest.status, 200);
    assert.equal((await latest.json()).isFrozen, true);
    assert.equal((await asUser(other, () => claims.getLatest(matterId))).status, 404);
    const revisions = await asUser(inventor, () => claims.listRevisions(matterId));
    assert.equal(revisions.status, 200);
    assert.ok((await revisions.json()).length >= 3);
    // Seed two affected slots and edit frozen claims: new draft requires re-freeze, only affected slot flagged.
    await adminDb.query(
      `INSERT INTO patent.spec_slots
         (tenant_id, matter_id, slot_id, kind, heading, status, content, created_at, updated_at)
       VALUES
         ((SELECT tenant_id FROM patent.matters WHERE matter_id = $1), $1, 'details-01', 'details',
          'Detailed Description', 'accepted', $2, $4, $4),
         ((SELECT tenant_id FROM patent.matters WHERE matter_id = $1), $1, 'details-02', 'details',
          'Detailed Description', 'accepted', $3, $4, $4)`,
      [matterId, JSON.stringify({ claimElementIds: ["C1.E1"] }),
       JSON.stringify({ claimElementIds: ["C2.E1"] }), clock.toISOString()],
    );
    const editedTree = structuredClone(generated.tree) as any;
    const targetClaim = editedTree.claims.find((claim: any) => claim.elements.some((element: any) => element.id === "C2.E1"))!;
    const element = targetClaim.elements.find((item: any) => item.id === "C2.E1");
    const replacement = `${element.text} updated`;
    targetClaim.text = targetClaim.text.slice(0, element.start) + replacement + targetClaim.text.slice(element.end);
    element.text = replacement;
    element.end = element.start + replacement.length;
    const editedRes = await asUser(inventor, () => claims.editFrozen(matterId, {
      baseRevisionId: frozenBody.revisionId, claimTree: editedTree,
    }));
    assert.equal(editedRes.status, 201);
    const editedBody = await editedRes.json();
    assert.equal(editedBody.status, "draft");
    assert.equal(editedBody.requiresRefreeze, true);
    assert.deepEqual(editedBody.impactedSlots, ["details-02"]);
    assert.deepEqual(editedBody.retainedSlots, ["details-01"]);
    const impactRows = await adminDb.query(
      "SELECT slot_id, impacted FROM patent.claim_revision_impacts WHERE to_revision_id = $1 ORDER BY slot_id",
      [editedBody.revisionId],
    );
    assert.deepEqual(impactRows.rows, [
      { slot_id: "details-01", impacted: false },
      { slot_id: "details-02", impacted: true },
    ]);
    const slots = await adminDb.query(
      "SELECT slot_id, status FROM patent.spec_slots WHERE matter_id = $1 ORDER BY slot_id", [matterId],
    );
    assert.deepEqual(slots.rows, [
      { slot_id: "details-01", status: "accepted" },
      { slot_id: "details-02", status: "needs_redraft" },
    ]);
    // New revision requires fresh human freeze; old frozen revision remains intact.
    const refrozen = await asUser(inventor, () => claims.freeze(matterId, {
      claimTree: editedTree, gateChecks: passingChecks, confirmHumanFreeze: true,
      parentRevisionId: frozenBody.revisionId,
    }));
    assert.equal(refrozen.status, 201);
    const refrozenBody = await refrozen.json();
    assert.equal(refrozenBody.isFrozen, true);
    assert.notEqual(refrozenBody.contentHash, frozenBody.contentHash);
    const oldStillFrozen = await adminDb.query(
      "SELECT content_hash, is_frozen FROM patent.claim_revisions WHERE revision_id = $1", [frozenBody.revisionId],
    );
    assert.deepEqual(oldStillFrozen.rows[0], { content_hash: frozenBody.contentHash, is_frozen: true });
    // Canonical tree hash is deterministic.
    assert.equal(canonicalDisclosureKG(kg).revisionHash.length, 64);
    assert.equal(canonicalClaimTree(generated.tree).hash, generated.hash);
  });
});
