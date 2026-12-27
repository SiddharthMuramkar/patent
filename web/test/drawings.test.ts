import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { Pool, type PoolClient } from "pg";
import type { UserIdentity } from "../src/access";
import { makeDrawingOperations, illustratorSignoffHash } from "../src/drawing-workflow";
import { makeTenancyOperations } from "../src/tenancy";

type TestIdentity = UserIdentity & { id: string };

const adminUrl = () => {
  const url = new URL(process.env.PATENT_TEST_ADMIN_DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname), "Use a disposable localhost Postgres cluster.");
  return url;
};

const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

type RuntimeContext = { tenantId: string; userId: string; now: Date };

async function withRuntimeRole<T>(
  pool: Pool,
  context: RuntimeContext,
  run: (client: PoolClient) => Promise<T>,
): Promise<T> {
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

async function json<T = Record<string, any>>(response: Response): Promise<T> {
  return response.json() as Promise<T>;
}

test("Phase 3 Track A/B drawings: IR, PDF/A-1b, Poppler TIFF, REF registry, illustrator RLS and dual sign-off", { timeout: 240_000 }, async (t) => {
  const url = adminUrl();
  const name = `patent_drawings_${randomUUID().replaceAll("-", "")}`;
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
    .filter((file) => file.endsWith(".sql"))
    .sort();
  for (const file of migrations) {
    await schema.query(await readFile(new URL(`../../db/migrations/${file}`, import.meta.url), "utf8"));
  }

  let clock = new Date("2026-02-01T10:00:00.000Z");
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
  const drawings = makeDrawingOperations(web, readIdentity, { now });

  const firmOwner: TestIdentity = {
    id: "user_firm_drawing_owner", email: "drawing-owner@firm.example.test", emailVerified: true,
    orgId: "org_firm_drawings", orgRole: "tenant_owner", orgName: "Drawing IP LLP",
  };
  const firmPractitioner: TestIdentity = {
    id: "user_firm_drawing_prac", email: "drawing-prac@firm.example.test", emailVerified: true,
    orgId: "org_firm_drawings", orgRole: "practitioner",
  };
  const firmOtherClient: TestIdentity = {
    id: "user_firm_drawing_blocked", email: "blocked@firm.example.test", emailVerified: true,
    orgId: "org_firm_drawings", orgRole: "member",
  };
  const illustrator: TestIdentity = {
    id: "user_drawing_illustrator", email: "illustrator@example.test", emailVerified: true,
  };
  const otherTenantOwner: TestIdentity = {
    id: "user_unrelated_drawings", email: "unrelated@example.test", emailVerified: true,
  };

  const state: {
    firmTenantId?: string;
    firmPractitionerTenantId?: string;
    illustratorTenantId?: string;
    matterId?: string;
    otherMatterId?: string;
    revision1Id?: string;
    revision2Id?: string;
    handoff1Id?: string;
    handoff2Id?: string;
    trackBRevisionId?: string;
    trackBSvg?: string;
    grantId?: string;
    approvalId?: string;
  } = {};

  await t.test("provisions firm matter, practitioner reviewer, external illustrator personal tenant and ethical-wall control rows", async () => {
    const firmContext = await json(await asUser(firmOwner, () => tenancy.context()));
    state.firmTenantId = firmContext.tenantId;
    assert.equal(firmContext.tenantKind, "firm");
    const pracContext = await json(await asUser(firmPractitioner, () => tenancy.context()));
    state.firmPractitionerTenantId = pracContext.tenantId;
    const guestContext = await json(await asUser(illustrator, () => tenancy.context()));
    state.illustratorTenantId = guestContext.tenantId;
    assert.equal(guestContext.tenantKind, "personal");
    await asUser(otherTenantOwner, () => tenancy.context());

    const matter = await json(await asUser(firmOwner, () => tenancy.createMatter({
      title: "Synthetic Drawing Matter", role: "matter_lead",
    })));
    state.matterId = matter.matterId;
    const granted = await asUser(firmOwner, () => tenancy.grantMatterMember(state.matterId!, {
      userId: firmPractitioner.id, role: "practitioner_reviewer",
    }));
    assert.equal(granted.status, 201);
    const otherMatter = await json(await asUser(firmOwner, () => tenancy.createMatter({
      title: "Unrelated Synthetic Matter", role: "matter_lead",
    })));
    state.otherMatterId = otherMatter.matterId;

    // Non-drawing waiver/control tables carry real rows the illustrator must never see.
    const wall = await asUser(firmOwner, () => tenancy.blockEthicalWall(state.matterId!, {
      blockedUserId: firmOtherClient.id, reason: "Synthetic ethical wall conflict",
    }));
    assert.equal(wall.status, 201);
    const breakGlass = await asUser(firmOwner, () => tenancy.requestBreakGlass(state.matterId!, {
      subjectUserId: firmOwner.id, reason: "Synthetic break-glass session", hours: 2,
    }));
    assert.equal(breakGlass.status, 201);
  });

  await t.test("hard-blocks pilot rasters, rejects LAYOUT_OVERFLOW, and renders Track A with monotonic REF numerals", async () => {
    await asUser(firmOwner, async () => {
      const raster = await drawings.createTrackARevision(state.matterId!, {
        template: "flowchart",
        nodes: [{ id: "n1", label: "Sensor", image: { mime: "image/png", data: "AA==" } }],
      });
      assert.equal(raster.status, 422);
      assert.equal((await json(raster)).code, "RASTER_INPUT_BLOCKED");

      const files = await drawings.createTrackARevision(state.matterId!, {
        template: "flowchart",
        nodes: [{ id: "n1", label: "Sensor" }],
        drawingFiles: ["raster.png"],
      });
      assert.equal(files.status, 422);
      assert.equal((await json(files)).code, "RASTER_INPUT_BLOCKED");

      const overflow = await drawings.createTrackARevision(state.matterId!, {
        template: "flowchart",
        nodes: Array.from({ length: 10 }, (_, index) => ({ id: `n${index + 1}`, label: `N${index + 1}` })),
      });
      assert.equal(overflow.status, 422);
      assert.equal((await json(overflow)).code, "LAYOUT_OVERFLOW");

      const created = await drawings.createTrackARevision(state.matterId!, {
        template: "layered_stack",
        profile: "INDIA",
        title: "Synthetic Tray Control",
        catchword: "Tray Control",
        applicant: "Synthetic Applicant",
        nodes: [
          {
            id: "n1", label: "Sensor",
            binding: {
              kgNodeIds: ["KG.N0001"], claimElementIds: ["C1.E1"],
              paragraphAnchors: ["P.0002"], figureIds: ["FIG.1"],
            },
          },
          {
            id: "n2", label: "Control",
            binding: {
              kgNodeIds: ["KG.N0002"], claimElementIds: ["C1.E2"],
              paragraphAnchors: ["P.0003"], figureIds: ["FIG.1"],
            },
          },
        ],
        edges: [{ from: "n1", to: "n2" }],
      });
      assert.equal(created.status, 201);
      const revision = await json(created);
      state.revision1Id = revision.revisionId;
      assert.equal(revision.revisionNumber, 1);
      assert.equal(revision.track, "A");
      assert.equal(revision.profile, "INDIA");
      assert.match(revision.irSha256, /^[0-9a-f]{64}$/);
      assert.match(revision.svgSha256, /^[0-9a-f]{64}$/);
      assert.match(revision.pdfSha256, /^[0-9a-f]{64}$/);
      assert.equal(revision.drawingIr.sheets[0].nodes[0].refId, "REF.0001");
      assert.equal(revision.drawingIr.sheets[0].nodes[1].refId, "REF.0002");
      assert.equal(revision.drawingIr.sheets[0].nodes[0].numeral, 1);
      assert.equal(revision.preflight.ok, true);
      assert.equal(revision.preflight.pageCount, 1);
      assert.ok(revision.preflight.pages[0].checks.strokesOk);
      assert.ok(revision.preflight.pages[0].checks.capHeightOk);
      assert.ok(revision.preflight.pages[0].checks.hatchSpacingOk);
      assert.ok(revision.preflight.pages[0].metrics.hatchSpacingPx >= 9);
      assert.ok(revision.preflight.pages[0].tiff.singleStrip);
      assert.equal(revision.preflight.pages[0].tiff.compression, 4);
      const pdf = Buffer.from(revision.pdfaBase64, "base64");
      assert.ok(pdf.subarray(0, 8).toString("ascii") === "%PDF-1.4");
      assert.ok(pdf.includes(Buffer.from("<pdfaid:part>1</pdfaid:part>")));
      assert.ok(pdf.includes(Buffer.from("/GTS_PDFA1")));
      assert.ok(pdf.includes(Buffer.from("/FontFile2")));
      assert.ok(pdf.includes(Buffer.from("/ToUnicode")));

      const pdfResponse = await drawings.getRevisionPdf(state.matterId!, state.revision1Id!);
      assert.equal(pdfResponse.status, 200);
      assert.equal(pdfResponse.headers.get("content-type"), "application/pdf");
      const downloaded = Buffer.from(await pdfResponse.arrayBuffer());
      assert.equal(sha256(downloaded), revision.pdfSha256);

      const references = await json<Array<Record<string, any>>>(await drawings.listReferenceNumerals(state.matterId!));
      assert.deepEqual(references.map((entry) => entry.refId), ["REF.0001", "REF.0002"]);
      assert.deepEqual(references[0].kgNodeIds, ["KG.N0001"]);
      assert.deepEqual(references[0].claimElementIds, ["C1.E1"]);
      assert.deepEqual(references[0].paragraphAnchors, ["P.0002"]);
      assert.deepEqual(references[0].figureIds, ["FIG.1"]);
      assert.equal(references[0].boundRevisionId, state.revision1Id);

      // Second revision gets monotonic never-reused refs.
      advance(1_000);
      const second = await json(await drawings.createTrackARevision(state.matterId!, {
        template: "flowchart",
        profile: "US",
        title: "Synthetic Tray Flow",
        catchword: "Tray Flow",
        nodes: [
          { id: "s1", label: "Input", binding: { kgNodeIds: ["KG.N0003"], claimElementIds: ["C2.E1"] } },
          { id: "s2", label: "Output", binding: { kgNodeIds: ["KG.N0004"], claimElementIds: ["C2.E2"] } },
        ],
        edges: [{ from: "s1", to: "s2" }],
      }));
      state.revision2Id = second.revisionId;
      assert.equal(second.revisionNumber, 2);
      assert.equal(second.drawingIr.sheets[0].nodes[0].refId, "REF.0003");
      assert.equal(second.drawingIr.sheets[0].nodes[1].refId, "REF.0004");

      const allocated = await json(await drawings.allocateReferenceNumeral(state.matterId!, {
        kgNodeIds: ["KG.N0005"], claimElementIds: ["C2.E3"], paragraphAnchors: ["P.0004"], figureIds: ["FIG.2"],
      }));
      assert.equal(allocated.refId, "REF.0005");
      assert.equal(allocated.numeral, 5);
      const allRefs = await json<Array<Record<string, any>>>(await drawings.listReferenceNumerals(state.matterId!));
      assert.deepEqual(allRefs.map((entry) => entry.refId), ["REF.0001", "REF.0002", "REF.0003", "REF.0004", "REF.0005"]);

      // Monotonic + never-reused trigger rejects lower numerals and duplicate inserts.
      await withRuntimeRole(web, {
        tenantId: state.firmTenantId!, userId: firmOwner.id, now: now(),
      }, async (client) => {
        await assert.rejects(
          () => client.query(
            `INSERT INTO patent.reference_numerals
               (tenant_id, matter_id, numeral, ref_id, created_by_user_id, created_at)
             VALUES ($1,$2,1,'REF.0001',$3,$4)`,
            [state.firmTenantId, state.matterId, firmOwner.id, now().toISOString()],
          ),
          (error: any) => error.code === "23505" || /reference_numeral_non_monotonic|duplicate key/.test(String(error.message)),
        );
      });

      // Immutable Drawing Revision cannot be amended or deleted, even by the schema owner.
      await assert.rejects(
        () => schema.query("UPDATE patent.drawing_revisions SET svg = 'tampered' WHERE revision_id = $1", [state.revision1Id]),
        /append_only_table/,
      );
      await assert.rejects(
        () => schema.query("DELETE FROM patent.drawing_revisions WHERE revision_id = $1", [state.revision1Id]),
        /append_only_table/,
      );

      // US sole-view suppresses FIG.; US/PCT/India adapters render through Poppler preflight.
      const usSingle = await json(await drawings.createTrackARevision(state.matterId!, {
        template: "flowchart",
        profile: "US",
        title: "Sole View",
        catchword: "Sole View",
        nodes: [{ id: "u1", label: "Only" }],
      }));
      assert.equal(usSingle.profile, "US");
      // Keep the registry count deterministic for later checks.
      const usPdf = await drawings.getRevisionPdf(state.matterId!, usSingle.revisionId);
      assert.equal(usPdf.status, 200);
    });
  });

  await t.test("generates per-sheet handoff SVG 1.1 templates with fixed layers and REF-#### bindings", async () => {
    await asUser(firmOwner, async () => {
      const handoff1 = await json(await drawings.generateHandoff(state.matterId!, state.revision1Id!, {}));
      assert.equal(handoff1.handoffs.length, 1);
      const h1 = handoff1.handoffs[0];
      state.handoff1Id = h1.handoffId;
      assert.deepEqual(h1.manifest.fixedLayers, ["guides", "geometry", "hatching", "connectors", "labels"]);
      assert.deepEqual(h1.manifest.platformRetainedLayers, ["figure-labels", "sheet-frame"]);
      assert.deepEqual(h1.manifest.refs.map((entry: any) => entry.dataRefId), ["REF-0001", "REF-0002"]);
      assert.equal(h1.manifest.irSha256, (await json(await drawings.getRevision(state.matterId!, state.revision1Id!))).irSha256);
      assert.match(h1.templateSvg, /<svg[^>]+version="1.1"/);
      for (const layer of ["guides", "geometry", "hatching", "connectors", "labels"]) {
        assert.match(h1.templateSvg, new RegExp(`<g id="${layer}">`));
      }
      assert.doesNotMatch(h1.templateSvg, /<g id="figure-labels"/);
      assert.doesNotMatch(h1.templateSvg, /<g id="sheet-frame"/);
      assert.match(h1.templateSvg, /data-ref-id="REF-0001"/);
      assert.match(h1.templateSvg, /data-ref-id="REF-0002"/);

      const handoff2 = await json(await drawings.generateHandoff(state.matterId!, state.revision2Id!, {}));
      state.handoff2Id = handoff2.handoffs[0].handoffId;

      const other = await json(await drawings.createTrackARevision(state.otherMatterId!, {
        template: "flowchart", title: "Other", catchword: "Other",
        nodes: [{ id: "o1", label: "Other" }],
      }));
      const otherHandoff = await json(await drawings.generateHandoff(state.otherMatterId!, other.revisionId, {}));
      assert.equal(otherHandoff.handoffs.length, 1);

      const assigned = await json(await drawings.assignIllustrator(state.matterId!, {
        illustratorUserId: illustrator.id, handoffId: h1.handoffId,
      }));
      assert.equal(assigned.grants.length, 1);
      state.grantId = assigned.grants[0].grantId;
      assert.equal(assigned.grants[0].role, "drawing_illustrator");
      assert.equal(assigned.grants[0].externalTenantId, state.illustratorTenantId);
      assert.equal(assigned.grants[0].sheetNumber, 1);
    });
  });

  await t.test("enforces drawing_illustrator least-privilege RLS scoped to assigned sheets and numeral registry metadata", async () => {
    await asUser(illustrator, async () => {
      const ownHandoffs = await json<Array<Record<string, any>>>(await drawings.listHandoffs());
      assert.deepEqual(ownHandoffs.map((entry) => entry.handoffId), [state.handoff1Id]);
      const ownDetail = await drawings.getHandoff(state.handoff1Id!);
      assert.equal(ownDetail.status, 200);
      const hiddenDetail = await drawings.getHandoff(state.handoff2Id!);
      assert.equal(hiddenDetail.status, 404);
      const ownRefs = await json<Array<Record<string, any>>>(await drawings.listReferenceNumerals(state.matterId!));
      assert.ok(ownRefs.length >= 5);
      const otherRefs = await drawings.listReferenceNumerals(state.otherMatterId!);
      assert.equal(otherRefs.status, 404);
    });
    await withRuntimeRole(web, {
      tenantId: state.illustratorTenantId!, userId: illustrator.id, now: now(),
    }, async (client) => {
      const handoffs = await client.query("SELECT handoff_id FROM patent.drawing_handoffs ORDER BY handoff_id");
      assert.deepEqual(handoffs.rows.map((row) => row.handoff_id), [state.handoff1Id]);
      const refs = await client.query("SELECT matter_id, ref_id FROM patent.reference_numerals ORDER BY numeral");
      assert.ok(refs.rows.length >= 5);
      assert.ok(refs.rows.every((row) => row.matter_id === state.matterId));
      const otherRefs = await client.query(
        "SELECT 1 FROM patent.reference_numerals WHERE matter_id = $1", [state.otherMatterId],
      );
      assert.equal(otherRefs.rows.length, 0);
      const grants = await client.query("SELECT role, handoff_id FROM patent.drawing_illustrator_grants");
      assert.deepEqual(grants.rows.map((row) => row.role), ["drawing_illustrator"]);
      assert.equal(grants.rows[0].handoff_id, state.handoff1Id);
      for (const table of [
        "patent.matters",
        "patent.ethical_wall_blocks",
        "patent.break_glass_sessions",
        "patent.practitioner_authority_actions",
        "patent.client_authority_attestations",
        "patent.drawing_approvals",
        "patent.drawing_revision_seals",
        "patent.drawing_provenance_manifests",
        "patent.audit_events",
      ]) {
        const result = await client.query(`SELECT 1 FROM ${table} LIMIT 1`);
        assert.equal(result.rows.length, 0, `${table} must not expose rows to drawing_illustrator`);
      }
    });
  });

  await t.test("rejects forbidden SVG constructs, orphan/undeclared numerals, line weights and wrong-sheet uploads", async () => {
    await asUser(illustrator, async () => {
      const detail = await json(await drawings.getHandoff(state.handoff1Id!));
      const templateSvg: string = detail.templateSvg;
      const cases: Array<[string, string]> = [
        ["<script>alert(1)</script>", "FORBIDDEN_SVG_TAG"],
        [templateSvg.replace('<g id="labels">', '<g id="labels"><image href="data:image/png;base64,AAAA"/>'), "FORBIDDEN_SVG_TAG"],
        [templateSvg.replace(">Sensor<", ">999<"), "ORPHAN_NUMERAL"],
        [templateSvg.replace('data-ref-id="REF-0002"', 'data-ref-id="REF-0099"'), "UNDECLARED_REFERENCE_NUMERAL"],
        [templateSvg.replace('stroke-width="0.35"', 'stroke-width="0.60"'), "LINE_WEIGHT"],
      ];
      for (const [svg, expectedCode] of cases) {
        const response = await drawings.submitTrackB(state.matterId!, state.handoff1Id!, { svg });
        assert.equal(response.status, 422, expectedCode);
        const body = await json(response);
        assert.match(body.code, new RegExp(expectedCode));
      }
      const wrongSheet = await drawings.submitTrackB(state.matterId!, state.handoff2Id!, { svg: templateSvg });
      assert.equal(wrongSheet.status, 404);
      const revisions = await json<Array<Record<string, any>>>(await drawings.listRevisions(state.matterId!));
      assert.equal(revisions.filter((entry) => entry.track === "B").length, 0);
    });
  });

  await t.test("validates round-trip SVG, records hash-bound Illustrator Sign-off, requires approval and seals immutably", async () => {
    const detail = await json(await asUser(firmOwner, () => drawings.getHandoff(state.handoff1Id!)));
    const uploadedSvg: string = detail.templateSvg;

    const submitted = await asUser(illustrator, () => drawings.submitTrackB(
      state.matterId!, state.handoff1Id!, { svg: uploadedSvg },
    ));
    assert.equal(submitted.status, 201);
    const candidate = await json(submitted);
    state.trackBRevisionId = candidate.revisionId;
    state.trackBSvg = uploadedSvg;
    assert.equal(candidate.track, "B");
    assert.equal(candidate.sealed, false);
    assert.equal(candidate.preflight.ok, true);
    assert.equal(candidate.sourceHandoffId, state.handoff1Id);
    assert.match(candidate.irSha256, /^[0-9a-f]{64}$/);
    assert.ok(Buffer.from(candidate.pdfaBase64, "base64").subarray(0, 8).toString("ascii") === "%PDF-1.4");

    // Seal hard-blocks before sign-off and approval.
    const beforeSignoff = await asUser(firmOwner, () => drawings.sealTrackB(state.matterId!, candidate.revisionId));
    assert.equal(beforeSignoff.status, 409);
    assert.equal((await json(beforeSignoff)).code, "ILLUSTRATOR_SIGNOFF_REQUIRED");

    // Internal applicant/practitioner cannot forge the illustrator sign-off.
    const internalSign = await asUser(firmOwner, () => drawings.recordIllustratorSignoff(
      state.matterId!, candidate.revisionId, { attestation: "forged", signedAt: now().toISOString() },
    ));
    assert.equal(internalSign.status, 403);

    advance(1_000);
    const signedAt = now().toISOString();
    const attestation = "I authored this synthetic SVG and approve the drawing.";
    const expectedSignature = illustratorSignoffHash({
      svgSha256: candidate.svgSha256,
      pdfSha256: candidate.pdfSha256,
      irSha256: candidate.irSha256,
      illustratorUserId: illustrator.id,
      signedAt,
      attestation,
    });
    const wrongHash = await asUser(illustrator, () => drawings.recordIllustratorSignoff(
      state.matterId!, candidate.revisionId,
      { attestation, signedAt, signatureSha256: "0".repeat(64) },
    ));
    assert.equal(wrongHash.status, 422);
    assert.equal((await json(wrongHash)).code, "SIGNOFF_HASH_MISMATCH");

    const signoff = await asUser(illustrator, () => drawings.recordIllustratorSignoff(
      state.matterId!, candidate.revisionId,
      { attestation, signedAt, svgSha256: candidate.svgSha256, signatureSha256: expectedSignature },
    ));
    assert.equal(signoff.status, 201);
    const signoffBody = await json(signoff);
    assert.equal(signoffBody.signatureSha256, expectedSignature);
    assert.equal(signoffBody.svgSha256, candidate.svgSha256);
    assert.equal(signoffBody.pdfSha256, candidate.pdfSha256);
    assert.equal(signoffBody.irSha256, candidate.irSha256);

    const beforeApproval = await asUser(firmOwner, () => drawings.sealTrackB(state.matterId!, candidate.revisionId));
    assert.equal(beforeApproval.status, 409);
    assert.equal((await json(beforeApproval)).code, "DRAWING_APPROVAL_REQUIRED");

    const wrongCapacity = await asUser(firmPractitioner, () => drawings.approveTrackB(
      state.matterId!, candidate.revisionId, { decision: "approved", capacity: "applicant" },
    ));
    assert.equal(wrongCapacity.status, 403);
    assert.equal((await json(wrongCapacity)).code, "INVALID_APPROVAL_CAPACITY");

    advance(1_000);
    const approval = await asUser(firmPractitioner, () => drawings.approveTrackB(
      state.matterId!, candidate.revisionId, { decision: "approved", capacity: "practitioner", reason: "Reviewed synthetic sheet." },
    ));
    assert.equal(approval.status, 201);
    const approvalBody = await json(approval);
    state.approvalId = approvalBody.approvalId;
    assert.equal(approvalBody.capacity, "practitioner");

    advance(1_000);
    const sealed = await asUser(firmOwner, () => drawings.sealTrackB(state.matterId!, candidate.revisionId));
    assert.equal(sealed.status, 201);
    const sealBody = await json(sealed);
    assert.match(sealBody.sealId, /^[0-9a-f-]{36}$/);
    assert.match(sealBody.manifestSha256, /^[0-9a-f]{64}$/);
    assert.equal(sealBody.manifest.illustratorSignoff.signatureSha256, expectedSignature);
    assert.equal(sealBody.manifest.approval.approvalId, state.approvalId);
    assert.equal(sealBody.manifest.approval.capacity, "practitioner");
    assert.equal(sealBody.manifest.svgSha256, candidate.svgSha256);
    assert.equal(sealBody.manifest.pdfSha256, candidate.pdfSha256);
    assert.equal(sealBody.manifest.irSha256, candidate.irSha256);
    assert.equal(sealBody.manifest.sourceHandoffId, state.handoff1Id);
    assert.ok(sealBody.manifest.referenceNumerals.some((entry: any) => entry.refId === "REF.0001"));
    assert.ok(sealBody.manifest.referenceNumerals.some((entry: any) => entry.refId === "REF.0002"));

    const canonical = await withRuntimeRole(web, {
      tenantId: state.firmTenantId!, userId: firmOwner.id, now: now(),
    }, async (client) => client.query<{ canonical: string }>(
      "SELECT patent.canonical_json(manifest) AS canonical FROM patent.drawing_provenance_manifests WHERE manifest_id = $1",
      [sealBody.manifestId],
    ));
    assert.equal(sha256(canonical.rows[0].canonical), sealBody.manifestSha256);

    const sealedRevision = await json(await asUser(firmOwner, () => drawings.getRevision(state.matterId!, candidate.revisionId)));
    assert.equal(sealedRevision.sealed, true);
    assert.equal(sealedRevision.status, "sealed");
    assert.equal(sealedRevision.seal.manifestSha256, sealBody.manifestSha256);

    const secondSeal = await asUser(firmOwner, () => drawings.sealTrackB(state.matterId!, candidate.revisionId));
    assert.equal(secondSeal.status, 409);
    assert.equal((await json(secondSeal)).code, "DRAWING_REVISION_ALREADY_SEALED");

    // Provenance manifest and seal are immutable append-only rows.
    await assert.rejects(
      () => schema.query("UPDATE patent.drawing_provenance_manifests SET manifest_sha256 = $1 WHERE manifest_id = $2", ["0".repeat(64), sealBody.manifestId]),
      /append_only_table/,
    );
    await assert.rejects(
      () => schema.query("DELETE FROM patent.drawing_revision_seals WHERE seal_id = $1", [sealBody.sealId]),
      /append_only_table/,
    );
  });

  await t.test("revokes illustrator grants and keeps old grant scope out of new uploads", async () => {
    await asUser(firmOwner, async () => {
      const revoked = await drawings.revokeIllustratorGrant(state.matterId!, state.grantId!, {
        reason: "Synthetic assignment completed",
      });
      assert.equal(revoked.status, 200);
      assert.equal((await json(revoked)).revoked, 1);
    });
    await asUser(illustrator, async () => {
      const handoffs = await json<Array<Record<string, any>>>(await drawings.listHandoffs());
      assert.equal(handoffs.length, 0);
      const denied = await drawings.submitTrackB(state.matterId!, state.handoff1Id!, { svg: state.trackBSvg! });
      assert.equal(denied.status, 404);
    });
  });
});
