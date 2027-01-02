import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import { test } from "node:test";
import { makePostgresJobStore, type Job } from "../src/database";
import { makeJobOperations } from "../src/jobs";
import type { DraftReview, DraftReport } from "../src/draft-review";
import type { EvidenceFollowUp } from "../src/evidence-followup";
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

const resumeRequest = (jobId: string, from = origin) =>
  new Request(`${origin}/api/projects/${projectId}/jobs/${jobId}/resume`, {
    method: "POST",
    headers: { origin: from },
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
    assert.equal((await operations.review(project, "aabb0099-aabb-4999-9999-999999999999")).status, expected);
    const jobId = "aabb0099-aabb-4999-9999-999999999999";
    assert.equal((await operations.resume(resumeRequest(jobId), project, jobId)).status, expected);
    const file = await operations.download(project, jobId);
    assert.equal(file.status, expected);
    assert.equal(file.headers.get("cache-control"), "private, no-store");
    assert.equal(file.headers.has("content-disposition"), false);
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

const suppliedDrawings = [
  { id: "D9", label: "Figure 9", description: "A front view of the striped ramp.", mime: "image/png", approved: true,
    data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGO4w8UFRAwQCgAdlgPBeyIiHAAAAABJRU5ErkJggg==" },
  { id: "D2", label: "Figure 2", description: "A side view of the felt stop.", mime: "image/png", approved: true,
    data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAD0lEQVR4nGNgSLkDQhAKAB+eBQHc+7P8AAAAAElFTkSuQmCC" },
];

test("live profile rejects an outline that cannot fit on the wire without lowering the scripted intake limit", async () => {
  // An escaped excerpt alone already exceeds the full HTTP envelope.
  const large = { ...fixture, excerpts: [{ ...fixture.excerpts[0], text: '"☄'.repeat(10_000) }] };
  const live = makeJobOperations(config, async () => owner, () => {
    throw new Error("Known-oversized live intake must not connect to storage.");
  }, "live-synthetic");
  const rejected = await live.submit(newRequest(large), projectId);
  assert.equal(rejected.status, 413);
  assert.match((await rejected.json()).error, /48 KiB.*shorten/i);

  const scripted = makeJobOperations(config, async () => owner, () => ({
    submit: async (_id, intake) => {
      assert.equal(intake.excerpts[0]?.text, large.excerpts[0]?.text);
      return { jobId: "fixture", revisionId: "frozen", status: "queued", stage: "queued", errorCode: null };
    },
    evidence: async () => null,
    changeEvidence: async () => ({ status: 404, body: null }),
    download: async () => null,
    review: async () => null,
    resume: async () => null,
    status: async () => null,
  }), "scripted");
  assert.equal((await scripted.submit(newRequest(large), projectId)).status, 200);
});

test("rejects oversized drawing bytes and a forged on-wire body before storage", async () => {
  const operations = makeJobOperations(config, async () => owner, () => {
    throw new Error("Oversized intake must not connect to storage.");
  });
  const drawing = { ...suppliedDrawings[0], data: Buffer.alloc(2 * 1024 * 1024).toString("base64") };
  const raw = await operations.submit(newRequest({ ...fixture, drawings: [drawing] }), projectId);
  assert.equal(raw.status, 413);
  assert.match((await raw.json()).error, /2 MiB.*drawing/i);
  const wire = newRequest({ ...fixture, title: " ".repeat(4 * 1024 * 1024) });
  assert.equal(wire.headers.has("content-length"), false);
  assert.equal((await operations.submit(wire, projectId)).status, 413);
});

test("requires approval, unambiguous drawing labels, and complete raster files", async () => {
  const operations = makeJobOperations(config, async () => owner, () => {
    throw new Error("Invalid drawings must not connect to storage.");
  });
  const [first, second] = suppliedDrawings;
  for (const [drawings, path] of [
    [[{ ...first, approved: false }], "drawings.0.approved"],
    [[first, { ...second, id: first.id }], "drawings.1.id"],
    [[first, { ...second, label: first.label.toLowerCase() }], "drawings.1.label"],
    [[{ ...first, data: first.data.slice(0, -16) }], "drawings.0.data"],
    [[{ ...first, mime: "image/jpeg" }], "drawings.0.data"],
    [[{ ...first, mime: "image/svg+xml" }], "drawings.0.mime"],
  ] as const) {
    const response = await operations.submit(newRequest({ ...fixture, drawings }), projectId);
    assert.equal(response.status, 422);
    const result = await response.json();
    assert.ok(result.issues.some((issue: { path: string }) => issue.path === path));
    assert.doesNotMatch(JSON.stringify(result), /Figure 9|iVBORw0K/);
  }
});

test("accepts a real drawing under the raw cap even when its JSON wire body exceeds 2 MiB", async () => {
  const drawingBytes = spawnSync("python3", ["fixtures/synthetic-limit-drawing.py"], { maxBuffer: 3 * 1024 * 1024 });
  assert.equal(drawingBytes.status, 0, drawingBytes.stderr.toString());
  const input = { ...fixture, drawings: [{ ...suppliedDrawings[0], data: drawingBytes.stdout.toString("base64") }] };
  assert.ok(drawingBytes.stdout.length < 2 * 1024 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(input)) > 2 * 1024 * 1024);
  const response = await makeJobOperations(config, async () => owner, () => ({
    submit: async (_project, revision, files) => {
      assert.deepEqual(files, [drawingBytes.stdout]);
      assert.equal(revision.drawings?.[0]?.width, 800);
      assert.equal(revision.drawings?.[0]?.height, 800);
      assert.doesNotMatch(JSON.stringify(revision.drawings), /iVBORw0K/);
      return { jobId: "test-job", revisionId: "test-revision", status: "queued", stage: "queued", errorCode: null };
    },
    evidence: async () => null,
    changeEvidence: async () => ({ status: 404, body: null }),
    download: async () => null,
    review: async () => null,
    resume: async () => null,
    status: async () => null,
  })).submit(newRequest(input), projectId);
  assert.equal(response.status, 200);
});

test("cross-origin POSTs are rejected before reading any intake", async () => {
  const operations = makeJobOperations(config, async () => owner, () => {
    throw new Error("Cross-origin submit must not connect to storage.");
  });
  const request = newRequest();
  request.headers.set("origin", "https://elsewhere.example.test");
  assert.equal((await operations.submit(request, projectId)).status, 403);
});

test("the owner submits one frozen job, tracks it through the worker, and gets a new revision for changed intake", { timeout: 120_000 }, async (t) => {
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
  const worker = new Pool({ connectionString: dsn("patent_worker"), ssl: false });
  t.after(async () => {
    await Promise.all([web.end(), schema.end(), worker.end()]);
    try {
      await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  });
  await schema.query(migrate);
  await schema.query(await readFile(new URL("../../db/migrations/002_grounded_drafts.sql", import.meta.url), "utf8"));
  const operations = makeJobOperations(config, async () => owner, () => makePostgresJobStore(web));
  // Seed the status the old worker wrote before applying the forward migration.
  const legacy = (await schema.query<Job>(`
    WITH old_revision AS (
      INSERT INTO patent.revisions (project_id, fingerprint, intake, versions)
      VALUES ($1, 'legacy-adapter-failure', $2, '{}') RETURNING id
    )
    INSERT INTO patent.jobs (revision_id, status, stage, error_code)
      SELECT id, 'failed', 'details-02', 'scripted_adapter_failed' FROM old_revision
    RETURNING id AS "jobId", revision_id AS "revisionId"`, [projectId, fixture])).rows[0];
  await schema.query(await readFile(new URL("../../db/migrations/015_recovery.sql", import.meta.url), "utf8"));
  await schema.query(await readFile(new URL("../../db/migrations/016_docx.sql", import.meta.url), "utf8"));
  await schema.query(await readFile(new URL("../../db/migrations/017_drawings.sql", import.meta.url), "utf8"));
  await schema.query(await readFile(new URL("../../db/migrations/018_evidence_followup.sql", import.meta.url), "utf8"));
  await schema.query(await readFile(new URL("../../db/migrations/019_inference_gate.sql", import.meta.url), "utf8"));
  await schema.query(await readFile(new URL("../../db/migrations/020_public_reference_quota.sql", import.meta.url), "utf8"));
  await schema.query(await readFile(new URL("../../db/migrations/021_frozen_drafting.sql", import.meta.url), "utf8"));
  await schema.query(await readFile(new URL("../../db/migrations/022_dual_mode_tenancy.sql", import.meta.url), "utf8"));
  for (const file of (await readdir(new URL("../../db/migrations/", import.meta.url))).filter((f) => f.endsWith(".sql") && f >= "023_").sort()) {
    await schema.query(await readFile(new URL(`../../db/migrations/${file}`, import.meta.url), "utf8"));
  }
  await t.test("the migration, web and worker logins each pass the read-only release permission check", async () => {
    const check = await readFile(new URL("../../db/verify-roles.sql", import.meta.url), "utf8");
    for (const [pool, login] of [[schema, "patent_schema"], [web, "patent_web"], [worker, "patent_worker"]] as const) {
      const expected = { login, restricted_login: true, schema_permissions: true, table_permissions: true };
      assert.deepEqual((await pool.query(check)).rows, [expected]);
    }
  });
  assert.deepEqual(await (await operations.status(projectId, legacy.jobId)).json(), {
    ...legacy, status: "paused", stage: "details-02", errorCode: "scripted_adapter_failed",
  });

  // The Vercel/Next API sees these operations; only the identity adapter is substituted.
  const jobs = await Promise.all(Array.from({ length: 4 }, () => operations.submit(newRequest(), projectId)));
  for (const response of jobs) assert.equal(response.status, 200);
  const [first, ...duplicates] = await Promise.all(jobs.map((response) => response.json() as Promise<Job>));
  assert.ok(first);
  assert.deepEqual(duplicates.map(({ jobId }) => jobId), Array(3).fill(first.jobId));
  assert.equal(first.status, "queued");
  assert.equal((await operations.status(projectId, randomUUID())).status, 404);

  await t.test("accepts an exact 2 MiB raw JSON envelope and rejects one byte over", async () => {
    const json = JSON.stringify(fixture);
    const exact = json + " ".repeat(2_097_152 - Buffer.byteLength(json));
    for (const [body, expected] of [[exact, 200], [exact + " ", 413]] as const) {
      const response = await operations.submit(new Request(`${origin}/api/projects/${projectId}/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json", origin, "content-length": String(Buffer.byteLength(body)) },
        body,
      }), projectId);
      assert.equal(response.status, expected);
      if (response.ok) assert.deepEqual(await response.json(), first);
    }
  });

  const startScript = (scenario: string) => {
    const child = spawn("uv", ["run", "--locked", "--directory", "../worker", "python", "-u", "-c", `
import logging, os, sys, time
from psycopg import connect
from psycopg.rows import dict_row
from patent_worker.draft import ScriptedAdapter
from patent_worker.worker import run_once

scenario = os.environ["PATENT_TEST_SCRIPT"]

if scenario in ("export-at-limit", "export-too-large"):
    import zipfile
    from docx.opc import phys_pkg

    # Store instead of deflating to exercise the actual 4 MiB limit without
    # a drawing. The legal ZIP comment brings a real, editable DOCX to the
    # exact boundary; the renderer, worker, DB and response stay unmodified.
    target = 4 * 1024 * 1024 + int(scenario == "export-too-large")

    class BoundaryZipFile(zipfile.ZipFile):
        def __init__(self, file, mode, compression=zipfile.ZIP_STORED):
            super().__init__(file, mode, zipfile.ZIP_STORED)

        def close(self):
            stream = self.fp if self.mode == "w" else None
            super().close()
            if stream is not None:
                padding = target - stream.tell()
                assert 0 <= padding <= 65535
                with zipfile.ZipFile(stream, "a") as archive:
                    archive.comment = b"x" * padding
                assert stream.tell() == target

    phys_pkg.ZipFile = BoundaryZipFile

class Script(ScriptedAdapter):
    def outline(self, context, *, retry):
        if scenario in ("drawings", "raw-figure", "raw-figure-id", "raw-drawing-label", "bare-drawing-label", "dangling-figure"):
            assert all(set(drawing) == {"id", "label", "description"} for drawing in context.drawings)
            assert [drawing["id"] for drawing in context.drawings] == ["D9", "D2"]
        assert context.claims[0]["text"] == "1. A toy with a striped ramp."
        if scenario == "delayed-pass":
            time.sleep(0.9)
        print(f"send:outline:{int(retry)}")
        result = super().outline(context, retry=retry)
        if scenario == "missing-outline-element":
            result["topics"] = result["topics"][:1]
        if scenario == "bad-outline":
            result["topics"][0]["source_ids"] = ["UNAPPROVED"]
        if scenario == "valid-reference":
            result["topics"][1]["source_ids"].append("S1")
        return result

    def slot(self, context, *, retry):
        print(f"send:{context.slot_id}:{int(retry)}")
        result = super().slot(context, retry=retry)
        if scenario == "located-warnings" and context.slot_id in ("background", "details-01"):
            result["paragraphs"][0]["text"] = "As in claim (1), the Moon must always follow this revolutionary ramp."
        if context.slot_id != "details-02":
            return result
        if scenario in ("kill", "stale"):
            print(f"awaiting-release:{os.getpid()}")
            sys.stdin.readline()
            result["paragraphs"][0]["text"] = "Stale response must never be published."
        if scenario == "exception":
            raise RuntimeError("private-content-canary")
        if scenario == "drawings":
            assert any(drawing["description"] == "A side view of the felt stop." for drawing in context.drawings)
            result["paragraphs"][0]["figure_ids"] = ["D2"]
        if scenario == "raw-figure":
            result["paragraphs"][0]["text"] = "As shown in FIG. 2, the felt lines the tray."
        if scenario == "raw-figure-id":
            result["paragraphs"][0]["text"] = "As shown in D2, the felt lines the tray."
        if scenario == "raw-drawing-label":
            result["paragraphs"][0]["text"] = "As depicted in Sketch A, the felt lines the tray."
        if scenario == "bare-drawing-label":
            result["paragraphs"][0]["text"] = "Sketch A illustrates how felt lines the tray."
        if scenario == "ordinary-label-prose":
            result["paragraphs"][0]["text"] = "The tray edge shows wear from repeated contact with rolling pieces."
        if scenario == "dangling-figure":
            result["paragraphs"][0]["figure_ids"] = ["NOT_SUPPLIED"]
        if scenario == "wrong-slot":
            result["slot_id"] = "claims"
        if scenario == "malformed":
            result["claims"] = ["private-content-canary"]
        if scenario == "bad-source" or (scenario == "retry" and not retry):
            result["paragraphs"][0]["source_ids"] = ["C2"]
        if scenario == "raw-reference":
            result["paragraphs"][0]["text"] = "As described in paragraph(1), the felt lines the tray."
        if scenario == "raw-background-id":
            result["paragraphs"][0]["text"] = "See background-p01."
        if scenario == "raw-summary-id":
            result["paragraphs"][0]["text"] = "See summary-p01."
        if scenario == "raw-abstract-id":
            result["paragraphs"][0]["text"] = "See abstract-p99."
        if scenario == "raw-roman-reference":
            result["paragraphs"][0]["text"] = "See paragraph IV."
        if scenario == "invalid-reference":
            result["paragraphs"][0]["paragraph_refs"] = ["details-01-p99"]
        if scenario == "valid-reference":
            note = next(source for source in context.sources if source["id"] == "S2")
            result["paragraphs"][0].update(text=note["text"], source_ids=["S2"],
                                          paragraph_refs=["details-01-p01"])
        return result

logging.basicConfig(level=logging.INFO, format="%(message)s")
with connect(os.environ["PATENT_TEST_WORKER_DATABASE_URL"], autocommit=True, row_factory=dict_row) as conn:
    options = {"lease_seconds": 2} if scenario in ("kill", "stale") else {}
    claimed = run_once(conn, Script(), **options)
    if claimed == (scenario == "pending-evidence"):
        raise SystemExit(1)
`], {
      env: {
        ...process.env,
        PATENT_TEST_WORKER_DATABASE_URL: dsn("patent_worker"),
        PATENT_TEST_SCRIPT: scenario,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const logs: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => logs.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => logs.push(chunk));
    return { child, exit: once(child, "close"), logs };
  };

  const firstRun = startScript("delayed-pass");
  let running: Job | undefined;
  for (let i = 0; i < 40 && firstRun.child.exitCode === null; i++) {
    const current = await operations.status(projectId, first.jobId);
    assert.equal(current.status, 200);
    const state = await current.json() as Job;
    if (state.status === "running") { running = state; break; }
    await delay(100);
  }
  assert.equal((await firstRun.exit)[0], 0, Buffer.concat(firstRun.logs).toString());
  assert.equal(running?.stage, "outline");
  assert.equal((await (await operations.status(projectId, first.jobId)).json()).status, "succeeded");
  const review = await operations.review(projectId, first.jobId);
  assert.equal(review.status, 200);
  assert.equal(review.headers.get("cache-control"), "private, no-store");
  const draft = (await review.json() as DraftReview).report;
  assert.ok(draft);
  assert.equal(draft.outcome, "structural_pass");
  assert.deepEqual(draft.sections.map((section: { kind: string }) => section.kind),
    ["background", "details", "details", "summary", "abstract"]);
  assert.deepEqual(draft.claims.map((claim: { text: string }) => claim.text), [
    "1. A toy with a striped ramp.", "2. The toy of claim 1 with a felt stop.",
  ]);
  assert.deepEqual(draft.claims[1].parentIds, ["C1"]);
  assert.deepEqual(draft.trace.map((item: { elementId: string; paragraphs: { paragraphId: string; sourceIds: string[] }[] }) =>
    [item.elementId, ...item.paragraphs.map(({ paragraphId, sourceIds }) => [paragraphId, ...sourceIds])]), [
    ["C1.E1", ["details-01-p01", "S1"]], ["C2.E1", ["details-02-p01", "S2"]],
  ]);
  assert.deepEqual(draft.sources.map((source: { locator: string }) => source.locator),
    ["Imaginary notebook, page 1", "Imaginary notebook, page 2"]);
  assert.equal((await operations.review("wrong-project", first.jobId)).status, 404);
  assert.equal((await operations.review(projectId, randomUUID())).status, 404);

  const changed = { ...fixture, title: "Imaginary moon tray, version two" };
  const changedResponse = await operations.submit(newRequest(changed), projectId);
  assert.equal(changedResponse.status, 200);
  const second = await changedResponse.json() as Job;
  assert.notEqual(second.jobId, first.jobId);
  assert.notEqual(second.revisionId, first.revisionId);
  const secondRun = startScript("exception");
  assert.equal((await secondRun.exit)[0], 0, Buffer.concat(secondRun.logs).toString());
  const failed = await (await operations.status(projectId, second.jobId)).json();
  assert.equal(failed.status, "paused");
  assert.equal(failed.errorCode, "scripted_adapter_failed");
  assert.equal(failed.stage, "details-02");
  assert.deepEqual(Buffer.concat(secondRun.logs).toString().match(/^send:.+$/gm),
    ["send:outline:0", "send:background:0", "send:details-01:0", "send:details-02:0"]);
  const pauseReview = await (await operations.review(projectId, second.jobId)).json() as DraftReview;
  const before = pauseReview.report?.sections.find((section) => section.slotId === "details-01")?.paragraphs;
  assert.ok(before?.length);
  assert.equal((await operations.submit(newRequest(changed), projectId)).status, 200);
  assert.equal((await (await operations.status(projectId, second.jobId)).json()).status, "paused");

  const guest = makeJobOperations(config, async () => ({ ...owner, email: "guest@example.test" }), () => makePostgresJobStore(web));
  assert.equal((await guest.resume(resumeRequest(second.jobId), projectId, second.jobId)).status, 403);
  assert.equal((await operations.resume(resumeRequest(second.jobId, "https://elsewhere.example.test"), projectId, second.jobId)).status, 403);
  assert.equal((await operations.resume(resumeRequest(second.jobId), "other-project", second.jobId)).status, 404);
  assert.equal((await operations.resume(resumeRequest(second.jobId), projectId, "bad-job-id")).status, 404);
  const missing = randomUUID();
  assert.equal((await operations.resume(resumeRequest(missing), projectId, missing)).status, 404);
  assert.equal((await operations.resume(resumeRequest(first.jobId), projectId, first.jobId)).status, 409);
  const resumed = await Promise.all(Array.from({ length: 2 }, () =>
    operations.resume(resumeRequest(second.jobId), projectId, second.jobId),
  ));
  assert.deepEqual(resumed.map((result) => result.status).sort(), [200, 409]);
  const resumedResponse = resumed.find((result) => result.status === 200)!;
  assert.equal(resumedResponse.headers.get("cache-control"), "private, no-store");
  const requeued = await resumedResponse.json() as Job;
  assert.equal(requeued.jobId, second.jobId);
  assert.equal(requeued.revisionId, second.revisionId);
  assert.equal(requeued.status, "queued");
  assert.equal(requeued.errorCode, null);
  assert.equal((await (await operations.review(projectId, second.jobId)).json() as DraftReview).report, null);
  const continued = startScript("continue");
  assert.equal((await continued.exit)[0], 0, Buffer.concat(continued.logs).toString());
  assert.deepEqual(Buffer.concat(continued.logs).toString().match(/^send:.+$/gm),
    ["send:details-02:0", "send:summary:0", "send:abstract:0"]);
  const after = await (await operations.review(projectId, second.jobId)).json() as DraftReview;
  assert.equal(after.status, "succeeded");
  assert.equal(after.revisionId, second.revisionId);
  assert.deepEqual(after.report?.sections.find((section) => section.slotId === "details-01")?.paragraphs, before);
  assert.doesNotMatch(Buffer.concat(secondRun.logs).toString(), /moon tray|striped ramp|owner@example|private-content-canary/i);
  assert.equal((await (await operations.status(projectId, first.jobId)).json()).status, "succeeded");
  for (const scenario of ["kill", "stale"]) {
    await t.test(scenario === "kill"
      ? "SIGKILL after a committed slot; expiry skips the accepted outline and slots"
      : "a still-live worker cannot publish its uncommitted output after losing the lease", async (test) => {
      const response = await operations.submit(newRequest({ ...fixture, title: `Synthetic recovery: ${scenario}` }), projectId);
      assert.equal(response.status, 200);
      const submitted = await response.json() as Job;
      const original = startScript(scenario);
      test.after(async () => {
        original.child.stdin.end();
        await original.exit;
      });
      let workerPid: number | undefined;
      for (let i = 0; i < 80 && original.child.exitCode === null; i++) {
        const marker = Buffer.concat(original.logs).toString().match(/^awaiting-release:(\d+)$/m);
        if (marker) { workerPid = Number(marker[1]); break; }
        await delay(50);
      }
      const originalLog = Buffer.concat(original.logs).toString();
      assert.ok(workerPid, originalLog);
      assert.deepEqual(originalLog.match(/^send:.+$/gm),
        ["send:outline:0", "send:background:0", "send:details-01:0", "send:details-02:0"]);
      const pending = await (await operations.status(projectId, submitted.jobId)).json() as Job;
      assert.equal(pending.status, "running");
      assert.equal(pending.stage, "details-02");
      if (scenario === "kill") {
        process.kill(workerPid, "SIGKILL");
        assert.notEqual((await original.exit)[0], 0);
      }

      await delay(2_100); // real lease expiry; no mutation of the queue by the test
      const replacement = startScript("continue");
      assert.equal((await replacement.exit)[0], 0, Buffer.concat(replacement.logs).toString());
      assert.deepEqual(Buffer.concat(replacement.logs).toString().match(/^send:.+$/gm),
        ["send:details-02:0", "send:summary:0", "send:abstract:0"]);
      const beforeLateResponse = await (await operations.review(projectId, submitted.jobId)).json() as DraftReview;
      assert.equal(beforeLateResponse.status, "succeeded");
      assert.equal(beforeLateResponse.revisionId, submitted.revisionId);
      for (const slotId of ["details-01", "details-02"]) {
        assert.equal(beforeLateResponse.report?.sections.find((s) => s.slotId === slotId)?.paragraphs[0]?.id, `${slotId}-p01`);
      }

      if (scenario === "stale") {
        const winningFile = await operations.download(projectId, submitted.revisionId);
        assert.equal(winningFile.status, 200);
        const winningBytes = await winningFile.arrayBuffer();
        original.child.stdin.end();
        assert.equal((await original.exit)[0], 0, Buffer.concat(original.logs).toString());
        assert.match(Buffer.concat(original.logs).toString(), /worker\.job_lease_lost/);
        assert.doesNotMatch(Buffer.concat(original.logs).toString(), /send:(summary|abstract)/);
        const afterLateResponse = await (await operations.review(projectId, submitted.jobId)).json() as DraftReview;
        assert.deepEqual(afterLateResponse, beforeLateResponse);
        assert.deepEqual(await (await operations.download(projectId, submitted.revisionId)).arrayBuffer(), winningBytes);
      }
    });
  }

  await t.test("the worker backs off real empty queue polls and reports their counts", async (test) => {
    const poller = spawn("uv", ["run", "--locked", "--directory", "../worker", "python", "-u", "-c", `
import logging, os
from patent_worker.__main__ import poll_queue
logging.basicConfig(level=logging.INFO, format="%(message)s")
poll_queue({"conninfo": os.environ["PATENT_TEST_WORKER_DATABASE_URL"]}, max_idle_seconds=2)
`], {
      env: { ...process.env, PATENT_TEST_WORKER_DATABASE_URL: dsn("patent_worker") },
      stdio: ["ignore", "ignore", "pipe"],
    });
    const exit = once(poller, "close");
    test.after(async () => {
      poller.kill("SIGTERM");
      await exit;
    });
    let logs = "";
    poller.stderr.setEncoding("utf8").on("data", (chunk: string) => { logs += chunk; });
    for (let i = 0; i < 80; i++) {
      if (poller.exitCode !== null || logs.includes("next_poll_seconds=2")) break;
      await delay(50);
    }
    assert.match(logs, /worker\.queue_poll .*polls=1 idle=1 claimed=0 failures=0 next_poll_seconds=1/);
    assert.match(logs, /worker\.queue_poll .*polls=1 idle=1 claimed=0 failures=0 next_poll_seconds=2/);
  });

  async function reviewScenario(scenario: string, input: typeof fixture & { drawings?: typeof suppliedDrawings } = fixture) {
    const submitted = await operations.submit(newRequest({ ...input, title: `Synthetic case: ${scenario}` }), projectId);
    assert.equal(submitted.status, 200);
    const queued = await submitted.json() as Job;
    const started = startScript(scenario);
    assert.equal((await started.exit)[0], 0, Buffer.concat(started.logs).toString());
    const reviewed = await operations.review(projectId, queued.jobId);
    assert.equal(reviewed.status, 200);
    const latest = await reviewed.json() as DraftReview;
    assert.equal(latest.revisionId, queued.revisionId);
    assert.ok(latest.report);
    return { job: latest, report: latest.report, logs: Buffer.concat(started.logs).toString() };
  }

  await t.test("rejects malformed and foreign links, never changes claims, and retries only the failed slot", async () => {
    for (const [scenario, code] of [
      ["wrong-slot", "wrong_slot"],
      ["malformed", "malformed_block"],
      ["bad-source", "unknown_source"],
      ["raw-reference", "raw_reference"],
      ["raw-background-id", "raw_reference"],
      ["raw-summary-id", "raw_reference"],
      ["raw-abstract-id", "raw_reference"],
      ["raw-roman-reference", "raw_reference"],
      ["invalid-reference", "invalid_paragraph_reference"],
    ] as const) {
      const { job, report, logs } = await reviewScenario(scenario);
      assert.equal(job.status, "blocked", scenario);
      assert.equal(job.stage, "details-02");
      assert.equal(report.outcome, "blocked");
      assert.ok(report.findings.some((finding) => finding.code === code && finding.slotId === "details-02"));
      assert.deepEqual(report.claims, fixture.claims);
      assert.equal(report.sections.find((section) => section.slotId === "details-01")?.paragraphs[0]?.id, "details-01-p01");
      assert.equal(report.sections.find((section) => section.slotId === "details-02")?.state, "failed");
      assert.doesNotMatch(JSON.stringify(report), /private-content-canary/);
      assert.doesNotMatch(logs, /private-content-canary|striped ramp|Imaginary notebook/);
      assert.deepEqual(logs.match(/^send:.+$/gm), [
        "send:outline:0", "send:background:0", "send:details-01:0", "send:details-02:0", "send:details-02:1",
      ]);
    }
  });

  await t.test("rejects an outline using unapproved sources before generating any paragraph", async () => {
    const { job, report, logs } = await reviewScenario("bad-outline");
    assert.equal(job.status, "blocked");
    assert.equal(job.stage, "outline");
    assert.ok(report.findings.some((finding) => finding.code === "unknown_source" && finding.slotId === "outline"));
    assert.deepEqual(logs.match(/^send:.+$/gm), ["send:outline:0", "send:outline:1"]);
  });

  await t.test("accepts a corrected retry and stable typed references", async () => {
    const { job, logs } = await reviewScenario("retry");
    assert.equal(job.status, "succeeded");
    assert.deepEqual(logs.match(/^send:.+$/gm), [
      "send:outline:0", "send:background:0", "send:details-01:0", "send:details-02:0", "send:details-02:1",
      "send:summary:0", "send:abstract:0",
    ]);
    const { report } = await reviewScenario("valid-reference");
    assert.equal(report.outcome, "structural_pass");
    const paragraph = report.sections.find(({ slotId }) => slotId === "details-02")?.paragraphs[0];
    assert.equal(paragraph?.id, "details-02-p01");
    assert.deepEqual(paragraph?.paragraphRefs, ["details-01-p01"]);
  });

  await t.test("downloads an editable private DOCX for the exact structurally valid revision", async () => {
    const input = structuredClone(fixture);
    // Exercise Unicode, tabs, line endings, and edge whitespace without changing any element span.
    input.claims[1].text += "  🚀\tFictional.\r\nSecond line.  ";
    const { job } = await reviewScenario("valid-reference", input);
    const response = await operations.download(projectId, job.revisionId);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(response.headers.get("content-type"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    assert.equal(response.headers.get("content-disposition"), `attachment; filename="draft-review-${job.revisionId}.docx"`);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(response.headers.get("content-length"), String(bytes.length));
    assert.deepEqual(extractDocx(bytes), [
      ["Title", "Synthetic case: valid-reference"],
      ["", "Draft — for review, not for filing"],
      ["Heading1", "Background"],
      ["", "This review describes the fictional subject in the supplied notes."],
      ["Heading1", "Summary"],
      ["", "The ramp leans into a toy tray so felt moons roll down into it."],
      ["Heading1", "Detailed Description"],
      ["", "[0001] The ramp leans into a toy tray so felt moons roll down into it."],
      ["", "[0002] A piece of felt lines the tray edge and stops a toy moon. (See [0001].)"],
      ["Heading1", "Claims"],
      ["", "1. A toy with a striped ramp."],
      ["", "2. The toy of claim 1 with a felt stop.  🚀\tFictional.\r\nSecond line.  "],
      ["Heading1", "Abstract"],
      ["", "The ramp leans into a toy tray so felt moons roll down into it."],
    ]);
  });

  const actOnEvidence = (job: string, body: unknown, operationsForIdentity = operations,
    project = projectId, from = origin) =>
    operationsForIdentity.changeEvidence(new Request(`${origin}/api/projects/${project}/jobs/${job}/evidence`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: from },
      body: JSON.stringify(body),
    }), project, job);
  const readEvidence = async (jobId: string) => {
    const response = await operations.evidence(projectId, jobId);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    return await response.json() as EvidenceFollowUp[];
  };

  await t.test("an outline omission blocks with a stable question that accepts an inventor answer", async () => {
    const { job, report } = await reviewScenario("missing-outline-element");
    assert.equal(job.status, "blocked");
    assert.deepEqual(report.questions.map(({ id, slotId, elementId }) => ({ id, slotId, elementId })), [
      { id: "outline-q02", slotId: "outline", elementId: "C2.E1" },
    ]);
    assert.ok(report.findings.some((item) => item.code === "required_gap" && item.questionId === "outline-q02"));
    assert.equal((await actOnEvidence(job.jobId, {
      action: "answer", draftQuestionId: "outline-q02", syntheticAttestation: true,
      answer: "An adhesive strip secures the felt stop to the rim.",
    })).status, 200);
    const [pending] = await readEvidence(job.jobId);
    assert.equal(pending?.elementId, "C2.E1");
    assert.equal(pending.slotId, "outline");
    assert.ok(pending.answer);
    const approved = await actOnEvidence(job.jobId, {
      action: "approve", questionId: pending.id, answerId: pending.answer.id,
    });
    assert.equal(approved.status, 200);
    const fresh = await approved.json() as Job;
    const claimed = startScript("after-coverage-approval");
    assert.equal((await claimed.exit)[0], 0, Buffer.concat(claimed.logs).toString());
    const rerun = await (await operations.review(projectId, fresh.jobId)).json() as DraftReview;
    assert.equal(rerun.status, "succeeded");
    assert.deepEqual(rerun.report?.trace[1]?.paragraphs[0]?.sourceIds, [`A-${pending.id}`]);
  });

  await t.test("blocks on a required inventor question while showing trace for accepted work", async () => {
    const input = { ...fixture, excerpts: fixture.excerpts.slice(0, 1).map((source) => ({
      ...source, text: "A ramp leans into the tray so playing pieces roll down into it.",
    })) };
    const { job, report, logs } = await reviewScenario("missing-gap", input);
    assert.equal(report.outcome, "blocked");
    assert.deepEqual(report.questions.map(({ id, slotId, elementId }) => ({ id, slotId, elementId })), [
      { id: "details-02-q01", slotId: "details-02", elementId: "C2.E1" },
    ]);
    assert.ok(report.findings.some((finding) => finding.code === "required_gap" && finding.elementId === "C2.E1"));
    assert.equal(report.trace[0]?.paragraphs[0]?.paragraphId, "details-01-p01");
    assert.deepEqual(report.trace[1]?.paragraphs, []);
    assert.doesNotMatch(logs, /send:(summary|abstract)/);
    const answer = {
      action: "answer", draftQuestionId: "details-02-q01", syntheticAttestation: true,
      answer: "An adhesive strip anchors the soft stop across the tray edge.",
    };
    assert.equal((await actOnEvidence(job.jobId, { ...answer, draftQuestionId: "details-01-q01" })).status, 404);
    assert.equal((await actOnEvidence(job.jobId, answer)).status, 200);
    const [pending] = await readEvidence(job.jobId);
    assert.equal(pending?.draftQuestionId, answer.draftQuestionId);
    assert.equal(pending.elementId, "C2.E1");
    assert.equal(pending.slotId, "details-02");
    assert.equal(pending.state, "pending");
    assert.ok(pending.answer);
    const approved = await actOnEvidence(job.jobId, {
      action: "approve", questionId: pending.id, answerId: pending.answer.id,
    });
    assert.equal(approved.status, 200);
    const fresh = await approved.json() as Job;
    assert.notEqual(fresh.jobId, job.jobId);
    const continued = startScript("after-gap-approval");
    assert.equal((await continued.exit)[0], 0, Buffer.concat(continued.logs).toString());
    const next = await (await operations.review(projectId, fresh.jobId)).json() as DraftReview;
    assert.equal(next.report?.outcome, "structural_pass");
    assert.equal(next.report.questions.length, 0);
    assert.ok(next.report.sources.some(({ answerTo }) => answerTo?.questionId === pending.id));
    assert.deepEqual((await (await operations.review(projectId, job.jobId)).json() as DraftReview).report, report);
  });

  await t.test("flag a structurally valid weak source; only approval creates a fully fresh draft and trace", async () => {
    const weakSource = { ...fixture.excerpts[1], text: "The toy includes a felt stop." };
    const { job: old, report } = await reviewScenario("weak-evidence", {
      ...fixture, excerpts: [fixture.excerpts[0], weakSource],
    });
    assert.equal(report.outcome, "structural_pass");
    assert.equal(report.trace[1]?.paragraphs[0]?.hasTechnicalSource, true);
    assert.equal(report.findings.some(({ severity }) => severity === "block"), false);

    const flag = {
      action: "flag", elementId: "C2.E1", slotId: "details-02", paragraphId: "details-02-p01", sourceId: "S2",
      question: "What fixes the stop in place, and how does it catch the piece?", syntheticAttestation: true,
    } as const;
    const act = (body: unknown, operationsForIdentity = operations, project = projectId, job = old.jobId, from = origin) =>
      actOnEvidence(job, body, operationsForIdentity, project, from);
    const read = () => readEvidence(old.jobId);

    assert.equal((await act(flag, guest)).status, 403);
    assert.equal((await act(flag, operations, "wrong-project")).status, 404);
    assert.equal((await act(flag, operations, projectId, randomUUID())).status, 404);
    assert.equal((await act(flag, operations, projectId, old.jobId, "https://elsewhere.example.test")).status, 403);
    assert.equal((await act({ ...flag, syntheticAttestation: false })).status, 422);
    assert.equal((await act({ ...flag, sourceId: "S1" })).status, 409);
    assert.equal((await act({ ...flag, slotId: "details-01" })).status, 409);
    assert.deepEqual(await read(), []);
    assert.equal((await act(flag)).status, 200);
    const [requested] = await read();
    assert.ok(requested);
    assert.match(requested.id, /^[a-f0-9-]{36}$/);
    assert.deepEqual(requested, {
      id: requested.id, question: flag.question, elementId: flag.elementId, slotId: flag.slotId,
      paragraphId: flag.paragraphId, sourceId: flag.sourceId, draftQuestionId: null,
      state: "requested", answer: null, nextJobId: null,
    });
    assert.equal((await act(flag)).status, 409);

    const answer = "Adhesive on the underside anchors a strip of material across the tray, where rolling pieces hit it and stop.";
    assert.equal((await act({ action: "approve", questionId: requested.id, answerId: randomUUID() })).status, 409);
    assert.equal((await act({ action: "answer", questionId: requested.id, answer, syntheticAttestation: false })).status, 422);
    assert.equal((await act({ action: "answer", questionId: requested.id, answer, syntheticAttestation: true })).status, 200);
    const [pending] = await read();
    assert.equal(pending?.state, "pending");
    assert.equal(pending.answer?.text, answer);
    assert.ok(pending.answer);
    assert.equal(pending.nextJobId, null);
    assert.equal((await act({ action: "approve", questionId: requested.id, answerId: randomUUID() })).status, 409);
    const pendingRun = startScript("pending-evidence");
    assert.equal((await pendingRun.exit)[0], 0, Buffer.concat(pendingRun.logs).toString());
    assert.doesNotMatch(Buffer.concat(pendingRun.logs).toString(), /^send:/m);
    const before = await (await operations.review(projectId, old.jobId)).json() as DraftReview;
    assert.deepEqual(before.report, report);
    assert.doesNotMatch(JSON.stringify(before.report), /Adhesive on the underside/);

    const approval = { action: "approve", questionId: requested.id, answerId: pending.answer.id };
    const approvals = await Promise.all([act(approval), act(approval)]);
    assert.deepEqual(approvals.map(({ status }) => status).sort(), [200, 409]);
    const fresh = await approvals.find(({ status }) => status === 200)!.json() as Job;
    assert.notEqual(fresh.jobId, old.jobId);
    assert.notEqual(fresh.revisionId, old.revisionId);
    assert.equal(fresh.status, "queued");
    const beforeFreshWork = await (await operations.review(projectId, fresh.jobId)).json() as DraftReview;
    assert.equal(beforeFreshWork.report, null);
    assert.equal(beforeFreshWork.exports.current, false);
    assert.ok(beforeFreshWork.exports.history.includes(old.revisionId));
    assert.equal((await read())[0]?.state, "approved");
    assert.equal((await read())[0]?.nextJobId, fresh.jobId);

    const freshRun = startScript("after-evidence-approval");
    assert.equal((await freshRun.exit)[0], 0, Buffer.concat(freshRun.logs).toString());
    assert.deepEqual(Buffer.concat(freshRun.logs).toString().match(/^send:.+$/gm), [
      "send:outline:0", "send:background:0", "send:details-01:0", "send:details-02:0", "send:summary:0", "send:abstract:0",
    ]);
    const reworked = await (await operations.review(projectId, fresh.jobId)).json() as DraftReview;
    assert.equal(reworked.report?.outcome, "structural_pass");
    const approvedSource = reworked.report.sources.find(({ text }) => text === answer);
    assert.ok(approvedSource);
    assert.deepEqual(approvedSource.answerTo, {
      questionId: requested.id, jobId: old.jobId, slotId: "details-02", elementId: "C2.E1",
    });
    assert.deepEqual(reworked.report.trace[1]?.paragraphs[0]?.sourceIds, [approvedSource.id]);
    assert.deepEqual(reworked.report.claims, report.claims);
    assert.deepEqual((await (await operations.review(projectId, old.jobId)).json() as DraftReview).report, report);
  });

  await t.test("shows advisory paragraph locations without rewriting the supplied text", async () => {
    const { report } = await reviewScenario("located-warnings");
    assert.equal(report.outcome, "structural_pass");
    const background = report.sections.find(({ slotId }) => slotId === "background")?.paragraphs[0];
    const details = report.sections.find(({ slotId }) => slotId === "details-01")?.paragraphs[0];
    assert.equal(background?.text, "As in claim (1), the Moon must always follow this revolutionary ramp.");
    assert.equal(details?.text, background?.text);
    assert.ok(report.findings.some((finding) => finding.severity === "warning"
      && finding.code === "duplicate_paragraph" && finding.slotId === "details-01"
      && finding.paragraphId === "details-01-p01" && finding.relatedParagraphId === "background-p01"));
    for (const code of ["numbered_claim_reference", "potentially_limiting_language", "glossary_spelling"]) {
      assert.ok(report.findings.some((finding) => finding.severity === "warning"
        && finding.code === code && finding.slotId === "background" && finding.paragraphId === "background-p01"), code);
    }
  });

  await t.test("a link to claim text does not qualify; a weak but approved link is not a substantive finding", async () => {
    async function linked(scenario: string, text: string): Promise<DraftReport> {
      const input = { ...fixture, excerpts: [fixture.excerpts[0], { ...fixture.excerpts[1], text }] };
      return (await reviewScenario(scenario, input)).report;
    }
    const claimOnly = await linked("claim-text-only", "a felt stop");
    assert.equal(claimOnly.outcome, "blocked");
    assert.equal(claimOnly.trace[1]?.paragraphs[0]?.hasTechnicalSource, false);
    assert.ok(claimOnly.findings.some((finding) =>
      finding.code === "element_without_technical_evidence" && finding.elementId === "C2.E1"));
    for (const [scenario, excerpt] of [
      ["verbatim-claim-fragment", "with a felt stop"],
      ["concatenated-verbatim-claims", fixture.claims.map((claim) => claim.text).join("\n")],
    ]) {
      const copied = await linked(scenario, excerpt);
      assert.equal(copied.outcome, "blocked");
      assert.equal(copied.sources[1]?.claimTextOnly, true);
      assert.equal(copied.trace[1]?.paragraphs[0]?.hasTechnicalSource, false);
    }
    const weak = await linked("weak-support", "The toy includes a felt stop.");
    assert.equal(weak.outcome, "structural_pass");
    assert.equal(weak.trace[1]?.paragraphs[0]?.hasTechnicalSource, true);
  });

  await t.test("a blocked current revision never borrows a previous export; older files are labeled history", async () => {
    const { job: earlier } = await reviewScenario("history-predecessor");
    assert.equal(earlier.status, "succeeded");
    assert.equal(earlier.exports.current, true);
    assert.ok(!earlier.exports.history.includes(earlier.revisionId));
    const goodFile = await operations.download(projectId, earlier.revisionId);
    assert.equal(goodFile.status, 200);
    const before = await goodFile.arrayBuffer();

    const input = structuredClone(fixture);
    input.excerpts[1].text = "a felt stop"; // Claim-only evidence, not a technical source.
    const { job: blocked, report } = await reviewScenario("history-blocked", input);
    assert.equal(blocked.status, "blocked");
    assert.ok(report.findings.some((finding) => finding.code === "element_without_technical_evidence"));
    assert.equal(blocked.exports.current, false);
    assert.equal(blocked.exports.history[0], earlier.revisionId);
    assert.ok(blocked.exports.history.includes(first.revisionId));
    assert.ok(!blocked.exports.history.includes(blocked.revisionId));
    assert.equal((await operations.download(projectId, blocked.revisionId)).status, 404);
    assert.equal((await operations.download(projectId, earlier.jobId)).status, 404);
    assert.equal((await operations.download(projectId, randomUUID())).status, 404);
    assert.equal((await operations.download("wrong-project", earlier.revisionId)).status, 404);
    assert.deepEqual(await (await operations.download(projectId, earlier.revisionId)).arrayBuffer(), before);
  });
  await t.test("re-exports the saved revision offline with identical visible content twice", async () => {
    const input = structuredClone(fixture);
    input.claims[1].text += " Only a fictional tabletop accessory.";
    const { job } = await reviewScenario("valid-reference", input);
    const original = await operations.download(projectId, job.revisionId);
    assert.equal(original.status, 200);
    const expected = extractDocx(Buffer.from(await original.arrayBuffer()));
    for (let i = 0; i < 2; i++) {
      const replay = spawnSync("uv", ["run", "--locked", "--offline", "--directory", "../worker", "python", "-c", `
import os, sys
from psycopg import connect
from psycopg.rows import dict_row
from patent_worker.docx_export import render_saved_docx

with connect(os.environ["PATENT_TEST_WORKER_DATABASE_URL"], row_factory=dict_row) as conn:
    sys.stdout.buffer.write(render_saved_docx(conn, sys.argv[1], sys.argv[2]))
`, projectId, job.revisionId], {
        env: { ...process.env, PATENT_TEST_WORKER_DATABASE_URL: dsn("patent_worker") },
      });
      assert.equal(replay.status, 0, replay.stderr.toString());
      assert.deepEqual(extractDocx(replay.stdout), expected);
    }
  });

  await t.test("freezes private drawings, renders labels in registry order and replays the exact revision", async () => {
    const { job, report } = await reviewScenario("drawings", { ...fixture, drawings: suppliedDrawings });
    assert.equal(job.status, "succeeded");
    assert.deepEqual(report.drawings, suppliedDrawings.map(({ id, label, description }) => ({ id, label, description })));
    assert.doesNotMatch(JSON.stringify(report), /iVBORw0K|image\/png/);
    const output = await operations.download(projectId, job.revisionId);
    assert.equal(output.status, 200);
    const expected = inspectDrawingDocx(Buffer.from(await output.arrayBuffer()));
    assert.deepEqual(expected.headings, [
      "Background", "Summary", "Brief Description of Drawings", "Detailed Description", "Claims", "Abstract", "Drawings",
    ]);
    assert.deepEqual(expected.images, suppliedDrawings.map(({ data }) => data));
    assert.match(expected.text.join("\n"), /Figure 9 — A front view of the striped ramp\.\nFigure 2 — A side view of the felt stop\./);
    assert.match(expected.text.join("\n"), /\[0002\].+\(See Figure 2\.\)/);
    assert.equal((await operations.download("other-project", job.revisionId)).status, 404);

    const swapped = [
      { ...suppliedDrawings[0], data: suppliedDrawings[1].data },
      { ...suppliedDrawings[1], data: suppliedDrawings[0].data },
    ];
    const { job: changedDrawings } = await reviewScenario("drawings", { ...fixture, drawings: swapped });
    assert.equal(changedDrawings.status, "succeeded");
    assert.notEqual(changedDrawings.revisionId, job.revisionId);
    const replay = spawnSync("uv", ["run", "--locked", "--offline", "--directory", "../worker", "python", "-c", `
import os, sys
from psycopg import connect
from psycopg.rows import dict_row
from patent_worker.docx_export import render_saved_docx
with connect(os.environ["PATENT_TEST_WORKER_DATABASE_URL"], row_factory=dict_row) as conn:
    sys.stdout.buffer.write(render_saved_docx(conn, sys.argv[1], sys.argv[2]))
`, projectId, job.revisionId], {
      env: { ...process.env, PATENT_TEST_WORKER_DATABASE_URL: dsn("patent_worker") },
    });
    assert.equal(replay.status, 0, replay.stderr.toString());
    assert.deepEqual(inspectDrawingDocx(replay.stdout), expected);
    const noDrawings = inspectDrawingDocx(Buffer.from(await (await operations.download(projectId, first.revisionId)).arrayBuffer()));
    assert.ok(!noDrawings.headings.includes("Brief Description of Drawings"));
    assert.deepEqual(noDrawings.images, []);
  });

  await t.test("approved inventor evidence copies the original drawing bytes into a fresh revision", async () => {
    const { job } = await reviewScenario("drawings", { ...fixture, title: "Drawing preservation", drawings: [
      { ...suppliedDrawings[0], label: "Sketch A" }, suppliedDrawings[1],
    ] });
    assert.equal(job.status, "succeeded");
    const flag = await actOnEvidence(job.jobId, {
      action: "flag", elementId: "C2.E1", slotId: "details-02", paragraphId: "details-02-p01",
      sourceId: "S2", question: "How does the felt stop attach to the tray?", syntheticAttestation: true,
    });
    assert.equal(flag.status, 200);
    const [question] = await readEvidence(job.jobId);
    const answer = await actOnEvidence(job.jobId, {
      action: "answer", questionId: question.id,
      answer: "An adhesive strip attaches the felt stop to the tray.", syntheticAttestation: true,
    });
    assert.equal(answer.status, 200);
    const [pending] = await readEvidence(job.jobId);
    assert.ok(pending.answer);
    const approved = await actOnEvidence(job.jobId, {
      action: "approve", questionId: pending.id, answerId: pending.answer.id,
    });
    assert.equal(approved.status, 200);
    const fresh = await approved.json() as Job;
    assert.notEqual(fresh.revisionId, job.revisionId);
    const child = startScript("drawings");
    assert.equal((await child.exit)[0], 0, Buffer.concat(child.logs).toString());
    const download = await operations.download(projectId, fresh.revisionId);
    assert.equal(download.status, 200);
    const output = inspectDrawingDocx(Buffer.from(await download.arrayBuffer()));
    assert.deepEqual(output.images, suppliedDrawings.map(({ data }) => data));
    assert.match(output.text.join("\n"), /Sketch A — A front view of the striped ramp/);
  });

  await t.test("raw and dangling drawing references are located blockers with no current DOCX", async () => {
    const ordinary = await reviewScenario("ordinary-label-prose", { ...fixture, drawings: suppliedDrawings.map(
      (item) => item.id === "D2" ? { ...item, label: "Tray edge" } : item,
    ) });
    assert.equal(ordinary.job.status, "succeeded");
    for (const [scenario, code] of [["raw-figure", "raw_reference"], ["raw-figure-id", "raw_reference"], ["raw-drawing-label", "raw_reference"], ["bare-drawing-label", "raw_reference"], ["dangling-figure", "invalid_figure_reference"]] as const) {
      const { job, report } = await reviewScenario(scenario, { ...fixture, drawings: [
        { ...suppliedDrawings[0], label: "Sketch A" }, suppliedDrawings[1],
      ] });
      assert.equal(job.status, "blocked");
      assert.ok(report.findings.some((item) => item.code === code && item.severity === "block" &&
        item.slotId === "details-02" && item.paragraphId === "details-02-p01"));
      assert.equal(job.exports.current, false);
      assert.equal((await operations.download(projectId, job.revisionId)).status, 404);
    }
  });

  await t.test("serves exactly 4 MiB as raw DOCX, and blocks a package one byte over", async () => {
    const input = structuredClone(fixture);
    input.claims[1].text += " Test padding: " + "&".repeat(670_000);

    const { job: allowed } = await reviewScenario("export-at-limit", input);
    assert.equal(allowed.status, "succeeded");
    const exact = await operations.download(projectId, allowed.revisionId);
    assert.equal(exact.status, 200);
    assert.equal(exact.headers.get("content-length"), "4194304");
    assert.equal((await exact.arrayBuffer()).byteLength, 4_194_304);

    const { job: rejected, report } = await reviewScenario("export-too-large", input);
    assert.equal(rejected.status, "blocked");
    assert.equal(report.outcome, "blocked");
    assert.ok(report.findings.some((finding) => finding.code === "docx_too_large" && finding.severity === "block"));
    assert.equal(rejected.exports.current, false);
    assert.equal(rejected.exports.history[0], allowed.revisionId);
    assert.equal((await operations.download(projectId, rejected.revisionId)).status, 404);
  });

});


function extractDocx(bytes: Buffer): [string, string][] {
  // Independent WordprocessingML extraction; archive bytes/metadata aren't the review contract.
  const extracted = spawnSync("uv", ["run", "--locked", "--directory", "../worker", "python", "-c", String.raw`
import io, json, sys, zipfile
from xml.etree import ElementTree

namespace = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"

with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as docx:
    settings = ElementTree.fromstring(docx.read("word/settings.xml"))
    assert settings.find(f"{namespace}documentProtection") is None
    document = ElementTree.fromstring(docx.read("word/document.xml"))
    result = []
    for paragraph in document.findall(f"./{namespace}body/{namespace}p"):
        style = paragraph.find(f"./{namespace}pPr/{namespace}pStyle")
        text = []
        for node in paragraph.iter():
            match node.tag.removeprefix(namespace):
                case "t":
                    text.append(node.text or "")
                case "tab":
                    text.append("\t")
                case "br":
                    text.append("\n")
                case "cr":
                    text.append("\r")
        result.append(["" if style is None else style.attrib[f"{namespace}val"], "".join(text)])
    print(json.dumps(result))
`], { input: bytes, encoding: "utf8" });
  assert.equal(extracted.status, 0, extracted.stderr);
  return JSON.parse(extracted.stdout);
}


function inspectDrawingDocx(bytes: Buffer): { headings: string[]; text: string[]; images: string[] } {
  const extracted = spawnSync("uv", ["run", "--locked", "--offline", "--directory", "../worker", "python", "-c", `
import base64, io, json, sys, zipfile
from xml.etree import ElementTree as ET
namespaces = {"w":"http://schemas.openxmlformats.org/wordprocessingml/2006/main",
              "a":"http://schemas.openxmlformats.org/drawingml/2006/main",
              "r":"http://schemas.openxmlformats.org/officeDocument/2006/relationships"}
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as docx:
    xml = ET.fromstring(docx.read("word/document.xml"))
    targets = {link.attrib["Id"]: link.attrib["Target"]
               for link in ET.fromstring(docx.read("word/_rels/document.xml.rels"))
               if link.attrib["Type"].endswith("/image")}
    text, headings = [], []
    for p in xml.findall("./w:body/w:p", namespaces):
        body = "".join(t.text or "" for t in p.findall(".//w:t", namespaces))
        text.append(body)
        style = p.find("./w:pPr/w:pStyle", namespaces)
        if style is not None and style.attrib["{" + namespaces["w"] + "}val"] == "Heading1":
            headings.append(body)
    images = [base64.b64encode(docx.read("word/" + targets[blip.attrib["{" + namespaces["r"] + "}embed"]])).decode()
              for blip in xml.findall(".//a:blip", namespaces)]
    print(json.dumps({"headings": headings, "text": text, "images": images}))
`], { input: bytes, encoding: "utf8" });
  assert.equal(extracted.status, 0, extracted.stderr);
  return JSON.parse(extracted.stdout);
}
