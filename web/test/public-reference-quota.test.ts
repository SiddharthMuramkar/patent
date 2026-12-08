import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { test } from "node:test";
import { reservePublicReferenceAttempt } from "../src/public-reference-quota";

test("the cross-replica quota atomically permits only the approved number of attempts per UTC day", async (t) => {
  const url = new URL(process.env.PATENT_TEST_ADMIN_DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname), "Use a disposable localhost Postgres cluster.");
  const name = `patent_references_test_${randomUUID().replaceAll("-", "")}`;
  const dsn = (role: string) => {
    const roleUrl = new URL(url);
    roleUrl.pathname = `/${name}`;
    roleUrl.username = role;
    roleUrl.password = "";
    return roleUrl.toString();
  };
  const admin = new Pool({ connectionString: url.toString(), ssl: false });
  const schema = new Pool({ connectionString: dsn("patent_schema"), ssl: false });
  const web = new Pool({ connectionString: dsn("patent_web"), ssl: false });
  const worker = new Pool({ connectionString: dsn("patent_worker"), ssl: false });
  const migrations = new URL("../../db/migrations/", import.meta.url);
  t.after(async () => {
    await Promise.all([web.end(), worker.end(), schema.end()]);
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  });
  await admin.query(await readFile(new URL("../../db/bootstrap-roles.sql", import.meta.url), "utf8"));
  await admin.query(`CREATE DATABASE "${name}" OWNER patent_schema`);
  await schema.query(await readFile(new URL("001_foundation.sql", migrations), "utf8"));
  await schema.query(await readFile(new URL("020_public_reference_quota.sql", migrations), "utf8"));

  await assert.rejects(() => reservePublicReferenceAttempt(worker, 2), { code: "42501" });
  const decisions = await Promise.all(Array.from({ length: 8 }, () => reservePublicReferenceAttempt(web, 2)));
  assert.equal(decisions.filter(Boolean).length, 2);
  assert.equal(await reservePublicReferenceAttempt(web, 2), false);
});
