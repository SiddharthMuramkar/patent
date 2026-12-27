import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { test } from "node:test";
import type { UserIdentity } from "../src/access";
import {
  filingPackageAdapterVersion,
  filingPackageFeeScheduleVersion,
  filingPackageRuleVersion,
  makeFilingPackageOperations,
} from "../src/filing-packages";
import { makeTenancyOperations } from "../src/tenancy";

const adminUrl = () => {
  const url = new URL(process.env.PATENT_TEST_ADMIN_DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname), "Use a disposable localhost Postgres cluster.");
  return url;
};

const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");

const sampleIr = {
  title: "Imaginary tabletop moon sorter",
  abstract: "An imaginary tray catches felt pieces and stops them at a cushioned edge.",
  sections: [
    {
      id: "SEC.BACKGROUND",
      heading: "Background",
      kind: "background",
      paragraphs: [{ id: "P.0001", text: "A toy ramp feeds a felt piece into a tray (102)." }],
    },
    {
      id: "SEC.DETAILS",
      heading: "Detailed Description",
      kind: "details",
      paragraphs: [{ id: "P.0002", text: "The tray edge includes a felt stop (104)." }],
    },
  ],
  claims: Array.from({ length: 22 }, (_, index) => {
    const number = index + 1;
    return {
      id: `CL.${number}`,
      number,
      text: number === 1 ? "A toy with a striped ramp." : `The toy of claim 1 with feature ${number}.`,
      elements: number === 1 ? [{ id: "C1.E1", text: "a striped ramp" }] : [],
      parent_nums: number <= 5 ? [] : [1],
      multiple_dependent: number === 6,
    };
  }),
  references: [
    { term: "tray", numeral: 102 },
    { term: "felt stop", numeral: 104 },
  ],
  applicant: { name: "Synthetic Applicant", nationality: "IN", address: "1 Example Road" },
  inventors: [{ name: "Synthetic Inventor", residence: "1 Example Road", nationality: "IN" }],
  filing_date: "2026-02-01",
  priority: { date: "2026-02-01", country: "IN" },
  ids_references: [{ citation: "US-0000000-A1", name: "Synthetic Reference" }],
  sheet_count: 35,
};

const clearedGate = { cleared: true, gates: { ffl: "cleared", entity: "verified" }, blockedReasons: [] };
const indiaEntity = {
  jurisdiction: "IN",
  entityType: "startup",
  proofStatus: "verified",
  proofExpiresAt: "2026-12-31T00:00:00Z",
  proofReference: "DPIIT-SYNTHETIC-0001",
  optInExpeditedExam: true,
  optInEarlyPublication: false,
};
const usEntity = {
  jurisdiction: "US",
  entityType: "small",
  proofStatus: "verified",
  proofExpiresAt: "2026-12-31T00:00:00Z",
  proofReference: "USPTO-SYNTHETIC-SMALL-0001",
};

type BuildSpec = {
  filingKind: string;
  ir: Record<string, unknown>;
  gateSnapshot: Record<string, unknown>;
  entitySnapshot: Record<string, unknown>;
  now: string;
  store?: boolean;
};

type BuildResult = {
  index: number;
  packageId?: string;
  manifestSha256: string;
  artifactHashes: Record<string, string>;
};

function buildPackages(
  workerDir: string,
  dsn: string,
  tenantId: string,
  matterId: string,
  userId: string,
  specs: BuildSpec[],
): BuildResult[] {
  const script = `
import hashlib, json, sys
import psycopg
from psycopg.rows import dict_row
from patent_worker import packages

payload = json.load(sys.stdin)
conn = psycopg.connect(payload["dsn"], autocommit=True, row_factory=dict_row)
results = []
for index, spec in enumerate(payload["specs"]):
    built = packages.build_package(
        spec["ir"],
        filing_kind=spec["filingKind"],
        gate_snapshot=spec["gateSnapshot"],
        entity_snapshot=spec["entitySnapshot"],
        now=spec["now"],
    )
    hashes = {name: hashlib.sha256(content).hexdigest() for name, content in built.artifacts.items()}
    result = {"index": index, "manifestSha256": built.manifest_sha256, "artifactHashes": hashes}
    if spec.get("store", True):
        result["packageId"] = packages.store_package(
            conn, built,
            tenant_id=payload["tenantId"], matter_id=payload["matterId"],
            created_by_user_id=payload["userId"], now=spec["now"],
        )
    results.append(result)
print(json.dumps(results))
`;
  const child = spawnSync(
    "uv",
    ["run", "--locked", "--offline", "--directory", "../worker", "python", "-c", script],
    {
      cwd: workerDir,
      input: JSON.stringify({ dsn, tenantId, matterId, userId, specs }),
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    },
  );
  assert.equal(child.status, 0, `python package builder failed: ${child.stderr}`);
  return JSON.parse(child.stdout) as BuildResult[];
}

test("Tier-1 India/US filing packages, manifests, blank signatures, fees, deadlines, private downloads and staleness", { timeout: 120_000 }, async (t) => {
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
  const schema = new Pool({ connectionString: dsn("patent_schema"), ssl: false });
  const web = new Pool({ connectionString: dsn("patent_web"), ssl: false });
  t.after(async () => {
    await Promise.allSettled([web.end(), schema.end()]);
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

  let clock = new Date("2026-03-01T00:00:00.000Z");
  const now = () => clock;
  const identities = new Map<string, UserIdentity | null>();
  let currentKey = "";
  const readIdentity = async () => identities.get(currentKey) ?? null;
  const asUser = async <T>(key: string, identity: UserIdentity | null, run: () => Promise<T>): Promise<T> => {
    currentKey = key;
    identities.set(key, identity);
    return run();
  };
  const owner: UserIdentity & { id: string } = {
    id: "user_pkg_owner",
    email: "owner@example.test",
    emailVerified: true,
  };
  const other: UserIdentity & { id: string } = {
    id: "user_pkg_other",
    email: "other@example.test",
    emailVerified: true,
  };
  const tenancy = makeTenancyOperations(web, readIdentity, { now });
  const ops = makeFilingPackageOperations(web, readIdentity, { now });

  await asUser("owner", owner, async () => {
    const context = await tenancy.context();
    const body = await context.json();
    assert.equal(context.status, 200);
    const created = await tenancy.createMatter({ title: "Synthetic package matter" });
    assert.equal(created.status, 201);
  });
  const ownerContext = await asUser("owner", owner, async () => (await tenancy.context()).json());
  const ownerMatter = await asUser("owner", owner, async () => {
    const list = await (await tenancy.listMatters()).json();
    return list[0].matterId as string;
  });
  const tenantId = ownerContext.tenantId as string;
  const workerDir = fileURLToPath(new URL("..", import.meta.url));

  const baseSpecs: BuildSpec[] = [
    { filingKind: "IN_PROVISIONAL", ir: sampleIr, gateSnapshot: clearedGate, entitySnapshot: indiaEntity, now: "2026-03-01T00:00:00Z" },
    { filingKind: "IN_COMPLETE", ir: sampleIr, gateSnapshot: clearedGate, entitySnapshot: indiaEntity, now: "2026-03-01T00:00:00Z" },
    { filingKind: "US_PROVISIONAL", ir: sampleIr, gateSnapshot: clearedGate, entitySnapshot: usEntity, now: "2026-03-01T00:00:00Z" },
    {
      filingKind: "US_UTILITY",
      ir: sampleIr,
      gateSnapshot: { ...clearedGate, filingFormat: "non_docx" },
      entitySnapshot: usEntity,
      now: "2026-03-01T00:00:00Z",
    },
  ];
  const built = buildPackages(workerDir, dsn("patent_web"), tenantId, ownerMatter, owner.id, baseSpecs);
  assert.equal(built.length, 4);
  const packageIds = built.map((item) => item.packageId as string);
  assert.ok(packageIds.every(Boolean));

  await t.test("assembles immutable India and US package manifests and enforces private non-cacheable downloads", async () => {
    const listResponse = await asUser("owner", owner, () => ops.list(ownerMatter));
    assert.equal(listResponse.status, 200);
    assert.equal(listResponse.headers.get("cache-control"), "private, no-store");
    const list = await listResponse.json();
    assert.equal(list.length, 4);
    assert.deepEqual(new Set(list.map((row: { filingKind: string }) => row.filingKind)), new Set([
      "IN_PROVISIONAL", "IN_COMPLETE", "US_PROVISIONAL", "US_UTILITY",
    ]));
    for (const row of list) {
      assert.equal(row.status, "draft");
      assert.equal(row.adapterVersion, filingPackageAdapterVersion);
      assert.equal(row.ruleVersion, filingPackageRuleVersion);
      assert.equal(row.feeScheduleVersion, filingPackageFeeScheduleVersion);
      assert.equal(row.manifest.manifestVersion, "filing-package-manifest-v1");
      assert.equal(row.manifest.signatureFieldsBlank, true);
      assert.equal(row.manifest.humanSignatureRequired, true);
      assert.equal(row.manifest.automatedFilingAllowed, false);
      assert.match(row.manifestSha256, /^[0-9a-f]{64}$/);
      assert.equal(row.manifest.irRevisionHash.length, 64);
      assert.ok(Array.isArray(row.manifest.artifacts));
      assert.ok(row.manifest.artifacts.length >= 10);
      assert.ok(row.manifest.officialFeeEstimate.worstCaseTotal > 0);
    }
    const usRow = list.find((row: { filingKind: string }) => row.filingKind === "US_UTILITY");
    const usIndex = baseSpecs.findIndex((spec) => spec.filingKind === "US_UTILITY");
    const artifactMeta = new Map<string, { sha256: string; byteSize: number }>(
      usRow.manifest.artifacts.map((item: { name: string; sha256: string; byteSize: number }) => [item.name, item]),
    );
    assert.deepEqual(
      (await asUser("owner", owner, () => ops.download(usRow.packageId, "filing_manifest.json"))).status,
      200,
    );
    const manifestResponse = await asUser("owner", owner, () => ops.download(usRow.packageId, "filing_manifest.json"));
    const manifestBytes = Buffer.from(await manifestResponse.arrayBuffer());
    assert.equal(sha256(manifestBytes), usRow.manifestSha256);
    assert.equal(manifestResponse.headers.get("cache-control"), "private, no-store");
    assert.equal(manifestResponse.headers.get("x-content-type-options"), "nosniff");
    assert.match(manifestResponse.headers.get("content-disposition") ?? "", /attachment; filename="filing_manifest.json"/);
    const docxResponse = await asUser("owner", owner, () => ops.download(usRow.packageId, "filing_clean.docx"));
    assert.equal(docxResponse.status, 200);
    assert.equal(docxResponse.headers.get("cache-control"), "private, no-store");
    assert.match(docxResponse.headers.get("content-type") ?? "", /wordprocessingml\.document/);
    const docxBytes = Buffer.from(await docxResponse.arrayBuffer());
    assert.equal(sha256(docxBytes), artifactMeta.get("filing_clean.docx")?.sha256);
    assert.equal(docxBytes.length, artifactMeta.get("filing_clean.docx")?.byteSize);
    assert.equal(sha256(docxBytes), built[usIndex].artifactHashes["filing_clean.docx"]);
    const notFound = await asUser("owner", owner, () => ops.download(usRow.packageId, "../manifest.json"));
    assert.equal(notFound.status, 404);
    assert.equal(notFound.headers.get("cache-control"), "private, no-store");
    assert.equal((await asUser("owner", owner, () => ops.download(packageIds[0], "missing.json"))).status, 404);
  });

  await t.test("enforces blank signature fields and blocks auto S-signatures, DSC/e-Sign and automated filing", async () => {
    const usIndex = baseSpecs.findIndex((spec) => spec.filingKind === "US_UTILITY");
    const usPackage = packageIds[usIndex];
    const formResponse = await asUser("owner", owner, () => ops.download(usPackage, "forms/decl_1_63.json"));
    const form = await formResponse.json();
    assert.equal(form.signatureFieldsBlank, true);
    assert.equal(form.signatureFields.signature, "");
    assert.equal(form.signatureFields.inventorSignature, "");
    assert.equal(form.imitationLegalForm, false);
    assert.equal(form.format, "structured_prefill");
    const checklistResponse = await asUser("owner", owner, () => ops.download(usPackage, "checklists/id_me_checklist.json"));
    const checklist = await checklistResponse.json();
    assert.equal(checklist.automatedFilingAllowed, false);
    assert.ok(checklist.steps.some((step: string) => step.includes("Aug 2026 Patent Center direct-TIFF preview check")));
    const inPackage = packageIds[baseSpecs.findIndex((spec) => spec.filingKind === "IN_COMPLETE")];
    for (const name of ["forms/form_01.json", "forms/form_02.json", "forms/form_03.json", "forms/form_05.json", "forms/form_25.json", "forms/form_26.json", "forms/form_28.json", "forms/form_18a.json", "docket_reminders.json"]) {
      const response = await asUser("owner", owner, () => ops.download(inPackage, name));
      assert.equal(response.status, 200, name);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      const payload = await response.json();
      if (name.startsWith("forms/")) {
        assert.equal(payload.signatureFieldsBlank, true);
        assert.ok(Object.values(payload.signatureFields).every((value) => value === ""));
      }
      if (name === "docket_reminders.json") {
        assert.deepEqual(payload.reminders.map((item: { form: string }) => item.form), ["Form 18", "Form 27"]);
      }
    }
    const sb08 = await asUser("owner", owner, () => ops.download(usPackage, "forms/sb_08_ids.json"));
    assert.equal(sb08.status, 200);
    assert.equal((await asUser("owner", owner, () => ops.download(usPackage, "forms/sb_08c.json"))).status, 200);
    for (const action of ["sign", "auto_sign", "s_signature", "dsc", "insert_dsc", "esign", "auto_file", "automated_filing", "submit_filing", "pay_fee"]) {
      const blocked = await asUser("owner", owner, () => ops.requestAction(usPackage, { action }));
      assert.equal(blocked.status, 403, action);
      assert.equal(blocked.headers.get("cache-control"), "private, no-store");
      const body = await blocked.json();
      assert.equal(body.code, "SIGNATURE_BOUNDARY_VIOLATION");
      assert.doesNotMatch(JSON.stringify(body), /Imaginary tabletop moon sorter/i);
    }
    const humanSign = await asUser("owner", owner, () => ops.requestAction(usPackage, { action: "human_sign" }));
    assert.equal(humanSign.status, 200);
    const humanBody = await humanSign.json();
    assert.equal(humanBody.allowed, false);
    assert.equal(humanBody.humanActionRequired, true);
    assert.equal((await asUser("owner", owner, () => ops.requestAction(usPackage, { action: "review" }))).status, 200);
  });

  await t.test("computes versioned worst-case and verified official fee estimates with all surcharges", async () => {
    const inComplete = packageIds[baseSpecs.findIndex((spec) => spec.filingKind === "IN_COMPLETE")];
    const inFees = await (await asUser("owner", owner, () => ops.download(inComplete, "official_fees.json"))).json();
    assert.equal(inFees.feeScheduleVersion, filingPackageFeeScheduleVersion);
    assert.equal(inFees.currency, "INR");
    assert.equal(inFees.counts.sheets, 35);
    assert.equal(inFees.counts.claims, 22);
    assert.equal(inFees.counts.excessSheets, 5);
    assert.equal(inFees.counts.excessClaims, 12);
    assert.equal(inFees.worstCase.tier, "tier2");
    assert.equal(inFees.verified.tier, "tier1");
    const inWorst = Object.fromEntries(inFees.worstCase.lines.map((line: { code: string; amount: number }) => [line.code, line.amount]));
    const inVerified = Object.fromEntries(inFees.verified.lines.map((line: { code: string; amount: number }) => [line.code, line.amount]));
    assert.equal(inWorst.excess_sheet, 5 * 800);
    assert.equal(inWorst.excess_claim, 12 * 1600);
    assert.equal(inVerified.excess_sheet, 5 * 160);
    assert.equal(inVerified.excess_claim, 12 * 320);
    assert.equal(inWorst.form18a, 60000);
    assert.equal(inVerified.form18a, 8000);
    const usUtility = packageIds[baseSpecs.findIndex((spec) => spec.filingKind === "US_UTILITY")];
    const usFees = await (await asUser("owner", owner, () => ops.download(usUtility, "official_fees.json"))).json();
    assert.equal(usFees.currency, "USD");
    assert.equal(usFees.counts.independentClaims, 5);
    assert.equal(usFees.counts.totalClaims, 22);
    assert.equal(usFees.counts.excessIndependentClaims, 2);
    assert.equal(usFees.counts.excessTotalClaims, 2);
    assert.equal(usFees.counts.multipleDependent, true);
    assert.equal(usFees.counts.filingFormat, "non_docx");
    assert.equal(usFees.worstCase.tier, "large");
    assert.equal(usFees.verified.tier, "small");
    const usWorst = Object.fromEntries(usFees.worstCase.lines.map((line: { code: string; amount: number }) => [line.code, line.amount]));
    const usVerified = Object.fromEntries(usFees.verified.lines.map((line: { code: string; amount: number }) => [line.code, line.amount]));
    assert.equal(usWorst.excess_independent, 2 * 600);
    assert.equal(usWorst.excess_total_claim, 2 * 200);
    assert.equal(usWorst.multiple_dependent, 925);
    assert.equal(usWorst.non_docx_surcharge, 430);
    assert.equal(usVerified.excess_independent, 2 * 240);
    assert.equal(usVerified.excess_total_claim, 2 * 80);
    assert.equal(usVerified.multiple_dependent, 370);
    assert.equal(usVerified.non_docx_surcharge, 172);
    const usProvisional = packageIds[baseSpecs.findIndex((spec) => spec.filingKind === "US_PROVISIONAL")];
    const provFees = await (await asUser("owner", owner, () => ops.download(usProvisional, "official_fees.json"))).json();
    assert.equal(provFees.nonDocxSurcharge, false);
    const provVerified = Object.fromEntries(provFees.verified.lines.map((line: { code: string; amount: number }) => [line.code, line.amount]));
    assert.equal(provVerified.non_docx_surcharge, 0);
    assert.equal(provVerified.excess_independent, 0);
  });

  await t.test("emits read-only starter deadline schedule and optional ICS", async () => {
    const inComplete = packageIds[baseSpecs.findIndex((spec) => spec.filingKind === "IN_COMPLETE")];
    const scheduleResponse = await asUser("owner", owner, () => ops.deadlineSchedule(inComplete));
    assert.equal(scheduleResponse.status, 200);
    const schedule = await scheduleResponse.json();
    assert.equal(schedule.readOnly, true);
    assert.equal(schedule.scheduleVersion, "deadline-starter-v1");
    const byId = new Map<string, { date: string | null; scheduled: boolean }>(
      schedule.items.map((item: { id: string; date: string | null; scheduled: boolean }) => [item.id, item]),
    );
    assert.equal(byId.get("in_request_examination")?.date, "2028-09-01");
    assert.equal(byId.get("in_form27_working_statement")?.scheduled, false);
    const icsResponse = await asUser("owner", owner, () => ops.download(inComplete, "starter_deadlines.ics"));
    assert.equal(icsResponse.status, 200);
    assert.match(icsResponse.headers.get("content-type") ?? "", /text\/calendar/);
    assert.equal(icsResponse.headers.get("cache-control"), "private, no-store");
    const ics = Buffer.from(await icsResponse.arrayBuffer()).toString("utf8");
    assert.match(ics, /BEGIN:VCALENDAR/);
    assert.match(ics, /DTSTART;VALUE=DATE:20280901/);
    assert.match(ics, /BEGIN:VEVENT/);
  });

  await t.test("isolates tenants and requires verified members for private downloads", async () => {
    assert.equal((await asUser("signed-out", null, () => ops.list(ownerMatter))).status, 401);
    const unverified: UserIdentity = { id: "user_unverified", email: "unverified@example.test", emailVerified: false };
    assert.equal((await asUser("unverified", unverified, () => ops.download(packageIds[0], "filing_clean.docx"))).status, 403);
    await asUser("other", other, async () => {
      const created = await tenancy.createMatter({ title: "Other synthetic matter" });
      assert.equal(created.status, 201);
    });
    const otherList = await asUser("other", other, () => ops.list(ownerMatter));
    assert.equal(otherList.status, 200);
    assert.deepEqual(await otherList.json(), []);
    assert.equal((await asUser("other", other, () => ops.get(packageIds[0]))).status, 404);
    const crossDownload = await asUser("other", other, () => ops.download(packageIds[0], "filing_clean.docx"));
    assert.equal(crossDownload.status, 404);
    assert.equal(crossDownload.headers.get("cache-control"), "private, no-store");
    assert.equal((await asUser("other", other, () => ops.transition(packageIds[0], { status: "draft" }))).status, 404);
  });

  await t.test("supports lifecycle transitions with human-attested filing and rejects invalid jumps", async () => {
    const inProvisional = packageIds[baseSpecs.findIndex((spec) => spec.filingKind === "IN_PROVISIONAL")];
    const jump = await asUser("owner", owner, () => ops.transition(inProvisional, { status: "ready_for_human_filing" }));
    assert.equal(jump.status, 409);
    const readySign = await asUser("owner", owner, () =>
      ops.transition(inProvisional, { status: "ready_for_human_signature", reason: "manifest reviewed" }),
    );
    assert.equal(readySign.status, 200);
    assert.equal((await readySign.json()).status, "ready_for_human_signature");
    assert.equal(
      (await asUser("owner", owner, () => ops.transition(inProvisional, { status: "ready_for_human_filing" }))).status,
      200,
    );
    const noConfirm = await asUser("owner", owner, () =>
      ops.transition(inProvisional, { status: "filed", humanAttestedBy: "Synthetic Human Filer" }),
    );
    assert.equal(noConfirm.status, 422);
    const slash = await asUser("owner", owner, () =>
      ops.transition(inProvisional, { status: "filed", humanAttestedBy: "/Synthetic Human/", confirmHumanSignature: true }),
    );
    assert.equal(slash.status, 422);
    const filedResponse = await asUser("owner", owner, () =>
      ops.transition(inProvisional, {
        status: "filed",
        humanAttestedBy: "Synthetic Human Filer",
        confirmHumanSignature: true,
        reason: "human personally signed and filed",
      }),
    );
    assert.equal(filedResponse.status, 200);
    const filed = await filedResponse.json();
    assert.equal(filed.status, "filed");
    assert.equal(filed.humanAttestedBy, "Synthetic Human Filer");
    assert.ok(filed.humanAttestedAt);
    const afterFiled = await asUser("owner", owner, () => ops.transition(inProvisional, { status: "draft" }));
    assert.equal(afterFiled.status, 409);
  });

  await t.test("offline zero-model re-render is byte deterministic and staleness invalidation denies stale downloads", async () => {
    const rerendered = buildPackages(workerDir, dsn("patent_web"), tenantId, ownerMatter, owner.id, baseSpecs.map((spec) => ({ ...spec, store: false })));
    for (let index = 0; index < baseSpecs.length; index += 1) {
      assert.equal(rerendered[index].manifestSha256, built[index].manifestSha256);
      assert.deepEqual(rerendered[index].artifactHashes, built[index].artifactHashes);
    }
    // Store a fresh package in a fresh matter to test staleness against changed entity proofs.
    const stalenessMatter = await asUser("owner", owner, async () => {
      const created = await tenancy.createMatter({ title: "Synthetic staleness matter" });
      assert.equal(created.status, 201);
      return (await created.json()).matterId as string;
    });
    const stalenessSpec: BuildSpec = {
      filingKind: "US_UTILITY",
      ir: sampleIr,
      gateSnapshot: clearedGate,
      entitySnapshot: usEntity,
      now: "2026-03-01T00:00:00Z",
    };
    const stored = buildPackages(workerDir, dsn("patent_web"), tenantId, stalenessMatter, owner.id, [stalenessSpec]);
    const stalePackageId = stored[0].packageId as string;
    const unchanged = await asUser("owner", owner, () =>
      ops.invalidateStale(stalenessMatter, {
        versions: {
          adapter_version: filingPackageAdapterVersion,
          rule_version: filingPackageRuleVersion,
          fee_schedule_version: filingPackageFeeScheduleVersion,
        },
        gateSnapshot: clearedGate,
        entitySnapshot: usEntity,
      }),
    );
    assert.equal(unchanged.status, 200);
    assert.deepEqual((await unchanged.json()).invalidated, []);
    const changedEntity = { ...usEntity, proofReference: "USPTO-SYNTHETIC-SMALL-0002" };
    const invalidation = await asUser("owner", owner, () =>
      ops.invalidateStale(stalenessMatter, {
        versions: {
          adapter_version: filingPackageAdapterVersion,
          rule_version: filingPackageRuleVersion,
          fee_schedule_version: filingPackageFeeScheduleVersion,
        },
        gateSnapshot: clearedGate,
        entitySnapshot: changedEntity,
      }),
    );
    assert.equal(invalidation.status, 200);
    const invalidated = (await invalidation.json()).invalidated as Array<{ packageId: string; reason: string }>;
    assert.ok(invalidated.some((item) => item.packageId === stalePackageId && item.reason === "entity_proofs_changed"));
    const getStale = await asUser("owner", owner, () => ops.get(stalePackageId));
    const staleRow = await getStale.json();
    assert.equal(staleRow.status, "superseded");
    assert.equal(staleRow.invalidationReason, "entity_proofs_changed");
    const staleDownload = await asUser("owner", owner, () => ops.download(stalePackageId, "filing_clean.docx"));
    assert.equal(staleDownload.status, 409);
    assert.equal(staleDownload.headers.get("cache-control"), "private, no-store");
    assert.match((await staleDownload.json()).error, /stale or superseded/i);
    // A package built with the new entity snapshot stays downloadable as current.
    const updated = buildPackages(workerDir, dsn("patent_web"), tenantId, stalenessMatter, owner.id, [{ ...stalenessSpec, entitySnapshot: changedEntity }]);
    const updatedId = updated[0].packageId as string;
    const currentDownload = await asUser("owner", owner, () => ops.download(updatedId, "filing_clean.docx"));
    assert.equal(currentDownload.status, 200);
    assert.equal(currentDownload.headers.get("cache-control"), "private, no-store");
    // Version change also supersedes packages and blocks downloads.
    const versionInvalidation = await asUser("owner", owner, () =>
      ops.invalidateStale(stalenessMatter, {
        versions: {
          adapter_version: "tier1-package-adapters-v2",
          rule_version: filingPackageRuleVersion,
          fee_schedule_version: filingPackageFeeScheduleVersion,
        },
        gateSnapshot: clearedGate,
        entitySnapshot: changedEntity,
      }),
    );
    assert.equal(versionInvalidation.status, 200);
    const versionInvalidated = (await versionInvalidation.json()).invalidated as Array<{ packageId: string; reason: string }>;
    assert.ok(versionInvalidated.some((item) => item.packageId === updatedId && item.reason === "adapter_version_changed"));
    assert.equal((await asUser("owner", owner, () => ops.download(updatedId, "filing_clean.docx"))).status, 409);
  });
});
