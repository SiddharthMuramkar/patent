import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { Pool } from "pg";
import type { UserIdentity } from "../src/access";
import {
  addHypothesis, addNode, addEdge, canonicalDisclosureKG, checklist, DisclosureKGError,
  evaluateChecklist, evidenceFingerprint, filingArtifact, hypothesisCards, interviewExitState,
  isEligibleProvenance, kgExportState, makeDisclosureOperations, makeDrawingSource,
  makeTextSource, nextInterviewQuestions, normalizeDisclosureKG, ratifyHypothesis,
  resolveSilence, KGExportBlockedError, type DisclosureKG,
} from "../src/disclosure-kg";
import { makeTenancyOperations } from "../src/tenancy";

const adminUrl = () => {
  const url = new URL(process.env.PATENT_TEST_ADMIN_DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname), "Use a disposable localhost Postgres cluster.");
  return url;
};
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

type Identity = UserIdentity & { id: string };

test("provenance-gated Disclosure KG, gap interview, HITL DB ops and KG-edit invalidation", { timeout: 120_000 }, async (t) => {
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
  const migrations = (await readdir(new URL("../../db/migrations/", import.meta.url)))
    .filter((file) => file.endsWith(".sql")).sort();
  for (const file of migrations) {
    await schema.query(await readFile(new URL(`../../db/migrations/${file}`, import.meta.url), "utf8"));
  }

  let clock = new Date("2026-04-01T10:00:00.000Z");
  const now = () => clock;
  const identityByUser = new Map<string, Identity>();
  let currentUser = "";
  const asUser = async <T>(identity: Identity, run: () => Promise<T>): Promise<T> => {
    currentUser = identity.id;
    identityByUser.set(currentUser, identity);
    return run();
  };
  const readIdentity = async () => identityByUser.get(currentUser) ?? null;
  const tenancy = makeTenancyOperations(web, readIdentity, { now });
  const disclosure = makeDisclosureOperations(web, readIdentity, { now });

  const inventor: Identity = {
    id: "user_kg_inventor", email: "kg-inventor@example.test", emailVerified: true,
    firstName: "Kai", lastName: "Inventor",
  };
  const otherInventor: Identity = {
    id: "user_kg_other", email: "kg-other@example.test", emailVerified: true,
  };

  const sourceText = [
    "field: mechanical ramp handling", "problem: unstable rolling items",
    "component: controller component sends data flow", "step: receives sensor reading computes control output",
    "dataflow: data flow record over wire API", "parameter: 30 degree threshold parameter",
    "effect: reduced rolling energy", "embodiment: tray and cushion",
    "alternative: alternative elastomer bumper", "observable: API response report observable on display",
    "term: ramp means an inclined tray",
  ].join(" ");
  const anchorOf = (sourceId: string, substring: string) => {
    const start = sourceText.indexOf(substring);
    assert.ok(start >= 0, substring);
    return { kind: "text" as const, sourceId, start, end: start + substring.length };
  };
  const buildKg = (): DisclosureKG => {
    const source = makeTextSource("SRC0001", sourceText);
    const defs: Array<[string, any, string]> = [
      ["N", "PROBLEM", "unstable rolling items"], ["N", "FIELD", "mechanical ramp handling"],
      ["N", "COMPONENT", "controller component sends data flow"], ["N", "STEP", "receives sensor reading computes control output"],
      ["N", "DATA_FLOW", "data flow record over wire API"], ["N", "PARAMETER", "30 degree threshold parameter"],
      ["N", "TECHNICAL_EFFECT", "reduced rolling energy"], ["N", "EMBODIMENT", "tray and cushion"],
      ["N", "ALTERNATIVE", "alternative elastomer bumper"], ["N", "OBSERVABLE_ARTIFACT", "API response report observable on display"],
      ["N", "TERM", "ramp means an inclined tray"],
    ];
    const nodes = defs.map(([, type, description], index) => ({
      id: `KG.N${String(index + 1).padStart(4, "0")}`,
      type, label: type,
      description, provenance: type === "TECHNICAL_EFFECT" ? "DERIVED" as const : "INVENTOR_ATTESTED" as const,
      derivationRuleId: type === "TECHNICAL_EFFECT" ? "RULE_EFFECT_V1" : undefined,
      sourceId: "SRC0001", anchor: anchorOf("SRC0001", description),
    }));
    const idByType = new Map(defs.map(([, type, description], index) => [type, `KG.N${String(index + 1).padStart(4, "0")}`]));
    const edgePairs: Array<[string, string, string]> = [
      ["PART_OF", "COMPONENT", "EMBODIMENT"], ["PRECEDES", "STEP", "DATA_FLOW"],
      ["PRODUCES", "STEP", "DATA_FLOW"], ["MEASURES", "PARAMETER", "COMPONENT"],
      ["REALIZES", "COMPONENT", "EMBODIMENT"], ["ALTERNATIVE_TO", "ALTERNATIVE", "COMPONENT"],
      ["OBSERVABLE_VIA", "DATA_FLOW", "OBSERVABLE_ARTIFACT"], ["DEPENDS_ON", "PARAMETER", "STEP"],
      ["GROUNDS", "TECHNICAL_EFFECT", "COMPONENT"],
    ];
    const edges = edgePairs.map(([type, from, to], index) => ({
      id: `KG.E${String(index + 1).padStart(4, "0")}`, type, fromNodeId: idByType.get(from)!,
      toNodeId: idByType.get(to)!, provenance: "DERIVED" as const, derivationRuleId: "RULE_EDGE_V1",
    }));
    return normalizeDisclosureKG({
      schemaVersion: "disclosure-kg-v1", sources: [source], nodes, edges,
      hypotheses: [{
        id: "HYP0001", label: "Model vortex brake", description: "model proposed vortex brake",
        nodeType: "COMPONENT", status: "pending", tags: [],
      }],
    });
  };

  await t.test("canonical determinism, anchors, quarantine, export gate, hypothesis decisions and interview checklist", async () => {
    const kg = buildKg();
    assert.equal(kg.nodes.length, 11);
    assert.equal(new Set(kg.edges.map((edge) => edge.type)).size, 9);
    const reversed = normalizeDisclosureKG({
      ...kg,
      sources: [...kg.sources].reverse(), nodes: [...kg.nodes].reverse(), edges: [...kg.edges].reverse(),
    });
    const canonA = canonicalDisclosureKG(kg);
    const canonB = canonicalDisclosureKG(reversed);
    assert.equal(canonA.revisionHash, canonB.revisionHash);
    assert.equal(canonA.canonicalJson.length > 0, true);
    assert.match(canonA.revisionHash, /^[0-9a-f]{64}$/);
    assert.throws(() => normalizeDisclosureKG({
      schemaVersion: "disclosure-kg-v1",
      sources: [{ sourceId: "SRC0001", kind: "text", contentSha256: "0".repeat(64), contentText: "abc" }],
      nodes: [], edges: [], hypotheses: [],
    }), DisclosureKGError);
    assert.throws(() => normalizeDisclosureKG({
      ...kg,
      nodes: [...kg.nodes, {
        id: "KG.N0099", type: "COMPONENT", label: "bad", description: "bad",
        provenance: "INVENTOR_ATTESTED", sourceId: "SRC0001",
        anchor: { kind: "text", sourceId: "SRC0001", start: 0, end: 99999 },
      }],
    }), DisclosureKGError);
    assert.throws(() => normalizeDisclosureKG({
      ...kg,
      nodes: [...kg.nodes, {
        id: "KG.N0098", type: "COMPONENT", label: "bad", description: "bad", provenance: "DERIVED",
      }],
    }), DisclosureKGError);
    const eligible = new Set(kg.nodes.filter((node) => isEligibleProvenance(node.provenance, node.derivationRuleId)).map((n) => n.id));
    assert.equal(eligible.has("KG.N0003"), true);
    assert.equal(isEligibleProvenance("MODEL_HYPOTHESIS"), false);
    const exportState = kgExportState(kg);
    assert.equal(exportState.exportBlocked, false);
    assert.ok(exportState.eligibleLinkCount >= 11);
    const artifact = filingArtifact(kg);
    const artifactText = JSON.stringify(artifact);
    assert.equal(artifactText.includes("HYP0001"), false);
    assert.equal(artifactText.includes("MODEL_HYPOTHESIS"), false);
    const quarantined = normalizeDisclosureKG({
      sources: kg.sources,
      nodes: [{ ...kg.nodes[0], provenance: "MODEL_HYPOTHESIS" }],
      edges: [], hypotheses: kg.hypotheses,
    });
    assert.equal(kgExportState(quarantined).exportBlocked, true);
    assert.throws(() => filingArtifact(quarantined), KGExportBlockedError);
    // Silence never ratifies; explicit accept/edit/reject produce audit events and eligible nodes.
    assert.equal(resolveSilence(kg).hypotheses[0].status, "pending");
    const accepted = ratifyHypothesis(kg, "HYP0001", "accept", { actorUserId: inventor.id, now: clock, reason: "attested" });
    assert.equal(accepted.kg.hypotheses[0].status, "accepted");
    assert.ok(accepted.kg.nodes.some((node) => node.provenance === "INVENTOR_RATIFIED_PROPOSAL"));
    assert.equal(accepted.auditEvents[0].eventType, "hypothesis_accepted");
    const edited = ratifyHypothesis(kg, "HYP0001", "edit", {
      actorUserId: inventor.id, now: clock, edited: { label: "Inventor edited brake", description: "inventor description" },
    });
    assert.equal(edited.kg.hypotheses[0].status, "edited");
    assert.equal(edited.auditEvents[0].eventType, "hypothesis_edited");
    const rejected = ratifyHypothesis(kg, "HYP0001", "reject", { actorUserId: inventor.id, now: clock, reason: "no" });
    assert.equal(rejected.kg.hypotheses[0].status, "rejected");
    assert.throws(() => ratifyHypothesis(accepted.kg, "HYP0001", "accept", { actorUserId: inventor.id, now: clock }), DisclosureKGError);
    // Checklist, targeted questions and gap-waiver exit state.
    const check = evaluateChecklist(kg);
    assert.ok(check.length >= 11);
    assert.ok(check.filter((item) => item.category === "mandatory").every((item) => item.status === "satisfied"));
    const simpleKg = addHypothesis(
      addNode(normalizeDisclosureKG({ schemaVersion: "disclosure-kg-v1", sources: [], nodes: [], edges: [], hypotheses: [] }), {
        type: "COMPONENT", label: "Controller", description: "controller component",
        provenance: "INVENTOR_ATTESTED",
        source: makeTextSource("SRC0001", "controller component"),
        anchor: { kind: "text", sourceId: "SRC0001", start: 0, end: 20 },
      }).kg, { label: "Hyp", description: "hypothesis proposal", nodeType: "STEP" },
    ).kg;
    const questions = nextInterviewQuestions(simpleKg, { budget: 2 });
    assert.equal(questions.length, 2);
    assert.equal(questions[0].blocking, true);
    assert.equal(hypothesisCards(simpleKg).length, 1);
    const gap = {
      gapId: randomUUID(), checklistKey: "problem_field", description: "unknown",
      status: "waived" as const, dependentSlots: ["background"],
    };
    const openGap = { ...gap, gapId: randomUUID(), checklistKey: "sequence", status: "open" as const, dependentSlots: ["details-sequence"] };
    const exitBlocked = interviewExitState(simpleKg, { openGaps: [openGap], waivedGaps: [gap], humanConfirmed: true });
    assert.equal(exitBlocked.canExit, false);
    assert.ok(exitBlocked.blockedSlots.includes("background"));
    const allWaived = evaluateChecklist(simpleKg, { waivedKeys: check.map((item) => item.key) });
    void allWaived;
    const waivedOnly = interviewExitState(
      normalizeDisclosureKG({ schemaVersion: "disclosure-kg-v1", sources: [], nodes: [], edges: [], hypotheses: [] }),
      { waivedGaps: checklist.map((item) => ({
        gapId: randomUUID(), checklistKey: item.key, description: "waived", status: "waived" as const,
        dependentSlots: item.dependentSlots,
      })), humanConfirmed: true },
    );
    assert.equal(waivedOnly.canExit, true);
    assert.ok(waivedOnly.blockedSlots.includes("background"));
    assert.equal(evidenceFingerprint(kg, ["KG.N0003"]).length, 64);
  });

  await t.test("persists immutable KG revisions/sources/audits, ratifies hypotheses, HMAC-free invalidation and HITL interview ops", async () => {
    const matterRes = await asUser(inventor, () => tenancy.createMatter({ title: "Synthetic KG matter" }));
    assert.equal(matterRes.status, 201);
    const matterId = (await matterRes.json()).matterId as string;
    const otherMatterRes = await asUser(otherInventor, () => tenancy.createMatter({ title: "Other KG matter" }));
    const otherMatterId = (await otherMatterRes.json()).matterId as string;
    const kg = buildKg();
    const created = await asUser(inventor, () => disclosure.createRevision(matterId, { kg }));
    assert.equal(created.status, 201);
    const createdBody = await created.json();
    assert.equal(createdBody.revisionHash, canonicalDisclosureKG(kg).revisionHash);
    assert.equal(createdBody.exportBlocked, false);
    const stored = await adminDb.query("SELECT canonical_json, revision_hash, document FROM patent.kg_revisions WHERE revision_id = $1", [createdBody.revisionId]);
    assert.equal(stored.rows[0].revision_hash, createdBody.revisionHash);
    assert.ok(stored.rows[0].canonical_json.includes("schemaVersion"));
    await assert.rejects(adminDb.query("UPDATE patent.kg_revisions SET revision_hash = $1 WHERE revision_id = $2", ["0".repeat(64), createdBody.revisionId]));
    await assert.rejects(adminDb.query("DELETE FROM patent.kg_revisions WHERE revision_id = $1", [createdBody.revisionId]));
    await assert.rejects(adminDb.query("DELETE FROM patent.kg_audit_events"));
    await assert.rejects(adminDb.query("DELETE FROM patent.kg_sources"));
    // Cross-tenant blocked by RLS.
    assert.equal((await asUser(otherInventor, () => disclosure.getState(matterId))).status, 404);
    assert.equal((await asUser(inventor, () => disclosure.getState(otherMatterId))).status, 404);
    // Hypothesis decision revises base KG and records audit.
    const decision = await asUser(inventor, () => disclosure.decideHypothesis(matterId, {
      hypothesisId: "HYP0001", decision: "accept", reason: "explicit human accept",
    }));
    assert.equal(decision.status, 201);
    const decisionBody = await decision.json();
    assert.notEqual(decisionBody.revisionHash, createdBody.revisionHash);
    const audits = await adminDb.query(
      "SELECT event_type, subject_id FROM patent.kg_audit_events WHERE matter_id = $1 ORDER BY event_type",
      [matterId],
    );
    assert.ok(audits.rows.some((row) => row.event_type === "hypothesis_accepted" && row.subject_id === "HYP0001"));
    const latestAfterDecision = await asUser(inventor, () => disclosure.getState(matterId));
    const latestKg = (await latestAfterDecision.json()).document as any;
    assert.ok(latestKg.nodes.some((node: any) => node.provenance === "INVENTOR_RATIFIED_PROPOSAL"));
    // KG edit invalidation: register claim binding + slot, then change evidence -> stale + export block.
    const binding = await asUser(inventor, () => disclosure.registerSpecBinding(matterId, {
      slotId: "details-01", claimElementId: "C1.E1", kgNodeIds: ["KG.N0003"],
    }));
    assert.equal(binding.status, 201);
    await adminDb.query(
      `INSERT INTO patent.spec_slots
         (tenant_id, matter_id, slot_id, kind, heading, status, content, created_at, updated_at)
       VALUES ((SELECT tenant_id FROM patent.matters WHERE matter_id = $1), $1, 'details-01', 'details',
               'Detailed Description', 'accepted', $2, $3, $3)`,
      [matterId, JSON.stringify({ claimElementIds: ["C1.E1"] }), clock.toISOString()],
    );
    const changedKg = structuredClone(latestKg);
    changedKg.nodes = changedKg.nodes.map((node: any) => node.id === "KG.N0003"
      ? { ...node, description: "completely changed controller component mechanism" } : node);
    const changedRes = await asUser(inventor, () => disclosure.createRevision(matterId, { kg: changedKg }));
    assert.equal(changedRes.status, 201);
    const changedBody = await changedRes.json();
    assert.equal(changedBody.exportBlocked, true);
    assert.ok(changedBody.blockReasons.includes("CLAIM_GROUNDING_EVIDENCE_CHANGED"));
    assert.ok(changedBody.staleBindings.some((item: any) => item.slotId === "details-01" && item.claimElementId === "C1.E1"));
    const bindingRow = await adminDb.query("SELECT status, stale_reason FROM patent.kg_spec_bindings WHERE matter_id = $1", [matterId]);
    assert.deepEqual(bindingRow.rows[0], { status: "stale", stale_reason: "KG_EVIDENCE_CHANGED" });
    const slotRow = await adminDb.query("SELECT status FROM patent.spec_slots WHERE matter_id = $1 AND slot_id = 'details-01'", [matterId]);
    assert.equal(slotRow.rows[0].status, "blocked_stale");
    const exportGate = await asUser(inventor, () => disclosure.exportGate(matterId));
    assert.equal((await exportGate.json()).exportBlocked, true);
    // Zero eligible link revision blocks export.
    const zeroKg = normalizeDisclosureKG({
      schemaVersion: "disclosure-kg-v1",
      sources: [makeDrawingSource("SRC0001", sha256("drawing-bytes"))],
      nodes: [{ id: "KG.N0001", type: "COMPONENT", label: "Quarantined", description: "quarantined model proposal", provenance: "MODEL_HYPOTHESIS" }],
      edges: [], hypotheses: [],
    });
    const zeroRes = await asUser(otherInventor, () => disclosure.createRevision(otherMatterId, { kg: zeroKg }));
    assert.equal(zeroRes.status, 201);
    const zeroBody = await zeroRes.json();
    assert.equal(zeroBody.exportBlocked, true);
    assert.ok(zeroBody.blockReasons.includes("ZERO_ELIGIBLE_EVIDENCE"));
    // HITL interview ops over real web role: pause, answers, gap, waiver, exit confirm.
    const minimalKg = normalizeDisclosureKG({
      schemaVersion: "disclosure-kg-v1",
      sources: [makeTextSource("SRC0003", "controller component")],
      nodes: [{
        id: "KG.N0001", type: "COMPONENT", label: "Controller", description: "controller component",
        provenance: "INVENTOR_ATTESTED", sourceId: "SRC0003",
        anchor: { kind: "text", sourceId: "SRC0003", start: 0, end: 20 },
      }],
      edges: [],
      hypotheses: [{ id: "HYP0002", label: "Card hypothesis", description: "proposed step", nodeType: "STEP", status: "pending" }],
    });
    assert.equal((await asUser(inventor, () => disclosure.createRevision(matterId, { kg: minimalKg }))).status, 201);
    const interviewStart = await asUser(inventor, () => disclosure.startInterview(matterId, { questionBudget: 8 }));
    assert.equal(interviewStart.status, 201);
    const interview = await interviewStart.json();
    assert.equal(interview.status, "awaiting_human");
    assert.ok(interview.questions.length >= 5);
    assert.equal(interview.cards.length, 1);
    const answers = interview.questions.map((question: any) => ({ checklistKey: question.checklistKey, answer: "I don't know" }));
    const answered = await asUser(inventor, () => disclosure.answerInterview(matterId, interview.sessionId, {
      answers,
      hypothesisDecisions: [{ hypothesisId: "HYP0002", decision: "accept", reason: "accepted in interview" }],
    }));
    assert.equal(answered.status, 200);
    const answeredBody = await answered.json();
    assert.equal(answeredBody.status, "awaiting_human");
    assert.ok(answeredBody.exitState.openGaps.length >= 5);
    const blockedConfirm = await asUser(inventor, () => disclosure.confirmAdvance(matterId, interview.sessionId));
    assert.equal(blockedConfirm.status, 409);
    const gaps = answeredBody.exitState.openGaps as Array<{ gapId: string; dependentSlots: string[] }>;
    let blockedSlots: string[] = [];
    for (const gap of gaps) {
      const waived = await asUser(inventor, () => disclosure.waiveGap(matterId, interview.sessionId, gap.gapId, {
        reason: "Explicit synthetic gap waiver",
      }));
      assert.equal(waived.status, 200);
      blockedSlots = (await waived.json()).blockedSlots;
    }
    assert.ok(blockedSlots.includes("background"));
    const specSlot = await adminDb.query("SELECT status FROM patent.spec_slots WHERE matter_id = $1 AND slot_id = 'background'", [matterId]);
    assert.equal(specSlot.rows[0].status, "blocked_stale");
    const confirmed = await asUser(inventor, () => disclosure.confirmAdvance(matterId, interview.sessionId));
    assert.equal(confirmed.status, 200);
    const confirmedBody = await confirmed.json();
    assert.equal(confirmedBody.advanced, true);
    assert.ok(confirmedBody.exitState.blockedSlots.includes("background"));
    // A new interview can actually satisfy compound mandatory questions without fabricating evidence.
    const secondMatter = await asUser(inventor, () => tenancy.createMatter({ title: "Structured interview" }));
    const secondMatterId = (await secondMatter.json()).matterId;
    assert.equal((await asUser(inventor, () => disclosure.createRevision(secondMatterId, { kg: minimalKg }))).status, 201);
    const opened = await (await asUser(inventor, () => disclosure.startInterview(secondMatterId, { questionBudget: 8 }))).json();
    const complete = await asUser(inventor, () => disclosure.answerInterview(secondMatterId, opened.sessionId, {
      answers: [
        { checklistKey: "problem_field", parts: { problem: "objects accumulate at the inlet", field: "mechanical sorting" } },
        { checklistKey: "sequence", parts: { firstStep: "feed objects onto the tray", nextStep: "move the tray to the exit" } },
        { checklistKey: "architecture_data_flow", parts: { component: "mechanical controller", dataFlow: "a linkage transfers movement to the tray" } },
        { checklistKey: "worked_embodiment", text: "connect the linkage and move one object through the tray" },
        { checklistKey: "technical_effect", text: "objects travel individually through the tray" },
      ],
      hypothesisDecisions: [{ hypothesisId: "HYP0002", decision: "reject", reason: "unsupported" }],
    }));
    assert.equal(complete.status, 200);
    const completed = await complete.json();
    assert.equal(completed.status, "ready_to_advance", JSON.stringify(completed));
    const restored = await (await asUser(inventor, () => disclosure.getState(secondMatterId))).json();
    assert.equal(restored.interview.sessionId, opened.sessionId);
    assert.ok(restored.document.edges.some((edge: any) => edge.type === "PRECEDES"));
    assert.equal((await asUser(inventor, () => disclosure.confirmAdvance(secondMatterId, opened.sessionId))).status, 200);
    const auditTypes = await adminDb.query("SELECT DISTINCT event_type FROM patent.kg_audit_events WHERE matter_id = $1", [matterId]);
    const eventTypes = auditTypes.rows.map((row) => row.event_type);
    for (const expected of ["interview_awaiting_human", "coverage_gap_opened", "coverage_gap_waived", "interview_advanced", "hypothesis_accepted"]) {
      assert.ok(eventTypes.includes(expected), expected);
    }
  });
});
