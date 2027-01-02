import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool, PoolClient } from "pg";
import type { ReadIdentity, UserIdentity } from "./access";
import { canonicalDisclosureKG, eligibleNodes } from "./disclosure-kg";
import { normalizeClaimTree } from "./claim-tree";
import {
  provisionContext,
  recordAudit,
  requireVerifiedIdentity,
  withTenantContext,
  type TenantContext,
} from "./tenancy";

export const WORD_ADDIN_MAX_OOXML_BYTES = 10 * 1024 * 1024;
export const WORD_ADDIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
export const WORD_ADDIN_PRESENCE_TTL_MS = 60 * 1000;
export const WORD_ADDIN_LOCK_TTL_MS = 120 * 1000;
export const WORD_REVIEW_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const WORD_REVIEW_FILENAME = "word_review.docx";

const M_NS = "http://schemas.openxmlformats.org/officeDocument/2006/math";
const HTTP_HEADERS = { "cache-control": "private, no-store" };

export type WordEditMode = "phase2" | "phase3";
export type BlockKind =
  | "title"
  | "heading"
  | "description_paragraph"
  | "abstract_paragraph"
  | "claim"
  | "claim_element"
  | "table"
  | "equation"
  | "drawing_anchor"
  | "image"
  | "footnote"
  | "field";
export type BlockSection = "front" | "description" | "claims" | "abstract";

export type WordBlock = {
  id: string;
  kind: BlockKind;
  section: BlockSection;
  text?: string;
  numbering?: string;
  grounding?: string[];
  claimRefs?: string[];
  slotKey?: string;
  rows?: string[][];
  omml?: string;
  figure?: number;
  refNumeral?: string;
  split_from?: string;
  tombstone?: boolean;
  deleted_in_revision?: string;
  merged_into?: string;
};

export type CanonicalSpec = {
  schema: "word-addin-spec-v1";
  title: string;
  blocks: WordBlock[];
};

export type WordSpecInput = {
  title?: string;
  description?: Array<{ id?: string; text: string; grounding?: string[]; claimRefs?: string[]; slotKey?: string }>;
  abstract?: Array<{ id?: string; text: string; slotKey?: string }>;
  claims?: Array<{
    number: number;
    text: string;
    elements?: Array<{ number: number; text: string }>;
  }>;
  tables?: Array<{ id?: string; rows: string[][]; grounding?: string[]; claimRefs?: string[]; slotKey?: string }>;
  equations?: Array<{
    id?: string;
    text: string;
    omml?: string;
    grounding?: string[];
    claimRefs?: string[];
    slotKey?: string;
  }>;
  drawings?: Array<{
    id?: string;
    figure: number;
    refNumeral: string;
    grounding?: string[];
    claimRefs?: string[];
    slotKey?: string;
  }>;
  readOnlyBlocks?: Array<{ id?: string; kind: "image" | "footnote" | "field"; text?: string }>;
  findings?: Array<{
    id?: string;
    anchorTag: string;
    ruleId: string;
    severity: "info" | "warning" | "blocking";
    message: string;
  }>;
  provenance?: Array<{
    id?: string;
    anchorTag: string;
    sourceRef: string;
    kgNodeId: string;
    quote: string;
    eligible?: boolean;
  }>;
  annotations?: Array<{ id?: string; anchorTag: string; body: string; findingId?: string }>;
};

export type FindingInput = NonNullable<WordSpecInput["findings"]>[number];
export type ProvenanceInput = NonNullable<WordSpecInput["provenance"]>[number];
export type AnnotationInput = NonNullable<WordSpecInput["annotations"]>[number];

export type ResolutionMap = {
  missing?: Record<string, { action: string; into?: string }>;
  duplicates?: Record<string, string[]>;
  splits?: Record<string, { splitFrom?: string } | string>;
  moved?: Record<string, { accept?: boolean }>;
  merges?: Record<string, { into?: string } | string>;
  conflicts?: Record<string, { accept?: "local" | "remote" }>;
  [key: string]: unknown;
};

export type SlotRecord = {
  slotKey: string;
  anchorTag: string;
  claimRefs?: string[];
  reason?: string;
};

export type AnchorEvent = {
  anchorTag: string;
  action: "active" | "tombstone";
  kind: string;
  status?: "deleted" | "merged";
  splitFrom?: string | null;
  mergedInto?: string | null;
  deletedInRevision?: string;
};

export type WordCommentParsed = {
  wordCommentId: string;
  anchorTag: string | null;
  author: string;
  date: string;
  body: string;
};

export type WordSyncEngineResult = {
  ok: boolean;
  outcome?: string;
  code?: string;
  message?: string;
  details?: Record<string, unknown>;
  httpStatus?: number;
  contentChanged: boolean;
  noContentChange: boolean;
  newSpec?: CanonicalSpec;
  irHash?: string;
  anchorEvents: AnchorEvent[];
  comments: WordCommentParsed[];
  changedAnchors: string[];
  claimChanged: boolean;
  impactedSlots: SlotRecord[];
  retainedSlots: SlotRecord[];
};

export type WordRebaseEngineResult = WordSyncEngineResult & {
  rebasedOoxml?: Buffer;
  conflicts?: Array<Record<string, unknown>>;
};

export type WordOoxmlEngine = {
  renderWorkingCopy(input: {
    spec: CanonicalSpec;
    opaqueIds: Record<string, string>;
    comments: Array<{ wordCommentId: string; anchorTag: string; author: string; body: string }>;
  }): Promise<{ docx: Buffer; sha256: string; irHash: string }>;
  analyzeSync(input: {
    baseSpec: CanonicalSpec;
    ooxml: Uint8Array;
    userId: string;
    editMode: WordEditMode;
    resolutionMap?: ResolutionMap;
    pendingRevisionId: string;
    knownAnchors: string[];
  }): Promise<WordSyncEngineResult>;
  rebaseSync(input: {
    oldBaseSpec: CanonicalSpec;
    headSpec: CanonicalSpec;
    ooxml: Uint8Array;
    userId: string;
    editMode: WordEditMode;
    resolutionMap?: ResolutionMap;
    pendingRevisionId: string;
    knownAnchors: string[];
    headRevisionId: string;
  }): Promise<WordRebaseEngineResult>;
  parseComments(input: { ooxml: Uint8Array; userId: string }): Promise<{
    ok: boolean;
    comments: WordCommentParsed[];
    code?: string;
    details?: Record<string, unknown>;
  }>;
};

// ---------------------------------------------------------------------------
// Stable hashing + canonical spec builder
// ---------------------------------------------------------------------------

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === "object") {
    const input = value as Record<string, unknown>;
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(input).sort()) {
      const item = input[key];
      if (item === undefined) continue;
      output[key] = sortValue(item);
    }
    return output;
  }
  return value;
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function hashSpec(spec: CanonicalSpec): string {
  return sha256Hex(stableStringify(spec));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= max;
}

function escapeXml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function buildOmml(text: string): string {
  return `<m:oMath xmlns:m="${M_NS}"><m:r><m:t>${escapeXml(text)}</m:t></m:r></m:oMath>`;
}

const tagPatterns: Record<string, RegExp> = {
  H: /^H\.\d{4}$/,
  P: /^P\.\d{4}$/,
  I: /^I\.\d{4}$/,
  FN: /^FN\.\d{4}$/,
  FD: /^FD\.\d{4}$/,
  T: /^T\.\d{4}$/,
  EQ: /^EQ\.\d{4}$/,
  D: /^D\.\d{4}$/,
  CL: /^CL\.\d+$/,
  CE: /^C\d+\.E\d+$/,
};

function validTag(tag: string, prefix: keyof typeof tagPatterns): boolean {
  return tagPatterns[prefix].test(tag);
}

export function buildCanonicalSpec(input: WordSpecInput): {
  spec: CanonicalSpec;
  findings: Array<Required<Pick<FindingInput, "anchorTag" | "ruleId" | "severity" | "message">> & { id: string }>;
  provenance: Array<Required<Pick<ProvenanceInput, "anchorTag" | "sourceRef" | "kgNodeId" | "quote">> & { id: string; eligible: boolean }>;
  annotations: Array<Required<Pick<AnnotationInput, "anchorTag" | "body">> & { id: string; findingId?: string }>;
} {
  if (!isRecord(input)) throw new Error("spec_must_be_object");
  if (!isNonEmptyString(input.title, 300)) throw new Error("title_required");
  const title = input.title.trim();
  const blocks: WordBlock[] = [];
  const usedIds = new Set<string>();
  const counters: Record<string, number> = { H: 0, P: 0, T: 0, EQ: 0, D: 0, I: 0, FN: 0, FD: 0 };
  const nextId = (prefix: "H" | "P" | "T" | "EQ" | "D" | "I" | "FN" | "FD"): string => {
    counters[prefix] += 1;
    return `${prefix}.${String(counters[prefix]).padStart(4, "0")}`;
  };
  const claimId = (tag: string): string => {
    if (!validTag(tag, "CL")) throw new Error(`invalid_claim_anchor:${tag}`);
    return tag;
  };
  const elementId = (tag: string): string => {
    if (!validTag(tag, "CE")) throw new Error(`invalid_claim_element_anchor:${tag}`);
    return tag;
  };
  const explicitOrNext = (id: unknown, prefix: "H" | "P" | "T" | "EQ" | "D" | "I" | "FN" | "FD"): string => {
    if (id === undefined || id === null) return nextId(prefix);
    if (typeof id !== "string" || !validTag(id, prefix)) throw new Error(`invalid_anchor_tag:${String(id)}`);
    return id;
  };
  const addBlock = (block: WordBlock): WordBlock => {
    if (usedIds.has(block.id)) throw new Error(`duplicate_anchor_tag:${block.id}`);
    usedIds.add(block.id);
    blocks.push(block);
    return block;
  };
  const optionalStringArray = (value: unknown): string[] | undefined => {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item.trim().length > 0)) {
      throw new Error("invalid_string_array");
    }
    return [...value];
  };

  addBlock({ id: nextId("H"), kind: "title", section: "front", text: title });
  addBlock({ id: nextId("H"), kind: "heading", section: "description", text: "Detailed Description" });

  const description = input.description ?? [];
  if (!Array.isArray(description)) throw new Error("description_invalid");
  let descriptionNumber = 0;
  for (const [index, paragraph] of description.entries()) {
    if (!isRecord(paragraph) || typeof paragraph.text !== "string") throw new Error(`description_invalid:${index}`);
    descriptionNumber += 1;
    addBlock({
      id: explicitOrNext(paragraph.id, "P"),
      kind: "description_paragraph",
      section: "description",
      text: paragraph.text,
      numbering: `[${String(descriptionNumber).padStart(4, "0")}]`,
      ...(paragraph.grounding ? { grounding: optionalStringArray(paragraph.grounding) } : {}),
      ...(paragraph.claimRefs ? { claimRefs: optionalStringArray(paragraph.claimRefs) } : {}),
      slotKey: typeof paragraph.slotKey === "string" && paragraph.slotKey.trim() ? paragraph.slotKey.trim() : "",
    });
  }
  for (const [index, table] of (input.tables ?? []).entries()) {
    if (!isRecord(table) || !Array.isArray(table.rows) || table.rows.length === 0) {
      throw new Error(`table_invalid:${index}`);
    }
    const rows: string[][] = [];
    let width = -1;
    for (const row of table.rows) {
      if (!Array.isArray(row) || row.length === 0 || !row.every((cell) => typeof cell === "string")) {
        throw new Error(`table_rows_invalid:${index}`);
      }
      if (width === -1) width = row.length;
      if (row.length !== width) throw new Error(`table_not_rectangular:${index}`);
      rows.push([...row]);
    }
    addBlock({
      id: explicitOrNext(table.id, "T"),
      kind: "table",
      section: "description",
      rows,
      ...(table.grounding ? { grounding: optionalStringArray(table.grounding) } : {}),
      ...(table.claimRefs ? { claimRefs: optionalStringArray(table.claimRefs) } : {}),
      slotKey: typeof table.slotKey === "string" && table.slotKey.trim() ? table.slotKey.trim() : "",
    });
  }
  for (const [index, equation] of (input.equations ?? []).entries()) {
    if (!isRecord(equation) || typeof equation.text !== "string") throw new Error(`equation_invalid:${index}`);
    const omml = typeof equation.omml === "string" && equation.omml.trim()
      ? equation.omml
      : buildOmml(equation.text);
    addBlock({
      id: explicitOrNext(equation.id, "EQ"),
      kind: "equation",
      section: "description",
      text: equation.text,
      omml,
      ...(equation.grounding ? { grounding: optionalStringArray(equation.grounding) } : {}),
      ...(equation.claimRefs ? { claimRefs: optionalStringArray(equation.claimRefs) } : {}),
      slotKey: typeof equation.slotKey === "string" && equation.slotKey.trim() ? equation.slotKey.trim() : "",
    });
  }
  for (const [index, drawing] of (input.drawings ?? []).entries()) {
    if (
      !isRecord(drawing) || !Number.isInteger(drawing.figure) || (drawing.figure as number) <= 0
      || typeof drawing.refNumeral !== "string" || !/^REF-\d{4}$/.test(drawing.refNumeral)
    ) {
      throw new Error(`drawing_invalid:${index}`);
    }
    addBlock({
      id: explicitOrNext(drawing.id, "D"),
      kind: "drawing_anchor",
      section: "description",
      text: `FIG. ${drawing.figure} · ${drawing.refNumeral}`,
      figure: drawing.figure as number,
      refNumeral: drawing.refNumeral,
      ...(drawing.grounding ? { grounding: optionalStringArray(drawing.grounding) } : {}),
      ...(drawing.claimRefs ? { claimRefs: optionalStringArray(drawing.claimRefs) } : {}),
      slotKey: typeof drawing.slotKey === "string" && drawing.slotKey.trim() ? drawing.slotKey.trim() : "",
    });
  }
  for (const [index, extra] of (input.readOnlyBlocks ?? []).entries()) {
    if (!isRecord(extra) || !["image", "footnote", "field"].includes(String(extra.kind))) {
      throw new Error(`read_only_block_invalid:${index}`);
    }
    const kind = extra.kind as "image" | "footnote" | "field";
    const prefix: "I" | "FN" | "FD" = kind === "image" ? "I" : kind === "footnote" ? "FN" : "FD";
    const text = typeof extra.text === "string" ? extra.text : "";
    if (kind !== "image" && !text.trim()) throw new Error(`read_only_block_text_required:${index}`);
    addBlock({
      id: explicitOrNext(extra.id, prefix),
      kind,
      section: "description",
      ...(kind === "image" ? {} : { text }),
    });
  }

  addBlock({ id: nextId("H"), kind: "heading", section: "claims", text: "Claims" });
  const claimIds = new Set<string>();
  const elementIds = new Set<string>();
  const claimNumbers = new Set<number>();
  const claims = input.claims ?? [];
  if (!Array.isArray(claims)) throw new Error("claims_invalid");
  const canonicalClaims: Array<{ id: string; text: string; elements: Array<{ id: string; text: string }> }> = [];
  for (const [index, claim] of claims.entries()) {
    if (!isRecord(claim) || !Number.isInteger(claim.number) || (claim.number as number) <= 0 || typeof claim.text !== "string") {
      throw new Error(`claim_invalid:${index}`);
    }
    if (claimNumbers.has(claim.number as number)) throw new Error(`duplicate_claim_number:${claim.number}`);
    claimNumbers.add(claim.number as number);
    const clId = claimId(`CL.${claim.number as number}`);
    if (claimIds.has(clId)) throw new Error(`duplicate_anchor_tag:${clId}`);
    claimIds.add(clId);
    const elements: Array<{ id: string; text: string }> = [];
    const seenElementNumbers = new Set<number>();
    for (const [eIndex, element] of (claim.elements ?? []).entries()) {
      if (!isRecord(element) || !Number.isInteger(element.number) || (element.number as number) <= 0 || typeof element.text !== "string") {
        throw new Error(`claim_element_invalid:${index}:${eIndex}`);
      }
      if (seenElementNumbers.has(element.number as number)) throw new Error(`duplicate_claim_element:${claim.number}:${element.number}`);
      seenElementNumbers.add(element.number as number);
      const elId = elementId(`C${claim.number as number}.E${element.number as number}`);
      if (elementIds.has(elId)) throw new Error(`duplicate_anchor_tag:${elId}`);
      elementIds.add(elId);
      elements.push({ id: elId, text: element.text });
    }
    canonicalClaims.push({ id: clId, text: claim.text, elements });
  }
  for (const claim of canonicalClaims) {
    addBlock({ id: claim.id, kind: "claim", section: "claims", text: claim.text });
    for (const element of claim.elements) {
      addBlock({ id: element.id, kind: "claim_element", section: "claims", text: element.text });
    }
  }

  addBlock({ id: nextId("H"), kind: "heading", section: "abstract", text: "Abstract" });
  const abstract = input.abstract ?? [];
  if (!Array.isArray(abstract)) throw new Error("abstract_invalid");
  for (const [index, paragraph] of abstract.entries()) {
    if (!isRecord(paragraph) || typeof paragraph.text !== "string") throw new Error(`abstract_invalid:${index}`);
    addBlock({
      id: explicitOrNext(paragraph.id, "P"),
      kind: "abstract_paragraph",
      section: "abstract",
      text: paragraph.text,
      slotKey: typeof paragraph.slotKey === "string" && paragraph.slotKey.trim() ? paragraph.slotKey.trim() : "",
    });
  }

  // Validate grounding/claim references and fill default slot keys.
  for (const block of blocks) {
    if (block.grounding) {
      for (const ref of block.grounding) {
        if (!elementIds.has(ref)) throw new Error(`unknown_grounding_element:${ref}`);
      }
    }
    if (block.claimRefs) {
      for (const ref of block.claimRefs) {
        if (!claimIds.has(ref)) throw new Error(`unknown_claim_ref:${ref}`);
      }
    }
    if (
      ["description_paragraph", "abstract_paragraph", "table", "equation", "drawing_anchor"].includes(block.kind)
      && (!block.slotKey || block.slotKey.length === 0)
    ) {
      block.slotKey = block.kind === "abstract_paragraph" ? "abstract" : `slot-${block.id}`;
    }
    if (block.slotKey === "") delete block.slotKey;
  }

  const spec: CanonicalSpec = { schema: "word-addin-spec-v1", title, blocks };
  const activeIds = new Set(blocks.map((block) => block.id));
  const findings = (input.findings ?? []).map((finding, index) => {
    if (
      !isRecord(finding) || !isNonEmptyString(finding.anchorTag, 80) || !activeIds.has(finding.anchorTag)
      || !isNonEmptyString(finding.ruleId, 80) || !["info", "warning", "blocking"].includes(String(finding.severity))
      || !isNonEmptyString(finding.message, 2000)
    ) {
      throw new Error(`finding_invalid:${index}`);
    }
    return {
      id: typeof finding.id === "string" && finding.id.trim() ? finding.id.trim() : randomUUID(),
      anchorTag: finding.anchorTag,
      ruleId: finding.ruleId.trim(),
      severity: finding.severity,
      message: finding.message.trim(),
    };
  });
  const provenance = (input.provenance ?? []).map((item, index) => {
    if (
      !isRecord(item) || !isNonEmptyString(item.anchorTag, 80) || !activeIds.has(item.anchorTag)
      || !isNonEmptyString(item.sourceRef, 500) || !isNonEmptyString(item.kgNodeId, 120)
      || !isNonEmptyString(item.quote, 4000)
    ) {
      throw new Error(`provenance_invalid:${index}`);
    }
    return {
      id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : randomUUID(),
      anchorTag: item.anchorTag,
      sourceRef: item.sourceRef.trim(),
      kgNodeId: item.kgNodeId.trim(),
      quote: item.quote.trim(),
      eligible: item.eligible !== false,
    };
  });
  const annotations = (input.annotations ?? []).map((annotation, index) => {
    if (!isRecord(annotation) || !isNonEmptyString(annotation.anchorTag, 80) || !activeIds.has(annotation.anchorTag)
      || !isNonEmptyString(annotation.body, 4000)) {
      throw new Error(`annotation_invalid:${index}`);
    }
    const findingId = typeof annotation.findingId === "string" && annotation.findingId.trim()
      ? annotation.findingId.trim() : undefined;
    if (findingId && !findings.some((finding) => finding.id === findingId)) {
      throw new Error(`annotation_unknown_finding:${index}`);
    }
    return {
      id: typeof annotation.id === "string" && annotation.id.trim() ? annotation.id.trim() : randomUUID(),
      anchorTag: annotation.anchorTag,
      body: annotation.body.trim(),
      ...(findingId ? { findingId } : {}),
    };
  });
  return { spec, findings, provenance, annotations };
}

// ---------------------------------------------------------------------------
// Python OOXML engine transport
// ---------------------------------------------------------------------------

export class WordEngineError extends Error {
  code: string;
  details: Record<string, unknown>;
  httpStatus: number;
  constructor(code: string, details: Record<string, unknown> = {}, httpStatus = 422) {
    super(code);
    this.code = code;
    this.details = details;
    this.httpStatus = httpStatus;
  }
}

function resolveWorkerDir(workerDir?: string): string {
  if (workerDir && existsSync(workerDir)) return workerDir;
  const fromEnv = process.env.PATENT_WORKER_DIR?.trim();
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const parentCandidate = path.resolve(process.cwd(), "../worker");
  if (existsSync(parentCandidate)) return parentCandidate;
  return path.resolve(process.cwd(), "worker");
}

async function invokeWordAddinRpc(request: unknown, timeoutMs: number): Promise<Record<string, unknown>> {
  const rpcUrl = process.env.PATENT_WORKER_RPC_URL?.trim();
  if (!rpcUrl) throw new Error("word_engine_rpc_unconfigured");
  const endpoint = `${rpcUrl.replace(/\/+$/, "")}/internal/word-addin`;
  const headersObj: Record<string, string> = { "content-type": "application/json" };
  const secret = process.env.PATENT_WORKER_RPC_SECRET?.trim();
  if (secret) headersObj["x-worker-secret"] = secret;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: headersObj,
      body: JSON.stringify(request),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error("word_engine_rpc_failed");
    const parsed: unknown = await res.json();
    if (!isRecord(parsed)) throw new Error("word_engine_invalid_output");
    return parsed;
  } finally {
    clearTimeout(timer);
  }
}

function runPythonWordAddin(request: unknown, options: { workerDir?: string; timeoutMs?: number } = {}): Promise<Record<string, unknown>> {
  if (process.env.PATENT_WORKER_RPC_URL?.trim()) {
    return invokeWordAddinRpc(request, options.timeoutMs ?? 30_000);
  }
  if (process.env.NODE_ENV === "production" || process.env.VERCEL_ENV === "production") {
    return Promise.reject(new Error("word_engine_rpc_required_in_production"));
  }
  const workerDir = resolveWorkerDir(options.workerDir);
  const pythonOverride = process.env.PATENT_WORD_PYTHON?.trim();
  const venvPython = path.join(workerDir, ".venv", "bin", "python");
  let command: string;
  let args: string[];
  if (pythonOverride) {
    command = pythonOverride;
    args = ["-m", "patent_worker.word_addin"];
  } else if (existsSync(venvPython)) {
    command = venvPython;
    args = ["-m", "patent_worker.word_addin"];
  } else {
    command = "uv";
    args = ["run", "--locked", "--offline", "--directory", workerDir, "python", "-m", "patent_worker.word_addin"];
  }
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: workerDir, stdio: ["pipe", "pipe", "pipe"] });
    const maxBytes = 64 * 1024 * 1024;
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      fn();
    };
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      finish(() => reject(new Error("word_engine_timeout")));
    }, options.timeoutMs ?? 30_000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > maxBytes) {
        child.kill("SIGKILL");
        finish(() => reject(new Error("word_engine_output_too_large")));
      }
    });
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 4096) stderr += chunk;
    });
    child.on("error", () => finish(() => reject(new Error("word_engine_spawn_failed"))));
    child.on("close", () => {
      finish(() => {
        const text = stdout.trim();
        if (!text) {
          reject(new Error("word_engine_no_output"));
          return;
        }
        try {
          const parsed: unknown = JSON.parse(text);
          if (!isRecord(parsed)) {
            reject(new Error("word_engine_invalid_output"));
            return;
          }
          resolve(parsed);
        } catch {
          reject(new Error("word_engine_invalid_output"));
        }
      });
    });
    child.stdin.on("error", () => {
      // close handler reports the failure
    });
    child.stdin.end(JSON.stringify(request));
  });
}

function mapEngineSyncResponse(raw: Record<string, unknown>): WordSyncEngineResult {
  const newSpec = raw.new_spec as CanonicalSpec | undefined;
  return {
    ok: raw.ok === true,
    outcome: typeof raw.outcome === "string" ? raw.outcome : undefined,
    code: typeof raw.code === "string" ? raw.code : undefined,
    message: typeof raw.message === "string" ? raw.message : undefined,
    details: isRecord(raw.details) ? raw.details : undefined,
    httpStatus: typeof raw.http_status === "number" ? raw.http_status : undefined,
    contentChanged: raw.content_changed === true,
    noContentChange: raw.no_content_change === true,
    newSpec,
    irHash: typeof raw.ir_hash === "string" ? raw.ir_hash : undefined,
    anchorEvents: Array.isArray(raw.anchor_events) ? (raw.anchor_events as AnchorEvent[]) : [],
    comments: Array.isArray(raw.comments) ? (raw.comments as WordCommentParsed[]) : [],
    changedAnchors: Array.isArray(raw.changed_anchors) ? (raw.changed_anchors as string[]) : [],
    claimChanged: raw.claim_changed === true,
    impactedSlots: Array.isArray(raw.impacted_slots) ? (raw.impacted_slots as SlotRecord[]) : [],
    retainedSlots: Array.isArray(raw.retained_slots) ? (raw.retained_slots as SlotRecord[]) : [],
  };
}

export function createPythonWordEngine(options: { workerDir?: string; timeoutMs?: number } = {}): WordOoxmlEngine {
  const call = (request: unknown) => runPythonWordAddin(request, options);
  return {
    async renderWorkingCopy(input) {
      const raw = await call({
        action: "render_working_copy",
        spec: input.spec,
        opaque_ids: input.opaqueIds,
        comments: input.comments,
      });
      if (raw.ok !== true || typeof raw.docx_base64 !== "string") {
        throw new WordEngineError("WORD_COPY_RENDER_FAILED", isRecord(raw.details) ? raw.details : {});
      }
      const docx = Buffer.from(raw.docx_base64, "base64");
      return {
        docx,
        sha256: typeof raw.sha256 === "string" ? raw.sha256 : sha256Hex(docx),
        irHash: typeof raw.ir_hash === "string" ? raw.ir_hash : hashSpec(input.spec),
      };
    },
    async analyzeSync(input) {
      const raw = await call({
        action: "analyze_sync",
        base_spec: input.baseSpec,
        ooxml_base64: Buffer.from(input.ooxml).toString("base64"),
        user_id: input.userId,
        edit_mode: input.editMode,
        resolution_map: input.resolutionMap ?? {},
        pending_revision_id: input.pendingRevisionId,
        known_anchors: input.knownAnchors,
      });
      return mapEngineSyncResponse(raw);
    },
    async rebaseSync(input) {
      const raw = await call({
        action: "rebase_sync",
        old_base_spec: input.oldBaseSpec,
        head_spec: input.headSpec,
        ooxml_base64: Buffer.from(input.ooxml).toString("base64"),
        user_id: input.userId,
        edit_mode: input.editMode,
        resolution_map: input.resolutionMap ?? {},
        pending_revision_id: input.pendingRevisionId,
        known_anchors: input.knownAnchors,
        head_revision_id: input.headRevisionId,
      });
      const mapped = mapEngineSyncResponse(raw) as WordRebaseEngineResult;
      if (typeof raw.rebased_ooxml_base64 === "string") {
        mapped.rebasedOoxml = Buffer.from(raw.rebased_ooxml_base64, "base64");
      }
      if (Array.isArray(raw.conflicts)) {
        mapped.conflicts = raw.conflicts as Array<Record<string, unknown>>;
      }
      return mapped;
    },
    async parseComments(input) {
      const raw = await call({
        action: "parse_comments",
        ooxml_base64: Buffer.from(input.ooxml).toString("base64"),
        user_id: input.userId,
      });
      return {
        ok: raw.ok === true,
        comments: Array.isArray(raw.comments) ? (raw.comments as WordCommentParsed[]) : [],
        code: typeof raw.code === "string" ? raw.code : undefined,
        details: isRecord(raw.details) ? raw.details : undefined,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// AES-256-GCM matter DEK snapshot cipher (injected hook, no pgcrypto)
// ---------------------------------------------------------------------------

export type EncryptedSnapshot = { iv: Buffer; tag: Buffer; ciphertext: Buffer };

export type SnapshotCipher = {
  encrypt(input: { tenantId: string; matterId: string; recordId: string; plaintext: Uint8Array }): EncryptedSnapshot;
  decrypt(input: { tenantId: string; matterId: string; recordId: string; iv: Buffer; tag: Buffer; ciphertext: Buffer }): Buffer;
};

function deriveMatterDek(masterKey: Buffer, tenantId: string, matterId: string): Buffer {
  if (masterKey.length !== 32) throw new Error("snapshot_master_key_must_be_32_bytes");
  return Buffer.from(
    hkdfSync(
      "sha256",
      masterKey,
      Buffer.from(tenantId, "utf8"),
      Buffer.from(`patent-word-addin-matter-dek-v1:${matterId}`, "utf8"),
      32,
    ),
  );
}

export function createAesGcmSnapshotCipher(masterKey: Buffer): SnapshotCipher {
  if (masterKey.length !== 32) throw new Error("snapshot_master_key_must_be_32_bytes");
  return {
    encrypt({ tenantId, matterId, recordId, plaintext }) {
      const key = deriveMatterDek(masterKey, tenantId, matterId);
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(Buffer.from(`${tenantId}|${matterId}|${recordId}`, "utf8"));
      const ciphertext = Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final()]);
      const tag = cipher.getAuthTag();
      return { iv, tag, ciphertext };
    },
    decrypt({ tenantId, matterId, recordId, iv, tag, ciphertext }) {
      const key = deriveMatterDek(masterKey, tenantId, matterId);
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, iv);
        decipher.setAAD(Buffer.from(`${tenantId}|${matterId}|${recordId}`, "utf8"));
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      } catch {
        throw new Error("snapshot_decrypt_failed");
      }
    },
  };
}

export function snapshotCipherFromEnv(): SnapshotCipher | null {
  const raw = process.env.PATENT_WORD_ADDIN_SNAPSHOT_KEY?.trim();
  if (!raw || !/^[0-9a-f]{64}$/i.test(raw)) return null;
  try {
    return createAesGcmSnapshotCipher(Buffer.from(raw, "hex"));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Operations factory
// ---------------------------------------------------------------------------

type HttpResult = Response;

type MatterMembership = {
  memberId: string;
  userId: string;
  role: string;
  isExternalGuest: boolean;
};

export type BoundSession = {
  sessionId: string;
  tenantId: string;
  matterId: string;
  memberId: string;
  userId: string;
  workingCopyId: string;
  baseRevisionId: string;
  baseIrHash: string;
  editMode: WordEditMode;
  commitNonce: string;
  createdAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  nonceConsumedAt: Date | null;
  noncePayloadHash: string | null;
  nonceResultBody: unknown;
  nonceConsumedKind: string | null;
  baseSpec: CanonicalSpec;
};

export type WordAddinOptions = {
  now?: () => Date;
  engine?: WordOoxmlEngine;
  snapshotCipher?: SnapshotCipher;
  sessionTtlMs?: number;
  workerDir?: string;
};

export function wordReply(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: HTTP_HEADERS });
}

export function wordFailure(status: number, error: string, extra: Record<string, unknown> = {}): Response {
  return wordReply({ error, ...extra }, status);
}

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return new Date(String(value)).toISOString();
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

export async function readWordActorContext(
  pool: Pool,
  readIdentity: ReadIdentity,
  now: () => Date,
): Promise<{ context: TenantContext } | { denied: Response }> {
  let identity: UserIdentity | null;
  try {
    identity = await readIdentity();
  } catch {
    return { denied: wordFailure(503, "SERVICE_UNAVAILABLE") };
  }
  if (!identity) return { denied: wordFailure(401, "SIGN_IN_REQUIRED") };
  if (identity.emailVerified !== true) return { denied: wordFailure(403, "EMAIL_NOT_VERIFIED") };
  if (typeof identity.id !== "string" || identity.id.trim().length === 0) {
    return { denied: wordFailure(403, "EMAIL_NOT_VERIFIED") };
  }
  const verified: UserIdentity & { id: string } = { ...identity, id: identity.id };
  try {
    const context = await provisionContext(pool, verified, now());
    return { context };
  } catch {
    process.stderr.write("web.word_addin_provision_failed\n");
    return { denied: wordFailure(503, "SERVICE_UNAVAILABLE") };
  }
}

export async function requireMatterMembership(
  client: PoolClient,
  matterId: string,
  context: TenantContext,
  now: Date,
): Promise<{ membership: MatterMembership } | { denied: Response }> {
  const wall = await client.query<{ denied: boolean }>(
    "SELECT patent.ethical_wall_denied($1, $2, $3) AS denied",
    [context.tenantId, matterId, context.userId],
  );
  if (wall.rows[0]?.denied === true) {
    return { denied: wordFailure(403, "WALL_BLOCKED") };
  }
  const member = await client.query<{
    member_id: string;
    user_id: string;
    role: string;
    is_external_guest: boolean;
  }>(
    `SELECT member_id, user_id, role, is_external_guest
       FROM patent.matter_members
      WHERE tenant_id = $1 AND matter_id = $2 AND user_id = $3 AND revoked_at IS NULL
      ORDER BY created_at, member_id
      LIMIT 1`,
    [context.tenantId, matterId, context.userId],
  );
  const row = member.rows[0];
  if (!row) return { denied: wordFailure(403, "NOT_A_MATTER_MEMBER") };
  return {
    membership: {
      memberId: row.member_id,
      userId: row.user_id,
      role: row.role,
      isExternalGuest: row.is_external_guest,
    },
  };
}

export async function loadBoundSession(
  client: PoolClient,
  sessionId: string,
  context: TenantContext,
  now: Date,
): Promise<{ session: BoundSession } | { denied: Response }> {
  const result = await client.query<Record<string, unknown>>(
    `SELECT s.session_id, s.tenant_id, s.matter_id, s.member_id, s.user_id,
            s.working_copy_id, s.base_revision_id, s.base_ir_hash, s.edit_mode,
            s.commit_nonce, s.created_at, s.expires_at, s.revoked_at,
            s.nonce_consumed_at, s.nonce_payload_hash, s.nonce_result_body,
            s.nonce_consumed_kind,
            wc.base_revision_id AS wc_base_revision_id, wc.base_ir_hash AS wc_base_ir_hash,
            wc.edit_mode AS wc_edit_mode, wc.matter_id AS wc_matter_id,
            r.spec AS base_spec, r.ir_hash AS base_revision_ir_hash,
            r.matter_id AS revision_matter_id
       FROM patent.word_addin_sessions s
       JOIN patent.word_addin_working_copies wc ON wc.working_copy_id = s.working_copy_id
       JOIN patent.word_addin_revisions r ON r.revision_id = s.base_revision_id
      WHERE s.session_id = $1`,
    [sessionId],
  );
  const row = result.rows[0];
  if (!row) return { denied: wordFailure(404, "SESSION_UNAVAILABLE") };
  const matterId = row.matter_id as string;
  const wall = await client.query<{ denied: boolean }>(
    "SELECT patent.ethical_wall_denied($1, $2, $3) AS denied",
    [context.tenantId, matterId, context.userId],
  );
  if (wall.rows[0]?.denied === true) return { denied: wordFailure(403, "WALL_BLOCKED") };
  const member = await client.query<{ member_id: string }>(
    `SELECT member_id FROM patent.matter_members
      WHERE member_id = $1 AND tenant_id = $2 AND matter_id = $3 AND user_id = $4 AND revoked_at IS NULL`,
    [row.member_id, context.tenantId, matterId, context.userId],
  );
  if (!member.rows[0]) return { denied: wordFailure(403, "SESSION_BINDING_INVALID") };
  const baseSpec = row.base_spec as CanonicalSpec;
  const boundHash = row.base_ir_hash as string;
  let recomputed: string;
  try {
    recomputed = hashSpec(baseSpec);
  } catch {
    return { denied: wordFailure(403, "SESSION_BINDING_INVALID") };
  }
  const valid = (
    row.tenant_id === context.tenantId
    && row.user_id === context.userId
    && row.member_id === member.rows[0].member_id
    && row.wc_matter_id === matterId
    && row.revision_matter_id === matterId
    && row.wc_base_revision_id === row.base_revision_id
    && row.wc_base_ir_hash === boundHash
    && row.base_revision_ir_hash === boundHash
    && recomputed === boundHash
    && row.wc_edit_mode === row.edit_mode
  );
  if (!valid) return { denied: wordFailure(403, "SESSION_BINDING_INVALID") };
  const expiresAt = new Date(row.expires_at as string | Date);
  const revokedAt = row.revoked_at ? new Date(row.revoked_at as string | Date) : null;
  if (revokedAt || expiresAt.getTime() <= now.getTime()) {
    return { denied: wordFailure(403, "SESSION_EXPIRED") };
  }
  return {
    session: {
      sessionId: row.session_id as string,
      tenantId: row.tenant_id as string,
      matterId,
      memberId: row.member_id as string,
      userId: row.user_id as string,
      workingCopyId: row.working_copy_id as string,
      baseRevisionId: row.base_revision_id as string,
      baseIrHash: boundHash,
      editMode: row.edit_mode as WordEditMode,
      commitNonce: row.commit_nonce as string,
      createdAt: new Date(row.created_at as string | Date),
      expiresAt,
      revokedAt,
      nonceConsumedAt: row.nonce_consumed_at ? new Date(row.nonce_consumed_at as string | Date) : null,
      noncePayloadHash: (row.nonce_payload_hash as string | null) ?? null,
      nonceResultBody: row.nonce_result_body ?? null,
      nonceConsumedKind: (row.nonce_consumed_kind as string | null) ?? null,
      baseSpec,
    },
  };
}

function activeBlocksFromSpec(spec: CanonicalSpec): WordBlock[] {
  return spec.blocks.filter((block) => !block.tombstone);
}

function blocksSummary(spec: CanonicalSpec) {
  return activeBlocksFromSpec(spec).map((block) => ({
    id: block.id,
    kind: block.kind,
    section: block.section,
    slotKey: block.slotKey ?? null,
    numbering: block.numbering ?? null,
    text: block.kind === "table" ? null : block.text ?? null,
  }));
}

function parseEditMode(value: unknown, fallback: WordEditMode): WordEditMode | null {
  if (value === undefined || value === null) return fallback;
  return value === "phase2" || value === "phase3" ? value : null;
}

function toBufferPayload(input: unknown): Buffer | null {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input);
  if (typeof input === "string") {
    try {
      return Buffer.from(input, "base64");
    } catch {
      return null;
    }
  }
  if (isRecord(input) && typeof input.ooxml === "string") {
    try {
      return Buffer.from(input.ooxml, "base64");
    } catch {
      return null;
    }
  }
  if (isRecord(input) && (Buffer.isBuffer(input.ooxml) || input.ooxml instanceof Uint8Array)) {
    return Buffer.from(input.ooxml as Uint8Array);
  }
  if (isRecord(input) && typeof input.ooxmlBase64 === "string") {
    try {
      return Buffer.from(input.ooxmlBase64, "base64");
    } catch {
      return null;
    }
  }
  return null;
}

function serializeResolutionMap(value: unknown): ResolutionMap {
  if (!isRecord(value)) return {};
  return value as ResolutionMap;
}

async function studioWordSpec(client: PoolClient, matterId: string): Promise<WordSpecInput | null> {
  const result = await client.query<{
    title: string; assembly: Record<string, unknown>; claim_tree: unknown;
    document: Record<string, unknown> | null;
  }>(`SELECT m.title, sr.assembly, cr.claim_tree, kg.document
      FROM patent.matters m
      JOIN LATERAL (SELECT * FROM patent.spec_revisions WHERE matter_id = m.matter_id ORDER BY created_seq DESC LIMIT 1) sr ON true
      JOIN patent.claim_revisions cr ON cr.revision_id = sr.claim_revision_id AND cr.is_frozen
      LEFT JOIN patent.kg_export_state ks ON ks.matter_id = m.matter_id
      LEFT JOIN patent.kg_revisions kg ON kg.revision_id = ks.current_revision_id
     WHERE m.matter_id = $1`, [matterId]);
  const row = result.rows[0];
  if (!row || !row.document || !Array.isArray(row.assembly.sections)) return null;
  const tree = normalizeClaimTree(row.claim_tree);
  const kg = canonicalDisclosureKG(row.document).kg;
  const nodes = new Map(eligibleNodes(kg).map((node) => [node.id, node]));
  const sources = new Map(kg.sources.map((source) => [source.sourceId, source]));
  const claims = tree.claims.map((claim) => ({ number: claim.number, text: claim.text, elements: claim.elements.map((element, index) => ({ number: index + 1, text: element.text })) }));
  const description: NonNullable<WordSpecInput["description"]> = [];
  const abstract: NonNullable<WordSpecInput["abstract"]> = [];
  const provenance: NonNullable<WordSpecInput["provenance"]> = [];
  let sequence = 0;
  for (const section of row.assembly.sections) {
    if (!isRecord(section) || !Array.isArray(section.paragraphs)) continue;
    const slotKey = typeof section.slotId === "string" ? section.slotId : undefined;
    for (const paragraph of section.paragraphs) {
      if (!isRecord(paragraph) || typeof paragraph.text !== "string" || !paragraph.text.trim()) continue;
      const id = `P.${String(++sequence).padStart(4, "0")}`;
      const refs = Array.isArray(paragraph.evidenceRefs) ? paragraph.evidenceRefs.filter((ref): ref is string => typeof ref === "string" && nodes.has(ref)) : [];
      if (section.kind === "abstract") abstract.push({ id, text: paragraph.text, slotKey });
      else {
        const linked = tree.claims.flatMap((claim) => claim.elements.flatMap((element, index) =>
          element.kgNodeIds.some((ref) => refs.includes(ref)) ? [{ claim: `CL.${claim.number}`, element: `C${claim.number}.E${index + 1}` }] : []));
        description.push({ id, text: paragraph.text, slotKey, grounding: [...new Set(linked.map((link) => link.element))], claimRefs: [...new Set(linked.map((link) => link.claim))] });
      }
      for (const ref of new Set(refs)) {
        const node = nodes.get(ref)!;
        const source = node.anchor && sources.get(node.anchor.sourceId);
        const quote = node.anchor?.kind === "text" && source?.contentText
          ? source.contentText.slice(node.anchor.start, node.anchor.end) : node.description;
        if (!quote.trim()) continue;
        provenance.push({ anchorTag: id, sourceRef: source?.sourceId ?? ref, kgNodeId: ref, quote: quote.slice(0, 4000), eligible: true });
      }
    }
  }
  if (!description.length || !claims.length) return null;
  return { title: row.title, description, abstract, claims, provenance };
}

async function enqueueWordVerification(client: PoolClient, context: TenantContext, matterId: string, wordRevisionId: string, createdAt: Date) {
  const payload = JSON.stringify({ wordRevisionId, actorUserId: context.userId });
  await client.query("SAVEPOINT word_verify_enqueue");
  try {
    await client.query(
      "SELECT * FROM patent.enqueue_workflow_command($1, $2, $3, 'word_addin_sync', 1, 'patent-worker-v1', $4::jsonb, $5, $6)",
      [context.tenantId, matterId, wordRevisionId, payload, Buffer.byteLength(payload), createdAt.toISOString()],
    );
    await client.query("RELEASE SAVEPOINT word_verify_enqueue");
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT word_verify_enqueue");
    await client.query("RELEASE SAVEPOINT word_verify_enqueue");
    if (isRecord(error) && error.code === "55000") {
      // Another workflow command is already active on this matter; the revision is
      // already recorded as 'queued' in patent.word_addin_verification_queue and
      // will be drained by _workflow_word_addin_sync.
      return;
    }
    throw error;
  }
}

export function makeWordAddinOperations(pool: Pool, readIdentity: ReadIdentity, options: WordAddinOptions = {}) {
  const now = options.now ?? (() => new Date());
  const engine = options.engine ?? createPythonWordEngine({ workerDir: options.workerDir });
  const sessionTtlMs = options.sessionTtlMs ?? WORD_ADDIN_SESSION_TTL_MS;
  const resolveCipher = () => options.snapshotCipher ?? snapshotCipherFromEnv();

  const dbFailure = (label: string): Response => {
    process.stderr.write(`${label}\n`);
    return wordFailure(503, "SERVICE_UNAVAILABLE");
  };

  async function actor(): Promise<{ context: TenantContext } | { denied: Response }> {
    return readWordActorContext(pool, readIdentity, now);
  }

  async function insertWorkingCopyAndSession(
    client: PoolClient,
    context: TenantContext,
    membership: MatterMembership,
    input: {
      matterId: string;
      baseRevisionId: string;
      baseSpec: CanonicalSpec;
      baseIrHash: string;
      editMode: WordEditMode;
      annotations: Array<Record<string, unknown>>;
      findings: Array<Record<string, unknown>>;
      at: Date;
      workingCopyId?: string;
    },
  ): Promise<{ workingCopyId: string; sessionId: string; commitNonce: string; expiresAt: Date; sha256: string; opaqueIds: Record<string, string> }> {
    const workingCopyId = input.workingCopyId ?? randomUUID();
    const opaqueIds: Record<string, string> = {};
    for (const block of activeBlocksFromSpec(input.baseSpec)) {
      opaqueIds[block.id] = `op_${sha256Hex(`${workingCopyId}|${context.tenantId}|${input.matterId}|${block.id}`).slice(0, 24)}`;
    }
    const comments: Array<{ wordCommentId: string; anchorTag: string; author: string; body: string }> = [];
    let commentId = 1000;
    for (const finding of input.findings) {
      const status = String(finding.status ?? "open");
      comments.push({
        wordCommentId: String(commentId++),
        anchorTag: String(finding.anchor_tag),
        author: "Patent Studio",
        body: `[finding:${String(finding.finding_id)}] ${String(finding.message)}${status !== "open" ? ` [${status.toUpperCase()}]` : ""}`,
      });
    }
    for (const annotation of input.annotations) {
      const status = String(annotation.status ?? "open");
      comments.push({
        wordCommentId: String(commentId++),
        anchorTag: String(annotation.anchor_tag),
        author: "Patent Studio",
        body: `[annotation:${String(annotation.annotation_id)}] ${String(annotation.body)}${status !== "open" ? ` [${status.toUpperCase()}]` : ""}`,
      });
    }
    const rendered = await engine.renderWorkingCopy({
      spec: input.baseSpec,
      opaqueIds,
      comments,
    });
    const sha256 = sha256Hex(rendered.docx);
    await client.query(
      `INSERT INTO patent.word_addin_working_copies
         (working_copy_id, tenant_id, matter_id, base_revision_id, base_ir_hash, edit_mode,
          document, document_sha256, opaque_ids, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        workingCopyId, context.tenantId, input.matterId, input.baseRevisionId, input.baseIrHash,
        input.editMode, rendered.docx, sha256, JSON.stringify(opaqueIds), input.at.toISOString(),
      ],
    );
    const sessionId = randomUUID();
    const commitNonce = randomBytes(32).toString("base64url");
    const expiresAt = new Date(input.at.getTime() + sessionTtlMs);
    await client.query(
      `INSERT INTO patent.word_addin_sessions
         (session_id, tenant_id, matter_id, member_id, user_id, working_copy_id,
          base_revision_id, base_ir_hash, edit_mode, commit_nonce, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        sessionId, context.tenantId, input.matterId, membership.memberId, context.userId,
        workingCopyId, input.baseRevisionId, input.baseIrHash, input.editMode, commitNonce,
        input.at.toISOString(), expiresAt.toISOString(),
      ],
    );
    return { workingCopyId, sessionId, commitNonce, expiresAt, sha256, opaqueIds };
  }

  async function createBaselineRevision(
    client: PoolClient,
    context: TenantContext,
    matterId: string,
    built: ReturnType<typeof buildCanonicalSpec>,
    editMode: WordEditMode,
    membership: MatterMembership,
    at: Date,
  ): Promise<{ revisionId: string; irHash: string; revisionNumber: number }> {
    const revisionId = randomUUID();
    const irHash = hashSpec(built.spec);
    await client.query(
      `INSERT INTO patent.word_addin_revisions
         (revision_id, tenant_id, matter_id, parent_revision_id, rebased_from_revision_id,
          revision_number, revision_kind, edit_mode, spec, ir_hash, draft, verification_status,
          created_by_member_id, created_by_user_id, created_at)
       VALUES ($1, $2, $3, NULL, NULL, 1, 'BASELINE', $4, $5, $6, false, 'not_required', $7, $8, $9)`,
      [revisionId, context.tenantId, matterId, editMode, JSON.stringify(built.spec), irHash, membership.memberId, context.userId, at.toISOString()],
    );
    await client.query(
      `INSERT INTO patent.word_addin_revision_heads (tenant_id, matter_id, head_revision_id, updated_at)
       VALUES ($1, $2, $3, $4)`,
      [context.tenantId, matterId, revisionId, at.toISOString()],
    );
    for (const block of activeBlocksFromSpec(built.spec)) {
      await client.query(
        `INSERT INTO patent.word_addin_anchors
           (tenant_id, matter_id, anchor_tag, kind, status, first_revision_id, last_revision_id,
            split_from, merged_into, deleted_in_revision, updated_at)
         VALUES ($1, $2, $3, $4, 'active', $5, $5, NULL, NULL, NULL, $6)`,
        [context.tenantId, matterId, block.id, block.kind, revisionId, at.toISOString()],
      );
    }
    for (const finding of built.findings) {
      await client.query(
        `INSERT INTO patent.word_addin_findings
           (finding_id, tenant_id, matter_id, revision_id, anchor_tag, rule_id, severity, message,
            status, waiver_action_id, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'open', NULL, $9, $9)`,
        [finding.id, context.tenantId, matterId, revisionId, finding.anchorTag, finding.ruleId, finding.severity, finding.message, at.toISOString()],
      );
    }
    for (const item of built.provenance) {
      await client.query(
        `INSERT INTO patent.word_addin_provenance
           (provenance_id, tenant_id, matter_id, revision_id, anchor_tag, source_ref, kg_node_id,
            quote, eligible, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [item.id, context.tenantId, matterId, revisionId, item.anchorTag, item.sourceRef, item.kgNodeId, item.quote, item.eligible, at.toISOString()],
      );
    }
    for (const annotation of built.annotations) {
      await client.query(
        `INSERT INTO patent.word_addin_annotations
           (annotation_id, tenant_id, matter_id, revision_id, anchor_tag, finding_id, body,
            status, source, word_comment_id, created_by_user_id, waiver_action_id, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'open', 'canonical', NULL, $8, NULL, $9, $9)`,
        [
          annotation.id, context.tenantId, matterId, revisionId, annotation.anchorTag,
          annotation.findingId ?? null, annotation.body, context.userId, at.toISOString(),
        ],
      );
    }
    await recordAudit(client, {
      tenantId: context.tenantId,
      matterId,
      actorUserId: context.userId,
      eventType: "word_baseline_created",
      subjectId: revisionId,
      details: { editMode, blockCount: activeBlocksFromSpec(built.spec).length },
      createdAt: at,
    });
    return { revisionId, irHash, revisionNumber: 1 };
  }

  async function loadHead(client: PoolClient, tenantId: string, matterId: string, forUpdate = false) {
    const result = await client.query<Record<string, unknown>>(
      `SELECT h.head_revision_id, r.revision_number, r.spec, r.ir_hash, r.edit_mode
         FROM patent.word_addin_revision_heads h
         JOIN patent.word_addin_revisions r ON r.revision_id = h.head_revision_id
        WHERE h.tenant_id = $1 AND h.matter_id = $2${forUpdate ? " FOR UPDATE OF h" : ""}`,
      [tenantId, matterId],
    );
    return result.rows[0] ?? null;
  }

  async function loadAnchorMap(client: PoolClient, matterId: string) {
    const result = await client.query<{ anchor_tag: string; kind: string; status: string }>(
      "SELECT anchor_tag, kind, status FROM patent.word_addin_anchors WHERE matter_id = $1",
      [matterId],
    );
    const map = new Map<string, { kind: string; status: string }>();
    for (const row of result.rows) map.set(row.anchor_tag, { kind: row.kind, status: row.status });
    return map;
  }

  async function persistRawComments(
    client: PoolClient,
    input: {
      tenantId: string;
      matterId: string;
      revisionId: string;
      workingCopyId: string;
      userId: string;
      comments: WordCommentParsed[];
      at: Date;
    },
  ): Promise<number> {
    let count = 0;
    for (const comment of input.comments) {
      const wordId = String(comment.wordCommentId ?? "").trim();
      if (!wordId || wordId.length > 80) continue;
      const body = (String(comment.body ?? "").trim() || "(empty comment)").slice(0, 4000);
      const anchor = typeof comment.anchorTag === "string" && comment.anchorTag.trim()
        ? comment.anchorTag.trim().slice(0, 80) : null;
      const author = typeof comment.author === "string" && comment.author.trim()
        ? comment.author.trim().slice(0, 200) : input.userId;
      await client.query(
        `INSERT INTO patent.word_addin_comments
           (comment_row_id, tenant_id, matter_id, revision_id, working_copy_id, word_comment_id,
            anchor_tag, author_user_id, body, non_canonical, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, true, $10)
         ON CONFLICT (working_copy_id, word_comment_id)
         DO UPDATE SET anchor_tag = EXCLUDED.anchor_tag, author_user_id = EXCLUDED.author_user_id, body = EXCLUDED.body`,
        [
          randomUUID(), input.tenantId, input.matterId, input.revisionId, input.workingCopyId,
          wordId, anchor, author, body, input.at.toISOString(),
        ],
      );
      count += 1;
    }
    return count;
  }

  async function persistAnchors(
    client: PoolClient,
    input: {
      tenantId: string;
      matterId: string;
      baseRevisionId: string;
      newRevisionId: string;
      events: AnchorEvent[];
      existing: Map<string, { kind: string; status: string }>;
      at: Date;
    },
  ): Promise<void> {
    for (const event of input.events) {
      const existing = input.existing.get(event.anchorTag);
      if (event.action === "active") {
        if (existing && existing.status !== "active") {
          throw new WordEngineError("ANCHOR_REUSE", { anchorTag: event.anchorTag });
        }
        if (existing) {
          await client.query(
            `UPDATE patent.word_addin_anchors
                SET last_revision_id = $1, updated_at = $2
              WHERE matter_id = $3 AND anchor_tag = $4`,
            [input.newRevisionId, input.at.toISOString(), input.matterId, event.anchorTag],
          );
        } else {
          await client.query(
            `INSERT INTO patent.word_addin_anchors
               (tenant_id, matter_id, anchor_tag, kind, status, first_revision_id, last_revision_id,
                split_from, merged_into, deleted_in_revision, updated_at)
             VALUES ($1, $2, $3, $4, 'active', $5, $5, $6, NULL, NULL, $7)`,
            [
              input.tenantId, input.matterId, event.anchorTag, event.kind, input.newRevisionId,
              event.splitFrom ?? null, input.at.toISOString(),
            ],
          );
          input.existing.set(event.anchorTag, { kind: event.kind, status: "active" });
        }
      } else {
        const status = event.status ?? "deleted";
        if (existing && existing.status === "active") {
          await client.query(
            `UPDATE patent.word_addin_anchors
                SET status = $1, last_revision_id = $2, merged_into = $3,
                    deleted_in_revision = $4, updated_at = $5
              WHERE matter_id = $6 AND anchor_tag = $7`,
            [
              status, input.newRevisionId, event.mergedInto ?? null, input.newRevisionId,
              input.at.toISOString(), input.matterId, event.anchorTag,
            ],
          );
          input.existing.set(event.anchorTag, { kind: event.kind, status });
        } else if (existing) {
          await client.query(
            `UPDATE patent.word_addin_anchors
                SET last_revision_id = $1, updated_at = $2
              WHERE matter_id = $3 AND anchor_tag = $4`,
            [input.newRevisionId, input.at.toISOString(), input.matterId, event.anchorTag],
          );
        } else {
          await client.query(
            `INSERT INTO patent.word_addin_anchors
               (tenant_id, matter_id, anchor_tag, kind, status, first_revision_id, last_revision_id,
                split_from, merged_into, deleted_in_revision, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $7, $10)`,
            [
              input.tenantId, input.matterId, event.anchorTag, event.kind, status,
              input.baseRevisionId, input.newRevisionId, event.splitFrom ?? null,
              event.mergedInto ?? null, input.at.toISOString(),
            ],
          );
          input.existing.set(event.anchorTag, { kind: event.kind, status });
        }
      }
    }
  }

  async function persistClaimRevision(
    client: PoolClient,
    input: {
      tenantId: string;
      matterId: string;
      revisionId: string;
      newSpec: CanonicalSpec;
      impacted: SlotRecord[];
      retained: SlotRecord[];
      userId: string;
      at: Date;
    },
  ): Promise<{ claimRevisionId: string; claimRevisionNumber: number }> {
    const latest = await client.query<{ claim_revision_id: string; claim_revision_number: number }>(
      `SELECT claim_revision_id, claim_revision_number
         FROM patent.word_addin_claim_revisions
        WHERE matter_id = $1
        ORDER BY claim_revision_number DESC
        LIMIT 1`,
      [input.matterId],
    );
    const parent = latest.rows[0] ?? null;
    const claimRevisionNumber = (parent?.claim_revision_number ?? 0) + 1;
    const claimRevisionId = randomUUID();
    const claims = activeBlocksFromSpec(input.newSpec)
      .filter((block) => block.kind === "claim" || block.kind === "claim_element")
      .map((block) => ({
        id: block.id,
        kind: block.kind,
        text: block.text ?? "",
        claimNumber: block.kind === "claim" ? Number(block.id.replace(/^CL\./, "")) : undefined,
      }));
    await client.query(
      `INSERT INTO patent.word_addin_claim_revisions
         (claim_revision_id, tenant_id, matter_id, revision_id, parent_claim_revision_id,
          claim_revision_number, claims, freeze_status, impacted_slots, retained_slots,
          created_by_user_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'requires_refreeze', $8, $9, $10, $11)`,
      [
        claimRevisionId, input.tenantId, input.matterId, input.revisionId, parent?.claim_revision_id ?? null,
        claimRevisionNumber, JSON.stringify(claims), JSON.stringify(input.impacted),
        JSON.stringify(input.retained), input.userId, input.at.toISOString(),
      ],
    );
    const slotMap = new Map<string, SlotRecord & { status: "impacted" | "retained" }>();
    for (const slot of input.impacted) {
      slotMap.set(slot.slotKey, { ...slot, status: "impacted" });
    }
    for (const slot of input.retained) {
      if (!slotMap.has(slot.slotKey)) slotMap.set(slot.slotKey, { ...slot, status: "retained" });
    }
    for (const slot of slotMap.values()) {
      await client.query(
        `INSERT INTO patent.word_addin_revision_slots
           (tenant_id, matter_id, revision_id, slot_key, anchor_tag, status, reason, claim_refs)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          input.tenantId, input.matterId, input.revisionId, slot.slotKey, slot.anchorTag,
          slot.status, (slot.reason ?? (slot.status === "impacted" ? "claim_changed" : "unaffected")).slice(0, 200),
          JSON.stringify(slot.claimRefs ?? []),
        ],
      );
    }
    return { claimRevisionId, claimRevisionNumber };
  }

  async function checkBlockLocks(
    client: PoolClient,
    workingCopyId: string,
    changedAnchors: string[],
    session: BoundSession,
    at: Date,
  ): Promise<Response | null> {
    if (changedAnchors.length === 0) return null;
    const locks = await client.query<{
      anchor_tag: string;
      holder_member_id: string;
      holder_session_id: string;
      holder_user_id: string;
      expires_at: string | Date;
    }>(
      `SELECT anchor_tag, holder_member_id, holder_session_id, holder_user_id, expires_at
         FROM patent.word_addin_block_locks
        WHERE working_copy_id = $1 AND released_at IS NULL AND anchor_tag = ANY($2::text[])`,
      [workingCopyId, changedAnchors],
    );
    for (const lock of locks.rows) {
      if (new Date(lock.expires_at).getTime() > at.getTime() && lock.holder_session_id !== session.sessionId) {
        return wordFailure(409, "BLOCK_LOCKED", {
          anchorTag: lock.anchor_tag,
          holderMemberId: lock.holder_member_id,
          holderUserId: lock.holder_user_id,
          expiresAt: iso(lock.expires_at),
        });
      }
    }
    return null;
  }

  function mapFinding(row: Record<string, unknown>) {
    return {
      findingId: row.finding_id as string,
      revisionId: row.revision_id as string,
      anchorTag: row.anchor_tag as string,
      ruleId: row.rule_id as string,
      severity: row.severity as string,
      message: row.message as string,
      status: row.status as string,
      waiverActionId: (row.waiver_action_id as string | null) ?? null,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    };
  }

  function mapProvenance(row: Record<string, unknown>) {
    return {
      provenanceId: row.provenance_id as string,
      revisionId: row.revision_id as string,
      anchorTag: row.anchor_tag as string,
      sourceRef: row.source_ref as string,
      kgNodeId: row.kg_node_id as string,
      quote: row.quote as string,
      eligible: row.eligible as boolean,
      createdAt: iso(row.created_at),
    };
  }

  function mapAnnotation(row: Record<string, unknown>) {
    return {
      annotationId: row.annotation_id as string,
      revisionId: row.revision_id as string,
      anchorTag: row.anchor_tag as string,
      findingId: (row.finding_id as string | null) ?? null,
      body: row.body as string,
      status: row.status as string,
      source: row.source as string,
      wordCommentId: (row.word_comment_id as string | null) ?? null,
      createdByUserId: row.created_by_user_id as string,
      waiverActionId: (row.waiver_action_id as string | null) ?? null,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    };
  }

  return {
    async issueWorkingCopy(matterId: string, input: unknown): Promise<Response> {
      const actorResult = await actor();
      if ("denied" in actorResult) return actorResult.denied;
      if (!isUuid(matterId)) return wordFailure(404, "MATTER_NOT_FOUND");
      const { context } = actorResult;
      const body = isRecord(input) ? input : {};
      const baseRevisionInput = body.baseRevisionId;
      if (baseRevisionInput !== undefined && baseRevisionInput !== null && !isUuid(baseRevisionInput)) {
        return wordFailure(422, "INVALID_BASE_REVISION");
      }
      const requestedMode = body.editMode === undefined ? undefined : body.editMode;
      if (requestedMode !== undefined && requestedMode !== "phase2" && requestedMode !== "phase3") {
        return wordFailure(422, "INVALID_EDIT_MODE");
      }
      let built: ReturnType<typeof buildCanonicalSpec> | null = null;
      if (!baseRevisionInput) {
        const specInput = (isRecord(body.spec) ? body.spec : body) as WordSpecInput;
        const hasSpecFields = isRecord(body.spec) || body.title !== undefined || body.description !== undefined
          || body.claims !== undefined || body.abstract !== undefined;
        if (hasSpecFields) {
          try {
            built = buildCanonicalSpec(specInput);
          } catch (error) {
            return wordFailure(422, "INVALID_SPEC", { reason: error instanceof Error ? error.message : "invalid_spec" });
          }
        }
      }
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const memberResult = await requireMatterMembership(client, matterId, context, at);
          if ("denied" in memberResult) return memberResult.denied;
          const membership = memberResult.membership;
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`word-baseline:${matterId}`]);
          const head = await loadHead(client, context.tenantId, matterId);
          if (body.fromStudioDraft === true && !head && !baseRevisionInput) {
            const source = await studioWordSpec(client, matterId);
            if (!source) return wordFailure(409, "STUDIO_DRAFT_REQUIRED", { message: "Generate a grounded Studio draft from frozen claims first." });
            built = buildCanonicalSpec(source);
          }
          if (body.fromStudioDraft === true && head) return wordFailure(409, "WORD_REVIEW_ALREADY_STARTED", { message: "Use the latest Word review revision to continue the existing review." });
          let baseRevisionId: string;
          let baseSpec: CanonicalSpec;
          let baseIrHash: string;
          let revisionNumber: number;
          let editMode: WordEditMode;
          let findings: Array<Record<string, unknown>>;
          let provenance: Array<Record<string, unknown>>;
          let annotations: Array<Record<string, unknown>>;

          if (baseRevisionInput) {
            const revision = await client.query<Record<string, unknown>>(
              `SELECT revision_id, revision_number, spec, ir_hash, edit_mode
                 FROM patent.word_addin_revisions
                WHERE revision_id = $1 AND matter_id = $2`,
              [baseRevisionInput, matterId],
            );
            const row = revision.rows[0];
            if (!row) return wordFailure(404, "BASE_REVISION_NOT_FOUND");
            baseSpec = row.spec as CanonicalSpec;
            baseIrHash = row.ir_hash as string;
            if (hashSpec(baseSpec) !== baseIrHash) return wordFailure(503, "BASE_REVISION_INTEGRITY");
            baseRevisionId = row.revision_id as string;
            revisionNumber = row.revision_number as number;
            const resolvedMode = parseEditMode(requestedMode, row.edit_mode as WordEditMode);
            if (!resolvedMode) return wordFailure(422, "INVALID_EDIT_MODE");
            editMode = resolvedMode;
            findings = (await client.query(
              "SELECT * FROM patent.word_addin_findings WHERE revision_id = $1 ORDER BY created_at, finding_id",
              [baseRevisionId],
            )).rows;
            provenance = (await client.query(
              "SELECT * FROM patent.word_addin_provenance WHERE revision_id = $1 ORDER BY created_at, provenance_id",
              [baseRevisionId],
            )).rows;
            annotations = (await client.query(
              "SELECT * FROM patent.word_addin_annotations WHERE matter_id = $1 ORDER BY created_at, annotation_id",
              [matterId],
            )).rows;
          } else if (head) {
            baseSpec = head.spec as CanonicalSpec;
            baseRevisionId = head.head_revision_id as string;
            baseIrHash = head.ir_hash as string;
            if (hashSpec(baseSpec) !== baseIrHash) return wordFailure(503, "BASE_REVISION_INTEGRITY");
            revisionNumber = head.revision_number as number;
            const resolvedMode = parseEditMode(requestedMode, head.edit_mode as WordEditMode);
            if (!resolvedMode) return wordFailure(422, "INVALID_EDIT_MODE");
            editMode = resolvedMode;
            findings = (await client.query(
              "SELECT * FROM patent.word_addin_findings WHERE revision_id = $1 ORDER BY created_at, finding_id",
              [baseRevisionId],
            )).rows;
            provenance = (await client.query(
              "SELECT * FROM patent.word_addin_provenance WHERE revision_id = $1 ORDER BY created_at, provenance_id",
              [baseRevisionId],
            )).rows;
            annotations = (await client.query(
              "SELECT * FROM patent.word_addin_annotations WHERE matter_id = $1 ORDER BY created_at, annotation_id",
              [matterId],
            )).rows;
          } else {
            if (!built) {
              if (hasNoSpecShape(body)) return wordFailure(422, "INVALID_SPEC", { reason: "spec_required" });
              try {
                built = buildCanonicalSpec((isRecord(body.spec) ? body.spec : body) as WordSpecInput);
              } catch (error) {
                return wordFailure(422, "INVALID_SPEC", { reason: error instanceof Error ? error.message : "invalid_spec" });
              }
            }
            const resolvedMode = parseEditMode(requestedMode, "phase2");
            if (!resolvedMode) return wordFailure(422, "INVALID_EDIT_MODE");
            editMode = resolvedMode;
            const baseline = await createBaselineRevision(client, context, matterId, built, editMode, membership, at);
            baseSpec = built.spec;
            baseRevisionId = baseline.revisionId;
            baseIrHash = baseline.irHash;
            revisionNumber = baseline.revisionNumber;
            findings = (await client.query(
              "SELECT * FROM patent.word_addin_findings WHERE revision_id = $1 ORDER BY created_at, finding_id",
              [baseRevisionId],
            )).rows;
            provenance = (await client.query(
              "SELECT * FROM patent.word_addin_provenance WHERE revision_id = $1 ORDER BY created_at, provenance_id",
              [baseRevisionId],
            )).rows;
            annotations = (await client.query(
              "SELECT * FROM patent.word_addin_annotations WHERE matter_id = $1 ORDER BY created_at, annotation_id",
              [matterId],
            )).rows;
          }

          const issued = await insertWorkingCopyAndSession(client, context, membership, {
            matterId,
            baseRevisionId,
            baseSpec,
            baseIrHash,
            editMode,
            annotations,
            findings,
            at,
          });
          await recordAudit(client, {
            tenantId: context.tenantId,
            matterId,
            actorUserId: context.userId,
            eventType: "word_working_copy_issued",
            subjectId: issued.workingCopyId,
            details: {
              baseRevisionId,
              editMode,
              sessionId: issued.sessionId,
              findingsCount: findings.length,
              annotationsCount: annotations.length,
            },
            createdAt: at,
          });
          return wordReply({
            workingCopyId: issued.workingCopyId,
            sessionId: issued.sessionId,
            baseRevisionId,
            baseRevisionNumber: revisionNumber,
            baseIrHash,
            editMode,
            commitNonce: issued.commitNonce,
            documentSha256: issued.sha256,
            memberId: membership.memberId,
            expiresAt: issued.expiresAt.toISOString(),
            downloadUrl: `/api/word-addin/working-copies/${issued.workingCopyId}/document`,
            blocks: blocksSummary(baseSpec),
            findingsCount: findings.length,
            provenanceCount: provenance.length,
            annotationsCount: annotations.length,
          }, 201);
        });
      } catch (error) {
        if (error instanceof WordEngineError) {
          return wordFailure(error.httpStatus, error.code, { details: error.details });
        }
        return dbFailure("web.word_addin_issue_failed");
      }
    },

    async openSession(matterId: string, input: unknown): Promise<Response> {
      const body = isRecord(input) ? input : {};
      if (!body.workingCopyId) {
        return this.issueWorkingCopy(matterId, input);
      }
      const actorResult = await actor();
      if ("denied" in actorResult) return actorResult.denied;
      if (!isUuid(matterId)) return wordFailure(404, "MATTER_NOT_FOUND");
      if (!isUuid(body.workingCopyId)) return wordFailure(404, "WORKING_COPY_NOT_FOUND");
      const { context } = actorResult;
      if (body.editMode !== undefined && body.editMode !== "phase2" && body.editMode !== "phase3") {
        return wordFailure(422, "INVALID_EDIT_MODE");
      }
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const memberResult = await requireMatterMembership(client, matterId, context, at);
          if ("denied" in memberResult) return memberResult.denied;
          const membership = memberResult.membership;
          const result = await client.query<Record<string, unknown>>(
            `SELECT wc.working_copy_id, wc.matter_id, wc.base_revision_id, wc.base_ir_hash, wc.edit_mode,
                    r.spec, r.ir_hash, r.revision_number
               FROM patent.word_addin_working_copies wc
               JOIN patent.word_addin_revisions r ON r.revision_id = wc.base_revision_id
              WHERE wc.working_copy_id = $1 AND wc.matter_id = $2`,
            [body.workingCopyId, matterId],
          );
          const row = result.rows[0];
          if (!row) return wordFailure(404, "WORKING_COPY_NOT_FOUND");
          if (body.editMode !== undefined && body.editMode !== row.edit_mode) {
            return wordFailure(422, "EDIT_MODE_MISMATCH");
          }
          const baseSpec = row.spec as CanonicalSpec;
          const baseIrHash = row.base_ir_hash as string;
          if (row.ir_hash !== baseIrHash || hashSpec(baseSpec) !== baseIrHash) {
            return wordFailure(503, "BASE_REVISION_INTEGRITY");
          }
          const sessionId = randomUUID();
          const commitNonce = randomBytes(32).toString("base64url");
          const expiresAt = new Date(at.getTime() + sessionTtlMs);
          await client.query(
            `INSERT INTO patent.word_addin_sessions
               (session_id, tenant_id, matter_id, member_id, user_id, working_copy_id,
                base_revision_id, base_ir_hash, edit_mode, commit_nonce, created_at, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
            [
              sessionId, context.tenantId, matterId, membership.memberId, context.userId,
              body.workingCopyId, row.base_revision_id, baseIrHash, row.edit_mode, commitNonce,
              at.toISOString(), expiresAt.toISOString(),
            ],
          );
          await recordAudit(client, {
            tenantId: context.tenantId,
            matterId,
            actorUserId: context.userId,
            eventType: "word_session_opened",
            subjectId: sessionId,
            details: { workingCopyId: body.workingCopyId, baseRevisionId: row.base_revision_id },
            createdAt: at,
          });
          return wordReply({
            workingCopyId: row.working_copy_id,
            sessionId,
            baseRevisionId: row.base_revision_id,
            baseRevisionNumber: row.revision_number,
            baseIrHash,
            editMode: row.edit_mode,
            commitNonce,
            memberId: membership.memberId,
            expiresAt: expiresAt.toISOString(),
            downloadUrl: `/api/word-addin/working-copies/${String(row.working_copy_id)}/document`,
            blocks: blocksSummary(baseSpec),
          }, 201);
        });
      } catch {
        return dbFailure("web.word_addin_open_session_failed");
      }
    },

    async downloadWorkingCopy(workingCopyId: string): Promise<Response> {
      const actorResult = await actor();
      if ("denied" in actorResult) return actorResult.denied;
      if (!isUuid(workingCopyId)) return wordFailure(404, "WORKING_COPY_NOT_FOUND");
      const { context } = actorResult;
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const result = await client.query<{ document: Buffer; document_sha256: string }>(
            "SELECT document, document_sha256 FROM patent.word_addin_working_copies WHERE working_copy_id = $1",
            [workingCopyId],
          );
          const row = result.rows[0];
          if (!row) return wordFailure(404, "WORKING_COPY_NOT_FOUND");
          const bytes = Buffer.from(row.document);
          if (sha256Hex(bytes) !== row.document_sha256) return wordFailure(503, "WORKING_COPY_INTEGRITY");
          return new Response(new Uint8Array(bytes), {
            status: 200,
            headers: {
              "content-type": WORD_REVIEW_MIME,
              "content-disposition": `attachment; filename="${WORD_REVIEW_FILENAME}"`,
              "cache-control": "private, no-store",
              "x-content-type-options": "nosniff",
            },
          });
        });
      } catch {
        return dbFailure("web.word_addin_download_failed");
      }
    },

    async getSession(sessionId: string): Promise<Response> {
      const actorResult = await actor();
      if ("denied" in actorResult) return actorResult.denied;
      if (!isUuid(sessionId)) return wordFailure(404, "SESSION_UNAVAILABLE");
      const { context } = actorResult;
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const bound = await loadBoundSession(client, sessionId, context, at);
          if ("denied" in bound) return bound.denied;
          const { session } = bound;
          return wordReply({
            sessionId: session.sessionId,
            matterId: session.matterId,
            workingCopyId: session.workingCopyId,
            baseRevisionId: session.baseRevisionId,
            baseIrHash: session.baseIrHash,
            editMode: session.editMode,
            memberId: session.memberId,
            expiresAt: session.expiresAt.toISOString(),
            onlineOnly: true,
            blocks: blocksSummary(session.baseSpec),
          }, 200);
        });
      } catch {
        return dbFailure("web.word_addin_session_failed");
      }
    },

    async listFindings(sessionId: string): Promise<Response> {
      const actorResult = await actor();
      if ("denied" in actorResult) return actorResult.denied;
      if (!isUuid(sessionId)) return wordFailure(404, "SESSION_UNAVAILABLE");
      const { context } = actorResult;
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const bound = await loadBoundSession(client, sessionId, context, at);
          if ("denied" in bound) return bound.denied;
          const rows = await client.query(
            `SELECT * FROM patent.word_addin_findings
              WHERE revision_id = $1 ORDER BY created_at, finding_id`,
            [bound.session.baseRevisionId],
          );
          return wordReply(rows.rows.map(mapFinding), 200);
        });
      } catch {
        return dbFailure("web.word_addin_findings_failed");
      }
    },

    async listProvenance(sessionId: string): Promise<Response> {
      const actorResult = await actor();
      if ("denied" in actorResult) return actorResult.denied;
      if (!isUuid(sessionId)) return wordFailure(404, "SESSION_UNAVAILABLE");
      const { context } = actorResult;
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const bound = await loadBoundSession(client, sessionId, context, at);
          if ("denied" in bound) return bound.denied;
          const rows = await client.query(
            `SELECT * FROM patent.word_addin_provenance
              WHERE revision_id = $1 ORDER BY created_at, provenance_id`,
            [bound.session.baseRevisionId],
          );
          return wordReply(rows.rows.map(mapProvenance), 200);
        });
      } catch {
        return dbFailure("web.word_addin_provenance_failed");
      }
    },

    async sync(sessionId: string, input: unknown): Promise<Response> {
      const actorResult = await actor();
      if ("denied" in actorResult) return actorResult.denied;
      if (!isUuid(sessionId)) return wordFailure(404, "SESSION_UNAVAILABLE");
      const { context } = actorResult;
      const body = isRecord(input) ? input : {};
      if (typeof body.commitNonce !== "string" || !body.commitNonce) {
        return wordFailure(422, "COMMIT_NONCE_REQUIRED");
      }
      const ooxml = toBufferPayload(body.ooxml !== undefined ? body : body.ooxmlBase64 !== undefined ? { ooxmlBase64: body.ooxmlBase64 } : body);
      if (!ooxml) return wordFailure(422, "OOXML_REQUIRED");
      if (ooxml.length > WORD_ADDIN_MAX_OOXML_BYTES) {
        return wordFailure(413, "PAYLOAD_TOO_LARGE", { byteSize: ooxml.length, limit: WORD_ADDIN_MAX_OOXML_BYTES });
      }
      const ooxmlSha = sha256Hex(ooxml);
      const resolutionMap = serializeResolutionMap(body.resolutionMap);
      const requestHash = sha256Hex(stableStringify({ ooxmlSha256: ooxmlSha, resolutionMap }));
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const bound = await loadBoundSession(client, sessionId, context, at);
          if ("denied" in bound) return bound.denied;
          const { session } = bound;
          if (body.commitNonce !== session.commitNonce) {
            return wordFailure(403, "COMMIT_NONCE_INVALID");
          }
          if (body.baseRevisionId !== undefined && body.baseRevisionId !== session.baseRevisionId) {
            return wordFailure(409, "REVISION_STALE", {
              baseRevisionId: session.baseRevisionId,
              suppliedBaseRevisionId: body.baseRevisionId,
            });
          }
          if (session.nonceConsumedAt) {
            if (session.noncePayloadHash === requestHash) {
              return wordReply(session.nonceResultBody, 200);
            }
            return wordFailure(409, "COMMIT_NONCE_REUSED");
          }
          const head = await loadHead(client, context.tenantId, session.matterId, true);
          if (!head) return wordFailure(409, "REVISION_STALE", { baseRevisionId: session.baseRevisionId });
          if ((head.head_revision_id as string) !== session.baseRevisionId) {
            return wordFailure(409, "REVISION_STALE", {
              baseRevisionId: session.baseRevisionId,
              currentRevisionId: head.head_revision_id,
            });
          }
          const cipher = resolveCipher();
          if (!cipher) return wordFailure(503, "SNAPSHOT_KEY_UNAVAILABLE");
          const anchors = await loadAnchorMap(client, session.matterId);
          const knownAnchors = [...anchors.keys()];
          const newRevisionId = randomUUID();
          const engineResult = await engine.analyzeSync({
            baseSpec: session.baseSpec,
            ooxml,
            userId: session.userId,
            editMode: session.editMode,
            resolutionMap,
            pendingRevisionId: newRevisionId,
            knownAnchors,
          });
          if (!engineResult.ok) {
            if (engineResult.outcome === "SYNC_NEEDS_RESOLUTION" || engineResult.code === "SYNC_NEEDS_RESOLUTION") {
              return wordFailure(422, "SYNC_NEEDS_RESOLUTION", {
                outcome: "SYNC_NEEDS_RESOLUTION",
                resolutionRequired: engineResult.details ?? {},
              });
            }
            return wordFailure(engineResult.httpStatus ?? 422, engineResult.code ?? "SYNC_REJECTED", {
              outcome: "SYNC_REJECTED",
              message: engineResult.message,
              details: engineResult.details ?? {},
            });
          }
          if (engineResult.noContentChange || !engineResult.contentChanged) {
            const commentCount = await persistRawComments(client, {
              tenantId: context.tenantId,
              matterId: session.matterId,
              revisionId: session.baseRevisionId,
              workingCopyId: session.workingCopyId,
              userId: session.userId,
              comments: engineResult.comments,
              at,
            });
            const resultBody = {
              outcome: "NO_CONTENT_CHANGE",
              sessionId: session.sessionId,
              baseRevisionId: session.baseRevisionId,
              commentCount,
              snapshotCreated: false,
            };
            // No revision is committed, so the single-use commit nonce remains
            // available for a subsequent real tracked-change submission.
            return wordReply(resultBody, 200);
          }
          if (!engineResult.newSpec || !engineResult.irHash) {
            return wordFailure(422, "SYNC_REJECTED", { outcome: "SYNC_REJECTED" });
          }
          const newSpecHash = hashSpec(engineResult.newSpec);
          if (newSpecHash !== engineResult.irHash) {
            return wordFailure(503, "ENGINE_INTEGRITY");
          }
          const lockFailure = await checkBlockLocks(client, session.workingCopyId, engineResult.changedAnchors, session, at);
          if (lockFailure) return lockFailure;

          const headRow = await client.query<{ revision_number: number }>(
            "SELECT revision_number FROM patent.word_addin_revisions WHERE revision_id = $1",
            [session.baseRevisionId],
          );
          const revisionNumber = (headRow.rows[0]?.revision_number ?? 0) + 1;
          await client.query(
            `INSERT INTO patent.word_addin_revisions
               (revision_id, tenant_id, matter_id, parent_revision_id, rebased_from_revision_id,
                revision_number, revision_kind, edit_mode, spec, ir_hash, draft, verification_status,
                created_by_member_id, created_by_user_id, created_at)
             VALUES ($1, $2, $3, $4, NULL, $5, 'WORD_ADDIN_SYNC', $6, $7, $8, true, 'queued', $9, $10, $11)`,
            [
              newRevisionId, context.tenantId, session.matterId, session.baseRevisionId,
              revisionNumber, session.editMode, JSON.stringify(engineResult.newSpec), newSpecHash,
              session.memberId, session.userId, at.toISOString(),
            ],
          );
          const snapshotId = randomUUID();
          const encrypted = cipher.encrypt({
            tenantId: context.tenantId,
            matterId: session.matterId,
            recordId: snapshotId,
            plaintext: ooxml,
          });
          await client.query(
            `INSERT INTO patent.word_addin_snapshots
               (snapshot_id, tenant_id, matter_id, revision_id, working_copy_id, session_id,
                member_id, user_id, raw_sha256, byte_size, iv, tag, ciphertext, algorithm,
                snapshot_kind, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'aes-256-gcm', 'accepted', $14)`,
            [
              snapshotId, context.tenantId, session.matterId, newRevisionId, session.workingCopyId,
              session.sessionId, session.memberId, session.userId, ooxmlSha, ooxml.length,
              encrypted.iv, encrypted.tag, encrypted.ciphertext, at.toISOString(),
            ],
          );
          await persistAnchors(client, {
            tenantId: context.tenantId,
            matterId: session.matterId,
            baseRevisionId: session.baseRevisionId,
            newRevisionId,
            events: engineResult.anchorEvents,
            existing: anchors,
            at,
          });
          let claimRevision: { claimRevisionId: string; claimRevisionNumber: number } | null = null;
          if (engineResult.claimChanged) {
            claimRevision = await persistClaimRevision(client, {
              tenantId: context.tenantId,
              matterId: session.matterId,
              revisionId: newRevisionId,
              newSpec: engineResult.newSpec,
              impacted: engineResult.impactedSlots,
              retained: engineResult.retainedSlots,
              userId: session.userId,
              at,
            });
          }
          const verificationJobId = randomUUID();
          await client.query(
            `INSERT INTO patent.word_addin_verification_queue
               (job_id, tenant_id, matter_id, revision_id, working_copy_id, trigger_kind,
                stages, impacted_slots, status, created_at)
             VALUES ($1, $2, $3, $4, $5, 'WORD_ADDIN_SYNC', $6, $7, 'queued', $8)`,
            [
              verificationJobId, context.tenantId, session.matterId, newRevisionId,
              session.workingCopyId, JSON.stringify(["L1", "L2"]),
              JSON.stringify(engineResult.impactedSlots), at.toISOString(),
            ],
          );
          await enqueueWordVerification(client, context, session.matterId, newRevisionId, at);
          const commentCount = await persistRawComments(client, {
            tenantId: context.tenantId,
            matterId: session.matterId,
            revisionId: newRevisionId,
            workingCopyId: session.workingCopyId,
            userId: session.userId,
            comments: engineResult.comments,
            at,
          });
          await client.query(
            `UPDATE patent.word_addin_revision_heads
                SET head_revision_id = $1, updated_at = $2
              WHERE tenant_id = $3 AND matter_id = $4`,
            [newRevisionId, at.toISOString(), context.tenantId, session.matterId],
          );
          const resultBody = {
            outcome: "SYNCED",
            sessionId: session.sessionId,
            revisionId: newRevisionId,
            revisionKind: "WORD_ADDIN_SYNC",
            revisionNumber,
            parentRevisionId: session.baseRevisionId,
            baseRevisionId: newRevisionId,
            irHash: newSpecHash,
            editMode: session.editMode,
            snapshotId,
            verificationJobId,
            verificationStages: ["L1", "L2"],
            changedAnchors: engineResult.changedAnchors,
            changedBlockCount: engineResult.changedAnchors.length,
            commentCount,
            claimRevisionId: claimRevision?.claimRevisionId ?? null,
            claimRevisionNumber: claimRevision?.claimRevisionNumber ?? null,
            impactedSlots: engineResult.impactedSlots,
            retainedSlots: engineResult.retainedSlots,
            anchors: engineResult.anchorEvents.map((event) => ({
              anchorTag: event.anchorTag,
              action: event.action,
              kind: event.kind,
              status: event.status ?? null,
              splitFrom: event.splitFrom ?? null,
              mergedInto: event.mergedInto ?? null,
              deletedInRevision: event.deletedInRevision ?? null,
            })),
          };
          await client.query(
            `UPDATE patent.word_addin_sessions
                SET nonce_consumed_at = $1, nonce_payload_hash = $2,
                    nonce_result_revision_id = $3, nonce_result_body = $4,
                    nonce_consumed_kind = 'SYNCED'
              WHERE session_id = $5`,
            [
              at.toISOString(), requestHash, newRevisionId, JSON.stringify(resultBody), session.sessionId,
            ],
          );
          await recordAudit(client, {
            tenantId: context.tenantId,
            matterId: session.matterId,
            actorUserId: session.userId,
            eventType: "word_addin_sync_accepted",
            subjectId: newRevisionId,
            details: {
              snapshotId,
              verificationJobId,
              claimRevisionId: claimRevision?.claimRevisionId ?? null,
              changedBlockCount: engineResult.changedAnchors.length,
            },
            createdAt: at,
          });
          return wordReply(resultBody, 200);
        });
      } catch (error) {
        if (error instanceof WordEngineError) {
          return wordFailure(error.httpStatus, error.code, { details: error.details });
        }
        return dbFailure("web.word_addin_sync_failed");
      }
    },

    async rebase(sessionId: string, input: unknown): Promise<Response> {
      const actorResult = await actor();
      if ("denied" in actorResult) return actorResult.denied;
      if (!isUuid(sessionId)) return wordFailure(404, "SESSION_UNAVAILABLE");
      const { context } = actorResult;
      const body = isRecord(input) ? input : {};
      if (typeof body.commitNonce !== "string" || !body.commitNonce) {
        return wordFailure(422, "COMMIT_NONCE_REQUIRED");
      }
      const ooxml = toBufferPayload(body.ooxml !== undefined ? body : body.ooxmlBase64 !== undefined ? { ooxmlBase64: body.ooxmlBase64 } : body);
      if (!ooxml) return wordFailure(422, "OOXML_REQUIRED");
      if (ooxml.length > WORD_ADDIN_MAX_OOXML_BYTES) {
        return wordFailure(413, "PAYLOAD_TOO_LARGE", { byteSize: ooxml.length, limit: WORD_ADDIN_MAX_OOXML_BYTES });
      }
      const ooxmlSha = sha256Hex(ooxml);
      const resolutionMap = serializeResolutionMap(body.resolutionMap);
      const requestHash = sha256Hex(stableStringify({ action: "rebase", ooxmlSha256: ooxmlSha, resolutionMap }));
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const bound = await loadBoundSession(client, sessionId, context, at);
          if ("denied" in bound) return bound.denied;
          const { session } = bound;
          if (body.commitNonce !== session.commitNonce) return wordFailure(403, "COMMIT_NONCE_INVALID");
          if (body.baseRevisionId !== undefined && body.baseRevisionId !== session.baseRevisionId) {
            return wordFailure(409, "REVISION_STALE", { baseRevisionId: session.baseRevisionId });
          }
          if (session.nonceConsumedAt) {
            if (session.noncePayloadHash === requestHash) return wordReply(session.nonceResultBody, 200);
            return wordFailure(409, "COMMIT_NONCE_REUSED");
          }
          const head = await loadHead(client, context.tenantId, session.matterId, true);
          if (!head) return wordFailure(409, "REVISION_STALE", { baseRevisionId: session.baseRevisionId });
          const headRevisionId = head.head_revision_id as string;
          const headSpec = head.spec as CanonicalSpec;
          if (hashSpec(headSpec) !== head.ir_hash) return wordFailure(503, "BASE_REVISION_INTEGRITY");
          const cipher = resolveCipher();
          if (!cipher) return wordFailure(503, "SNAPSHOT_KEY_UNAVAILABLE");
          const anchors = await loadAnchorMap(client, session.matterId);
          const newRevisionId = randomUUID();
          const engineResult = await engine.rebaseSync({
            oldBaseSpec: session.baseSpec,
            headSpec,
            ooxml,
            userId: session.userId,
            editMode: session.editMode,
            resolutionMap,
            pendingRevisionId: newRevisionId,
            knownAnchors: [...anchors.keys()],
            headRevisionId,
          });
          if (!engineResult.ok) {
            if (engineResult.outcome === "SYNC_NEEDS_RESOLUTION" || engineResult.code === "SYNC_NEEDS_RESOLUTION") {
              return wordFailure(422, "SYNC_NEEDS_RESOLUTION", {
                outcome: "SYNC_NEEDS_RESOLUTION",
                code: "REBASE_CONFLICT",
                conflicts: engineResult.details?.conflicts ?? engineResult.conflicts ?? [],
                resolutionRequired: engineResult.details ?? {},
              });
            }
            return wordFailure(engineResult.httpStatus ?? 422, engineResult.code ?? "SYNC_REJECTED", {
              outcome: "SYNC_REJECTED",
              message: engineResult.message,
              details: engineResult.details ?? {},
            });
          }
          if (engineResult.noContentChange || !engineResult.contentChanged) {
            const resultBody = {
              outcome: "NO_CONTENT_CHANGE",
              sessionId: session.sessionId,
              baseRevisionId: session.baseRevisionId,
              headRevisionId,
              snapshotCreated: false,
            };
            return wordReply(resultBody, 200);
          }
          if (!engineResult.newSpec || !engineResult.irHash || !engineResult.rebasedOoxml) {
            return wordFailure(422, "SYNC_REJECTED", { outcome: "SYNC_REJECTED" });
          }
          const newSpecHash = hashSpec(engineResult.newSpec);
          if (newSpecHash !== engineResult.irHash) return wordFailure(503, "ENGINE_INTEGRITY");
          const lockFailure = await checkBlockLocks(client, session.workingCopyId, engineResult.changedAnchors, session, at);
          if (lockFailure) return lockFailure;
          const headRevision = await client.query<{ revision_number: number }>(
            "SELECT revision_number FROM patent.word_addin_revisions WHERE revision_id = $1",
            [headRevisionId],
          );
          const revisionNumber = (headRevision.rows[0]?.revision_number ?? 0) + 1;
          await client.query(
            `INSERT INTO patent.word_addin_revisions
               (revision_id, tenant_id, matter_id, parent_revision_id, rebased_from_revision_id,
                revision_number, revision_kind, edit_mode, spec, ir_hash, draft, verification_status,
                created_by_member_id, created_by_user_id, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, 'WORD_ADDIN_SYNC', $7, $8, $9, true, 'queued', $10, $11, $12)`,
            [
              newRevisionId, context.tenantId, session.matterId, headRevisionId,
              session.baseRevisionId, revisionNumber, session.editMode, JSON.stringify(engineResult.newSpec),
              newSpecHash, session.memberId, session.userId, at.toISOString(),
            ],
          );
          const snapshotId = randomUUID();
          const encrypted = cipher.encrypt({
            tenantId: context.tenantId,
            matterId: session.matterId,
            recordId: snapshotId,
            plaintext: engineResult.rebasedOoxml,
          });
          await client.query(
            `INSERT INTO patent.word_addin_snapshots
               (snapshot_id, tenant_id, matter_id, revision_id, working_copy_id, session_id,
                member_id, user_id, raw_sha256, byte_size, iv, tag, ciphertext, algorithm,
                snapshot_kind, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'aes-256-gcm', 'rebased', $14)`,
            [
              snapshotId, context.tenantId, session.matterId, newRevisionId, session.workingCopyId,
              session.sessionId, session.memberId, session.userId, sha256Hex(engineResult.rebasedOoxml),
              engineResult.rebasedOoxml.length, encrypted.iv, encrypted.tag, encrypted.ciphertext,
              at.toISOString(),
            ],
          );
          await persistAnchors(client, {
            tenantId: context.tenantId,
            matterId: session.matterId,
            baseRevisionId: session.baseRevisionId,
            newRevisionId,
            events: engineResult.anchorEvents,
            existing: anchors,
            at,
          });
          let claimRevision: { claimRevisionId: string; claimRevisionNumber: number } | null = null;
          if (engineResult.claimChanged) {
            claimRevision = await persistClaimRevision(client, {
              tenantId: context.tenantId,
              matterId: session.matterId,
              revisionId: newRevisionId,
              newSpec: engineResult.newSpec,
              impacted: engineResult.impactedSlots,
              retained: engineResult.retainedSlots,
              userId: session.userId,
              at,
            });
          }
          const verificationJobId = randomUUID();
          await client.query(
            `INSERT INTO patent.word_addin_verification_queue
               (job_id, tenant_id, matter_id, revision_id, working_copy_id, trigger_kind,
                stages, impacted_slots, status, created_at)
             VALUES ($1, $2, $3, $4, $5, 'WORD_ADDIN_REBASE', $6, $7, 'queued', $8)`,
            [
              verificationJobId, context.tenantId, session.matterId, newRevisionId,
              session.workingCopyId, JSON.stringify(["L1", "L2"]),
              JSON.stringify(engineResult.impactedSlots), at.toISOString(),
            ],
          );
          await enqueueWordVerification(client, context, session.matterId, newRevisionId, at);
          const commentCount = await persistRawComments(client, {
            tenantId: context.tenantId,
            matterId: session.matterId,
            revisionId: newRevisionId,
            workingCopyId: session.workingCopyId,
            userId: session.userId,
            comments: engineResult.comments,
            at,
          });
          const rebaseId = randomUUID();
          await client.query(
            `INSERT INTO patent.word_addin_rebase_events
               (rebase_id, tenant_id, matter_id, session_id, member_id, user_id,
                stale_base_revision_id, head_revision_id, result_revision_id, resolution_map, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
            [
              rebaseId, context.tenantId, session.matterId, session.sessionId, session.memberId,
              session.userId, session.baseRevisionId, headRevisionId, newRevisionId,
              JSON.stringify(resolutionMap), at.toISOString(),
            ],
          );
          await client.query(
            `UPDATE patent.word_addin_revision_heads
                SET head_revision_id = $1, updated_at = $2
              WHERE tenant_id = $3 AND matter_id = $4`,
            [newRevisionId, at.toISOString(), context.tenantId, session.matterId],
          );
          const resultBody = {
            outcome: "SYNCED",
            sessionId: session.sessionId,
            revisionId: newRevisionId,
            revisionKind: "WORD_ADDIN_SYNC",
            revisionNumber,
            parentRevisionId: headRevisionId,
            rebasedFromRevisionId: session.baseRevisionId,
            rebasedOntoRevisionId: headRevisionId,
            baseRevisionId: newRevisionId,
            irHash: newSpecHash,
            editMode: session.editMode,
            snapshotId,
            rebaseId,
            verificationJobId,
            verificationStages: ["L1", "L2"],
            changedAnchors: engineResult.changedAnchors,
            commentCount,
            claimRevisionId: claimRevision?.claimRevisionId ?? null,
            claimRevisionNumber: claimRevision?.claimRevisionNumber ?? null,
            impactedSlots: engineResult.impactedSlots,
            retainedSlots: engineResult.retainedSlots,
            anchors: engineResult.anchorEvents.map((event) => ({
              anchorTag: event.anchorTag,
              action: event.action,
              kind: event.kind,
              status: event.status ?? null,
              splitFrom: event.splitFrom ?? null,
              mergedInto: event.mergedInto ?? null,
              deletedInRevision: event.deletedInRevision ?? null,
            })),
          };
          await client.query(
            `UPDATE patent.word_addin_sessions
                SET nonce_consumed_at = $1, nonce_payload_hash = $2,
                    nonce_result_revision_id = $3, nonce_result_body = $4,
                    nonce_consumed_kind = 'REBASE'
              WHERE session_id = $5`,
            [at.toISOString(), requestHash, newRevisionId, JSON.stringify(resultBody), session.sessionId],
          );
          await recordAudit(client, {
            tenantId: context.tenantId,
            matterId: session.matterId,
            actorUserId: session.userId,
            eventType: "word_addin_rebase_accepted",
            subjectId: newRevisionId,
            details: { rebaseId, snapshotId, headRevisionId, baseRevisionId: session.baseRevisionId },
            createdAt: at,
          });
          return wordReply(resultBody, 200);
        });
      } catch (error) {
        if (error instanceof WordEngineError) {
          return wordFailure(error.httpStatus, error.code, { details: error.details });
        }
        return dbFailure("web.word_addin_rebase_failed");
      }
    },

    async readSnapshot(revisionId: string): Promise<Response> {
      const actorResult = await actor();
      if ("denied" in actorResult) return actorResult.denied;
      if (!isUuid(revisionId)) return wordFailure(404, "SNAPSHOT_NOT_FOUND");
      const { context } = actorResult;
      const at = now();
      const cipher = resolveCipher();
      if (!cipher) return wordFailure(503, "SNAPSHOT_KEY_UNAVAILABLE");
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const result = await client.query<Record<string, unknown>>(
            `SELECT snapshot_id, tenant_id, matter_id, revision_id, raw_sha256,
                    iv, tag, ciphertext
               FROM patent.word_addin_snapshots
              WHERE revision_id = $1
              ORDER BY created_at DESC, snapshot_id DESC
              LIMIT 1`,
            [revisionId],
          );
          const row = result.rows[0];
          if (!row) return wordFailure(404, "SNAPSHOT_NOT_FOUND");
          let plaintext: Buffer;
          try {
            plaintext = cipher.decrypt({
              tenantId: row.tenant_id as string,
              matterId: row.matter_id as string,
              recordId: row.snapshot_id as string,
              iv: Buffer.from(row.iv as Buffer),
              tag: Buffer.from(row.tag as Buffer),
              ciphertext: Buffer.from(row.ciphertext as Buffer),
            });
          } catch {
            return wordFailure(500, "SNAPSHOT_DECRYPT_FAILED");
          }
          if (sha256Hex(plaintext) !== row.raw_sha256) return wordFailure(500, "SNAPSHOT_INTEGRITY");
          return new Response(new Uint8Array(plaintext), {
            status: 200,
            headers: {
              "content-type": WORD_REVIEW_MIME,
              "content-disposition": `attachment; filename="snapshot.docx"`,
              "cache-control": "private, no-store",
              "x-content-type-options": "nosniff",
            },
          });
        });
      } catch {
        return dbFailure("web.word_addin_snapshot_failed");
      }
    },

    async createAnnotation(matterId: string, input: unknown): Promise<Response> {
      const actorResult = await actor();
      if ("denied" in actorResult) return actorResult.denied;
      if (!isUuid(matterId)) return wordFailure(404, "MATTER_NOT_FOUND");
      const { context } = actorResult;
      const body = isRecord(input) ? input : {};
      if (!isNonEmptyString(body.anchorTag, 80)) return wordFailure(422, "INVALID_ANCHOR");
      if (!isNonEmptyString(body.body, 4000)) return wordFailure(422, "ANNOTATION_BODY_REQUIRED");
      if (body.findingId !== undefined && body.findingId !== null && !isUuid(body.findingId)) {
        return wordFailure(422, "INVALID_FINDING");
      }
      const findingId = body.findingId === undefined || body.findingId === null ? null : body.findingId;
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const memberResult = await requireMatterMembership(client, matterId, context, at);
          if ("denied" in memberResult) return memberResult.denied;
          const head = await loadHead(client, context.tenantId, matterId);
          if (!head) return wordFailure(409, "NO_WORKING_COPY");
          const headSpec = head.spec as CanonicalSpec;
          if (!activeBlocksFromSpec(headSpec).some((block) => block.id === body.anchorTag)) {
            return wordFailure(422, "INVALID_ANCHOR");
          }
          if (findingId) {
            const finding = await client.query(
              "SELECT 1 FROM patent.word_addin_findings WHERE finding_id = $1 AND matter_id = $2",
              [findingId, matterId],
            );
            if (!finding.rows[0]) return wordFailure(422, "INVALID_FINDING");
          }
          const annotationId = randomUUID();
          await client.query(
            `INSERT INTO patent.word_addin_annotations
               (annotation_id, tenant_id, matter_id, revision_id, anchor_tag, finding_id, body,
                status, source, word_comment_id, created_by_user_id, waiver_action_id, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'open', 'canonical', NULL, $8, NULL, $9, $9)`,
            [
              annotationId, context.tenantId, matterId, head.head_revision_id as string,
              body.anchorTag as string, findingId, (body.body as string).trim(), context.userId,
              at.toISOString(),
            ],
          );
          await recordAudit(client, {
            tenantId: context.tenantId,
            matterId,
            actorUserId: context.userId,
            eventType: "word_annotation_created",
            subjectId: annotationId,
            details: { anchorTag: body.anchorTag, findingId },
            createdAt: at,
          });
          return wordReply({
            annotationId,
            revisionId: head.head_revision_id,
            anchorTag: body.anchorTag,
            findingId,
            body: (body.body as string).trim(),
            status: "open",
            source: "canonical",
            wordCommentId: null,
            createdByUserId: context.userId,
            waiverActionId: null,
            createdAt: at.toISOString(),
            updatedAt: at.toISOString(),
          }, 201);
        });
      } catch {
        return dbFailure("web.word_addin_annotation_failed");
      }
    },

    async listAnnotations(matterId: string): Promise<Response> {
      const actorResult = await actor();
      if ("denied" in actorResult) return actorResult.denied;
      if (!isUuid(matterId)) return wordFailure(404, "MATTER_NOT_FOUND");
      const { context } = actorResult;
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const memberResult = await requireMatterMembership(client, matterId, context, at);
          if ("denied" in memberResult) return memberResult.denied;
          const rows = await client.query(
            "SELECT * FROM patent.word_addin_annotations WHERE matter_id = $1 ORDER BY created_at, annotation_id",
            [matterId],
          );
          return wordReply(rows.rows.map(mapAnnotation), 200);
        });
      } catch {
        return dbFailure("web.word_addin_list_annotations_failed");
      }
    },

    async waiveFinding(matterId: string, findingId: string, input: unknown): Promise<Response> {
      const actorResult = await actor();
      if ("denied" in actorResult) return actorResult.denied;
      if (!isUuid(matterId) || !isUuid(findingId)) return wordFailure(404, "FINDING_NOT_FOUND");
      const { context } = actorResult;
      const body = isRecord(input) ? input : {};
      if (!isNonEmptyString(body.reason, 1000)) return wordFailure(422, "REASON_REQUIRED");
      const jurisdiction = body.jurisdiction === "US" ? "US" : body.jurisdiction === "IN" ? "IN" : body.jurisdiction === undefined ? "US" : null;
      if (!jurisdiction) return wordFailure(422, "INVALID_JURISDICTION");
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const memberResult = await requireMatterMembership(client, matterId, context, at);
          if ("denied" in memberResult) return memberResult.denied;
          const findingRes = await client.query<Record<string, unknown>>(
            "SELECT * FROM patent.word_addin_findings WHERE finding_id = $1 AND matter_id = $2",
            [findingId, matterId],
          );
          const finding = findingRes.rows[0];
          if (!finding) return wordFailure(404, "FINDING_NOT_FOUND");
          let actionId = "";
          try {
            const action = await client.query<{ action_id: string }>(
              `SELECT patent.exercise_practitioner_authority($1, 'legal_risk_soft_tier_waiver', $2, $3, $4, $5) AS action_id`,
              [
                matterId, jurisdiction, (body.reason as string).trim(),
                JSON.stringify({ findingId, ruleId: finding.rule_id, anchorTag: finding.anchor_tag }),
                at.toISOString(),
              ],
            );
            actionId = action.rows[0]?.action_id ?? "";
            if (!actionId) return wordFailure(403, "WAIVER_GATE_DENIED");
          } catch (error) {
            const message = isRecord(error) && typeof error.message === "string" ? error.message : "";
            const known = new Set([
              "verified_practitioner_required", "tenant_owner_forbidden", "mode_a_forbidden",
              "matter_not_found", "forbidden", "mode_b_required", "invalid_authority_action",
            ]);
            if (known.has(message)) {
              return wordFailure(403, "WAIVER_GATE_DENIED", { reason: message });
            }
            throw error;
          }
          const updated = await client.query<Record<string, unknown>>(
            `UPDATE patent.word_addin_findings
                SET status = 'waived', waiver_action_id = $1, updated_at = $2
              WHERE finding_id = $3 AND matter_id = $4
              RETURNING *`,
            [actionId, at.toISOString(), findingId, matterId],
          );
          await client.query(
            `UPDATE patent.word_addin_annotations
                SET status = 'waived', waiver_action_id = $1, updated_at = $2
              WHERE finding_id = $3 AND matter_id = $4 AND status <> 'waived'`,
            [actionId, at.toISOString(), findingId, matterId],
          );
          await recordAudit(client, {
            tenantId: context.tenantId,
            matterId,
            actorUserId: context.userId,
            eventType: "word_addin_finding_waived",
            subjectId: findingId,
            reason: (body.reason as string).trim(),
            details: { actionId, jurisdiction },
            createdAt: at,
          });
          return wordReply(mapFinding(updated.rows[0] ?? finding), 200);
        });
      } catch {
        return dbFailure("web.word_addin_waive_failed");
      }
    },

    async getExportStatus(revisionId: string): Promise<Response> {
      const actorResult = await actor();
      if ("denied" in actorResult) return actorResult.denied;
      if (!isUuid(revisionId)) return wordFailure(404, "REVISION_NOT_FOUND");
      const { context } = actorResult;
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const rev = await client.query(
            "SELECT revision_id FROM patent.word_addin_revisions WHERE revision_id = $1",
            [revisionId],
          );
          if (!rev.rows[0]) return wordFailure(404, "REVISION_NOT_FOUND");
          const claim = await client.query<Record<string, unknown>>(
            `SELECT claim_revision_id, claim_revision_number, freeze_status, refrozen_at, refrozen_by_user_id
               FROM patent.word_addin_claim_revisions
              WHERE revision_id = $1
              ORDER BY claim_revision_number DESC
              LIMIT 1`,
            [revisionId],
          );
          const row = claim.rows[0];
          if (!row) {
            return wordReply({
              allowed: true,
              revisionId,
              claimRevisionId: null,
              freezeStatus: null,
            }, 200);
          }
          if (row.freeze_status !== "refrozen") {
            return wordFailure(409, "CLAIM_REFREEZE_REQUIRED", {
              allowed: false,
              revisionId,
              claimRevisionId: row.claim_revision_id,
              claimRevisionNumber: row.claim_revision_number,
              freezeStatus: row.freeze_status,
            });
          }
          return wordReply({
            allowed: true,
            revisionId,
            claimRevisionId: row.claim_revision_id,
            claimRevisionNumber: row.claim_revision_number,
            freezeStatus: "refrozen",
            refrozenAt: row.refrozen_at ? iso(row.refrozen_at) : null,
            refrozenByUserId: row.refrozen_by_user_id ?? null,
          }, 200);
        });
      } catch {
        return dbFailure("web.word_addin_export_status_failed");
      }
    },

    async refreezeClaimRevision(claimRevisionId: string, input: unknown): Promise<Response> {
      const actorResult = await actor();
      if ("denied" in actorResult) return actorResult.denied;
      if (!isUuid(claimRevisionId)) return wordFailure(404, "CLAIM_REVISION_NOT_FOUND");
      const { context } = actorResult;
      const body = isRecord(input) ? input : {};
      if (body.humanConfirmed !== true) return wordFailure(422, "HUMAN_REFREEZE_CONFIRMATION_REQUIRED");
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const result = await client.query<Record<string, unknown>>(
            "SELECT * FROM patent.word_addin_claim_revisions WHERE claim_revision_id = $1",
            [claimRevisionId],
          );
          const row = result.rows[0];
          if (!row) return wordFailure(404, "CLAIM_REVISION_NOT_FOUND");
          const memberResult = await requireMatterMembership(client, row.matter_id as string, context, at);
          if ("denied" in memberResult) return memberResult.denied;
          const membership = memberResult.membership;
          if (membership.isExternalGuest || !["matter_lead", "practitioner_reviewer"].includes(membership.role)) {
            return wordFailure(403, "HUMAN_REFREEZE_FORBIDDEN");
          }
          if (row.freeze_status === "refrozen") {
            return wordReply({
              claimRevisionId,
              revisionId: row.revision_id,
              freezeStatus: "refrozen",
              refrozenAt: row.refrozen_at ? iso(row.refrozen_at) : null,
              refrozenByUserId: row.refrozen_by_user_id ?? null,
            }, 200);
          }
          const updated = await client.query<Record<string, unknown>>(
            `UPDATE patent.word_addin_claim_revisions
                SET freeze_status = 'refrozen', refrozen_at = $1, refrozen_by_user_id = $2
              WHERE claim_revision_id = $3
              RETURNING *`,
            [at.toISOString(), context.userId, claimRevisionId],
          );
          await recordAudit(client, {
            tenantId: context.tenantId,
            matterId: row.matter_id as string,
            actorUserId: context.userId,
            eventType: "claim_revision_refrozen",
            subjectId: claimRevisionId,
            details: { revisionId: row.revision_id, membershipRole: membership.role },
            createdAt: at,
          });
          const updatedRow = updated.rows[0] ?? row;
          return wordReply({
            claimRevisionId,
            revisionId: row.revision_id,
            freezeStatus: "refrozen",
            refrozenAt: updatedRow.refrozen_at ? iso(updatedRow.refrozen_at) : at.toISOString(),
            refrozenByUserId: context.userId,
          }, 200);
        });
      } catch {
        return dbFailure("web.word_addin_refreeze_failed");
      }
    },
  };
}

function hasNoSpecShape(body: Record<string, unknown>): boolean {
  return body.title === undefined && body.description === undefined && body.claims === undefined
    && body.abstract === undefined && body.spec === undefined;
}

export type WordAddinOperations = ReturnType<typeof makeWordAddinOperations>;
