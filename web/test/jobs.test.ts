import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import { test } from "node:test";
import { makePostgresJobStore, type Job } from "../src/database";
import { makeJobOperations } from "../src/jobs";
import fixture from "../fixtures/synthetic-intake.json";

const projectId = "pilot";
const origin = "https://patent.example.test";
const owner = { email: "owner@example.test", emailVerified: true };
const config = { projectId, origin, ownerEmail: owner.email };
const newRequest = (input: unknown = fixture) =>
  new Request(`${origin}/api/projects/${projectId}/jobs`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify(input),
  });

test("direct job requests require a verified owner with access to that project", async () => {
  for (const [identity, project, expected] of [
    [null, projectId, 401],
    [{ ...owner, emailVerified: false }, projectId, 403],
    [{ ...owner, email: "guest@example.test" }, projectId, 403],
    [owner, "someone-elses-project", 404],
  ] as const) {
    const operations = makeJobOperations(config, async () => identity, () => {
      throw new Error("Access control must not connect before authorizing.");
    });
    const submit = await operations.submit(newRequest(), project);
    assert.equal(submit.status, expected);
    assert.equal(submit.headers.get("cache-control"), "private, no-store");
    assert.equal((await operations.status(project, "aabb0099-aabb-4999-9999-999999999999")).status, expected);
  }
});

test("rejects real or unchecked intake without saving, and tells the owner how to fix invalid fields", async () => {
  const operations = makeJobOperations(config, async () => owner, () => {
    throw new Error("Invalid intake must not connect to storage.");
  });
  for (const input of [
    { ...fixture, dataClass: "real" },
    { ...fixture, syntheticAttestation: false },
    { ...fixture, syntheticAttestation: undefined },
  ]) {
    const response = await operations.submit(newRequest(input), projectId);
    assert.equal(response.status, 422);
    assert.equal((await response.json()).error, "Only fictional, synthetic intake is accepted in this pilot.");
  }

  const input = structuredClone(fixture);
  input.claims[0].parentIds = ["C2"];
  input.claims[0].elements[0].confirmed = false;
  input.claims[1].number = 3;
  input.claims[1].elements[0].start += 1;
  input.excerpts[1].id = input.excerpts[0].id;
  input.excerpts[1].approved = false;
  const response = await operations.submit(newRequest(input), projectId);
  assert.equal(response.status, 422);
  const result = await response.json();
  assert.deepEqual(result.issues.map((issue: { path: string }) => issue.path).sort(), [
    "claims.0.elements.0.confirmed",
    "claims.0.parentIds.0",
    "claims.1.elements.0",
    "claims.1.number",
    "claims.1.text",
    "excerpts.1.approved",
    "excerpts.1.id",
  ]);
  assert.doesNotMatch(JSON.stringify(result), /striped ramp|imaginary notebook/i);
});

test("caps the raw UTF-8 request, including when Content-Length is absent", async () => {
  const operations = makeJobOperations(config, async () => owner, () => {
    throw new Error("Oversized intake must not connect to storage.");
  });
  const request = newRequest({ ...fixture, title: "☁".repeat(800_000) });
  assert.equal(request.headers.has("content-length"), false);
  assert.equal((await operations.submit(request, projectId)).status, 413);
});

test("cross-origin POSTs are rejected before reading any intake", async () => {
  const operations = makeJobOperations(config, async () => owner, () => {
    throw new Error("Cross-origin submit must not connect to storage.");
  });
  const request = newRequest();
  request.headers.set("origin", "https://elsewhere.example.test");
  assert.equal((await operations.submit(request, projectId)).status, 403);
});

test("the owner submits one frozen job, tracks it through the worker, and gets a new revision for changed intake", { timeout: 20_000 }, async (t) => {
  const url = new URL(process.env.PATENT_TEST_ADMIN_DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname), "Use a disposable localhost Postgres cluster.");
  const name = `patent_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: url.toString(), ssl: false });
  const bootstrap = await readFile(new URL("../../db/bootstrap-roles.sql", import.meta.url), "utf8");
  const migrate = await readFile(new URL("../../db/migrations/001_foundation.sql", import.meta.url), "utf8");
  await admin.query(bootstrap);
  await admin.query(`CREATE DATABASE "${name}" OWNER patent_schema`);
  const dsn = (role: string) => {
    const roleUrl = new URL(url);
    roleUrl.pathname = `/${name}`;
    roleUrl.username = role;
    roleUrl.password = "";
    return roleUrl.toString();
  };
  const schema = new Pool({ connectionString: dsn("patent_schema"), ssl: false });
  const web = new Pool({ connectionString: dsn("patent_web"), ssl: false });
  t.after(async () => {
    await Promise.all([web.end(), schema.end()]);
    try {
      await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  });
  await schema.query(migrate);
  const operations = makeJobOperations(config, async () => owner, () => makePostgresJobStore(web));

  // The Vercel/Next API sees these operations; only the identity adapter is substituted.
  const jobs = await Promise.all(Array.from({ length: 4 }, () => operations.submit(newRequest(), projectId)));
  for (const response of jobs) assert.equal(response.status, 200);
  const [first, ...duplicates] = await Promise.all(jobs.map((response) => response.json() as Promise<Job>));
  assert.ok(first);
  assert.deepEqual(duplicates.map(({ jobId }) => jobId), Array(3).fill(first.jobId));
  assert.equal(first.status, "queued");
  assert.equal((await operations.status(projectId, randomUUID())).status, 404);

  const startScript = (fail: boolean) => {
    const child = spawn("uv", ["run", "--locked", "--directory", "../worker", "python", "-c", `
import os, time
from psycopg import connect
from psycopg.rows import dict_row
from patent_worker.worker import run_once

def scripted(intake, versions):
    assert intake["claims"][0]["text"] == "1. A toy with a striped ramp."
    assert versions["intake"] == "synthetic-intake-v1"
    time.sleep(0.9)
    if os.environ["PATENT_TEST_SCRIPT_FAIL"] == "1":
        raise RuntimeError(intake["title"])

with connect(os.environ["PATENT_TEST_WORKER_DATABASE_URL"], autocommit=True, row_factory=dict_row) as conn:
    if not run_once(conn, scripted):
        raise SystemExit(1)
`], {
      env: {
        ...process.env,
        PATENT_TEST_WORKER_DATABASE_URL: dsn("patent_worker"),
        PATENT_TEST_SCRIPT_FAIL: fail ? "1" : "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const logs: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => logs.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => logs.push(chunk));
    return { child, exit: once(child, "close"), logs };
  };

  const firstRun = startScript(false);
  let running: Job | undefined;
  for (let i = 0; i < 40 && firstRun.child.exitCode === null; i++) {
    const current = await operations.status(projectId, first.jobId);
    assert.equal(current.status, 200);
    const state = await current.json() as Job;
    if (state.status === "running") { running = state; break; }
    await delay(100);
  }
  assert.equal((await firstRun.exit)[0], 0, Buffer.concat(firstRun.logs).toString());
  assert.equal(running?.stage, "scripted");
  assert.equal((await (await operations.status(projectId, first.jobId)).json()).status, "succeeded");

  const changed = { ...fixture, title: "Imaginary moon tray, version two" };
  const changedResponse = await operations.submit(newRequest(changed), projectId);
  assert.equal(changedResponse.status, 200);
  const second = await changedResponse.json() as Job;
  assert.notEqual(second.jobId, first.jobId);
  assert.notEqual(second.revisionId, first.revisionId);
  const secondRun = startScript(true);
  assert.equal((await secondRun.exit)[0], 0, Buffer.concat(secondRun.logs).toString());
  const failed = await (await operations.status(projectId, second.jobId)).json();
  assert.equal(failed.status, "failed");
  assert.equal(failed.errorCode, "scripted_adapter_failed");
  assert.doesNotMatch(Buffer.concat(secondRun.logs).toString(), /moon tray|striped ramp|owner@example/i);
  assert.equal((await (await operations.status(projectId, first.jobId)).json()).status, "succeeded");
});
