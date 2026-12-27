import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { Pool, type PoolClient } from "pg";
import type { UserIdentity } from "../src/access";
import { makeTenancyOperations } from "../src/tenancy";
import { makeDocketingOperations } from "../src/docketing";
import {
  buildNotificationContent,
  currentBucket,
  enqueueNotifications,
  escalationRolesForBucket,
  isImmediateAlert,
  makeDocketNotificationOperations,
  nextDigestAt,
  standardBucketDays,
  shortBucketDays,
  type OutboundEmail,
} from "../src/docket-notifications";

const adminUrl = () => {
  const url = new URL(process.env.PATENT_TEST_ADMIN_DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname), "Use a disposable localhost Postgres cluster.");
  return url;
};
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
async function json<T = Record<string, any>>(response: Response): Promise<T> {
  return response.json() as Promise<T>;
}
async function withRuntime<T>(pool: Pool, ctx: { tenantId: string; userId: string; now: Date }, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await client.query(
      "SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true), set_config('app.now', $3, true)",
      [ctx.tenantId, ctx.userId, ctx.now.toISOString()],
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

test("content-free notification buckets, templates, quiet-hours bypass and 09:00 digest", { timeout: 120_000 }, async () => {
  // Pure cadence/template invariants.
  assert.deepEqual([...standardBucketDays], [90, 60, 30, 14, 7, 3, 1, 0]);
  assert.deepEqual([...shortBucketDays], [14, 7, 3, 1, 0]);
  const due = new Date("2026-06-10T23:59:00.000Z");
  assert.equal(currentBucket("standard", 90, new Date("2026-03-12T12:00:00Z"), due)?.bucket, "T-90");
  assert.equal(currentBucket("standard", 1, new Date("2026-06-09T12:00:00Z"), due)?.bucket, "T-1");
  assert.equal(currentBucket("standard", 0, new Date("2026-06-10T12:00:00Z"), due)?.bucket, "T-0");
  assert.equal(currentBucket("standard", -8, new Date("2026-06-18T12:00:00Z"), due)?.bucket, "T+7");
  assert.equal(currentBucket("standard", -22, new Date("2026-07-02T12:00:00Z"), due)?.bucket, "T+21");
  assert.equal(currentBucket("short", 20, new Date("2026-05-21T12:00:00Z"), due), null);
  assert.deepEqual(escalationRolesForBucket("T-90"), ["assignee", "matter_lead"]);
  assert.deepEqual(escalationRolesForBucket("T-7"), ["assignee", "matter_lead", "practitioner_reviewer"]);
  assert.deepEqual(escalationRolesForBucket("T-0"), ["assignee", "matter_lead", "practitioner_reviewer", "tenant_owner"]);
  assert.deepEqual(escalationRolesForBucket("T+7"), ["assignee", "matter_lead", "practitioner_reviewer", "tenant_owner"]);
  assert.equal(isImmediateAlert("deadline_reminder", "T-1"), true);
  assert.equal(isImmediateAlert("deadline_reminder", "T-0"), true);
  assert.equal(isImmediateAlert("deadline_reminder", "T+1"), true);
  assert.equal(isImmediateAlert("earlier_date_applied", "T-90"), true);
  assert.equal(isImmediateAlert("deadline_reminder", "T-14"), false);
  assert.equal(nextDigestAt(new Date("2026-01-15T02:00:00Z")).toISOString(), "2026-01-15T09:00:00.000Z");
  assert.equal(nextDigestAt(new Date("2026-01-15T09:00:00Z")).toISOString(), "2026-01-15T09:00:00.000Z");
  assert.equal(nextDigestAt(new Date("2026-01-15T09:00:01Z")).toISOString(), "2026-01-16T09:00:00.000Z");
  const template = buildNotificationContent({
    channel: "email",
    bucket: "T-1",
    alertType: "earlier_date_applied",
    templateCode: "EARLIER_DEADLINE_APPLIED",
    opaqueLinkToken: "opaque-token-123456",
    dueDate: "2026-06-10",
    office: "US",
    reference: "deadline-ref-1",
    includeIcs: true,
  });
  assert.match(template.subject, /earlier statutory deadline applied/);
  assert.match(template.body, /https:\/\/app\.patent\.invalid\/docket\/open\/opaque-token-123456/);
  assert.ok(template.ics?.content.includes("BEGIN:VCALENDAR"));
  assert.ok(!template.body.includes("claim text"));
  assert.ok(!template.ics?.content.includes("claim text"));

  // Isolated Postgres with real migrations.
  const url = adminUrl();
  const name = `patent_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: url.toString(), ssl: false });
  await admin.query(await readFile(new URL("../../db/bootstrap-roles.sql", import.meta.url), "utf8"));
  await admin.query(`CREATE DATABASE "${name}" OWNER patent_schema`);
  const schema = new Pool({
    connectionString: (() => { const u = new URL(url); u.pathname = `/${name}`; u.username = "patent_schema"; u.password = ""; return u.toString(); })(),
    ssl: false,
  });
  const web = new Pool({
    connectionString: (() => { const u = new URL(url); u.pathname = `/${name}`; u.username = "patent_web"; u.password = ""; return u.toString(); })(),
    ssl: false,
  });
  try {
    for (const file of (await readdir(new URL("../../db/migrations/", import.meta.url))).filter((f) => f.endsWith(".sql")).sort()) {
      await schema.query(await readFile(new URL(`../../db/migrations/${file}`, import.meta.url), "utf8"));
    }
    let clock = new Date("2026-01-15T02:00:00.000Z");
    const now = () => clock;
    let currentUser = "";
    const identities = new Map<string, UserIdentity | null>();
    const asUser = async <T>(identity: UserIdentity | null, run: () => Promise<T>): Promise<T> => {
      currentUser = identity?.id ?? "";
      identities.set(currentUser, identity);
      return run();
    };
    const readIdentity = async () => identities.get(currentUser) ?? null;
    const tenancy = makeTenancyOperations(web, readIdentity, { now });
    const docket = makeDocketingOperations(web, readIdentity, { now });
    const sent: OutboundEmail[] = [];
    const notifications = makeDocketNotificationOperations(web, readIdentity, {
      now,
      send: async (message) => {
        sent.push(message);
      },
    });
    const testIdentity: UserIdentity = {
      id: "user_notify_inventor", email: "inventor@notify.example.test", emailVerified: true,
      firstName: "Nora", lastName: "Synthetic",
    };
    const matter = await json(await asUser(testIdentity, () => tenancy.createMatter({
      title: "CANARY INVENTED TITLE ZZZ",
    })));
    const family = await json(await asUser(testIdentity, () => docket.createFamily(matter.matterId, { familyRef: "NOTIFY-FAM" })));
    const app = await json(await asUser(testIdentity, () => docket.createApplication(matter.matterId, {
      familyId: family.familyId,
      office: "US",
      applicationNumber: "17/NOTIFY-1",
      applicationType: "utility",
      filingDate: "2026-01-05",
      priorityDate: "2026-01-05",
    })));
    const filing = await json(await asUser(testIdentity, () => docket.recordEvent(app.applicationId, {
      eventType: "filing",
      receiptSha256: sha("filing receipt canary"),
    })));
    const deadline = filing.deadlines.find((d: any) => d.ruleKey === "us.ids.initial");
    assert.ok(deadline);

    // Urgent T-1 outbox rows are immediate and bypass quiet hours at 02:00 UTC.
    const createdUrgent = await withRuntime(web, { tenantId: matter.tenantId, userId: testIdentity.id!, now: clock }, async (client) => {
      return enqueueNotifications(client, {
        tenantId: matter.tenantId,
        matterId: matter.matterId,
        applicationId: app.applicationId,
        deadlineInstanceId: deadline.deadlineInstanceId,
        bucket: "T-1",
        alertType: "deadline_reminder",
        dueDate: "2026-06-10",
        office: "US",
        now: clock,
        roles: escalationRolesForBucket("T-1"),
        includeIcs: true,
        immediate: true,
      });
    });
    assert.ok(createdUrgent.length >= 2);
    assert.ok(createdUrgent.every((row) => row.status === "pending"));
    const listed = await json(await asUser(testIdentity, () => notifications.listNotifications(app.applicationId)));
    assert.ok(listed.some((row: any) => row.bucket === "T-1" && row.alertType === "deadline_reminder"));
    assert.ok(!JSON.stringify(listed).includes("CANARY INVENTED TITLE ZZZ"));
    const rendered = await json(await asUser(testIdentity, () => notifications.renderNotification(listed[0].notificationId)));
    assert.ok(!rendered.body.includes("CANARY INVENTED TITLE ZZZ"));
    assert.ok(rendered.body.includes("https://app.patent.invalid/docket/open/"));

    const dispatchedUrgent = await asUser(testIdentity, () => notifications.dispatchDue());
    assert.equal(dispatchedUrgent.status, 200);
    assert.ok(sent.length >= 1); // immediate even at 02:00 quiet hours
    for (const message of sent) {
      const serialized = JSON.stringify(message);
      assert.ok(!serialized.includes("CANARY INVENTED TITLE ZZZ"));
      assert.ok(!serialized.includes("claim"));
      assert.ok(message.text.includes("https://app.patent.invalid/docket/open/"));
      assert.ok(message.ics?.content.includes("BEGIN:VCALENDAR"));
    }

    // Non-urgent T-30 is batched to the 09:00 UTC digest.
    const beforeNonUrgent = sent.length;
    const createdBatched = await withRuntime(web, { tenantId: matter.tenantId, userId: testIdentity.id!, now: clock }, async (client) => {
      return enqueueNotifications(client, {
        tenantId: matter.tenantId,
        matterId: matter.matterId,
        applicationId: app.applicationId,
        deadlineInstanceId: deadline.deadlineInstanceId,
        bucket: "T-30",
        alertType: "deadline_reminder",
        dueDate: "2026-06-10",
        office: "US",
        now: clock,
        roles: ["matter_lead"],
        immediate: false,
      });
    });
    assert.ok(createdBatched.length >= 1);
    assert.ok(createdBatched.every((row) => row.status === "batched"));
    // Duplicate enqueue is idempotent via dedupe_key.
    const duplicate = await withRuntime(web, { tenantId: matter.tenantId, userId: testIdentity.id!, now: clock }, async (client) => {
      return enqueueNotifications(client, {
        tenantId: matter.tenantId,
        matterId: matter.matterId,
        applicationId: app.applicationId,
        deadlineInstanceId: deadline.deadlineInstanceId,
        bucket: "T-30",
        alertType: "deadline_reminder",
        dueDate: "2026-06-10",
        office: "US",
        now: clock,
        roles: ["matter_lead"],
        immediate: false,
        occurrence: clock.toISOString().slice(0, 10),
      });
    });
    assert.equal(duplicate.length, 0);
    clock = new Date("2026-01-15T08:59:00.000Z");
    const early = await asUser(testIdentity, () => notifications.dispatchDue());
    assert.equal(early.status, 200);
    assert.equal(sent.length, beforeNonUrgent); // nothing non-urgent before 09:00

    clock = new Date("2026-01-15T09:00:00.000Z");
    const digest = await asUser(testIdentity, () => notifications.dispatchDue());
    assert.equal(digest.status, 200);
    const digestEmails = sent.slice(beforeNonUrgent);
    assert.equal(digestEmails.length, 1);
    assert.match(digestEmails[0].subject, /09:00 deadline digest/);
    assert.match(digestEmails[0].text, /Digest entries: 1/);
    assert.ok(digestEmails[0].text.includes(deadline.deadlineInstanceId));
    assert.ok(!JSON.stringify(digestEmails[0]).includes("CANARY INVENTED TITLE ZZZ"));

    // Earlier-date-shift and missed-declared templates are also content-free.
    for (const alertType of ["earlier_date_applied", "missed_declared"] as const) {
      const content = buildNotificationContent({
        channel: "email",
        bucket: "earlier_date_shift",
        alertType,
        templateCode: alertType === "earlier_date_applied" ? "EARLIER_DEADLINE_APPLIED" : "DEADLINE_MISSED_DECLARED",
        opaqueLinkToken: "token-content-free-123",
        dueDate: "2026-06-10",
        office: "US",
        reference: "ref-1",
        includeIcs: true,
      });
      const serialized = JSON.stringify(content);
      assert.ok(!serialized.includes("CANARY INVENTED TITLE ZZZ"));
      assert.ok(serialized.includes("https://app.patent.invalid/docket/open/"));
    }

    // Deadline notification payload rejects forbidden content keys at the DB boundary.
    await assert.rejects(
      withRuntime(web, { tenantId: matter.tenantId, userId: testIdentity.id!, now: clock }, async (client) => {
        await client.query(
          `INSERT INTO patent.deadline_notification
             (notification_id, tenant_id, matter_id, application_id, deadline_instance_id, channel,
              recipient_role, recipient_user_id, bucket, alert_type, template_code,
              opaque_link_token, payload, status, scheduled_for, dedupe_key, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, 'in_app', 'matter_lead', $6, 'T-1', 'deadline_reminder',
                   'DEADLINE_REMINDER', 'opaque-token-xyz', $7, 'pending', $8, $9, $8, $8)`,
          [
            randomUUID(), matter.tenantId, matter.matterId, app.applicationId, deadline.deadlineInstanceId,
            testIdentity.id!, JSON.stringify({ title: "CANARY INVENTED TITLE ZZZ" }),
            clock.toISOString(), `forbidden-${randomUUID()}`,
          ],
        );
      }),
      /content_not_allowed/,
    );
  } finally {
    await Promise.allSettled([web.end(), schema.end()]);
    try {
      await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  }
});
