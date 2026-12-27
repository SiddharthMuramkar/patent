import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { Pool, type PoolClient } from "pg";
import type { UserIdentity } from "../src/access";
import { makeTenancyOperations } from "../src/tenancy";
import { makeDocketingOperations } from "../src/docketing";

const adminUrl = () => {
  const url = new URL(process.env.PATENT_TEST_ADMIN_DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname), "Use a disposable localhost Postgres cluster.");
  return url;
};

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const receipt = (name: string) => sha(`synthetic-receipt:${name}`);

async function json<T = Record<string, any>>(response: Response): Promise<T> {
  return response.json() as Promise<T>;
}

type Ctx = { tenantId: string; userId: string; now: Date };
async function withRuntime<T>(pool: Pool, context: Ctx, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await client.query(
      "SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true), set_config('app.now', $3, true)",
      [context.tenantId, context.userId, context.now.toISOString()],
    );
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

test("phase 3 docketing state machine, catalogs, authority and annuity engine", { timeout: 180_000 }, async (t) => {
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
  t.after(async () => {
    await Promise.allSettled([web.end(), schema.end(), adminDb.end()]);
    try {
      await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  });
  for (const file of (await readdir(new URL("../../db/migrations/", import.meta.url))).filter((f) => f.endsWith(".sql")).sort()) {
    await schema.query(await readFile(new URL(`../../db/migrations/${file}`, import.meta.url), "utf8"));
  }

  let clock = new Date("2026-01-15T12:00:00.000Z");
  const now = () => clock;
  let epActive = false;
  const identityByUser = new Map<string, UserIdentity | null>();
  let currentUser = "";
  const asUser = async <T>(identity: UserIdentity | null, run: () => Promise<T>): Promise<T> => {
    currentUser = identity?.id ?? "";
    identityByUser.set(currentUser, identity);
    return run();
  };
  const readIdentity = async () => identityByUser.get(currentUser) ?? null;
  const tenancy = makeTenancyOperations(web, readIdentity, { now });
  const docket = makeDocketingOperations(web, readIdentity, { now, epProfileActive: () => epActive });

  const inventor: UserIdentity = {
    id: "user_docket_inventor", email: "inventor@example.test", emailVerified: true,
    firstName: "Ada", lastName: "Synthetic",
  };
  const firmOwner: UserIdentity = {
    id: "user_docket_firm_owner", email: "owner@docket.example.test", emailVerified: true,
    orgId: "org_docket_firm", orgRole: "tenant_owner", orgName: "Docket Synthetic LLP",
  };
  const firmPractitioner: UserIdentity = {
    id: "user_docket_practitioner", email: "practitioner@docket.example.test", emailVerified: true,
    orgId: "org_docket_firm", orgRole: "practitioner",
  };

  const createMatter = async (identity: UserIdentity, title: string) => {
    const res = await asUser(identity, () => tenancy.createMatter({ title }));
    assert.equal(res.status, 201);
    return json(res);
  };
  const createApp = async (identity: UserIdentity, matterId: string, input: Record<string, unknown>) => {
    const res = await asUser(identity, () => docket.createApplication(matterId, input));
    assert.equal(res.status, 201, JSON.stringify(await res.clone().json()));
    return json(res);
  };

  const inventorMatter = await createMatter(inventor, "Synthetic canary matter title");
  const inventorTenantId = inventorMatter.tenantId as string;
  const inventorMatterId = inventorMatter.matterId as string;

  const firmMatter = await createMatter(firmOwner, "Firm synthetic matter");
  const firmTenantId = firmMatter.tenantId as string;
  const firmMatterId = firmMatter.matterId as string;
  await asUser(firmPractitioner, () => docket.listApplications(firmMatterId)); // provisions firm member
  await withRuntime(web, { tenantId: firmTenantId, userId: firmOwner.id!, now: clock }, async (client) => {
    await client.query(
      `INSERT INTO patent.matter_members
         (member_id, tenant_id, matter_id, user_id, role, is_external_guest, external_tenant_id, granted_by_user_id, created_at)
       VALUES ($1, $2, $3, $4, 'practitioner_reviewer', false, NULL, $5, $6)`,
      [randomUUID(), firmTenantId, firmMatterId, firmPractitioner.id!, firmOwner.id!, clock.toISOString()],
    );
  });
  for (const jurisdiction of ["US", "IN"]) {
    const reg = await asUser(firmOwner, () => tenancy.registerPractitionerVerification({
      userId: firmPractitioner.id!,
      jurisdiction,
      registrationNumber: `SYN-${jurisdiction}-0001`,
      registerName: "Synthetic Public Register",
      evidence: {
        sourceUrl: "https://register.example.test/synthetic",
        checkedAt: clock.toISOString(),
        snapshotSha256: "a".repeat(64),
      },
    }));
    assert.equal(reg.status, 201);
  }

  await t.test("immutable event sourcing with receipt hashes, feed suggestions, confirmation and corrections", async () => {
    clock = new Date("2026-01-15T12:00:00.000Z");
    const familyRes = await asUser(inventor, () => docket.createFamily(inventorMatterId, { familyRef: "SYN-FAM-1" }));
    assert.equal(familyRes.status, 201);
    const family = await json(familyRes);
    const app = await createApp(inventor, inventorMatterId, {
      familyId: family.familyId,
      office: "US",
      applicationNumber: "17/000,001",
      applicationType: "utility",
      filingDate: "2026-01-05",
      priorityDate: "2026-01-05",
    });

    const missingReceipt = await asUser(inventor, () => docket.recordEvent(app.applicationId, {
      eventType: "filing",
    }));
    assert.equal(missingReceipt.status, 422);

    const filing = await asUser(inventor, () => docket.recordEvent(app.applicationId, {
      eventType: "filing",
      receiptSha256: receipt("filing-1"),
      payload: { filingDate: "2026-01-05" },
    }));
    assert.equal(filing.status, 201);
    const filingBody = await json(filing);
    assert.equal(filingBody.event.source, "manual");
    assert.equal(filingBody.event.verificationState, "verified");
    assert.equal(filingBody.event.receiptSha256, receipt("filing-1"));
    const ids = filingBody.deadlines.find((d: any) => d.ruleKey === "us.ids.initial");
    assert.ok(ids);
    assert.equal(ids.status, "armed");
    assert.equal(ids.dueDate, "2026-04-06"); // 2026-04-05 Sunday rolled via 35 USC 21(b)
    assert.equal(ids.dueAt, "2026-04-07T03:59:00.000Z");
    assert.equal(ids.deadlineKind, "statutory");
    assert.equal(ids.metadata.rolloverCitation, "35 U.S.C. §21(b)");
    assert.match(filingBody.commandId, /^[0-9a-f-]{36}$/);

    await assert.rejects(
      adminDb.query("UPDATE patent.docket_events SET payload = '{}'::jsonb WHERE event_id = $1", [filingBody.event.eventId]),
      /append_only_table|denied|permission/i,
    );
    const commandRows = await withRuntime(web, { tenantId: inventorTenantId, userId: inventor.id!, now: clock }, async (client) => {
      const res = await client.query("SELECT command_key, command_type FROM patent.docket_workflow_commands WHERE matter_id = $1", [inventorMatterId]);
      return res.rows;
    });
    assert.ok(commandRows.some((row: any) => row.command_key.startsWith(`${inventorMatterId}:docket:`) && row.command_type === "docket.process_application"));

    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("no scraping");
    }) as typeof fetch;
    let feedRes: Response;
    try {
      feedRes = await asUser(inventor, () => docket.ingestFeedSuggestion(app.applicationId, {
        feed: "odp",
        eventType: "office_action",
        payload: { mailDate: "2026-02-02" },
      }));
    } finally {
      globalThis.fetch = originalFetch;
    }
    assert.equal(fetchCalls, 0);
    assert.equal(feedRes.status, 201);
    const feedBody = await json(feedRes);
    assert.equal(feedBody.event.source, "feed_odp");
    assert.equal(feedBody.event.verificationState, "unverified");
    assert.equal(feedBody.event.humanConfirmed, false);
    const provisional = feedBody.deadlines.find((d: any) => d.ruleKey === "us.oa_response");
    assert.ok(provisional);
    assert.equal(provisional.status, "provisional");
    assert.equal(provisional.metadata.verificationRequired, true);
    assert.ok(feedBody.actions.some((a: any) => a.taskCode === "RCE_OR_CONTINUATION_REVIEW"));

    const prematureExtension = await asUser(inventor, () => docket.extendDeadline(provisional.deadlineInstanceId, {
      newDueDate: "2026-06-01", reason: "too early",
    }));
    assert.equal(prematureExtension.status, 409);
    assert.equal((await json(prematureExtension)).error, "deadline_not_extendable");

    const confirmed = await asUser(inventor, () => docket.confirmEvent(feedBody.event.eventId));
    assert.equal(confirmed.status, 201);
    const confirmedBody = await json(confirmed);
    assert.equal(confirmedBody.confirmation.source, "human_confirmation");
    assert.equal(confirmedBody.confirmation.confirmsEventId, feedBody.event.eventId);
    const armedOa = confirmedBody.armedDeadlines.find((d: any) => d.ruleKey === "us.oa_response");
    assert.equal(armedOa.status, "armed");
    // Active 2025.1 OA period is 3 months: 2026-05-02 Saturday rolled to 2026-05-04 Monday.
    assert.equal(armedOa.dueDate, "2026-05-04");

    const corrected = await asUser(inventor, () => docket.correctEvent(filingBody.event.eventId, {
      eventType: "filing",
      receiptContent: "corrected synthetic filing receipt",
      payload: { filingDate: "2026-01-12" },
    }));
    assert.equal(corrected.status, 201);
    const correctedBody = await json(corrected);
    assert.equal(correctedBody.correction.source, "correction");
    assert.equal(correctedBody.correction.supersedesEventId, filingBody.event.eventId);
    assert.ok(correctedBody.supersededDeadlineIds.includes(ids.deadlineInstanceId));
    const newIds = correctedBody.deadlines.find((d: any) => d.ruleKey === "us.ids.initial");
    assert.equal(newIds.dueDate, "2026-04-13"); // 2026-01-12 + 3m = 2026-04-12 Sunday -> Monday 13
    const oldReload = await withRuntime(web, { tenantId: inventorTenantId, userId: inventor.id!, now: clock }, async (client) => {
      return (await client.query("SELECT status, due_date FROM patent.deadline_instances WHERE deadline_instance_id = $1", [ids.deadlineInstanceId])).rows[0];
    });
    assert.equal(oldReload.status, "superseded");
  });

  await t.test("effective-date branching, ambiguous triggers and civil-date rollovers", async () => {
    clock = new Date("2024-04-01T12:00:00.000Z");
    const before = await createApp(inventor, inventorMatterId, {
      office: "IN", applicationNumber: "IN-2024-OLD", applicationType: "utility",
      filingDate: "2024-03-14", priorityDate: "2023-01-11",
    });
    const after = await createApp(inventor, inventorMatterId, {
      office: "IN", applicationNumber: "IN-2024-NEW", applicationType: "utility",
      filingDate: "2024-03-15", priorityDate: "2023-01-11",
    });
    const oldEvent = await json(await asUser(inventor, () => docket.recordEvent(before.applicationId, {
      eventType: "filing", receiptSha256: receipt("in-old"),
    })));
    const newEvent = await json(await asUser(inventor, () => docket.recordEvent(after.applicationId, {
      eventType: "filing", receiptSha256: receipt("in-new"),
    })));
    const oldRfe = oldEvent.deadlines.find((d: any) => d.ruleKey === "in.rfe");
    const newRfe = newEvent.deadlines.find((d: any) => d.ruleKey === "in.rfe");
    assert.equal(oldRfe.status, "armed");
    assert.equal(oldRfe.dueDate, "2027-01-11"); // 2023-01-11 + 48 months
    assert.equal(newRfe.status, "armed");
    assert.equal(newRfe.dueDate, "2025-08-11"); // 2023-01-11 + 31 months

    const weekendIndia = await createApp(inventor, inventorMatterId, {
      office: "IN", applicationNumber: "IN-2024-WEEKEND", applicationType: "utility",
      filingDate: "2024-03-15", priorityDate: "2023-01-16",
    });
    const weekendEvent = await json(await asUser(inventor, () => docket.recordEvent(weekendIndia.applicationId, {
      eventType: "filing", receiptSha256: receipt("in-weekend"),
    })));
    const weekendRfe = weekendEvent.deadlines.find((d: any) => d.ruleKey === "in.rfe");
    assert.equal(weekendRfe.status, "needs_verification");
    assert.equal(weekendRfe.dueDate, "2025-08-16"); // Saturday, no cited rollover rule in India pack

    const ambiguous = await createApp(inventor, inventorMatterId, {
      office: "IN", applicationNumber: "IN-2024-AMBIG", applicationType: "utility",
      priorityDate: "2023-01-11",
    });
    const ambiguousEvent = await json(await asUser(inventor, () => docket.recordEvent(ambiguous.applicationId, {
      eventType: "filing", receiptSha256: receipt("in-ambiguous"),
    })));
    const ambiguousRfe = ambiguousEvent.deadlines.find((d: any) => d.ruleKey === "in.rfe");
    assert.equal(ambiguousRfe.status, "needs_review");
    assert.equal(ambiguousRfe.dueDate, null);

    const usHoliday = await createApp(inventor, inventorMatterId, {
      office: "US", applicationNumber: "17/000,HOLIDAY", applicationType: "utility",
      filingDate: "2026-09-25", priorityDate: "2026-09-25",
    });
    const usHolidayEvent = await json(await asUser(inventor, () => docket.recordEvent(usHoliday.applicationId, {
      eventType: "filing", receiptSha256: receipt("us-holiday"),
    })));
    const usHolidayIds = usHolidayEvent.deadlines.find((d: any) => d.ruleKey === "us.ids.initial");
    assert.equal(usHolidayIds.status, "armed");
    assert.equal(usHolidayIds.dueDate, "2026-12-28"); // 2026-12-25 holiday + weekend -> next business day

    const pct = await createApp(inventor, inventorMatterId, {
      office: "PCT", applicationNumber: "PCT/SYN/2024/001", applicationType: "pct",
      filingDate: "2024-05-15", priorityDate: "2024-05-15",
    });
    const pctEvent = await json(await asUser(inventor, () => docket.recordEvent(pct.applicationId, {
      eventType: "pct_filing", receiptSha256: receipt("pct-filing"),
    })));
    const pctDeadline = pctEvent.deadlines.find((d: any) => d.ruleKey === "pct.national_phase");
    assert.equal(pctDeadline.status, "armed");
    assert.equal(pctDeadline.dueDate, "2026-11-16"); // 2026-11-15 Sunday rolled under PCT Rule 80.5
    assert.match(pctDeadline.citation, /PCT Rule 80\.5/);

    const nationalPhase = await createApp(inventor, inventorMatterId, {
      office: "US", applicationNumber: "17/NP-2024-001", applicationType: "national_phase",
      filingDate: "2024-05-15", priorityDate: "2024-05-15",
    });
    const nationalEvent = await json(await asUser(inventor, () => docket.recordEvent(nationalPhase.applicationId, {
      eventType: "application_filed", receiptSha256: receipt("national-phase-entry"),
    })));
    const nationalDeadline = nationalEvent.deadlines.find((d: any) => d.ruleKey === "pct.national_phase");
    assert.ok(nationalDeadline);
    assert.equal(nationalDeadline.status, "armed");
    assert.equal(nationalDeadline.dueDate, "2026-11-16");
    assert.ok(nationalEvent.deadlines.some((d: any) => d.ruleKey === "us.ids.initial"));
  });

  await t.test("rule-pack upgrade applies earlier deadlines immediately and holds later ones for acceptance", async () => {
    clock = new Date("2026-01-15T12:00:00.000Z");
    const app = await createApp(inventor, inventorMatterId, {
      office: "US", applicationNumber: "17/000,002", applicationType: "utility",
      filingDate: "2026-01-05", priorityDate: "2026-01-05",
    });
    await asUser(inventor, () => docket.recordEvent(app.applicationId, {
      eventType: "filing", receiptSha256: receipt("us-upgrade-filing"),
    }));
    const oa = await json(await asUser(inventor, () => docket.recordEvent(app.applicationId, {
      eventType: "office_action", receiptSha256: receipt("us-upgrade-oa"),
      payload: { mailDate: "2026-02-02" },
    })));
    const noa = await json(await asUser(inventor, () => docket.recordEvent(app.applicationId, {
      eventType: "notice_of_allowance", receiptSha256: receipt("us-upgrade-noa"),
      payload: { mailDate: "2026-02-02" },
    })));
    const oldOa = oa.deadlines.find((d: any) => d.ruleKey === "us.oa_response");
    const oldNoa = noa.deadlines.find((d: any) => d.ruleKey === "us.noa_issue_fee");
    assert.equal(oldOa.dueDate, "2026-05-04");
    assert.equal(oldNoa.dueDate, "2026-05-04");
    assert.equal(oldNoa.metadata.nonextendable, true);

    const recomputed = await asUser(inventor, () => docket.recomputeApplicationDeadlines(app.applicationId, {
      rulePackVersion: "2026.1",
    }));
    assert.equal(recomputed.status, 200);
    const body = await json(recomputed);
    const earlier = body.earlierApplied.find((d: any) => d.ruleKey === "us.oa_response");
    assert.ok(earlier);
    assert.equal(earlier.rulePackVersion, "2026.1");
    assert.equal(earlier.dueDate, "2026-04-02");
    assert.equal(earlier.status, "armed");
    const later = body.laterPendingAcceptance.find((d: any) => d.ruleKey === "us.noa_issue_fee");
    assert.ok(later);
    assert.equal(later.dueDate, "2026-06-02");
    assert.equal(later.status, "provisional");
    assert.equal(later.requiresHumanAcceptance, true);

    const allDeadlines = await json(await asUser(inventor, () => docket.listDeadlines(app.applicationId)));
    const oldOaRow = allDeadlines.find((d: any) => d.deadlineInstanceId === oldOa.deadlineInstanceId);
    const oldNoaRow = allDeadlines.find((d: any) => d.deadlineInstanceId === oldNoa.deadlineInstanceId);
    assert.equal(oldOaRow.status, "superseded");
    assert.equal(oldNoaRow.status, "armed"); // later date does not displace armed deadline until accepted
    const alertRows = await withRuntime(web, { tenantId: inventorTenantId, userId: inventor.id!, now: clock }, async (client) => {
      return (await client.query(
        "SELECT alert_type, bucket, payload, status FROM patent.deadline_notification WHERE application_id = $1 AND alert_type = 'earlier_date_applied'",
        [app.applicationId],
      )).rows;
    });
    assert.ok(alertRows.length >= 2); // in_app and email
    assert.equal(alertRows[0].bucket, "earlier_date_shift");
    assert.equal(alertRows[0].status, "pending");
    assert.ok(!JSON.stringify(alertRows).includes("canary matter title"));

    const accepted = await asUser(inventor, () => docket.acceptLaterDeadline(later.deadlineInstanceId));
    assert.equal(accepted.status, 200);
    const acceptedBody = await json(accepted);
    assert.equal(acceptedBody.status, "armed");
    assert.equal(acceptedBody.requiresHumanAcceptance, false);
    const afterAccept = await json(await asUser(inventor, () => docket.listDeadlines(app.applicationId)));
    assert.equal(afterAccept.find((d: any) => d.deadlineInstanceId === oldNoa.deadlineInstanceId).status, "superseded");
  });

  await t.test("verified practitioner authority, Mode A disclaimer, missed incidents block deletion and late evidence", async () => {
    clock = new Date("2026-01-15T12:00:00.000Z");
    // Firm application deadlines.
    const firmApp = await createApp(firmOwner, firmMatterId, {
      office: "US", applicationNumber: "17/000,010", applicationType: "utility",
      filingDate: "2026-01-05", priorityDate: "2026-01-05",
    });
    const firmFiling = await json(await asUser(firmOwner, () => docket.recordEvent(firmApp.applicationId, {
      eventType: "filing", receiptSha256: receipt("firm-filing"),
    })));
    const firmDeadline = firmFiling.deadlines.find((d: any) => d.ruleKey === "us.ids.initial");
    assert.equal(firmDeadline.status, "armed");

    const ownerExtend = await asUser(firmOwner, () => docket.extendDeadline(firmDeadline.deadlineInstanceId, {
      newDueDate: "2026-05-06", reason: "owner cannot exercise legal authority",
    }));
    assert.equal(ownerExtend.status, 403);
    const pracExtend = await asUser(firmPractitioner, () => docket.extendDeadline(firmDeadline.deadlineInstanceId, {
      newDueDate: "2026-05-06", reason: "synthetic extension",
    }));
    assert.equal(pracExtend.status, 201);
    const extended = await json(pracExtend);
    assert.equal(extended.dueDate, "2026-05-06");
    assert.equal(extended.status, "armed");
    const afterExtend = await json(await asUser(firmPractitioner, () => docket.listDeadlines(firmApp.applicationId)));
    assert.equal(afterExtend.find((d: any) => d.deadlineInstanceId === firmDeadline.deadlineInstanceId).status, "extended");

    const pracOverride = await asUser(firmPractitioner, () => docket.overrideDeadline(extended.deadlineInstanceId, {
      dueDate: "2026-05-15", reason: "synthetic override",
    }));
    assert.equal(pracOverride.status, 201);
    const overridden = await json(pracOverride);
    assert.equal(overridden.dueDate, "2026-05-15");

    const authorityRows = await withRuntime(web, { tenantId: firmTenantId, userId: firmPractitioner.id!, now: clock }, async (client) => {
      return (await client.query(
        "SELECT actor_mode, action_type, verification_id FROM patent.docket_authority_actions WHERE tenant_id = $1 ORDER BY created_at",
        [firmTenantId],
      )).rows;
    });
    assert.ok(authorityRows.some((row: any) => row.action_type === "legal_extension" && row.actor_mode === "verified_practitioner" && row.verification_id));
    assert.ok(authorityRows.some((row: any) => row.action_type === "deadline_override" && row.actor_mode === "verified_practitioner"));

    const ownerMissed = await asUser(firmOwner, () => docket.declareMissed(overridden.deadlineInstanceId, {
      reason: "owner cannot declare missed in Mode B",
    }));
    assert.equal(ownerMissed.status, 403);
    const pracMissed = await asUser(firmPractitioner, () => docket.declareMissed(overridden.deadlineInstanceId, {
      reason: "synthetic missed declaration",
    }));
    assert.equal(pracMissed.status, 201);
    const incidentBody = await json(pracMissed);
    assert.equal(incidentBody.declaredByMode, "verified_practitioner");
    assert.equal(incidentBody.checklist.length, 5);
    const blockedDelete = await asUser(firmOwner, () => docket.deleteMatter(firmMatterId));
    assert.equal(blockedDelete.status, 409);
    assert.equal((await json(blockedDelete)).error, "matter_deletion_blocked_open_incident");

    // Mode A missed declaration requires explicit disclaimer and cannot exercise legal authority.
    const modeAExtension = await asUser(inventor, () => docket.extendDeadline(firmDeadline.deadlineInstanceId, {
      newDueDate: "2026-06-01", reason: "mode a cannot extend",
    }));
    assert.equal(modeAExtension.status, 404); // separate tenant: not visible

    const modeAApp = await createApp(inventor, inventorMatterId, {
      office: "US", applicationNumber: "17/000,020", applicationType: "utility",
      filingDate: "2026-01-05", priorityDate: "2026-01-05",
    });
    const modeAFiling = await json(await asUser(inventor, () => docket.recordEvent(modeAApp.applicationId, {
      eventType: "filing", receiptSha256: receipt("mode-a-filing"),
    })));
    const modeADeadline = modeAFiling.deadlines.find((d: any) => d.ruleKey === "us.ids.initial");
    const modeAExtend = await asUser(inventor, () => docket.extendDeadline(modeADeadline.deadlineInstanceId, {
      newDueDate: "2026-06-01", reason: "mode a extension",
    }));
    assert.equal(modeAExtend.status, 403);
    assert.equal((await json(modeAExtend)).error, "mode_a_forbidden");
    const noDisclaimer = await asUser(inventor, () => docket.declareMissed(modeADeadline.deadlineInstanceId, {
      reason: "missing disclaimer",
    }));
    assert.equal(noDisclaimer.status, 422);
    assert.equal((await json(noDisclaimer)).error, "disclaimer_required");
    const missed = await asUser(inventor, () => docket.declareMissed(modeADeadline.deadlineInstanceId, {
      reason: "synthetic Mode A missed declaration",
      disclaimerAcknowledged: true,
      lateEvidence: {
        filedAt: "2026-04-07T10:00:00.000Z",
        recordedAt: "2026-04-08T12:00:00.000Z",
      },
    }));
    assert.equal(missed.status, 201);
    const missedBody = await json(missed);
    assert.equal(missedBody.declaredByMode, "mode_a_owner_disclaimer");
    assert.equal(missedBody.disclaimerAcknowledged, true);
    assert.equal(missedBody.lateEvidence.filedAt, "2026-04-07T10:00:00.000Z");
    assert.equal(missedBody.lateEvidence.recordedAt, "2026-04-08T12:00:00.000Z");

    const badLate = await asUser(inventor, () => docket.recordLateEvidence(missedBody.incidentId, {
      filedAt: "2026-04-10T10:00:00.000Z",
      recordedAt: "2026-04-09T10:00:00.000Z",
    }));
    assert.equal(badLate.status, 422);

    const blockedModeADelete = await asUser(inventor, () => docket.deleteMatter(inventorMatterId));
    assert.equal(blockedModeADelete.status, 409);
    const incomplete = await asUser(inventor, () => docket.resolveIncident(missedBody.incidentId, { resolutionCode: "RESOLVED_SYNTHETIC" }));
    assert.equal(incomplete.status, 409);
    assert.equal((await json(incomplete)).error, "remediation_incomplete");
    for (const item of missedBody.checklist) {
      const completed = await asUser(inventor, () => docket.completeRemediationItem(item.itemId));
      assert.equal(completed.status, 200);
    }
    const resolved = await asUser(inventor, () => docket.resolveIncident(missedBody.incidentId, {
      resolutionCode: "RESOLVED_SYNTHETIC",
    }));
    assert.equal(resolved.status, 201);
    const deleted = await asUser(inventor, () => docket.deleteMatter(inventorMatterId));
    assert.equal(deleted.status, 200);

    // Advance past practitioner verification expiry: authority is denied.
    clock = new Date("2027-02-01T12:00:00.000Z");
    const firmApp2 = await createApp(firmOwner, firmMatterId, {
      office: "US", applicationNumber: "17/000,011", applicationType: "utility",
      filingDate: "2026-12-01", priorityDate: "2026-12-01",
    });
    const firmFiling2 = await json(await asUser(firmOwner, () => docket.recordEvent(firmApp2.applicationId, {
      eventType: "office_action", receiptSha256: receipt("firm-oa2"), payload: { mailDate: "2026-12-01" },
    })));
    const firmDeadline2 = firmFiling2.deadlines.find((d: any) => d.ruleKey === "us.oa_response");
    assert.equal(firmDeadline2.status, "armed");
    const expiredExtension = await asUser(firmPractitioner, () => docket.extendDeadline(firmDeadline2.deadlineInstanceId, {
      newDueDate: "2027-05-01", reason: "expired verification",
    }));
    assert.equal(expiredExtension.status, 403);
  });

  await t.test("US catalog, separate internal reminders and generic annuity engine", async () => {
    clock = new Date("2026-01-15T12:00:00.000Z");
    const matterRes = await asUser(inventor, () => tenancy.createMatter({ title: "Catalog synthetic matter" }));
    const matter = await json(matterRes);
    const catalogApp = await createApp(inventor, matter.matterId, {
      office: "US", applicationNumber: "17/000,100", applicationType: "utility",
      filingDate: "2026-01-05", priorityDate: "2026-01-05", grantDate: "2026-01-15",
    });
    await asUser(inventor, () => docket.recordEvent(catalogApp.applicationId, {
      eventType: "filing", receiptSha256: receipt("us-catalog-filing"),
    }));
    await asUser(inventor, () => docket.recordEvent(catalogApp.applicationId, {
      eventType: "office_action", receiptSha256: receipt("us-catalog-oa"), payload: { mailDate: "2026-02-02" },
    }));
    await asUser(inventor, () => docket.recordEvent(catalogApp.applicationId, {
      eventType: "notice_of_allowance", receiptSha256: receipt("us-catalog-noa"), payload: { mailDate: "2026-02-02" },
    }));
    await asUser(inventor, () => docket.recordEvent(catalogApp.applicationId, {
      eventType: "patent_grant", receiptSha256: receipt("us-catalog-grant"), payload: { grantDate: "2026-01-15" },
    }));
    const deadlines = await json(await asUser(inventor, () => docket.listDeadlines(catalogApp.applicationId)));
    const keys = new Set(deadlines.map((d: any) => d.ruleKey));
    for (const key of [
      "us.ids.initial", "us.ids.after_action", "us.oa_response", "us.noa_issue_fee",
      "us.maintenance_3_5", "us.maintenance_7_5", "us.maintenance_11_5",
    ]) {
      assert.ok(keys.has(key), `missing ${key}`);
    }
    assert.ok(!keys.has("us.rce_checkpoint"));
    assert.ok(!keys.has("us.continuation_checkpoint"));
    const noaDeadline = deadlines.find((d: any) => d.ruleKey === "us.noa_issue_fee");
    assert.equal(noaDeadline.metadata.nonextendable, true);
    const actions = await json(await asUser(inventor, () => docket.listActions(catalogApp.applicationId)));
    assert.ok(actions.some((a: any) => a.taskCode === "RCE_OR_CONTINUATION_REVIEW" && a.actionType === "human_checkpoint"));
    assert.ok(actions.some((a: any) => a.taskCode === "CONTINUATION_REVIEW" && a.actionType === "human_checkpoint"));

    const reminderRes = await asUser(inventor, () => docket.createInternalReminder(catalogApp.applicationId, {
      labelCode: "INTERNAL_REVIEW_PING", remindAt: "2026-03-01T10:00:00.000Z",
    }));
    assert.equal(reminderRes.status, 201);
    const reminders = await json(await asUser(inventor, () => docket.listInternalReminders(catalogApp.applicationId)));
    assert.equal(reminders.length, 1);
    assert.ok(!deadlines.some((d: any) => d.ruleKey === "INTERNAL_REVIEW_PING"));

    // Generic annuity: India active.
    const indiaApp = await createApp(inventor, matter.matterId, {
      office: "IN", applicationNumber: "IN-ANNUITY-1", applicationType: "utility",
      filingDate: "2024-03-11", priorityDate: "2024-03-11",
    });
    const indiaAnnuity = await asUser(inventor, () => docket.computeAnnuitySchedule(indiaApp.applicationId));
    assert.equal(indiaAnnuity.status, 200);
    const indiaBody = await json(indiaAnnuity);
    assert.equal(indiaBody.status, "active");
    assert.equal(indiaBody.entries.length, 18);
    assert.equal(indiaBody.entries[0].ruleKey, "annuity.in.year.3");
    assert.equal(indiaBody.entries[0].dueDate, "2026-03-11");
    assert.equal(indiaBody.entries[0].pinnedStatus, "armed");

    // Generic annuity: US active.
    const usAnnuityApp = await createApp(inventor, matter.matterId, {
      office: "US", applicationNumber: "17/ANNUITY-1", applicationType: "utility",
      filingDate: "2024-01-15", grantDate: "2024-01-15",
    });
    const usAnnuity = await json(await asUser(inventor, () => docket.computeAnnuitySchedule(usAnnuityApp.applicationId)));
    assert.equal(usAnnuity.status, "active");
    assert.equal(usAnnuity.entries.length, 3);
    assert.equal(usAnnuity.entries[0].dueDate, "2027-07-15");
    assert.equal(usAnnuity.entries[2].dueDate, "2035-07-16"); // Sunday rolled via 35 USC 21(b)

    // EP gated on active EPO profile verification.
    const epApp = await createApp(inventor, matter.matterId, {
      office: "EP", applicationNumber: "EP-ANNUITY-1", applicationType: "ep",
      filingDate: "2024-03-11", priorityDate: "2024-03-11",
    });
    epActive = false;
    const epGated = await json(await asUser(inventor, () => docket.computeAnnuitySchedule(epApp.applicationId)));
    assert.equal(epGated.status, "gated");
    assert.equal(epGated.reasonCode, "epo_profile_verification_required");
    assert.equal(epGated.manualTask.taskCode, "EPO_PROFILE_VERIFICATION_REQUIRED");
    epActive = true;
    const epActiveResult = await json(await asUser(inventor, () => docket.computeAnnuitySchedule(epApp.applicationId)));
    assert.equal(epActiveResult.status, "active");
    assert.equal(epActiveResult.entries.length, 18);
    assert.equal(epActiveResult.entries[0].ruleKey, "annuity.ep.year.3");
    epActive = false;

    // Unsupported office emits a manual task, never fabricated statutory dates.
    const cnApp = await createApp(inventor, matter.matterId, {
      office: "CN", applicationNumber: "CN-ANNUITY-1", applicationType: "other",
      filingDate: "2024-03-11",
    });
    const cnResult = await json(await asUser(inventor, () => docket.computeAnnuitySchedule(cnApp.applicationId)));
    assert.equal(cnResult.status, "unsupported");
    assert.equal(cnResult.entries.length, 0);
    assert.equal(cnResult.manualTask.taskCode, "UNSUPPORTED_OFFICE_MANUAL_ANNUITY");
  });

  await t.test("deadline transitions satisfy/not_applicable, pin immutability and non-editable rule packs", async () => {
    clock = new Date("2026-01-15T12:00:00.000Z");
    const matter = await json(await asUser(inventor, () => tenancy.createMatter({ title: "Transitions synthetic matter" })));
    const app = await createApp(inventor, matter.matterId, {
      office: "US", applicationNumber: "17/000,300", applicationType: "utility",
      filingDate: "2026-01-05", priorityDate: "2026-01-05",
    });
    const filing = await json(await asUser(inventor, () => docket.recordEvent(app.applicationId, {
      eventType: "filing", receiptSha256: receipt("transitions-filing"),
    })));
    const ids = filing.deadlines.find((d: any) => d.ruleKey === "us.ids.initial");
    assert.equal(ids.status, "armed");
    const pinnedUpdate = adminDb.query(
      "UPDATE patent.deadline_instances SET due_date = '2026-12-31' WHERE deadline_instance_id = $1",
      [ids.deadlineInstanceId],
    );
    await assert.rejects(pinnedUpdate, /deadline_pin_immutable/);
    await assert.rejects(
      web.query("UPDATE patent.deadline_rule_packs SET title = 'tenant editable' WHERE pack_key = 'us-37cfr'"),
      /permission denied|denied/,
    );
    const satisfied = await json(await asUser(inventor, () => docket.satisfyDeadline(ids.deadlineInstanceId, {
      reasonCode: "IDS_FILED_SYNTHETIC",
    })));
    assert.equal(satisfied.status, "satisfied");
    assert.equal(satisfied.statusReasonCode, "IDS_FILED_SYNTHETIC");
    const again = await asUser(inventor, () => docket.satisfyDeadline(ids.deadlineInstanceId, { reasonCode: "NOOP" }));
    assert.equal(again.status, 409);

    const oa = await json(await asUser(inventor, () => docket.recordEvent(app.applicationId, {
      eventType: "office_action", receiptSha256: receipt("transitions-oa"), payload: { mailDate: "2026-02-02" },
    })));
    const oaDeadline = oa.deadlines.find((d: any) => d.ruleKey === "us.oa_response");
    const notApplicable = await json(await asUser(inventor, () => docket.markDeadlineNotApplicable(oaDeadline.deadlineInstanceId, {
      reasonCode: "WITHDRAWN_SYNTHETIC",
    })));
    assert.equal(notApplicable.status, "not_applicable");

    const noa = await json(await asUser(inventor, () => docket.recordEvent(app.applicationId, {
      eventType: "notice_of_allowance", receiptSha256: receipt("transitions-noa"), payload: { mailDate: "2026-02-02" },
    })));
    const noaDeadline = noa.deadlines.find((d: any) => d.ruleKey === "us.noa_issue_fee");
    const eventSatisfied = await json(await asUser(inventor, () => docket.recordEvent(app.applicationId, {
      eventType: "fee_payment",
      receiptSha256: receipt("transitions-fee"),
      payload: { deadlineInstanceId: noaDeadline.deadlineInstanceId },
    })));
    assert.equal(eventSatisfied.satisfiedDeadlineId, noaDeadline.deadlineInstanceId);
    const after = await json(await asUser(inventor, () => docket.listDeadlines(app.applicationId)));
    assert.equal(after.find((d: any) => d.deadlineInstanceId === noaDeadline.deadlineInstanceId).status, "satisfied");
  });
});
