import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { Pool, type PoolClient } from "pg";
import type { UserIdentity } from "../src/access";
import {
  computeIdsSizeFee,
  extractPriorArtIdentifiers,
  idsFeeAssertion,
  idsFeeAssertionCitation,
  idsNoMaterialityFraming,
  idsTierFee,
  makeIdsLedgerOperations,
  modeANonAdviceNotice,
} from "../src/ids-ledger";
import {
  makeSearchGovernanceOperations,
  makeSearchSandboxOperations,
} from "../src/search-sandbox";
import { makeTenancyOperations } from "../src/tenancy";

const adminUrl = () => {
  const url = new URL(process.env.PATENT_TEST_ADMIN_DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname), "Use a disposable localhost Postgres cluster.");
  return url;
};
const searchSecret = "synthetic-ids-session-secret-0123456789";

async function json<T = Record<string, any>>(response: Response): Promise<T> {
  return response.json() as Promise<T>;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

test("Curated Reference promotion, Rule 56 IDS Ledger, fees, Form 3 sync and ephemeral purge", { timeout: 180_000 }, async (t) => {
  const url = adminUrl();
  const name = `patent_ids_test_${randomUUID().replaceAll("-", "")}`;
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
  const schema = new Pool({ connectionString: dsn("patent_schema"), ssl: false });
  const adminDb = new Pool({ connectionString: dsn("postgres"), ssl: false });
  const web = new Pool({ connectionString: dsn("patent_web"), ssl: false });
  const searchPool = new Pool({ connectionString: dsn("search_worker"), ssl: false });
  t.after(async () => {
    await Promise.allSettled([searchPool.end(), adminDb.end(), web.end(), schema.end()]);
    try {
      await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  });
  const migrations = (await readdir(new URL("../../db/migrations/", import.meta.url)))
    .filter((file) => file.endsWith(".sql"))
    .sort();
  for (const file of migrations) {
    await schema.query(await readFile(new URL(`../../db/migrations/${file}`, import.meta.url), "utf8"));
  }

  let clock = new Date("2026-04-06T12:00:00.000Z");
  const now = () => clock;
  const advance = (ms: number) => {
    clock = new Date(clock.getTime() + ms);
  };
  const identityByUser = new Map<string, UserIdentity | null>();
  let currentUser = "";
  const asUser = async <T>(identity: UserIdentity | null, run: () => Promise<T>): Promise<T> => {
    currentUser = identity?.id ?? "";
    identityByUser.set(currentUser, identity);
    return run();
  };
  const readIdentity = async () => identityByUser.get(currentUser) ?? null;
  const tenancy = makeTenancyOperations(web, readIdentity, { now });
  const ids = makeIdsLedgerOperations(web, readIdentity, { now });
  const searchOps = makeSearchSandboxOperations(searchPool, { now, sessionSecret: searchSecret });
  const governance = makeSearchGovernanceOperations(web, readIdentity, { now });

  const inventor: UserIdentity & { id: string } = {
    id: "user_ids_inventor", email: "inventor@ids.example.test", emailVerified: true,
  };
  const firmOwner: UserIdentity & { id: string } = {
    id: "user_ids_owner", email: "owner@idsfirm.example.test", emailVerified: true,
    orgId: "org_ids_firm", orgRole: "tenant_owner", orgName: "Synthetic IP LLP",
  };
  const firmPractitionerUs: UserIdentity & { id: string } = {
    id: "user_ids_prac_us", email: "prac-us@idsfirm.example.test", emailVerified: true,
    orgId: "org_ids_firm", orgRole: "practitioner",
  };
  const firmPractitionerIn: UserIdentity & { id: string } = {
    id: "user_ids_prac_in", email: "prac-in@idsfirm.example.test", emailVerified: true,
    orgId: "org_ids_firm", orgRole: "practitioner",
  };
  const firmSearcher: UserIdentity & { id: string } = {
    id: "user_ids_searcher", email: "searcher@idsfirm.example.test", emailVerified: true,
    orgId: "org_ids_firm", orgRole: "searcher",
  };
  const firmAssociate: UserIdentity & { id: string } = {
    id: "user_ids_associate", email: "associate@idsfirm.example.test", emailVerified: true,
    orgId: "org_ids_firm", orgRole: "member",
  };

  const state: {
    personalTenantId?: string;
    personalMatterId?: string;
    firmTenantId?: string;
    firmMatterId?: string;
    parentMatterId?: string;
    childMatterId?: string;
    firstReferenceId?: string;
    secondReferenceId?: string;
  } = {};

  await asUser(inventor, async () => {
    const context = await json(await tenancy.context());
    state.personalTenantId = context.tenantId;
    const created = await json(await tenancy.createMatter({ title: "Synthetic IDS fee matter" }));
    state.personalMatterId = created.matterId;
    const parent = await json(await tenancy.createMatter({ title: "Synthetic parent application" }));
    state.parentMatterId = parent.matterId;
    const child = await json(await tenancy.createMatter({ title: "Synthetic child application" }));
    state.childMatterId = child.matterId;
    const uplResidence = await tenancy.setResidenceJurisdiction({ residenceJurisdiction: "US" });
    assert.equal(uplResidence.status, 200);
  });
  for (const identity of [firmPractitionerUs, firmPractitionerIn, firmSearcher, firmAssociate]) {
    await asUser(identity, async () => {
      const ctx = await tenancy.context();
      assert.equal(ctx.status, 200, `provisioning ${identity.id} failed`);
    });
  }
  await asUser(firmOwner, async () => {
    const context = await json(await tenancy.context());
    state.firmTenantId = context.tenantId;
    const created = await json(await tenancy.createMatter({ title: "Synthetic firm IDS matter" }));
    state.firmMatterId = created.matterId;
    for (const [identity, role] of [
      [firmPractitionerUs, "practitioner_reviewer"],
      [firmPractitionerIn, "practitioner_reviewer"],
      [firmSearcher, "guest_reader"],
      [firmAssociate, "inventor_attester"],
    ] as const) {
      if (role === "guest_reader") {
        const res = await tenancy.grantMatterMember(state.firmMatterId!, { userId: identity.id, role: "guest_reader" });
        // guest_reader is valid for internal member grants too; ensure membership exists.
        assert.equal(res.status, 201);
      } else {
        const res = await tenancy.grantMatterMember(state.firmMatterId!, { userId: identity.id, role });
        assert.equal(res.status, 201);
      }
    }
    const evidence = {
      sourceUrl: "https://register.example.test/practitioner/synthetic",
      checkedAt: "2026-04-01T00:00:00Z",
      snapshotSha256: sha256("synthetic-practitioner-register-snapshot"),
    };
    const regUs = await tenancy.registerPractitionerVerification({
      userId: firmPractitionerUs.id, jurisdiction: "US", registrationNumber: "SYN-US-12345",
      registerName: "Synthetic US Register", evidence,
    });
    assert.equal(regUs.status, 201);
    const regIn = await tenancy.registerPractitionerVerification({
      userId: firmPractitionerIn.id, jurisdiction: "IN", registrationNumber: "SYN-IN-67890",
      registerName: "Synthetic IN Register", evidence,
    });
    assert.equal(regIn.status, 201);
  });

  await t.test("Mode A promotion requires an explicit non-advice notice and applies no-materiality framing", async () => {
    const missing = await asUser(inventor, () => ids.promoteReference(state.personalMatterId!, {
      reference: {
        publicationNumber: "US-2019-000111-A1",
        familyId: "FAM-0001",
        title: "Synthetic reference one",
      },
    }));
    assert.equal(missing.status, 422);
    assert.equal((await json(missing)).code, "non_advice_notice_required");
    assert.equal((await json<unknown[]>(await asUser(inventor, () => ids.listReferences(state.personalMatterId!)))).length, 0);

    const promoted = await asUser(inventor, () => ids.promoteReference(state.personalMatterId!, {
      reference: {
        publicationNumber: "US-2019-000111-A1",
        familyId: "FAM-0001",
        title: "Synthetic reference one",
        priorArtIdentifiers: ["US-2019-000111-A1"],
      },
      nonAdviceNotice: true,
    }));
    assert.equal(promoted.status, 201);
    const body = await json(promoted);
    state.firstReferenceId = body.referenceId;
    assert.equal(body.framingCitation, idsNoMaterialityFraming);
    assert.equal(body.framingCitation, "37 CFR §1.97(h)");
    assert.equal(body.noMaterialityFraming, true);
    assert.equal(body.promotionMode, "mode_a_inventor");
    assert.equal(body.nonAdviceNotice, modeANonAdviceNotice);
    assert.equal(body.verificationId, null);
    assert.equal("materialityOpinion" in body, false);
    assert.equal("patentabilityOpinion" in body, false);
    assert.equal("materiality" in body, false);

    const dbRow = await schema.query(
      `SELECT framing_citation, no_materiality_framing, materiality_opinion, patentability_opinion,
              non_advice_notice, promotion_mode
         FROM patent.ids_references WHERE reference_id = $1`,
      [body.referenceId],
    );
    assert.deepEqual(dbRow.rows, [{
      framing_citation: "37 CFR §1.97(h)",
      no_materiality_framing: true,
      materiality_opinion: null,
      patentability_opinion: null,
      non_advice_notice: modeANonAdviceNotice,
      promotion_mode: "mode_a_inventor",
    }]);
    const audit = await adminDb.query(
      "SELECT event_type, details FROM patent.audit_events WHERE event_type = 'curated_reference_promoted'",
    );
    assert.equal(audit.rows.length, 1);
    assert.equal(audit.rows[0].details.framingCitation, "37 CFR §1.97(h)");
    await assert.rejects(
      schema.query(
        `INSERT INTO patent.ids_references
           (tenant_id, matter_id, publication_number, normalized_publication_number, title,
            framing_citation, materiality_opinion, promotion_mode, promoted_by_user_id,
            non_advice_notice, promoted_at)
         VALUES ($1, $2, 'US-0000000-A1', 'US0000000A1', 'Bad', '37 CFR §1.97(h)', 'material',
                 'mode_a_inventor', $3, $4, $5)`,
        [state.personalTenantId, state.personalMatterId, inventor.id, modeANonAdviceNotice, now().toISOString()],
      ),
    );
  });

  await t.test("deduplicates by publication number and patent family and enforces Mode B jurisdiction-matched Verified Practitioner approval", async () => {
    const first = await asUser(inventor, () => ids.promoteReference(state.personalMatterId!, {
      reference: {
        publicationNumber: "US-2019-000111-A1", familyId: "FAM-0001", title: "Duplicate publication format",
      },
      nonAdviceNotice: true,
    }));
    assert.equal(first.status, 200);
    const firstBody = await json(first);
    assert.equal(firstBody.deduplicated, true);
    assert.equal(firstBody.referenceId, state.firstReferenceId);

    const familyDup = await asUser(inventor, () => ids.promoteReference(state.personalMatterId!, {
      reference: {
        publicationNumber: "EP-2020-777777-A1", familyId: "FAM 0001", title: "Same family member",
      },
      nonAdviceNotice: true,
    }));
    assert.equal(familyDup.status, 200);
    const familyBody = await json(familyDup);
    assert.equal(familyBody.deduplicated, true);
    assert.equal(familyBody.referenceId, state.firstReferenceId);

    const second = await asUser(inventor, () => ids.promoteReference(state.personalMatterId!, {
      reference: {
        publicationNumber: "EP-2021-000222-A1", familyId: "FAM-0002", title: "Synthetic reference two",
      },
      nonAdviceNotice: true,
    }));
    assert.equal(second.status, 201);
    const secondBody = await json(second);
    state.secondReferenceId = secondBody.referenceId;
    assert.notEqual(secondBody.referenceId, state.firstReferenceId);
    const listed = await json<unknown[]>(await asUser(inventor, () => ids.listReferences(state.personalMatterId!)));
    assert.equal(listed.length, 2);

    // Searcher stages a candidate from the isolated search schema.
    const sessionResponse = await searchOps.issueSession({
      tenantId: state.firmTenantId, actorUserId: firmSearcher.id, matterId: state.firmMatterId,
    });
    assert.equal(sessionResponse.status, 201);
    const sessionToken = (await json<{ token: string }>(sessionResponse)).token;
    const staged = await searchOps.stageCandidate(sessionToken, {
      publicationNumber: "US-2020-000333-B2", familyId: "FAM-FIRM-1",
      title: "Synthetic staged reference", priorArtIdentifiers: ["US-2020-000333-B2"],
    });
    assert.equal(staged.status, 201);
    const candidate = await json<{ candidateId: string }>(staged);

    const searcherDirect = await asUser(firmSearcher, () => ids.promoteReference(state.firmMatterId!, {
      mode: "mode_b_practitioner", jurisdiction: "US", candidateId: candidate.candidateId,
    }));
    assert.equal(searcherDirect.status, 403);
    assert.equal((await json(searcherDirect)).error.includes("Verified Practitioner"), true);

    const ownerDirect = await asUser(firmOwner, () => ids.promoteReference(state.firmMatterId!, {
      mode: "mode_b_practitioner", jurisdiction: "US", candidateId: candidate.candidateId,
    }));
    assert.equal(ownerDirect.status, 403);

    const inMismatch = await asUser(firmPractitionerIn, () => ids.promoteReference(state.firmMatterId!, {
      mode: "mode_b_practitioner", jurisdiction: "IN", candidateId: candidate.candidateId,
    }));
    assert.equal(inMismatch.status, 422);
    assert.equal((await json(inMismatch)).error.includes("jurisdiction"), true);

    const approved = await asUser(firmPractitionerUs, () => ids.promoteReference(state.firmMatterId!, {
      mode: "mode_b_practitioner", jurisdiction: "US", candidateId: candidate.candidateId,
    }));
    assert.equal(approved.status, 201);
    const approvedBody = await json(approved);
    assert.equal(approvedBody.framingCitation, "37 CFR §1.97(h)");
    assert.equal(approvedBody.promotionMode, "mode_b_practitioner");
    assert.equal(approvedBody.promotionJurisdiction, "US");
    assert.equal(approvedBody.nonAdviceNotice, null);
    assert.ok(approvedBody.verificationId);

    const candidateRow = await adminDb.query(
      "SELECT status, promoted_reference_id FROM search.curated_candidates WHERE candidate_id = $1",
      [candidate.candidateId],
    );
    assert.deepEqual(candidateRow.rows, [{ status: "promoted", promoted_reference_id: approvedBody.referenceId }]);

    // IN-jurisdiction matter requires an IN-verified practitioner.
    const posture = await asUser(firmOwner, () => governance.setExportPosture(state.firmMatterId!, {
      originJurisdiction: "IN", matterJurisdiction: "IN",
    }));
    assert.equal(posture.status, 200);
    const wrongJurisdiction = await asUser(firmPractitionerUs, () => ids.promoteReference(state.firmMatterId!, {
      mode: "mode_b_practitioner", jurisdiction: "US",
      reference: { publicationNumber: "IN-2022-000444-A", title: "Synthetic IN reference" },
    }));
    assert.equal(wrongJurisdiction.status, 422);
    const inPromoted = await asUser(firmPractitionerIn, () => ids.promoteReference(state.firmMatterId!, {
      mode: "mode_b_practitioner", jurisdiction: "IN",
      reference: { publicationNumber: "IN-2022-000444-A", title: "Synthetic IN reference" },
    }));
    assert.equal(inPromoted.status, 201);
    const inBody = await json(inPromoted);
    assert.equal(inBody.promotionJurisdiction, "IN");
    assert.ok(inBody.verificationId);
  });

  await t.test("computes cumulative 37 CFR 1.17(v) fees and exact-dollar 37 CFR 1.98(a)(4) assertions across related submissions", async () => {
    assert.equal(idsTierFee(0), 0);
    assert.equal(idsTierFee(50), 0);
    assert.equal(idsTierFee(51), 200);
    assert.equal(idsTierFee(100), 200);
    assert.equal(idsTierFee(101), 500);
    assert.equal(idsTierFee(200), 500);
    assert.equal(idsTierFee(201), 800);
    assert.equal(idsFeeAssertion(0).noFeeRequired, true);
    assert.equal(idsFeeAssertion(300).text.includes("$300"), true);
    assert.equal(idsFeeAssertion(300).citation, idsFeeAssertionCitation);
    assert.equal(computeIdsSizeFee({ countedItemCount: 51, priorItemCount: 0, priorPaidDollars: 0 }).feeDueDollars, 200);
    assert.equal(computeIdsSizeFee({ countedItemCount: 50, priorItemCount: 51, priorPaidDollars: 200 }).feeDueDollars, 300);
    assert.equal(computeIdsSizeFee({ countedItemCount: 100, priorItemCount: 101, priorPaidDollars: 500 }).feeDueDollars, 300);

    state.personalMatterId = state.personalMatterId!;
    state.firstReferenceId = state.firstReferenceId!;
    // Already promoted two references: US-2019-000111-A1 and EP-2021-000222-A1.
    const addRefs = async (start: number, count: number) => {
      const client = await web.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          "SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true), set_config('app.now', $3, true)",
          [state.personalTenantId, inventor.id, now().toISOString()],
        );
        for (let index = 0; index < count; index += 1) {
          const n = start + index;
          const pub = `US-2022-${String(n).padStart(6, "0")}-A1`;
          await client.query(
            "SELECT * FROM patent.promote_curated_reference($1, 'mode_a_inventor', NULL, NULL, $2, true, $3)",
            [
              state.personalMatterId,
              JSON.stringify({ publicationNumber: pub, familyId: `FEE-FAM-${n}`, title: `Synthetic fee reference ${n}` }),
              now().toISOString(),
            ],
          );
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    };
    await addRefs(1, 58); // total 60 references

    const appNumber = "US-APP-FEE-0001";
    const submission1 = await asUser(inventor, () => ids.createSubmission(state.personalMatterId!, { applicationNumber: appNumber }));
    assert.equal(submission1.status, 201);
    const s1 = await json<{ submissionId: string }>(submission1);
    const artifacts1 = await asUser(inventor, () => ids.generateIdsArtifacts(state.personalMatterId!, s1.submissionId));
    assert.equal(artifacts1.status, 201);
    const a1 = await json(artifacts1);
    assert.equal(a1.countedItemCount, 60);
    assert.equal(a1.cumulativeItemCount, 60);
    assert.equal(a1.tierFeeDollars, 200);
    assert.equal(a1.priorPaidDollars, 0);
    assert.equal(a1.feeDueDollars, 200);
    assert.equal(a1.feeAssertion.citation, "37 CFR §1.98(a)(4)");
    assert.equal(a1.feeAssertion.exactDollarAmount, 200);
    assert.equal(a1.feeAssertion.text.includes("$200"), true);
    assert.equal(a1.forms.length, 2);
    assert.deepEqual(a1.forms.map((form: { form: string }) => form.form), ["PTO/SB/08", "PTO/SB/08c"]);
    for (const form of a1.forms) {
      assert.equal(form.feeAssertion.citation, "37 CFR §1.98(a)(4)");
      assert.equal(form.feeAssertion.exactDollarAmount, 200);
      assert.match(form.feeAssertion.text, /\$200/);
    }

    await addRefs(59, 45); // total 105 references
    const submission2 = await json<{ submissionId: string }>(await asUser(inventor, () => ids.createSubmission(state.personalMatterId!, { applicationNumber: appNumber })));
    const artifacts2 = await json(await asUser(inventor, () => ids.generateIdsArtifacts(state.personalMatterId!, submission2.submissionId)));
    assert.equal(artifacts2.countedItemCount, 45);
    assert.equal(artifacts2.cumulativeItemCount, 105);
    assert.equal(artifacts2.tierFeeDollars, 500);
    assert.equal(artifacts2.priorPaidDollars, 200);
    assert.equal(artifacts2.feeDueDollars, 300);
    assert.match(artifacts2.feeAssertion.text, /\$300/);
    assert.equal(artifacts2.forms.length, 2);

    // A curated reference change invalidates the current US IDS artifact.
    await addRefs(104, 1); // total 106 references
    const staleArtifacts = await asUser(inventor, () => ids.listArtifacts(state.personalMatterId!));
    assert.equal(staleArtifacts.status, 200);
    const afterRefChange = await json<Array<{ kind: string; status: string; invalidationReason: string | null }>>(staleArtifacts);
    assert.ok(afterRefChange.some((row) => row.kind === "us_ids_sb08_package" && row.status === "stale" && row.invalidationReason === "curated_reference_changed"));

    const regenerated2 = await json(await asUser(inventor, () => ids.generateIdsArtifacts(state.personalMatterId!, submission2.submissionId)));
    assert.equal(regenerated2.countedItemCount, 46);
    assert.equal(regenerated2.cumulativeItemCount, 106);
    assert.equal(regenerated2.tierFeeDollars, 500);
    assert.equal(regenerated2.priorPaidDollars, 200);
    assert.equal(regenerated2.feeDueDollars, 300);

    await addRefs(105, 100); // total 206 references
    const submission3 = await json<{ submissionId: string }>(await asUser(inventor, () => ids.createSubmission(state.personalMatterId!, { applicationNumber: appNumber })));
    const artifacts3 = await json(await asUser(inventor, () => ids.generateIdsArtifacts(state.personalMatterId!, submission3.submissionId)));
    assert.equal(artifacts3.countedItemCount, 100);
    assert.equal(artifacts3.cumulativeItemCount, 206);
    assert.equal(artifacts3.tierFeeDollars, 800);
    assert.equal(artifacts3.priorPaidDollars, 500);
    assert.equal(artifacts3.feeDueDollars, 300);
    assert.match(artifacts3.feeAssertion.text, /\$300/);
    assert.equal(artifacts3.forms.length, 2);
    for (const form of artifacts3.forms) {
      assert.equal(form.fees.tierFeeDollars, 800);
      assert.equal(form.feeAssertion.exactDollarAmount, 300);
    }
  });

  await t.test("enforces MPEP 609.02 parent-application exclusions unless parent references are explicitly relisted", async () => {
    assert.ok(state.parentMatterId && state.childMatterId);
    const parentRef = await asUser(inventor, () => ids.promoteReference(state.parentMatterId!, {
      reference: { publicationNumber: "US-2020-000100-A1", familyId: "FAM-PARENT", title: "Parent cited reference" },
      nonAdviceNotice: true,
    }));
    assert.equal(parentRef.status, 201);
    const parentRefBody = await json<{ referenceId: string }>(parentRef);
    const childParentRef = await asUser(inventor, () => ids.promoteReference(state.childMatterId!, {
      reference: { publicationNumber: "US-2020-000100-A1", familyId: "FAM-PARENT", title: "Parent cited reference" },
      nonAdviceNotice: true,
    }));
    assert.equal(childParentRef.status, 201);
    const childParentRefBody = await json<{ referenceId: string }>(childParentRef);
    assert.notEqual(childParentRefBody.referenceId, parentRefBody.referenceId);
    const childOwnRef = await asUser(inventor, () => ids.promoteReference(state.childMatterId!, {
      reference: { publicationNumber: "EP-2021-000200-A1", familyId: "FAM-CHILD", title: "Child own reference" },
      nonAdviceNotice: true,
    }));
    assert.equal(childOwnRef.status, 201);

    const s1 = await json<{ submissionId: string }>(await asUser(inventor, () => ids.createSubmission(state.childMatterId!, {
      applicationNumber: "US-APP-CHILD-0001", parentMatterId: state.parentMatterId,
    })));
    const a1 = await json(await asUser(inventor, () => ids.generateIdsArtifacts(state.childMatterId!, s1.submissionId)));
    assert.equal(a1.countedItemCount, 1);
    assert.equal(a1.cumulativeItemCount, 1);
    assert.equal(a1.feeDueDollars, 0);
    assert.equal(a1.feeAssertion.noFeeRequired, true);
    assert.equal(a1.excludedParentReferences.length, 1);
    assert.equal(a1.excludedParentReferences[0].referenceId, childParentRefBody.referenceId);
    assert.equal(a1.forms[0].references.length, 1);
    assert.equal(a1.forms[0].references[0].publicationNumber, "EP-2021-000200-A1");
    assert.equal(a1.feeAssertion.citation, "37 CFR §1.98(a)(4)");
    assert.equal(a1.feeAssertion.exactDollarAmount, 0);

    const s2 = await json<{ submissionId: string }>(await asUser(inventor, () => ids.createSubmission(state.childMatterId!, {
      applicationNumber: "US-APP-CHILD-0002", parentMatterId: state.parentMatterId, includeParentReferences: true,
    })));
    const a2 = await json(await asUser(inventor, () => ids.generateIdsArtifacts(state.childMatterId!, s2.submissionId)));
    assert.equal(a2.countedItemCount, 2);
    assert.equal(a2.cumulativeItemCount, 2);
    assert.equal(a2.excludedParentReferences.length, 0);
    assert.equal(a2.forms[0].references.length, 2);
    assert.ok(a2.forms[0].references.some((ref: { publicationNumber: string }) => ref.publicationNumber === "US-2020-000100-A1"));
  });

  await t.test("tracks India Form 3 counterparts, updates outputs and invalidates stale packages on curated/counterpart changes", async () => {
    assert.ok(state.childMatterId && state.parentMatterId);
    const initial = await asUser(inventor, () => ids.generateIndiaForm3Package(state.childMatterId!));
    assert.equal(initial.status, 201);
    const initialBody = await json(initial);
    assert.equal(initialBody.form, "Form 3");
    assert.equal(initialBody.counterpartCount, 0);
    assert.equal(initialBody.familyRecords.length, 0);
    assert.match(initialBody.citation, /Patents Act, 1970 §8/);

    const childRefs = await json<Array<{ referenceId: string; publicationNumber: string }>>(
      await asUser(inventor, () => ids.listReferences(state.childMatterId!)),
    );
    const parentRef = childRefs.find((ref) => ref.publicationNumber === "US-2020-000100-A1");
    assert.ok(parentRef);

    const counterpartUpdate = await asUser(inventor, () => ids.upsertForeignCounterpart(state.childMatterId!, {
      countryCode: "IN", applicationNumber: "IN-2024-000001", publicationNumber: "IN-2024-000001-A",
      filingDate: "2024-01-15", publicationDate: "2024-07-15", status: "pending",
      familyId: "FAM-PARENT", referenceId: parentRef.referenceId, source: "manual",
    }));
    assert.equal(counterpartUpdate.status, 200);
    const counterpartBody = await json(counterpartUpdate);
    assert.equal(counterpartBody.countryCode, "IN");
    assert.equal(counterpartBody.filingDate, "2024-01-15");
    assert.ok(counterpartBody.invalidatedArtifacts >= 1);

    const staleCheck = await json<Array<{ kind: string; version: number; status: string; invalidationReason: string | null }>>(
      await asUser(inventor, () => ids.listArtifacts(state.childMatterId!)),
    );
    const staleForm3 = staleCheck.find((row) => row.kind === "india_form3_package" && row.version === initialBody.artifactVersion);
    assert.ok(staleForm3);
    assert.equal(staleForm3?.status, "stale");
    assert.equal(staleForm3?.invalidationReason, "foreign_counterpart_changed");

    const updated = await json(await asUser(inventor, () => ids.generateIndiaForm3Package(state.childMatterId!)));
    assert.equal(updated.counterpartCount, 1);
    assert.equal(updated.familyRecords[0].country, "IN");
    assert.equal(updated.familyRecords[0].dateOfApplication, "2024-01-15");
    assert.equal(updated.familyRecords[0].dateOfPublication, "2024-07-15");
    assert.equal(updated.familyRecords[0].status, "pending");
    assert.equal(updated.familyRecords[0].dateOfDisposal, null);
    assert.notEqual(updated.contentSha256, initialBody.contentSha256);

    const granted = await json(await asUser(inventor, () => ids.upsertForeignCounterpart(state.childMatterId!, {
      countryCode: "IN", applicationNumber: "IN-2024-000001", publicationNumber: "IN-2024-000001-A",
      filingDate: "2024-01-15", publicationDate: "2024-07-15", status: "granted",
      disposalDate: "2026-02-01", familyId: "FAM-PARENT", referenceId: parentRef.referenceId, source: "manual",
    })));
    assert.equal(granted.status, "granted");
    const afterGrant = await json(await asUser(inventor, () => ids.generateIndiaForm3Package(state.childMatterId!)));
    assert.equal(afterGrant.familyRecords[0].status, "granted");
    assert.equal(afterGrant.familyRecords[0].dateOfDisposal, "2026-02-01");
    assert.notEqual(afterGrant.contentSha256, updated.contentSha256);

    // A curated reference promotion invalidates the current Form 3 package too.
    const newRef = await asUser(inventor, () => ids.promoteReference(state.childMatterId!, {
      reference: { publicationNumber: "WO-2023-000500-A1", familyId: "FAM-CHILD-2", title: "New curated child reference" },
      nonAdviceNotice: true,
    }));
    assert.equal(newRef.status, 201);
    const artifactsAfterRef = await json<Array<{ kind: string; status: string; invalidationReason: string | null }>>(
      await asUser(inventor, () => ids.listArtifacts(state.childMatterId!)),
    );
    const invalidatedForm3 = artifactsAfterRef.find((row) => row.kind === "india_form3_package" && row.status === "stale" && row.invalidationReason === "curated_reference_changed");
    assert.ok(invalidatedForm3);
    const refreshed = await json(await asUser(inventor, () => ids.generateIndiaForm3Package(state.childMatterId!)));
    assert.equal(refreshed.curatedReferences.length, 3);
    assert.equal(refreshed.counterpartCount, 1);
    assert.notEqual(refreshed.contentSha256, afterGrant.contentSha256);
  });

  await t.test("extracts prior-art identifiers into the persistent review queue before the 30-day prose purge", async () => {
    assert.ok(state.childMatterId);
    const prose = "Synthetic adversarial critique cites US 10,123,456 B2 and EP 3456789 A1; also WO 2024/123456 A1.";
    const ingested = await asUser(inventor, () => ids.ingestEphemeralReviewOutput(state.childMatterId!, {
      kind: "adversarial_critique",
      prose,
    }));
    assert.equal(ingested.status, 201);
    const body = await json(ingested);
    assert.equal(new Date(body.purgeAfter).getTime(), clock.getTime() + 30 * 24 * 3600 * 1000);
    assert.deepEqual(body.extractedIdentifiers, [
      "EP 3456789 A1", "US 10,123,456 B2", "WO 2024/123456 A1",
    ]);
    assert.equal(body.reviewQueue.length, 3);
    assert.equal(extractPriorArtIdentifiers("Prior art: US-10123456-B2 and IN 202441234567 A").length, 2);

    const fto = await asUser(inventor, () => ids.ingestEphemeralReviewOutput(state.childMatterId!, {
      kind: "fto",
      prose: "FTO memo repeats US-10123456-B2 and adds JP 2024-123456 A.",
    }));
    assert.equal(fto.status, 201);
    const ftoBody = await json(fto);
    assert.ok(ftoBody.reviewQueue.some((row: { normalizedIdentifier: string }) => row.normalizedIdentifier === "US10123456B2"));
    assert.ok(ftoBody.extractedIdentifiers.some((id: string) => id.includes("JP")));

    // Insert a legacy ephemeral output with no queue rows to prove purge extraction happens first.
    const legacyOutputId = randomUUID();
    const legacyProse = "Legacy critique mentions CN 112345678 A as prior art.";
    const legacyAt = new Date(clock.getTime());
    const client = await web.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true), set_config('app.now', $3, true)",
        [state.personalTenantId, inventor.id, legacyAt.toISOString()],
      );
      await client.query(
        `INSERT INTO patent.ephemeral_review_outputs
           (output_id, tenant_id, matter_id, kind, created_by_user_id, prose, prose_sha256,
            created_at, purge_after)
         VALUES ($1, $2, $3, 'fto', $4, $5, $6, $7, $8)`,
        [
          legacyOutputId, state.personalTenantId, state.childMatterId, inventor.id, legacyProse,
          sha256(legacyProse), legacyAt.toISOString(),
          new Date(legacyAt.getTime() + 30 * 24 * 3600 * 1000).toISOString(),
        ],
      );
      await client.query("COMMIT");
    } finally {
      client.release();
    }

    advance(29 * 24 * 3600 * 1000);
    const beforeDue = await json<{ purged: number; skippedHeld: number }>(await asUser(inventor, () => ids.purgeExpiredEphemeralOutputs()));
    assert.equal(beforeDue.purged, 0);
    assert.equal((await json<Array<{ prose: string }>>(await asUser(inventor, () => ids.getEphemeralOutputs(state.childMatterId!)))).every((row) => row.prose.length > 0), true);

    const hold = await json<{ holdId: string }>(await asUser(inventor, () => governance.setLitigationHold(state.childMatterId!, {
      reason: "Synthetic hold blocks critique prose purge",
    })));
    advance(2 * 24 * 3600 * 1000);
    const held = await json<{ purged: number; skippedHeld: number }>(await asUser(inventor, () => ids.purgeExpiredEphemeralOutputs()));
    assert.equal(held.purged, 0);
    assert.equal(held.skippedHeld, 3);
    const stillPresent = await json<Array<{ prose: string; purgedAt: string | null }>>(await asUser(inventor, () => ids.getEphemeralOutputs(state.childMatterId!)));
    assert.equal(stillPresent.length, 3);
    assert.equal(stillPresent.every((row) => row.prose.length > 0 && row.purgedAt === null), true);

    const release = await asUser(inventor, () => governance.releaseLitigationHold(hold.holdId, {
      reason: "Synthetic release allows prose purge",
    }));
    assert.equal(release.status, 200);
    const purge = await json<{ purged: number; skippedHeld: number; extractedIdentifiers: string[] }>(
      await asUser(inventor, () => ids.purgeExpiredEphemeralOutputs()),
    );
    assert.equal(purge.purged, 3);
    assert.equal(purge.skippedHeld, 0);
    assert.ok(purge.extractedIdentifiers.some((id) => /CN\s*112345678/.test(id)));
    const purgedRows = await json<Array<{ prose: string; purgedAt: string | null }>>(await asUser(inventor, () => ids.getEphemeralOutputs(state.childMatterId!)));
    assert.equal(purgedRows.length, 3);
    assert.equal(purgedRows.every((row) => row.prose === "" && row.purgedAt !== null), true);

    const queue = await json<Array<{ identifier: string; normalizedIdentifier: string; status: string }>>(
      await asUser(inventor, () => ids.listPriorArtReviewQueue(state.childMatterId!)),
    );
    const normalizedQueue = new Set(queue.map((row) => row.normalizedIdentifier));
    for (const expected of ["US10123456B2", "EP3456789A1", "WO2024123456A1", "CN112345678A"]) {
      assert.ok(normalizedQueue.has(expected), `missing ${expected}`);
    }
    assert.equal(queue.every((row) => row.status === "pending_review"), true);
    void client;
  });

  await t.test("blocks same-tenant guest_reader from mutating SECURITY DEFINER purge/workflow/audit RPCs", async () => {
    assert.ok(state.firmTenantId && state.firmMatterId);
    const firmOutputId = randomUUID();
    const firmProse = "Confidential firm critique citing US 9,876,543 B1.";
    const createdAt = new Date(clock.getTime());
    const purgeAfter = new Date(createdAt.getTime() + 30 * 24 * 3600 * 1000);
    const client = await web.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true), set_config('app.now', $3, true)",
        [state.firmTenantId, firmOwner.id, createdAt.toISOString()],
      );
      await client.query(
        `INSERT INTO patent.ephemeral_review_outputs
           (output_id, tenant_id, matter_id, kind, created_by_user_id, prose, prose_sha256, created_at, purge_after)
         VALUES ($1, $2, $3, 'adversarial_critique', $4, $5, $6, $7, $8)`,
        [firmOutputId, state.firmTenantId, state.firmMatterId, firmOwner.id, firmProse, sha256(firmProse), createdAt.toISOString(), purgeAfter.toISOString()],
      );
      await client.query("COMMIT");

      const asGuest = async (fn: (c: PoolClient) => Promise<unknown>) => {
        await client.query("BEGIN");
        await client.query(
          "SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true), set_config('app.now', $3, true)",
          [state.firmTenantId, firmSearcher.id, createdAt.toISOString()],
        );
        try {
          await assert.rejects(
            () => fn(client),
            (err: { code?: string; message?: string }) => err.code === "42501" && /forbidden/i.test(err.message ?? ""),
          );
        } finally {
          await client.query("ROLLBACK");
        }
      };

      await asGuest((c) => c.query(
        "SELECT patent.complete_ephemeral_purge($1, $2::jsonb, $3)",
        [firmOutputId, JSON.stringify(["US 9,876,543 B1"]), createdAt.toISOString()],
      ));
      await asGuest((c) => c.query(
        "SELECT patent.enqueue_workflow_command($1, $2, $3, 'drafting', 1, 'v-test', '{}'::jsonb, 2, $4)",
        [state.firmTenantId, state.firmMatterId, randomUUID(), createdAt.toISOString()],
      ));
      await asGuest((c) => c.query(
        "SELECT patent.record_matter_audit($1, $2, $3, 'guest_tamper', 'subj', 'tamper', '{}'::jsonb, $4)",
        [state.firmTenantId, state.firmMatterId, firmSearcher.id, createdAt.toISOString()],
      ));
      // SEC-0A-02: low-privilege searcher/guest_reader and member must not forge tenant-level (p_matter = NULL) audit entries.
      await asGuest((c) => c.query(
        "SELECT patent.record_matter_audit($1, NULL, $2, 'org_monthly_ceiling_set', '2026-06-01', 'forged by searcher', '{\"ceilingUsd\":999999}'::jsonb, $3)",
        [state.firmTenantId, firmSearcher.id, createdAt.toISOString()],
      ));
      await client.query("BEGIN");
      await client.query(
        "SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true), set_config('app.now', $3, true)",
        [state.firmTenantId, firmAssociate.id, createdAt.toISOString()],
      );
      try {
        await assert.rejects(
          () => client.query(
            "SELECT patent.record_matter_audit($1, NULL, $2, 'org_monthly_ceiling_set', '2026-06-01', 'forged by member', '{\"ceilingUsd\":999999}'::jsonb, $3)",
            [state.firmTenantId, firmAssociate.id, createdAt.toISOString()],
          ),
          (err: { code?: string; message?: string }) => err.code === "42501" && /forbidden/i.test(err.message ?? ""),
        );
      } finally {
        await client.query("ROLLBACK");
      }
    } finally {
      client.release();
    }

    const forged = (await adminDb.query(
      "SELECT 1 FROM patent.audit_events WHERE tenant_id = $1 AND matter_id IS NULL AND event_type = 'org_monthly_ceiling_set' AND actor_user_id = ANY($2)",
      [state.firmTenantId, [firmSearcher.id, firmAssociate.id]],
    )).rows;
    assert.equal(forged.length, 0);

    const row = (await adminDb.query<{ prose: string; purged_at: Date | null }>(
      "SELECT prose, purged_at FROM patent.ephemeral_review_outputs WHERE output_id = $1",
      [firmOutputId],
    )).rows[0];
    assert.equal(row.prose, firmProse);
    assert.equal(row.purged_at, null);
    const leaked = (await adminDb.query(
      "SELECT 1 FROM patent.ids_prior_art_review_queue WHERE tenant_id = $1 AND matter_id = $2",
      [state.firmTenantId, state.firmMatterId],
    )).rows;
    assert.equal(leaked.length, 0);
  });
});
