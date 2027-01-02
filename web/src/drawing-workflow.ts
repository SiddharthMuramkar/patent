import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool, PoolClient } from "pg";
import type { ReadIdentity, UserIdentity } from "./access";
import {
  isNonEmptyText,
  isUuid,
  provisionContext,
  recordAudit,
  withTenantContext,
  type TenantContext,
} from "./tenancy";

export const drawingTemplates = [
  "block_architecture",
  "flowchart",
  "dataflow_pipeline",
  "sequence_interaction",
  "state_machine",
  "layered_stack",
] as const;
export type DrawingTemplate = (typeof drawingTemplates)[number];
export const drawingProfiles = ["US", "PCT", "INDIA"] as const;
export type DrawingProfile = (typeof drawingProfiles)[number];

const authorizedDrawingRoles = new Set([
  "matter_lead", "practitioner_reviewer", "inventor_attester", "applicant_attester",
]);

const headers = { "cache-control": "private, no-store" };

type JsonRecord = Record<string, any>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asBody(input: unknown): JsonRecord {
  return isRecord(input) ? input : {};
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" || typeof value === "number") return new Date(value).toISOString();
  return new Date(String(value)).toISOString();
}

function drawingFailure(
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): Response {
  return Response.json({ error: message, code, ...extra }, { status, headers });
}

class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

function requestFailure(error: unknown, label: string): Response {
  if (error instanceof RequestError) {
    return drawingFailure(error.status, error.code, error.message, error.extra);
  }
  const message = isRecord(error) && typeof error.message === "string" ? error.message : "";
  const code = isRecord(error) && typeof error.code === "string" ? error.code : "";
  const mapped = sqlErrorMap[message];
  if (mapped) return drawingFailure(mapped[0], mapped[1], mapped[2]);
  if (code === "23505") return drawingFailure(409, "CONFLICT", "That record already exists.");
  if (code === "P0002") return drawingFailure(404, "NOT_FOUND", "Not found.");
  if (code === "42501") return drawingFailure(403, "FORBIDDEN", "You do not have permission for this action.");
  if (code === "22023") return drawingFailure(422, "INVALID_INPUT", "Provide valid input.");
  process.stderr.write(`${label}\n`);
  return drawingFailure(503, "DRAWINGS_UNAVAILABLE", "Drawings are temporarily unavailable.");
}

const sqlErrorMap: Record<string, [number, string, string]> = {
  forbidden: [403, "FORBIDDEN", "You do not have permission for this drawing action."],
  matter_not_found: [404, "MATTER_NOT_FOUND", "Matter not found."],
  handoff_not_found: [404, "HANDOFF_NOT_FOUND", "Drawing handoff not found."],
  drawing_revision_not_found: [404, "DRAWING_REVISION_NOT_FOUND", "Drawing revision not found."],
  grant_not_found: [404, "GRANT_NOT_FOUND", "Illustrator grant not found."],
  drawing_revision_already_sealed: [409, "DRAWING_REVISION_ALREADY_SEALED", "This drawing revision is already sealed."],
  illustrator_signoff_required: [409, "ILLUSTRATOR_SIGNOFF_REQUIRED", "A hash-bound Illustrator Sign-off is required before sealing."],
  drawing_approval_required: [409, "DRAWING_APPROVAL_REQUIRED", "An explicit applicant or practitioner approval is required before sealing."],
  illustrator_signoff_invalid: [422, "ILLUSTRATOR_SIGNOFF_INVALID", "The Illustrator Sign-off hash binding is invalid."],
  signoff_hash_mismatch: [422, "SIGNOFF_HASH_MISMATCH", "The Illustrator Sign-off hash does not match the drawing revision."],
  invalid_approval_decision: [422, "INVALID_APPROVAL_DECISION", "Approval decision must be approved or rejected."],
  invalid_approval_capacity: [403, "INVALID_APPROVAL_CAPACITY", "Your Matter role cannot approve with that capacity."],
  invalid_profile: [422, "INVALID_PROFILE", "Profile must be US, PCT, or INDIA."],
  invalid_drawing_payload: [422, "INVALID_DRAWING_PAYLOAD", "Provide a valid Drawing IR payload."],
  invalid_drawing_hash: [422, "INVALID_DRAWING_HASH", "Provide valid drawing SHA-256 hashes."],
  guest_personal_tenant_missing: [422, "GUEST_PERSONAL_TENANT_MISSING", "The illustrator must have a personal Tenant first."],
  illustrator_user_required: [422, "ILLUSTRATOR_REQUIRED", "Provide the drawing illustrator user."],
  reason_required: [422, "REASON_REQUIRED", "Provide a reason."],
  reason_invalid: [422, "REASON_INVALID", "Provide a shorter reason."],
  attestation_required: [422, "ATTESTATION_REQUIRED", "Provide the Illustrator Sign-off attestation."],
  signed_at_required: [422, "SIGNED_AT_REQUIRED", "Provide the sign-off timestamp."],
  now_required: [422, "NOW_REQUIRED", "A timestamp is required."],
  tenant_context_required: [401, "TENANT_CONTEXT_REQUIRED", "Sign in with a verified account to continue."],
  reference_numeral_non_monotonic: [409, "REFERENCE_NUMERAL_CONFLICT", "Reference numerals must be monotonic and never reused."],
};

// ---------------------------------------------------------------------------
// Worker subprocess bridge
// ---------------------------------------------------------------------------

export type WorkerDrawingResult = Record<string, any>;

export type DrawingRenderer = {
  buildTrackA(input: JsonRecord): Promise<WorkerDrawingResult>;
  handoff(input: JsonRecord): Promise<WorkerDrawingResult>;
  trackB(input: JsonRecord): Promise<WorkerDrawingResult>;
};

class WorkerBridgeError extends RequestError {
  constructor(detail: string) {
    super(503, "DRAWING_RENDERER_FAILED", "The drawing renderer is temporarily unavailable.", { detail });
  }
}

function resolveWorkerDir(): string {
  const candidates: string[] = [];
  if (process.env.PATENT_WORKER_DIR) candidates.push(process.env.PATENT_WORKER_DIR);
  candidates.push(path.resolve(process.cwd(), "../worker"));
  candidates.push(path.resolve(process.cwd(), "worker"));
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(path.resolve(here, "../../worker"));
  } catch {
    // import.meta.url unavailable is not expected in Node 24.
  }
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, "patent_worker", "drawing_render.py"))) return candidate;
  }
  return path.resolve(process.cwd(), "../worker");
}

async function invokeWorkerRpc(payload: JsonRecord, timeoutMs: number): Promise<WorkerDrawingResult> {
  const rpcUrl = process.env.PATENT_WORKER_RPC_URL?.trim();
  if (!rpcUrl) {
    throw new WorkerBridgeError("worker_rpc_unconfigured");
  }
  const endpoint = `${rpcUrl.replace(/\/+$/, "")}/internal/drawing-render`;
  const headersObj: Record<string, string> = { "content-type": "application/json" };
  const secret = process.env.PATENT_WORKER_RPC_SECRET?.trim();
  if (secret) headersObj["x-worker-secret"] = secret;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: headersObj,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) throw new WorkerBridgeError(`rpc_http_${res.status}`);
    const parsed = (await res.json()) as unknown;
    if (!isRecord(parsed)) throw new WorkerBridgeError("invalid_json");
    return parsed;
  } catch (error) {
    if (error instanceof WorkerBridgeError) throw error;
    throw new WorkerBridgeError(error instanceof Error ? error.message.slice(0, 120) : "rpc_failed");
  } finally {
    clearTimeout(timer);
  }
}

async function invokeWorker(payload: JsonRecord, timeoutMs = 180_000): Promise<WorkerDrawingResult> {
  if (process.env.PATENT_WORKER_RPC_URL?.trim()) {
    return invokeWorkerRpc(payload, timeoutMs);
  }
  if (process.env.NODE_ENV === "production" || process.env.VERCEL_ENV === "production") {
    throw new WorkerBridgeError("worker_rpc_required_in_production");
  }
  const workerDir = resolveWorkerDir();
  const venvPython = path.join(workerDir, ".venv", "bin", "python");
  const command = existsSync(venvPython) ? venvPython : (process.env.PATENT_UV_BIN ?? "uv");
  const args = existsSync(venvPython)
    ? ["-m", "patent_worker.drawing_render"]
    : ["run", "--locked", "--directory", workerDir, "python", "-m", "patent_worker.drawing_render"];
  const child = spawn(
    command,
    args,
    { cwd: workerDir, env: process.env, stdio: ["pipe", "pipe", "pipe"] },
  );
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let total = 0;
  return await new Promise<WorkerDrawingResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new WorkerBridgeError("timeout"));
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new WorkerBridgeError(error.message));
    });
    child.stdout.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > 64 * 1024 * 1024) {
        child.kill("SIGKILL");
        clearTimeout(timer);
        reject(new WorkerBridgeError("response_too_large"));
        return;
      }
      stdout.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 64) stderr.push(chunk);
    });
    child.on("close", () => {
      clearTimeout(timer);
      const raw = Buffer.concat(stdout).toString("utf8").trim();
      if (!raw) {
        reject(new WorkerBridgeError(Buffer.concat(stderr).toString("utf8").slice(0, 200)));
        return;
      }
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!isRecord(parsed)) {
          reject(new WorkerBridgeError("invalid_json"));
          return;
        }
        resolve(parsed);
      } catch {
        reject(new WorkerBridgeError("invalid_json"));
      }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

export function createWorkerDrawingRenderer(): DrawingRenderer {
  return {
    buildTrackA: (input) => invokeWorker({ command: "track_a_build", ...input }),
    handoff: (input) => invokeWorker({ command: "handoff", ...input }),
    trackB: (input) => invokeWorker({ command: "track_b", ...input }),
  };
}

// ---------------------------------------------------------------------------
// Binding / registry mapping helpers
// ---------------------------------------------------------------------------

type RegistryBinding = {
  refId: string;
  numeral: number;
  kgNodeIds: string[];
  claimElementIds: string[];
  paragraphAnchors: string[];
  figureIds: string[];
};

type RegistryRow = {
  numeral: number;
  ref_id: string;
  kg_node_ids: string[] | null;
  claim_element_ids: string[] | null;
  paragraph_anchors: string[] | null;
  figure_ids: string[] | null;
  bound_revision_id: string | null;
};

function stringList(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new RequestError(422, "INVALID_REFERENCE_BINDING", `${field} must be an array of non-empty strings.`);
  }
  return value.map((item) => (item as string).trim());
}

function normalizeBinding(raw: unknown, forcedRefId?: string, forcedNumeral?: number): RegistryBinding {
  const body = isRecord(raw) ? raw : {};
  const refId = forcedRefId ?? (typeof body.refId === "string" ? body.refId : "");
  if (!/^REF\.\d{4}$/.test(refId)) {
    throw new RequestError(422, "INVALID_REFERENCE_BINDING", "Reference id must be REF.####.");
  }
  const numeral = forcedNumeral ?? (typeof body.numeral === "number" ? body.numeral : Number(refId.slice(4)));
  if (!Number.isInteger(numeral) || numeral < 1 || numeral > 9999 || Number(refId.slice(4)) !== numeral) {
    throw new RequestError(422, "INVALID_REFERENCE_BINDING", "Reference numeral does not match REF id.");
  }
  return {
    refId,
    numeral,
    kgNodeIds: stringList(body.kgNodeIds ?? body.kg_node_ids, "kgNodeIds"),
    claimElementIds: stringList(body.claimElementIds ?? body.claim_element_ids, "claimElementIds"),
    paragraphAnchors: stringList(body.paragraphAnchors ?? body.paragraph_anchors, "paragraphAnchors"),
    figureIds: stringList(body.figureIds ?? body.figure_ids, "figureIds"),
  };
}

function rowToBinding(row: RegistryRow): RegistryBinding {
  return normalizeBinding({
    refId: row.ref_id,
    numeral: row.numeral,
    kgNodeIds: row.kg_node_ids ?? [],
    claimElementIds: row.claim_element_ids ?? [],
    paragraphAnchors: row.paragraph_anchors ?? [],
    figureIds: row.figure_ids ?? [],
  }, row.ref_id, row.numeral);
}

function refIdFor(numeral: number): string {
  return `REF.${String(numeral).padStart(4, "0")}`;
}

const rasterKeys = new Set([
  "raster", "rasterinputs", "drawingfiles", "image", "images", "bitmap", "png", "jpeg", "jpg", "src", "dataurl",
]);

function hasRasterValue(value: unknown): boolean {
  if (Array.isArray(value)) return value.some((item) => hasRasterValue(item));
  if (!isRecord(value)) return false;
  for (const [key, child] of Object.entries(value)) {
    if (rasterKeys.has(key.toLowerCase()) && child !== undefined && child !== null) return true;
    if (hasRasterValue(child)) return true;
  }
  return false;
}

function hasRasterInput(body: JsonRecord): boolean {
  if (body.track === "pilot-raster") return true;
  return hasRasterValue(body);
}

export function illustratorSignoffHash(input: {
  svgSha256: string;
  pdfSha256: string;
  irSha256: string;
  illustratorUserId: string;
  signedAt: string;
  attestation: string;
}): string {
  return sha256([
    "illustrator-signoff.v1",
    input.svgSha256,
    input.pdfSha256,
    input.irSha256,
    input.illustratorUserId,
    input.signedAt,
    input.attestation.trim(),
  ].join("|"));
}

// ---------------------------------------------------------------------------
// DB mapping
// ---------------------------------------------------------------------------

function mapRevision(row: JsonRecord, extras: JsonRecord = {}) {
  return {
    revisionId: row.revision_id as string,
    tenantId: row.tenant_id as string,
    matterId: row.matter_id as string,
    revisionNumber: row.revision_number as number,
    track: row.track as "A" | "B",
    sourceHandoffId: (row.source_handoff_id as string | null) ?? null,
    derivedFromRevisionId: (row.derived_from_revision_id as string | null) ?? null,
    sheetNumber: row.sheet_number as number,
    sheetCount: row.sheet_count as number,
    template: (row.template as string | null) ?? null,
    profile: row.profile as DrawingProfile,
    drawingIr: row.drawing_ir,
    irSha256: row.ir_sha256 as string,
    svg: row.svg as string,
    svgSha256: row.svg_sha256 as string,
    pdfSha256: row.pdf_sha256 as string,
    preflight: row.preflight,
    createdByUserId: row.created_by_user_id as string,
    createdAt: iso(row.created_at),
    ...extras,
  };
}

function mapHandoff(row: JsonRecord) {
  return {
    handoffId: row.handoff_id as string,
    tenantId: row.tenant_id as string,
    matterId: row.matter_id as string,
    sourceRevisionId: row.source_revision_id as string,
    sheetNumber: row.sheet_number as number,
    sheetCount: row.sheet_count as number,
    figureLabel: row.figure_label as string,
    templateSvg: row.template_svg as string,
    manifest: row.manifest,
    svgSha256: (row.svg_sha256 ?? row.sha256) as string,
    manifestSha256: row.manifest_sha256 as string,
    createdByUserId: row.created_by_user_id as string,
    createdAt: iso(row.created_at),
  };
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

export type DrawingOptions = {
  now?: () => Date;
  renderer?: DrawingRenderer;
};

export function makeDrawingOperations(pool: Pool, readIdentity: ReadIdentity, options: DrawingOptions = {}) {
  const now = options.now ?? (() => new Date());
  const renderer = options.renderer ?? createWorkerDrawingRenderer();

  async function actorContext(): Promise<{ context: TenantContext } | { denied: Response }> {
    let identity: UserIdentity | null;
    try {
      identity = await readIdentity();
    } catch {
      return { denied: drawingFailure(503, "DRAWINGS_UNAVAILABLE", "Drawings are temporarily unavailable.") };
    }
    if (!identity) return { denied: drawingFailure(401, "AUTH_REQUIRED", "Sign in with a verified account to continue.") };
    if (identity.emailVerified !== true) return { denied: drawingFailure(403, "EMAIL_UNVERIFIED", "Verify your email to continue.") };
    if (typeof identity.id !== "string" || identity.id.trim().length === 0) {
      return { denied: drawingFailure(403, "EMAIL_UNVERIFIED", "Verify your email to continue.") };
    }
    const verified: UserIdentity & { id: string } = { ...identity, id: identity.id };
    try {
      return { context: await provisionContext(pool, verified, now()) };
    } catch (error) {
      return { denied: requestFailure(error, "web.drawings_provision_failed") };
    }
  }

  async function internalRole(
    client: PoolClient,
    context: TenantContext,
    matterId: string,
  ): Promise<string | null> {
    const result = await client.query<{ role: string }>(
      `SELECT mm.role FROM patent.matter_members mm
        WHERE mm.tenant_id = $1 AND mm.matter_id = $2 AND mm.user_id = $3
          AND mm.revoked_at IS NULL AND NOT mm.is_external_guest`,
      [context.tenantId, matterId, context.userId],
    );
    return result.rows[0]?.role ?? null;
  }

  async function requireAuthorizedMember(
    client: PoolClient,
    context: TenantContext,
    matterId: string,
    roles: Set<string> = authorizedDrawingRoles,
  ): Promise<string> {
    const matter = await client.query(
      "SELECT 1 FROM patent.matters WHERE matter_id = $1 AND tenant_id = $2",
      [matterId, context.tenantId],
    );
    if (!matter.rows[0]) {
      throw new RequestError(404, "MATTER_NOT_FOUND", "Matter not found.");
    }
    const role = await internalRole(client, context, matterId);
    if (!role || !roles.has(role)) {
      throw new RequestError(403, "FORBIDDEN", "You do not have permission for this drawing action.");
    }
    return role;
  }

  async function loadRegistry(client: PoolClient, matterId: string): Promise<RegistryRow[]> {
    const result = await client.query<RegistryRow>(
      `SELECT numeral, ref_id, kg_node_ids, claim_element_ids, paragraph_anchors, figure_ids, bound_revision_id
         FROM patent.reference_numerals WHERE matter_id = $1 ORDER BY numeral`,
      [matterId],
    );
    return result.rows;
  }

  function buildSheetSpecs(body: JsonRecord): JsonRecord[] {
    if (Array.isArray(body.sheets)) {
      if (body.sheets.length === 0) {
        throw new RequestError(422, "INVALID_DRAWING_REQUEST", "Provide at least one drawing sheet.");
      }
      return body.sheets.map((sheet, index) => {
        if (!isRecord(sheet)) {
          throw new RequestError(422, "INVALID_DRAWING_REQUEST", `Sheet ${index + 1} must be an object.`);
        }
        return sheet;
      });
    }
    const sheet: JsonRecord = { ...body };
    delete sheet.references;
    delete sheet.profile;
    delete sheet.applicant;
    delete sheet.title;
    delete sheet.allocateReferences;
    return [sheet];
  }

  return {
    async createTrackARevision(matterId: string, input: unknown): Promise<Response> {
      const auth = await actorContext();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return drawingFailure(404, "MATTER_NOT_FOUND", "Matter not found.");
      const { context } = auth;
      const body = asBody(input);
      if (hasRasterInput(body)) {
        return drawingFailure(
          422, "RASTER_INPUT_BLOCKED",
          "Phase 1 pilot rasters are hard-blocked unless re-authored via Track B.",
        );
      }
      const profile = body.profile === undefined ? "INDIA" : body.profile;
      if (typeof profile !== "string" || !(drawingProfiles as readonly string[]).includes(profile)) {
        return drawingFailure(422, "INVALID_PROFILE", "Profile must be US, PCT, or INDIA.");
      }
      let sheets: JsonRecord[];
      try {
        sheets = buildSheetSpecs(body);
      } catch (error) {
        return requestFailure(error, "web.drawings_sheet_parse_failed");
      }
      for (const [index, sheet] of sheets.entries()) {
        if (typeof sheet.template !== "string" || !(drawingTemplates as readonly string[]).includes(sheet.template)) {
          return drawingFailure(422, "UNKNOWN_TEMPLATE", `Sheet ${index + 1} requires a supported Track A template.`);
        }
        if (sheet.nodes !== undefined && !Array.isArray(sheet.nodes)) {
          return drawingFailure(422, "INVALID_DRAWING_REQUEST", `Sheet ${index + 1} nodes must be an array.`);
        }
        if (sheet.nodes && sheet.nodes.some((node: unknown) => !isRecord(node) || typeof node.id !== "string")) {
          return drawingFailure(422, "INVALID_DRAWING_REQUEST", `Sheet ${index + 1} nodes require string ids.`);
        }
      }
      const title = typeof body.title === "string" ? body.title : "";
      const applicant = typeof body.applicant === "string" && body.applicant.trim()
        ? body.applicant.trim() : "SYNTHETIC APPLICANT";
      const at = now();
      try {
        const prepared = await withTenantContext(
          pool,
          { tenantId: context.tenantId, userId: context.userId, now: at },
          async (client) => {
            await requireAuthorizedMember(client, context, matterId);
            const revNumRow = await client.query<{ next: number }>(
              `SELECT COALESCE(MAX(revision_number), 0) + 1 AS next
                 FROM patent.drawing_revisions WHERE tenant_id = $1 AND matter_id = $2`,
              [context.tenantId, matterId],
            );
            const revisionNumber = Number(revNumRow.rows[0]?.next ?? 1);
            const revisionId = randomUUID();
            const registryRows = await loadRegistry(client, matterId);
            const registryByRef = new Map(registryRows.map((row) => [row.ref_id, row]));
            let nextNumeral = registryRows.reduce((max, row) => Math.max(max, row.numeral), 0) + 1;

            const topRefs = Array.isArray(body.references) ? body.references : [];
            const nodeBindings = new Map<string, JsonRecord>();
            const orderedBindings: JsonRecord[] = [];
            for (const raw of topRefs) {
              if (!isRecord(raw)) {
                throw new RequestError(422, "INVALID_REFERENCE_BINDING", "Reference bindings must be objects.");
              }
              if (typeof raw.nodeId === "string") {
                nodeBindings.set(raw.nodeId, raw);
              } else {
                orderedBindings.push(raw);
              }
            }
            let orderedIndex = 0;
            const usedBindings: RegistryBinding[] = [];
            const usedRefIds = new Set<string>();
            const newAllocations: { refId: string; numeral: number; binding: RegistryBinding }[] = [];
            const sheetsForWorker: JsonRecord[] = [];
            for (const [sheetIndex, sheet] of sheets.entries()) {
              const nodesIn = (sheet.nodes ?? []) as JsonRecord[];
              const nodesOut: JsonRecord[] = [];
              for (const rawNode of nodesIn) {
                const node = { ...rawNode };
                if (typeof node.refId === "string" && node.refId.length > 0) {
                  const row = registryByRef.get(node.refId);
                  if (row) {
                    const binding = rowToBinding(row);
                    if (!usedRefIds.has(binding.refId)) {
                      usedBindings.push(binding);
                      usedRefIds.add(binding.refId);
                    }
                    node.numeral = binding.numeral;
                  } else if (body.allocateReferences !== false &&
                      /^REF\.\d{4}$/.test(node.refId) && Number(node.refId.slice(4)) === nextNumeral) {
                    const topMatch = topRefs.find((entry) => isRecord(entry) && entry.refId === node.refId);
                    const rawBinding = node.binding ?? node.refBinding ?? node.reference ??
                      nodeBindings.get(node.id) ?? topMatch ?? orderedBindings[orderedIndex++];
                    if (rawBinding !== undefined && rawBinding !== null && !isRecord(rawBinding)) {
                      throw new RequestError(422, "INVALID_REFERENCE_BINDING", "Node reference binding must be an object.");
                    }
                    const binding = normalizeBinding(
                      isRecord(rawBinding) ? rawBinding : {}, node.refId, nextNumeral,
                    );
                    nextNumeral += 1;
                    newAllocations.push({ refId: binding.refId, numeral: binding.numeral, binding });
                    usedBindings.push(binding);
                    usedRefIds.add(binding.refId);
                    node.numeral = binding.numeral;
                  } else {
                    throw new RequestError(
                      422, "REFERENCE_NOT_DECLARED",
                      `Reference ${node.refId} is not in this Matter's Reference Numeral Registry.`,
                    );
                  }
                } else if (body.allocateReferences !== false) {
                  const rawBinding = node.binding ?? node.refBinding ?? node.reference ??
                    nodeBindings.get(node.id) ?? orderedBindings[orderedIndex++];
                  if (rawBinding !== undefined && rawBinding !== null && !isRecord(rawBinding)) {
                    throw new RequestError(422, "INVALID_REFERENCE_BINDING", "Node reference binding must be an object.");
                  }
                  if (nextNumeral > 9999) {
                    throw new RequestError(409, "REFERENCE_NUMERAL_EXHAUSTED", "Reference numeral registry is exhausted.");
                  }
                  const refId = refIdFor(nextNumeral);
                  const binding = normalizeBinding(rawBinding ?? {}, refId, nextNumeral);
                  nextNumeral += 1;
                  newAllocations.push({ refId, numeral: binding.numeral, binding });
                  usedBindings.push(binding);
                  usedRefIds.add(refId);
                  node.refId = refId;
                  node.numeral = binding.numeral;
                }
                nodesOut.push(node);
              }
              const figureNumber = typeof sheet.figureNumber === "number" ? sheet.figureNumber : sheetIndex + 1;
              const figureSuffix = typeof sheet.figureSuffix === "string" ? sheet.figureSuffix : "";
              const sheetNumber = typeof sheet.sheetNumber === "number" ? sheet.sheetNumber : sheetIndex + 1;
              const catchword = typeof sheet.catchword === "string"
                ? sheet.catchword
                : (typeof sheet.title === "string" ? sheet.title : (typeof body.catchword === "string" ? body.catchword : (title || "Synthetic Diagram")));
              sheetsForWorker.push({
                template: sheet.template,
                nodes: nodesOut,
                edges: Array.isArray(sheet.edges) ? sheet.edges : [],
                figureNumber,
                figureSuffix,
                sheetNumber,
                catchword,
                ...(Array.isArray(sheet.parts) ? { parts: sheet.parts } : {}),
              });
            }
            return { revisionNumber, revisionId, registryRows, usedBindings, newAllocations, sheetsForWorker };
          },
        );
        const { revisionNumber, revisionId, registryRows, usedBindings, newAllocations, sheetsForWorker } = prepared;
        const rendered = await renderer.buildTrackA({
          profile,
          title,
          applicant,
          sheets: sheetsForWorker,
          references: usedBindings,
          metadata: { matterId, revisionId, revisionNumber },
          runPreflight: true,
        });
        if (rendered.ok !== true) {
          const code = typeof rendered.code === "string" ? rendered.code : "DRAWING_FORMAT_VIOLATION";
          throw new RequestError(
            422, code,
            typeof rendered.detail === "string" && rendered.detail
              ? rendered.detail
              : "Drawing validation failed; no auto-repair was applied.",
            { violations: Array.isArray(rendered.violations) ? rendered.violations : [] },
          );
        }
        const ir = rendered.ir;
        const canonical = typeof rendered.canonicalIr === "string" ? rendered.canonicalIr : "";
        const irSha = typeof rendered.irSha256 === "string" ? rendered.irSha256 : "";
        const svg = typeof rendered.svg === "string" ? rendered.svg : "";
        const svgSha = typeof rendered.svgSha256 === "string" ? rendered.svgSha256 : sha256(svg);
        const pdfa = Buffer.from(String(rendered.pdfaBase64 ?? ""), "base64");
        const pdfSha = typeof rendered.pdfSha256 === "string" ? rendered.pdfSha256 : sha256(pdfa);
        if (!ir || !canonical || !/^[0-9a-f]{64}$/.test(irSha) || !svg ||
            !/^[0-9a-f]{64}$/.test(svgSha) || pdfa.length === 0 || !/^[0-9a-f]{64}$/.test(pdfSha)) {
          throw new RequestError(503, "DRAWING_RENDERER_FAILED", "The drawing renderer returned an invalid artifact.");
        }
        const created = await withTenantContext(
          pool, { tenantId: context.tenantId, userId: context.userId, now: now() },
          async (client) => {
            await requireAuthorizedMember(client, context, matterId);
            await client.query(
              "SELECT pg_advisory_xact_lock(hashtext('patent.drawing_revisions'), hashtext($1))",
              [`${context.tenantId}:${matterId}`],
            );
            await client.query(
              "SELECT pg_advisory_xact_lock(hashtext('patent.drawing_refs'), hashtext($1))",
              [`${context.tenantId}:${matterId}`],
            );
            const current = await client.query<{ next: number }>(
              `SELECT COALESCE(MAX(revision_number), 0) + 1 AS next
                 FROM patent.drawing_revisions WHERE tenant_id = $1 AND matter_id = $2`,
              [context.tenantId, matterId],
            );
            const currentRegistry = await loadRegistry(client, matterId);
            if (Number(current.rows[0]?.next ?? 1) !== revisionNumber ||
                JSON.stringify(currentRegistry) !== JSON.stringify(registryRows)) {
              throw new RequestError(409, "REFERENCE_NUMERAL_CONFLICT", "Another drawing changed the registry. Refresh and render again.");
            }
            const inserted = await client.query(
              `INSERT INTO patent.drawing_revisions
                 (revision_id, tenant_id, matter_id, revision_number, track, source_handoff_id,
                  derived_from_revision_id, sheet_number, sheet_count, template, profile,
                  drawing_ir, ir_canonical, ir_sha256, svg, svg_sha256, pdfa, pdf_sha256,
                  preflight, created_by_user_id, created_at)
               VALUES ($1,$2,$3,$4,'A',NULL,NULL,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$15,$16::jsonb,$17,$18)
               RETURNING revision_id, tenant_id, matter_id, revision_number, track, source_handoff_id,
                         derived_from_revision_id, sheet_number, sheet_count, template, profile,
                         drawing_ir, ir_sha256, svg, svg_sha256, pdf_sha256, preflight,
                         created_by_user_id, created_at`,
              [
                revisionId, context.tenantId, matterId, revisionNumber,
                sheetsForWorker.length === 1 ? (sheetsForWorker[0].sheetNumber as number) : 1,
                sheetsForWorker.length,
                sheetsForWorker.length === 1 ? String(sheetsForWorker[0].template) : null,
                profile, JSON.stringify(ir), canonical, irSha, svg, svgSha, pdfa, pdfSha,
                JSON.stringify(rendered.preflight ?? {}), context.userId, at.toISOString(),
              ],
            );
            for (const allocation of newAllocations) {
              const allocated = await client.query<{ numeral_id: string; ref_id: string; numeral: number }>(
                `SELECT numeral_id, ref_id, numeral
                   FROM patent.allocate_reference_numeral($1,$2,$3,$4,$5,$6,$7)`,
                [
                  matterId, revisionId, allocation.binding.kgNodeIds, allocation.binding.claimElementIds,
                  allocation.binding.paragraphAnchors, allocation.binding.figureIds, at.toISOString(),
                ],
              );
              const row = allocated.rows[0];
              if (!row || row.ref_id !== allocation.refId || row.numeral !== allocation.numeral) {
                throw new RequestError(409, "REFERENCE_NUMERAL_CONFLICT", "Reference numeral allocation raced with another drawing.");
              }
            }
            await recordAudit(client, {
              tenantId: context.tenantId,
              matterId,
              actorUserId: context.userId,
              eventType: "drawing_revision_created",
              subjectId: revisionId,
              details: { track: "A", revisionNumber, template: sheetsForWorker[0]?.template, sheets: sheetsForWorker.length },
              createdAt: at,
            });
            return mapRevision(inserted.rows[0], {
              sealed: false,
              status: "ready",
              pdfaBase64: pdfa.toString("base64"),
            });
          },
        );
        return Response.json(created, { status: 201, headers });
      } catch (error) {
        return requestFailure(error, "web.drawings_create_track_a_failed");
      }
    },

    async listRevisions(matterId: string): Promise<Response> {
      const auth = await actorContext();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return drawingFailure(404, "MATTER_NOT_FOUND", "Matter not found.");
      const { context } = auth;
      try {
        const revisions = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: now() }, async (client) => {
          const rows = await client.query(
            `SELECT r.revision_id, r.tenant_id, r.matter_id, r.revision_number, r.track,
                    r.source_handoff_id, r.derived_from_revision_id, r.sheet_number, r.sheet_count,
                    r.template, r.profile, r.drawing_ir, r.ir_sha256, r.svg, r.svg_sha256,
                    r.pdf_sha256, r.preflight, r.created_by_user_id, r.created_at,
                    EXISTS (SELECT 1 FROM patent.drawing_revision_seals s
                             WHERE s.tenant_id = r.tenant_id AND s.revision_id = r.revision_id) AS sealed
               FROM patent.drawing_revisions r
              WHERE r.matter_id = $1 ORDER BY r.revision_number`,
            [matterId],
          );
          return rows.rows.map((row) => mapRevision(row, {
            sealed: row.track === "A" ? true : Boolean(row.sealed),
            status: row.track === "A" ? "sealed" : (row.sealed ? "sealed" : "candidate"),
          }));
        });
        return Response.json(revisions, { status: 200, headers });
      } catch (error) {
        return requestFailure(error, "web.drawings_list_revisions_failed");
      }
    },

    async getRevision(matterId: string, revisionId: string): Promise<Response> {
      const auth = await actorContext();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId) || !isUuid(revisionId)) {
        return drawingFailure(404, "DRAWING_REVISION_NOT_FOUND", "Drawing revision not found.");
      }
      const { context } = auth;
      try {
        const detail = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: now() }, async (client) => {
          const rows = await client.query(
            `SELECT revision_id, tenant_id, matter_id, revision_number, track, source_handoff_id,
                    derived_from_revision_id, sheet_number, sheet_count, template, profile,
                    drawing_ir, ir_sha256, svg, svg_sha256, pdfa, pdf_sha256, preflight,
                    created_by_user_id, created_at
               FROM patent.drawing_revisions WHERE revision_id = $1 AND matter_id = $2`,
            [revisionId, matterId],
          );
          const row = rows.rows[0];
          if (!row) return null;
          const sealRows = await client.query(
            `SELECT s.seal_id, s.signoff_id, s.approval_id, s.provenance_manifest_id,
                    s.svg_sha256, s.pdf_sha256, s.ir_sha256, s.sealed_at, s.created_by_user_id,
                    s.created_at, m.manifest, m.manifest_sha256
               FROM patent.drawing_revision_seals s
               JOIN patent.drawing_provenance_manifests m
                 ON m.manifest_id = s.provenance_manifest_id AND m.tenant_id = s.tenant_id
              WHERE s.revision_id = $1 AND s.matter_id = $2`,
            [revisionId, matterId],
          );
          const sealRow = sealRows.rows[0];
          return mapRevision(row, {
            sealed: row.track === "A" ? true : Boolean(sealRow),
            status: row.track === "A" ? "sealed" : (sealRow ? "sealed" : "candidate"),
            pdfaBase64: Buffer.from(row.pdfa as Buffer).toString("base64"),
            seal: sealRow ? {
              sealId: sealRow.seal_id,
              signoffId: sealRow.signoff_id,
              approvalId: sealRow.approval_id,
              manifestId: sealRow.provenance_manifest_id,
              manifestSha256: sealRow.manifest_sha256,
              manifest: sealRow.manifest,
              sealedAt: iso(sealRow.sealed_at),
              createdByUserId: sealRow.created_by_user_id,
            } : null,
          });
        });
        return detail ? Response.json(detail, { status: 200, headers }) : drawingFailure(404, "DRAWING_REVISION_NOT_FOUND", "Drawing revision not found.");
      } catch (error) {
        return requestFailure(error, "web.drawings_get_revision_failed");
      }
    },

    async getRevisionPdf(matterId: string, revisionId: string): Promise<Response> {
      const auth = await actorContext();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId) || !isUuid(revisionId)) {
        return drawingFailure(404, "DRAWING_REVISION_NOT_FOUND", "Drawing revision not found.");
      }
      const { context } = auth;
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: now() }, async (client) => {
          const rows = await client.query<{ pdfa: Buffer; pdf_sha256: string }>(
            "SELECT pdfa, pdf_sha256 FROM patent.drawing_revisions WHERE revision_id = $1 AND matter_id = $2",
            [revisionId, matterId],
          );
          const row = rows.rows[0];
          if (!row) return drawingFailure(404, "DRAWING_REVISION_NOT_FOUND", "Drawing revision not found.");
          return new Response(new Uint8Array(row.pdfa), {
            status: 200,
            headers: {
              ...headers,
              "content-type": "application/pdf",
              "content-disposition": `inline; filename="drawing-${revisionId}.pdf"`,
              "x-content-sha256": row.pdf_sha256,
            },
          });
        });
      } catch (error) {
        return requestFailure(error, "web.drawings_download_pdf_failed");
      }
    },

    async listReferenceNumerals(matterId: string): Promise<Response> {
      const auth = await actorContext();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return drawingFailure(404, "MATTER_NOT_FOUND", "Matter not found.");
      const { context } = auth;
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: now() }, async (client) => {
          const rows = await loadRegistry(client, matterId);
          if (rows.length === 0) {
            const internal = await internalRole(client, context, matterId);
            const grants = await client.query(
              `SELECT 1 FROM patent.drawing_illustrator_grants
                WHERE matter_id = $1 AND illustrator_user_id = $2
                  AND external_tenant_id = $3 AND revoked_at IS NULL LIMIT 1`,
              [matterId, context.userId, context.tenantId],
            );
            if (!internal && !grants.rows[0]) {
              return drawingFailure(404, "MATTER_NOT_FOUND", "Matter not found.");
            }
          }
          const revRows = await client.query<{ drawing_ir: unknown }>(
            `SELECT drawing_ir FROM patent.drawing_revisions
              WHERE matter_id = $1
              ORDER BY revision_number ASC`,
            [matterId],
          );
          const labelsByRef = new Map<string, string>();
          const labelsByNumeral = new Map<number, string>();
          for (const rev of revRows.rows) {
            const ir = isRecord(rev.drawing_ir) ? rev.drawing_ir : null;
            if (!ir) continue;
            const sheets = Array.isArray(ir.sheets) ? ir.sheets : [ir];
            for (const sheet of sheets) {
              if (!isRecord(sheet)) continue;
              const nodes = Array.isArray(sheet.nodes) ? sheet.nodes : [];
              for (const node of nodes) {
                if (!isRecord(node)) continue;
                const rawLabel = typeof node.label === "string" ? node.label.trim() : "";
                if (!rawLabel) continue;
                const rid = typeof node.refId === "string" ? node.refId : (typeof node.ref_id === "string" ? node.ref_id : null);
                if (rid) labelsByRef.set(rid, rawLabel);
                if (typeof node.numeral === "number" && Number.isInteger(node.numeral)) {
                  labelsByNumeral.set(node.numeral, rawLabel);
                }
              }
            }
          }
          return Response.json(rows.map((row) => {
            const resolvedLabel = labelsByRef.get(row.ref_id) ?? labelsByNumeral.get(row.numeral) ?? null;
            return {
              refId: row.ref_id,
              numeral: row.numeral,
              label: resolvedLabel,
              canonicalLabel: resolvedLabel,
              kgNodeIds: row.kg_node_ids ?? [],
              claimElementIds: row.claim_element_ids ?? [],
              paragraphAnchors: row.paragraph_anchors ?? [],
              figureIds: row.figure_ids ?? [],
              boundRevisionId: row.bound_revision_id,
            };
          }), { status: 200, headers });
        });
      } catch (error) {
        return requestFailure(error, "web.drawings_list_references_failed");
      }
    },

    async allocateReferenceNumeral(matterId: string, input: unknown): Promise<Response> {
      const auth = await actorContext();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return drawingFailure(404, "MATTER_NOT_FOUND", "Matter not found.");
      const body = asBody(input);
      const at = now();
      const { context } = auth;
      let binding: RegistryBinding;
      try {
        const raw = { ...body };
        delete raw.boundRevisionId;
        binding = normalizeBinding(raw, undefined, undefined);
        // normalizeBinding requires a REF id; preview allocation only needs the bindings.
      } catch {
        binding = {
          refId: "REF.0001", numeral: 1,
          kgNodeIds: stringList(body.kgNodeIds ?? body.kg_node_ids, "kgNodeIds"),
          claimElementIds: stringList(body.claimElementIds ?? body.claim_element_ids, "claimElementIds"),
          paragraphAnchors: stringList(body.paragraphAnchors ?? body.paragraph_anchors, "paragraphAnchors"),
          figureIds: stringList(body.figureIds ?? body.figure_ids, "figureIds"),
        };
      }
      const boundRevisionId = typeof body.boundRevisionId === "string" && isUuid(body.boundRevisionId)
        ? body.boundRevisionId : null;
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          await requireAuthorizedMember(client, context, matterId);
          const rows = await client.query<{ numeral_id: string; ref_id: string; numeral: number }>(
            `SELECT numeral_id, ref_id, numeral
               FROM patent.allocate_reference_numeral($1,$2,$3,$4,$5,$6,$7)`,
            [
              matterId, boundRevisionId, binding.kgNodeIds, binding.claimElementIds,
              binding.paragraphAnchors, binding.figureIds, at.toISOString(),
            ],
          );
          const row = rows.rows[0];
          if (!row) return drawingFailure(503, "DRAWINGS_UNAVAILABLE", "Drawings are temporarily unavailable.");
          return Response.json({
            numeralId: row.numeral_id,
            refId: row.ref_id,
            numeral: row.numeral,
            kgNodeIds: binding.kgNodeIds,
            claimElementIds: binding.claimElementIds,
            paragraphAnchors: binding.paragraphAnchors,
            figureIds: binding.figureIds,
            boundRevisionId,
            createdAt: at.toISOString(),
          }, { status: 201, headers });
        });
      } catch (error) {
        return requestFailure(error, "web.drawings_allocate_reference_failed");
      }
    },

    async generateHandoff(matterId: string, revisionId: string, input: unknown): Promise<Response> {
      const auth = await actorContext();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId) || !isUuid(revisionId)) {
        return drawingFailure(404, "DRAWING_REVISION_NOT_FOUND", "Drawing revision not found.");
      }
      const { context } = auth;
      const body = asBody(input);
      const at = now();
      let illustratorUserId: string | null = null;
      if (body.illustratorUserId !== undefined && body.illustratorUserId !== null) {
        if (!isNonEmptyText(body.illustratorUserId, 200)) {
          return drawingFailure(422, "ILLUSTRATOR_REQUIRED", "Provide a valid illustrator user.");
        }
        illustratorUserId = body.illustratorUserId.trim();
      }
      try {
        const prepared = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          await requireAuthorizedMember(client, context, matterId);
          const sourceRows = await client.query(
            `SELECT revision_id, drawing_ir, ir_sha256 FROM patent.drawing_revisions
              WHERE revision_id = $1 AND matter_id = $2`,
            [revisionId, matterId],
          );
          const source = sourceRows.rows[0];
          if (!source) throw new RequestError(404, "DRAWING_REVISION_NOT_FOUND", "Drawing revision not found.");
          const registryRows = await loadRegistry(client, matterId);
          const registry = registryRows.map(rowToBinding);
          return { source, registry };
        });
        const { source, registry } = prepared;
        const handoffResult = await renderer.handoff({
          ir: source.drawing_ir,
          registry,
          runPreflight: false,
        });
        if (handoffResult.ok !== true || !Array.isArray(handoffResult.handoffs)) {
          throw new RequestError(
            422, "DRAWING_FORMAT_VIOLATION", "Handoff template generation failed.",
            { violations: Array.isArray(handoffResult.violations) ? handoffResult.violations : [] },
          );
        }
        const result = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: now() }, async (client) => {
          await requireAuthorizedMember(client, context, matterId);
          await client.query(
            "SELECT pg_advisory_xact_lock(hashtext('patent.drawing_refs'), hashtext($1))",
            [`${context.tenantId}:${matterId}`],
          );
          const currentRegistry = (await loadRegistry(client, matterId)).map(rowToBinding);
          const currentSource = await client.query(
            "SELECT ir_sha256 FROM patent.drawing_revisions WHERE revision_id = $1 AND matter_id = $2",
            [revisionId, matterId],
          );
          if (currentSource.rows[0]?.ir_sha256 !== source.ir_sha256 ||
              JSON.stringify(registry) !== JSON.stringify(currentRegistry)) {
            throw new RequestError(409, "REFERENCE_NUMERAL_CONFLICT", "Drawing inputs changed. Refresh before generating a handoff.");
          }
          const created: JsonRecord[] = [];
          const grants: JsonRecord[] = [];
          for (const handoff of handoffResult.handoffs as JsonRecord[]) {
            const handoffId = randomUUID();
            const svgSha = typeof handoff.svgSha256 === "string" ? handoff.svgSha256 : sha256(String(handoff.templateSvg));
            const manifestSha = typeof handoff.manifestSha256 === "string"
              ? handoff.manifestSha256
              : sha256(JSON.stringify(handoff.manifest));
            const inserted = await client.query(
              `INSERT INTO patent.drawing_handoffs
                 (handoff_id, tenant_id, matter_id, source_revision_id, sheet_number, sheet_count,
                  figure_label, template_svg, manifest, svg_sha256, manifest_sha256,
                  created_by_user_id, created_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13)
               RETURNING handoff_id, tenant_id, matter_id, source_revision_id, sheet_number, sheet_count,
                         figure_label, template_svg, manifest, svg_sha256, manifest_sha256,
                         created_by_user_id, created_at`,
              [
                handoffId, context.tenantId, matterId, revisionId,
                handoff.sheetNumber, handoff.sheetCount, handoff.figureLabel,
                handoff.templateSvg, JSON.stringify(handoff.manifest), svgSha, manifestSha,
                context.userId, at.toISOString(),
              ],
            );
            const row = inserted.rows[0];
            const mapped = mapHandoff({ ...row, sha256: row.svg_sha256 });
            created.push(mapped);
            await recordAudit(client, {
              tenantId: context.tenantId,
              matterId,
              actorUserId: context.userId,
              eventType: "drawing_handoff_created",
              subjectId: handoffId,
              details: { revisionId, sheetNumber: handoff.sheetNumber, figureLabel: handoff.figureLabel },
              createdAt: at,
            });
            if (illustratorUserId) {
              const granted = await client.query<{ grant_id: string; external_tenant_id: string; sheet_number: number }>(
                `SELECT grant_id, external_tenant_id, sheet_number
                   FROM patent.grant_drawing_illustrator($1,$2,$3,$4)`,
                [matterId, handoffId, illustratorUserId, at.toISOString()],
              );
              const grant = granted.rows[0];
              if (grant) {
                grants.push({
                  grantId: grant.grant_id,
                  handoffId,
                  illustratorUserId,
                  externalTenantId: grant.external_tenant_id,
                  role: "drawing_illustrator",
                  sheetNumber: grant.sheet_number,
                  createdAt: at.toISOString(),
                });
              }
            }
          }
          return { handoffs: created, grants };
        });
        return Response.json(result, { status: 201, headers });
      } catch (error) {
        return requestFailure(error, "web.drawings_generate_handoff_failed");
      }
    },

    async listHandoffs(matterId?: string): Promise<Response> {
      const auth = await actorContext();
      if ("denied" in auth) return auth.denied;
      if (matterId !== undefined && !isUuid(matterId)) {
        return drawingFailure(404, "MATTER_NOT_FOUND", "Matter not found.");
      }
      const { context } = auth;
      try {
        const handoffs = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: now() }, async (client) => {
          const rows = matterId
            ? await client.query(
              `SELECT handoff_id, tenant_id, matter_id, source_revision_id, sheet_number, sheet_count,
                      figure_label, template_svg, manifest, svg_sha256, manifest_sha256,
                      created_by_user_id, created_at
                 FROM patent.drawing_handoffs WHERE matter_id = $1
                ORDER BY sheet_number, created_at, handoff_id`,
              [matterId],
            )
            : await client.query(
              `SELECT handoff_id, tenant_id, matter_id, source_revision_id, sheet_number, sheet_count,
                      figure_label, template_svg, manifest, svg_sha256, manifest_sha256,
                      created_by_user_id, created_at
                 FROM patent.drawing_handoffs ORDER BY created_at, handoff_id`,
            );
          return rows.rows.map((row) => mapHandoff({ ...row, sha256: row.svg_sha256 }));
        });
        return Response.json(handoffs, { status: 200, headers });
      } catch (error) {
        return requestFailure(error, "web.drawings_list_handoffs_failed");
      }
    },

    async getHandoff(handoffId: string): Promise<Response> {
      const auth = await actorContext();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(handoffId)) return drawingFailure(404, "HANDOFF_NOT_FOUND", "Drawing handoff not found.");
      const { context } = auth;
      try {
        const detail = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: now() }, async (client) => {
          const rows = await client.query(
            `SELECT handoff_id, tenant_id, matter_id, source_revision_id, sheet_number, sheet_count,
                    figure_label, template_svg, manifest, svg_sha256, manifest_sha256,
                    created_by_user_id, created_at
               FROM patent.drawing_handoffs WHERE handoff_id = $1`,
            [handoffId],
          );
          const row = rows.rows[0];
          if (!row) return null;
          const registryRows = await loadRegistry(client, row.matter_id as string);
          return {
            ...mapHandoff({ ...row, sha256: row.svg_sha256 }),
            references: registryRows.map((entry) => ({
              refId: entry.ref_id,
              numeral: entry.numeral,
              kgNodeIds: entry.kg_node_ids ?? [],
              claimElementIds: entry.claim_element_ids ?? [],
              paragraphAnchors: entry.paragraph_anchors ?? [],
              figureIds: entry.figure_ids ?? [],
              boundRevisionId: entry.bound_revision_id,
            })),
          };
        });
        return detail ? Response.json(detail, { status: 200, headers }) : drawingFailure(404, "HANDOFF_NOT_FOUND", "Drawing handoff not found.");
      } catch (error) {
        return requestFailure(error, "web.drawings_get_handoff_failed");
      }
    },

    async submitTrackB(matterId: string, handoffId: string, input: unknown): Promise<Response> {
      const auth = await actorContext();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId) || !isUuid(handoffId)) {
        return drawingFailure(404, "HANDOFF_NOT_FOUND", "Drawing handoff not found.");
      }
      const body = asBody(input);
      const svg = typeof body.svg === "string" ? body.svg : (typeof body.templateSvg === "string" ? body.templateSvg : "");
      if (!svg.trim()) return drawingFailure(422, "INVALID_DRAWING_REQUEST", "Provide the uploaded Track B SVG.");
      if (svg.length > 4 * 1024 * 1024) return drawingFailure(413, "SVG_TOO_LARGE", "Track B SVG must be at most 4 MiB.");
      const { context } = auth;
      const at = now();
      try {
        const loaded = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const rows = await client.query(
            `SELECT handoff_id, tenant_id, matter_id, source_revision_id, sheet_number, sheet_count,
                    figure_label, template_svg, manifest, svg_sha256, manifest_sha256,
                    created_by_user_id, created_at
               FROM patent.drawing_handoffs WHERE handoff_id = $1 AND matter_id = $2`,
            [handoffId, matterId],
          );
          const handoff = rows.rows[0] as JsonRecord | undefined;
          if (!handoff) throw new RequestError(404, "HANDOFF_NOT_FOUND", "Drawing handoff not found.");
          const registry = await loadRegistry(client, matterId);
          return { handoff, registry: registry.map(rowToBinding) };
        });
        const rendered = await renderer.trackB({
          svg,
          manifest: loaded.handoff.manifest,
          registry: loaded.registry,
          runPreflight: true,
        });
        if (rendered.ok !== true) {
          const firstViolation = Array.isArray(rendered.violations) && rendered.violations[0];
          const code = typeof rendered.code === "string"
            ? rendered.code
            : (isRecord(firstViolation) && typeof firstViolation.code === "string" ? firstViolation.code : "DRAWING_FORMAT_VIOLATION");
          return drawingFailure(
            422, code,
            "Track B SVG round-trip validation failed; no auto-repair was applied.",
            { violations: Array.isArray(rendered.violations) ? rendered.violations : [] },
          );
        }
        const pdfa = Buffer.from(String(rendered.pdfaBase64 ?? ""), "base64");
        const pdfSha = typeof rendered.pdfSha256 === "string" ? rendered.pdfSha256 : sha256(pdfa);
        const svgSha = sha256(svg);
        if (!rendered.trackB_ir || typeof rendered.canonicalIr !== "string" || typeof rendered.irSha256 !== "string" ||
            pdfa.length === 0 || !/^[0-9a-f]{64}$/.test(pdfSha) || !/^[0-9a-f]{64}$/.test(rendered.irSha256)) {
          throw new RequestError(503, "DRAWING_RENDERER_FAILED", "The drawing renderer returned an invalid Track B artifact.");
        }
        const manifest = loaded.handoff.manifest as JsonRecord;
        const result = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const created = await client.query<{ revision_id: string; revision_number: number; tenant_id: string }>(
            `SELECT revision_id, revision_number, tenant_id
               FROM patent.create_track_b_drawing_revision($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11,$12::jsonb,$13)`,
            [
              matterId, handoffId, manifest.profile ?? "INDIA", manifest.template ?? null,
              JSON.stringify(rendered.trackB_ir), rendered.canonicalIr, rendered.irSha256,
              svg, svgSha, pdfa, pdfSha, JSON.stringify(rendered.preflight ?? {}), at.toISOString(),
            ],
          );
          const row = created.rows[0];
          if (!row) throw new RequestError(503, "DRAWINGS_UNAVAILABLE", "Drawings are temporarily unavailable.");
          return {
            revisionId: row.revision_id,
            revisionNumber: row.revision_number,
            tenantId: row.tenant_id,
            matterId,
            track: "B",
            status: "candidate",
            sealed: false,
            sourceHandoffId: handoffId,
            sheetNumber: manifest.sheetNumber ?? loaded.handoff.sheet_number,
            sheetCount: manifest.sheetCount ?? loaded.handoff.sheet_count,
            figureLabel: manifest.figureLabel ?? loaded.handoff.figure_label,
            profile: manifest.profile ?? "INDIA",
            template: manifest.template ?? null,
            ir: rendered.trackB_ir,
            canonicalIr: rendered.canonicalIr,
            irSha256: rendered.irSha256,
            svg,
            svgSha256: svgSha,
            pdfSha256: pdfSha,
            pdfaBase64: pdfa.toString("base64"),
            preflight: rendered.preflight,
            createdByUserId: context.userId,
            createdAt: at.toISOString(),
          };
        });
        return Response.json(result, { status: 201, headers });
      } catch (error) {
        return requestFailure(error, "web.drawings_submit_track_b_failed");
      }
    },

    async assignIllustrator(matterId: string, input: unknown): Promise<Response> {
      const auth = await actorContext();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return drawingFailure(404, "MATTER_NOT_FOUND", "Matter not found.");
      const { context } = auth;
      const body = asBody(input);
      if (!isNonEmptyText(body.illustratorUserId, 200)) {
        return drawingFailure(422, "ILLUSTRATOR_REQUIRED", "Provide the drawing illustrator user.");
      }
      const illustratorUserId = body.illustratorUserId.trim();
      const handoffId = body.handoffId === undefined ? null : body.handoffId;
      const revisionId = body.revisionId === undefined ? null : body.revisionId;
      if ((handoffId !== null && !isUuid(handoffId)) || (revisionId !== null && !isUuid(revisionId)) ||
          (handoffId === null && revisionId === null)) {
        return drawingFailure(422, "INVALID_DRAWING_REQUEST", "Provide a valid handoffId or revisionId.");
      }
      const at = now();
      try {
        const grants = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          await requireAuthorizedMember(client, context, matterId, new Set(["matter_lead", "practitioner_reviewer"]));
          let handoffIds: string[] = [];
          if (handoffId) {
            handoffIds = [handoffId as string];
          } else {
            const rows = await client.query<{ handoff_id: string }>(
              "SELECT handoff_id FROM patent.drawing_handoffs WHERE source_revision_id = $1 AND matter_id = $2 ORDER BY sheet_number",
              [revisionId, matterId],
            );
            handoffIds = rows.rows.map((row) => row.handoff_id);
          }
          if (handoffIds.length === 0) throw new RequestError(404, "HANDOFF_NOT_FOUND", "Drawing handoff not found.");
          const created: JsonRecord[] = [];
          for (const hid of handoffIds) {
            const result = await client.query<{ grant_id: string; external_tenant_id: string; sheet_number: number }>(
              `SELECT grant_id, external_tenant_id, sheet_number
                 FROM patent.grant_drawing_illustrator($1,$2,$3,$4)`,
              [matterId, hid, illustratorUserId, at.toISOString()],
            );
            const row = result.rows[0];
            if (row) {
              created.push({
                grantId: row.grant_id,
                handoffId: hid,
                illustratorUserId,
                externalTenantId: row.external_tenant_id,
                role: "drawing_illustrator",
                sheetNumber: row.sheet_number,
                createdAt: at.toISOString(),
              });
            }
          }
          return created;
        });
        return Response.json({ grants }, { status: 201, headers });
      } catch (error) {
        return requestFailure(error, "web.drawings_assign_illustrator_failed");
      }
    },

    async revokeIllustratorGrant(matterId: string, grantId: string, input: unknown): Promise<Response> {
      const auth = await actorContext();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId) || !isUuid(grantId)) return drawingFailure(404, "GRANT_NOT_FOUND", "Illustrator grant not found.");
      const body = asBody(input);
      if (!isNonEmptyText(body.reason, 1000)) return drawingFailure(422, "REASON_REQUIRED", "Provide a reason.");
      const { context } = auth;
      const at = now();
      try {
        const revoked = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          await requireAuthorizedMember(client, context, matterId, new Set(["matter_lead", "practitioner_reviewer"]));
          const result = await client.query<{ count: number }>(
            "SELECT patent.revoke_drawing_illustrator_grant($1,$2,$3) AS count",
            [grantId, at.toISOString(), body.reason.trim()],
          );
          return Number(result.rows[0]?.count ?? 0);
        });
        return revoked > 0
          ? Response.json({ revoked }, { status: 200, headers })
          : drawingFailure(404, "GRANT_NOT_FOUND", "Illustrator grant not found.");
      } catch (error) {
        return requestFailure(error, "web.drawings_revoke_illustrator_failed");
      }
    },

    async recordIllustratorSignoff(matterId: string, revisionId: string, input: unknown): Promise<Response> {
      const auth = await actorContext();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId) || !isUuid(revisionId)) {
        return drawingFailure(404, "DRAWING_REVISION_NOT_FOUND", "Drawing revision not found.");
      }
      const body = asBody(input);
      if (!isNonEmptyText(body.attestation, 1000)) {
        return drawingFailure(422, "ATTESTATION_REQUIRED", "Provide the Illustrator Sign-off attestation.");
      }
      const attestation = body.attestation.trim();
      const signedAtRaw = body.signedAt ?? now().toISOString();
      if (typeof signedAtRaw !== "string") return drawingFailure(422, "SIGNED_AT_REQUIRED", "Provide the sign-off timestamp.");
      const signedAtDate = new Date(signedAtRaw);
      if (Number.isNaN(signedAtDate.getTime())) return drawingFailure(422, "SIGNED_AT_REQUIRED", "Provide a valid sign-off timestamp.");
      const signedAt = signedAtDate.toISOString();
      const { context } = auth;
      const at = now();
      try {
        const hashes = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const grant = await client.query(
            `SELECT 1 FROM patent.drawing_illustrator_grants
              WHERE matter_id = $1 AND illustrator_user_id = $2
                AND external_tenant_id = $3 AND revoked_at IS NULL
                AND handoff_id IN (SELECT source_handoff_id FROM patent.drawing_revisions
                                    WHERE revision_id = $4 AND matter_id = $1)
              LIMIT 1`,
            [matterId, context.userId, context.tenantId, revisionId],
          );
          if (!grant.rows[0]) throw new RequestError(403, "FORBIDDEN", "Only the assigned drawing_illustrator can sign off.");
          const rows = await client.query<{ svg_sha256: string; pdf_sha256: string; ir_sha256: string }>(
            `SELECT svg_sha256, pdf_sha256, ir_sha256 FROM patent.drawing_revisions
              WHERE revision_id = $1 AND matter_id = $2 AND track = 'B'`,
            [revisionId, matterId],
          );
          const row = rows.rows[0];
          if (!row) throw new RequestError(404, "DRAWING_REVISION_NOT_FOUND", "Drawing revision not found.");
          return row;
        });
        if (body.svgSha256 !== undefined && body.svgSha256 !== hashes.svg_sha256) {
          return drawingFailure(422, "SIGNOFF_HASH_MISMATCH", "The SVG hash does not match the drawing revision.");
        }
        const expected = illustratorSignoffHash({
          svgSha256: hashes.svg_sha256,
          pdfSha256: hashes.pdf_sha256,
          irSha256: hashes.ir_sha256,
          illustratorUserId: context.userId,
          signedAt,
          attestation,
        });
        if (body.signatureSha256 !== undefined &&
            (typeof body.signatureSha256 !== "string" || body.signatureSha256 !== expected)) {
          return drawingFailure(422, "SIGNOFF_HASH_MISMATCH", "The supplied signature hash does not match the hash-bound sign-off payload.");
        }
        const signoff = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const result = await client.query<{
            signoff_id: string; signature_sha256: string; svg_sha256: string; pdf_sha256: string; ir_sha256: string;
          }>(
            `SELECT signoff_id, signature_sha256, svg_sha256, pdf_sha256, ir_sha256
               FROM patent.record_drawing_illustrator_signoff($1,$2,$3,$4,$5)`,
            [revisionId, expected, signedAt, attestation, at.toISOString()],
          );
          const row = result.rows[0];
          if (!row) throw new RequestError(503, "DRAWINGS_UNAVAILABLE", "Drawings are temporarily unavailable.");
          return row;
        });
        return Response.json({
          signoffId: signoff.signoff_id,
          revisionId,
          illustratorUserId: context.userId,
          signatureSha256: signoff.signature_sha256,
          svgSha256: signoff.svg_sha256,
          pdfSha256: signoff.pdf_sha256,
          irSha256: signoff.ir_sha256,
          signedAt,
          attestation,
          createdAt: at.toISOString(),
        }, { status: 201, headers });
      } catch (error) {
        return requestFailure(error, "web.drawings_signoff_failed");
      }
    },

    async approveTrackB(matterId: string, revisionId: string, input: unknown): Promise<Response> {
      const auth = await actorContext();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId) || !isUuid(revisionId)) {
        return drawingFailure(404, "DRAWING_REVISION_NOT_FOUND", "Drawing revision not found.");
      }
      const body = asBody(input);
      const decision = body.decision ?? "approved";
      if (decision !== "approved" && decision !== "rejected") {
        return drawingFailure(422, "INVALID_APPROVAL_DECISION", "Approval decision must be approved or rejected.");
      }
      let capacity: string | null = null;
      if (body.capacity !== undefined && body.capacity !== null) {
        if (body.capacity !== "applicant" && body.capacity !== "practitioner") {
          return drawingFailure(422, "INVALID_APPROVAL_CAPACITY", "Capacity must be applicant or practitioner.");
        }
        capacity = body.capacity;
      }
      const reason = body.reason === undefined || body.reason === null ? null : String(body.reason).trim();
      if (reason !== null && reason.length > 1000) return drawingFailure(422, "REASON_INVALID", "Provide a shorter reason.");
      const { context } = auth;
      const at = now();
      try {
        const result = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          await requireAuthorizedMember(client, context, matterId);
          const rows = await client.query<{ approval_id: string; capacity: string }>(
            `SELECT approval_id, capacity
               FROM patent.record_drawing_approval($1,$2,$3,$4,$5,$6)`,
            [matterId, revisionId, decision, capacity, reason, at.toISOString()],
          );
          const row = rows.rows[0];
          if (!row) throw new RequestError(503, "DRAWINGS_UNAVAILABLE", "Drawings are temporarily unavailable.");
          return row;
        });
        return Response.json({
          approvalId: result.approval_id,
          revisionId,
          approverUserId: context.userId,
          capacity: result.capacity,
          decision,
          reason,
          createdAt: at.toISOString(),
        }, { status: 201, headers });
      } catch (error) {
        return requestFailure(error, "web.drawings_approval_failed");
      }
    },

    async sealTrackB(matterId: string, revisionId: string, _input?: unknown): Promise<Response> {
      const auth = await actorContext();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId) || !isUuid(revisionId)) {
        return drawingFailure(404, "DRAWING_REVISION_NOT_FOUND", "Drawing revision not found.");
      }
      const { context } = auth;
      const at = now();
      try {
        const result = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          await requireAuthorizedMember(client, context, matterId);
          const sealed = await client.query<{ seal_id: string; manifest_id: string; manifest_sha256: string }>(
            `SELECT seal_id, manifest_id, manifest_sha256
               FROM patent.seal_track_b_revision($1,$2,$3)`,
            [matterId, revisionId, at.toISOString()],
          );
          const row = sealed.rows[0];
          if (!row) throw new RequestError(503, "DRAWINGS_UNAVAILABLE", "Drawings are temporarily unavailable.");
          const manifest = await client.query(
            `SELECT manifest, manifest_sha256, created_at FROM patent.drawing_provenance_manifests
              WHERE manifest_id = $1 AND matter_id = $2`,
            [row.manifest_id, matterId],
          );
          return {
            sealId: row.seal_id,
            manifestId: row.manifest_id,
            manifestSha256: row.manifest_sha256,
            manifest: manifest.rows[0]?.manifest,
            manifestCreatedAt: manifest.rows[0] ? iso(manifest.rows[0].created_at) : at.toISOString(),
            revisionId,
            sealedAt: at.toISOString(),
            sealedByUserId: context.userId,
          };
        });
        return Response.json(result, { status: 201, headers });
      } catch (error) {
        return requestFailure(error, "web.drawings_seal_failed");
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Next.js route helper
// ---------------------------------------------------------------------------

import type { NextRequest } from "next/server";

export async function withDrawings(
  request: NextRequest,
  run: (ops: ReturnType<typeof makeDrawingOperations>) => Promise<Response>,
): Promise<Response> {
  const [{ getWebDatabasePool }, { getWorkosConfig }, { withWorkosRequest }] = await Promise.all([
    import("./database"),
    import("./workos-config"),
    import("./workos-request"),
  ]);
  const config = getWorkosConfig();
  return withWorkosRequest(request, config, (identity) =>
    run(makeDrawingOperations(getWebDatabasePool(), identity)));
}
