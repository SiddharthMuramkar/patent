import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { ReadIdentity } from "./access";
import {
  failure, isNonEmptyText, isUuid, provisionContext, recordAudit, reply, withTenantContext,
} from "./tenancy";

export const KG_SCHEMA_VERSION = "disclosure-kg-v1" as const;
export const nodeTypes = [
  "PROBLEM", "FIELD", "COMPONENT", "STEP", "DATA_FLOW", "PARAMETER",
  "TECHNICAL_EFFECT", "EMBODIMENT", "ALTERNATIVE", "OBSERVABLE_ARTIFACT", "TERM",
] as const;
export const edgeTypes = [
  "PART_OF", "PRECEDES", "PRODUCES", "MEASURES", "REALIZES",
  "ALTERNATIVE_TO", "OBSERVABLE_VIA", "DEPENDS_ON", "GROUNDS",
] as const;
export const provenanceStates = [
  "INVENTOR_ATTESTED", "INVENTOR_RATIFIED_PROPOSAL", "DERIVED", "MODEL_HYPOTHESIS",
] as const;
export type NodeType = (typeof nodeTypes)[number];
export type EdgeType = (typeof edgeTypes)[number];
export type ProvenanceState = (typeof provenanceStates)[number];
export const eligibleProvenance: readonly ProvenanceState[] = [
  "INVENTOR_ATTESTED", "INVENTOR_RATIFIED_PROPOSAL", "DERIVED",
];

export type JsonObject = Record<string, unknown>;

export type KgSource = {
  sourceId: string;
  kind: "text" | "drawing";
  contentSha256: string;
  contentText?: string;
  metadata?: JsonObject;
};

export type TextAnchor = { kind: "text"; sourceId: string; start: number; end: number };
export type DrawingAnchor = {
  kind: "drawing";
  sourceId: string;
  region: { x: number; y: number; width: number; height: number };
  label: string;
};

export type KgNode = {
  id: string;
  type: NodeType;
  label: string;
  description: string;
  provenance: ProvenanceState;
  derivationRuleId?: string;
  sourceId?: string;
  anchor?: TextAnchor | DrawingAnchor;
  tags?: string[];
};

export type KgEdge = {
  id: string;
  type: EdgeType;
  fromNodeId: string;
  toNodeId: string;
  provenance: ProvenanceState;
  derivationRuleId?: string;
  sourceId?: string;
  anchor?: TextAnchor | DrawingAnchor;
};

export type Hypothesis = {
  id: string;
  label: string;
  description: string;
  nodeType: NodeType;
  status: "pending" | "accepted" | "edited" | "rejected";
  linkedNodeId?: string;
  decisionReason?: string;
  decidedBy?: string;
  decidedAt?: string;
  tags?: string[];
};

export type DisclosureKG = {
  schemaVersion: typeof KG_SCHEMA_VERSION;
  sources: KgSource[];
  nodes: KgNode[];
  edges: KgEdge[];
  hypotheses: Hypothesis[];
};

export class DisclosureKGError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export class KGExportBlockedError extends Error {
  constructor(readonly reasons: string[]) {
    super("kg_export_blocked");
  }
}

const SOURCE_RE = /^SRC\d{4}$/;
const NODE_RE = /^KG\.N\d{4}$/;
const EDGE_RE = /^KG\.E\d{4}$/;
const HYP_RE = /^HYP\d{4}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const DERIVATION_RE = /^[A-Z][A-Z0-9_.:-]{2,63}$/;

const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function compact<T>(value: T): T {
  if (Array.isArray(value)) return value.map(compact) as T;
  if (isRecord(value)) {
    const output: JsonObject = {};
    for (const key of sortedKeys(value)) {
      const item = value[key];
      if (item === undefined || item === null) continue;
      output[key] = compact(item);
    }
    return output as T;
  }
  return value;
}

function sortedKeys(value: JsonObject): string[] {
  return Object.keys(value).sort();
}

function normalizeAnchor(anchor: unknown): TextAnchor | DrawingAnchor | undefined {
  if (anchor === undefined || anchor === null) return undefined;
  if (!isRecord(anchor)) throw new DisclosureKGError("anchor_invalid");
  if (anchor.kind === "text") {
    const start = Number(anchor.start);
    const end = Number(anchor.end);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) {
      throw new DisclosureKGError("anchor_offsets_invalid");
    }
    return { kind: "text", sourceId: String(anchor.sourceId), start, end };
  }
  if (anchor.kind === "drawing") {
    const region = anchor.region;
    if (!isRecord(region)) throw new DisclosureKGError("anchor_region_invalid");
    const x = Number(region.x);
    const y = Number(region.y);
    const width = Number(region.width);
    const height = Number(region.height);
    if (![x, y, width, height].every(Number.isFinite) || x < 0 || y < 0 || width <= 0 || height <= 0) {
      throw new DisclosureKGError("anchor_region_invalid");
    }
    if (!isNonEmptyText(anchor.label, 160)) throw new DisclosureKGError("anchor_label_required");
    return { kind: "drawing", sourceId: String(anchor.sourceId), region: { x, y, width, height }, label: anchor.label.trim() };
  }
  throw new DisclosureKGError("anchor_kind_invalid");
}

export function normalizeDisclosureKG(input: unknown): DisclosureKG {
  if (!isRecord(input)) throw new DisclosureKGError("kg_invalid");
  const schemaVersion = input.schemaVersion === undefined ? KG_SCHEMA_VERSION : input.schemaVersion;
  if (schemaVersion !== KG_SCHEMA_VERSION) throw new DisclosureKGError("kg_schema_invalid");
  const rawSources = input.sources ?? [];
  const rawNodes = input.nodes ?? [];
  const rawEdges = input.edges ?? [];
  const rawHypotheses = input.hypotheses ?? [];
  if (!Array.isArray(rawSources) || !Array.isArray(rawNodes) || !Array.isArray(rawEdges) || !Array.isArray(rawHypotheses)) {
    throw new DisclosureKGError("kg_collections_invalid");
  }
  const sources: KgSource[] = [];
  for (const raw of rawSources) {
    if (!isRecord(raw)) throw new DisclosureKGError("source_invalid");
    const sourceId = String(raw.sourceId ?? "");
    if (!SOURCE_RE.test(sourceId)) throw new DisclosureKGError("source_id_invalid");
    const kind = raw.kind;
    if (kind !== "text" && kind !== "drawing") throw new DisclosureKGError("source_kind_invalid");
    const contentSha256 = String(raw.contentSha256 ?? "");
    if (!HASH_RE.test(contentSha256)) throw new DisclosureKGError("source_hash_invalid");
    const contentText = raw.contentText === undefined || raw.contentText === null ? undefined : String(raw.contentText);
    if (kind === "text" && contentText === undefined) throw new DisclosureKGError("text_source_content_required");
    if (contentText !== undefined && sha256Hex(contentText) !== contentSha256) {
      throw new DisclosureKGError("source_content_hash_mismatch");
    }
    const metadata = raw.metadata === undefined ? {} : raw.metadata;
    if (!isRecord(metadata)) throw new DisclosureKGError("source_metadata_invalid");
    sources.push(compact({
      sourceId, kind, contentSha256, contentText,
      metadata: Object.keys(metadata).length ? metadata : {},
    }) as KgSource);
  }
  const sourceById = new Map(sources.map((source) => [source.sourceId, source]));

  const validateAnchor = (anchor: TextAnchor | DrawingAnchor) => {
    const source = sourceById.get(anchor.sourceId);
    if (!source) throw new DisclosureKGError("anchor_unknown_source");
    if (anchor.kind === "text") {
      if (source.contentText === undefined) throw new DisclosureKGError("anchor_source_text_required");
      if (anchor.end > source.contentText.length) throw new DisclosureKGError("anchor_out_of_bounds");
    } else if (source.kind !== "drawing") {
      throw new DisclosureKGError("drawing_anchor_requires_drawing_source");
    }
  };

  const nodes: KgNode[] = [];
  const nodeIds = new Set<string>();
  for (const raw of rawNodes) {
    if (!isRecord(raw)) throw new DisclosureKGError("node_invalid");
    const id = String(raw.id ?? "");
    if (!NODE_RE.test(id)) throw new DisclosureKGError("node_id_invalid");
    if (nodeIds.has(id)) throw new DisclosureKGError("duplicate_node_id");
    nodeIds.add(id);
    if (!(nodeTypes as readonly string[]).includes(String(raw.type))) throw new DisclosureKGError("node_type_invalid");
    const provenance = raw.provenance;
    if (!(provenanceStates as readonly string[]).includes(String(provenance))) {
      throw new DisclosureKGError("provenance_invalid");
    }
    const label = typeof raw.label === "string" ? raw.label.trim() : "";
    const description = typeof raw.description === "string" ? raw.description.trim() : "";
    if (label.length < 1 || label.length > 160) throw new DisclosureKGError("node_label_invalid");
    if (description.length < 1 || description.length > 2000) throw new DisclosureKGError("node_description_invalid");
    const derivationRuleId = raw.derivationRuleId === undefined || raw.derivationRuleId === null
      ? undefined : String(raw.derivationRuleId);
    if (provenance === "DERIVED") {
      if (!derivationRuleId || !DERIVATION_RE.test(derivationRuleId)) throw new DisclosureKGError("derivation_rule_required");
    } else if (derivationRuleId !== undefined) {
      throw new DisclosureKGError("derivation_rule_only_for_derived");
    }
    const sourceId = raw.sourceId === undefined || raw.sourceId === null ? undefined : String(raw.sourceId);
    if (sourceId !== undefined && !sourceById.has(sourceId)) throw new DisclosureKGError("unknown_source");
    const anchor = normalizeAnchor(raw.anchor);
    if (anchor && (!sourceId || anchor.sourceId !== sourceId)) throw new DisclosureKGError("anchor_source_mismatch");
    if (sourceId && !anchor) throw new DisclosureKGError("anchor_required_with_source");
    if (anchor) validateAnchor(anchor);
    const tags = raw.tags === undefined ? [] : raw.tags;
    if (!Array.isArray(tags) || tags.length > 16 || tags.some((tag) => typeof tag !== "string")) {
      throw new DisclosureKGError("node_tags_invalid");
    }
    nodes.push(compact({
      id, type: raw.type as NodeType, label, description, provenance: provenance as ProvenanceState,
      derivationRuleId, sourceId, anchor, tags: tags as string[],
    }) as KgNode);
  }

  const edges: KgEdge[] = [];
  const edgeIds = new Set<string>();
  for (const raw of rawEdges) {
    if (!isRecord(raw)) throw new DisclosureKGError("edge_invalid");
    const id = String(raw.id ?? "");
    if (!EDGE_RE.test(id)) throw new DisclosureKGError("edge_id_invalid");
    if (edgeIds.has(id)) throw new DisclosureKGError("duplicate_edge_id");
    edgeIds.add(id);
    if (!(edgeTypes as readonly string[]).includes(String(raw.type))) throw new DisclosureKGError("edge_type_invalid");
    const fromNodeId = String(raw.fromNodeId ?? "");
    const toNodeId = String(raw.toNodeId ?? "");
    if (!nodeIds.has(fromNodeId) || !nodeIds.has(toNodeId)) throw new DisclosureKGError("unknown_node");
    if (fromNodeId === toNodeId) throw new DisclosureKGError("self_edge_forbidden");
    const provenance = raw.provenance;
    if (!(provenanceStates as readonly string[]).includes(String(provenance))) {
      throw new DisclosureKGError("provenance_invalid");
    }
    const derivationRuleId = raw.derivationRuleId === undefined || raw.derivationRuleId === null
      ? undefined : String(raw.derivationRuleId);
    if (provenance === "DERIVED") {
      if (!derivationRuleId || !DERIVATION_RE.test(derivationRuleId)) throw new DisclosureKGError("derivation_rule_required");
    } else if (derivationRuleId !== undefined) {
      throw new DisclosureKGError("derivation_rule_only_for_derived");
    }
    const sourceId = raw.sourceId === undefined || raw.sourceId === null ? undefined : String(raw.sourceId);
    if (sourceId !== undefined && !sourceById.has(sourceId)) throw new DisclosureKGError("unknown_source");
    const anchor = normalizeAnchor(raw.anchor);
    if (anchor && (!sourceId || anchor.sourceId !== sourceId)) throw new DisclosureKGError("anchor_source_mismatch");
    if (sourceId && !anchor) throw new DisclosureKGError("anchor_required_with_source");
    if (anchor) validateAnchor(anchor);
    edges.push(compact({
      id, type: raw.type as EdgeType, fromNodeId, toNodeId,
      provenance: provenance as ProvenanceState, derivationRuleId, sourceId, anchor,
    }) as KgEdge);
  }

  const hypotheses: Hypothesis[] = [];
  const hypIds = new Set<string>();
  for (const raw of rawHypotheses) {
    if (!isRecord(raw)) throw new DisclosureKGError("hypothesis_invalid");
    const id = String(raw.id ?? "");
    if (!HYP_RE.test(id)) throw new DisclosureKGError("hypothesis_id_invalid");
    if (hypIds.has(id)) throw new DisclosureKGError("duplicate_hypothesis_id");
    hypIds.add(id);
    const label = typeof raw.label === "string" ? raw.label.trim() : "";
    const description = typeof raw.description === "string" ? raw.description.trim() : "";
    if (!label || label.length > 160) throw new DisclosureKGError("hypothesis_label_invalid");
    if (!description || description.length > 2000) throw new DisclosureKGError("hypothesis_description_invalid");
    if (!(nodeTypes as readonly string[]).includes(String(raw.nodeType))) throw new DisclosureKGError("node_type_invalid");
    const status = raw.status === undefined ? "pending" : raw.status;
    if (!["pending", "accepted", "edited", "rejected"].includes(String(status))) {
      throw new DisclosureKGError("hypothesis_status_invalid");
    }
    const linkedNodeId = raw.linkedNodeId === undefined || raw.linkedNodeId === null
      ? undefined : String(raw.linkedNodeId);
    if (linkedNodeId !== undefined && !nodeIds.has(linkedNodeId)) throw new DisclosureKGError("unknown_node");
    if (status === "pending" && linkedNodeId !== undefined) throw new DisclosureKGError("pending_hypothesis_cannot_link_node");
    const tags = raw.tags === undefined ? [] : raw.tags;
    if (!Array.isArray(tags) || tags.length > 16 || tags.some((tag) => typeof tag !== "string")) {
      throw new DisclosureKGError("node_tags_invalid");
    }
    hypotheses.push(compact({
      id, label, description, nodeType: raw.nodeType as NodeType, status: status as Hypothesis["status"],
      linkedNodeId,
      decisionReason: raw.decisionReason === undefined ? undefined : String(raw.decisionReason),
      decidedBy: raw.decidedBy === undefined ? undefined : String(raw.decidedBy),
      decidedAt: raw.decidedAt === undefined ? undefined : String(raw.decidedAt),
      tags: tags as string[],
    }) as Hypothesis);
  }
  return {
    schemaVersion: KG_SCHEMA_VERSION,
    sources: sources.sort((a, b) => a.sourceId.localeCompare(b.sourceId)),
    nodes: nodes.sort((a, b) => a.id.localeCompare(b.id)),
    edges: edges.sort((a, b) => a.id.localeCompare(b.id)),
    hypotheses: hypotheses.sort((a, b) => a.id.localeCompare(b.id)),
  };
}

export function canonicalDisclosureKG(input: unknown): {
  document: JsonObject;
  canonicalJson: string;
  revisionHash: string;
  kg: DisclosureKG;
} {
  const kg = normalizeDisclosureKG(input);
  const document = compact({
    schemaVersion: kg.schemaVersion,
    sources: kg.sources.map((source) => compact({ ...source, metadata: source.metadata ?? {} })),
    nodes: kg.nodes.map((node) => compact({ ...node, tags: node.tags ?? [] })),
    edges: kg.edges.map((edge) => compact(edge)),
    hypotheses: kg.hypotheses.map((hyp) => compact({ ...hyp, tags: hyp.tags ?? [] })),
  }) as JsonObject;
  const canonicalJson = stableStringify(document);
  return { document, canonicalJson, revisionHash: sha256Hex(canonicalJson), kg };
}

export function isEligibleProvenance(provenance: string, derivationRuleId?: string | null): boolean {
  if (!eligibleProvenance.includes(provenance as ProvenanceState)) return false;
  if (provenance === "DERIVED") return Boolean(derivationRuleId && DERIVATION_RE.test(derivationRuleId));
  return true;
}

export function eligibleNodes(kg: DisclosureKG): KgNode[] {
  return kg.nodes.filter((node) => isEligibleProvenance(node.provenance, node.derivationRuleId));
}

export function eligibleNodeIds(kg: DisclosureKG): Set<string> {
  return new Set(eligibleNodes(kg).map((node) => node.id));
}

export function eligibleEdges(kg: DisclosureKG): KgEdge[] {
  const ids = eligibleNodeIds(kg);
  return kg.edges.filter((edge) =>
    isEligibleProvenance(edge.provenance, edge.derivationRuleId) &&
    ids.has(edge.fromNodeId) && ids.has(edge.toNodeId));
}

export function eligibleEvidence(kg: DisclosureKG): JsonObject[] {
  return [
    ...eligibleNodes(kg).map((node) => ({ kind: "node", ...node })),
    ...eligibleEdges(kg).map((edge) => ({ kind: "edge", ...edge })),
  ].sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`));
}

export function kgExportState(kg: DisclosureKG): {
  eligibleNodeIds: string[];
  eligibleEdgeIds: string[];
  eligibleLinkCount: number;
  exportBlocked: boolean;
  blockReasons: string[];
} {
  const nodes = eligibleNodes(kg);
  const edges = eligibleEdges(kg);
  const count = nodes.length + edges.length;
  const blockReasons = count === 0 ? ["ZERO_ELIGIBLE_EVIDENCE"] : [];
  return {
    eligibleNodeIds: nodes.map((node) => node.id).sort(),
    eligibleEdgeIds: edges.map((edge) => edge.id).sort(),
    eligibleLinkCount: count,
    exportBlocked: count === 0,
    blockReasons,
  };
}

export function filingArtifact(kgInput: DisclosureKG | JsonObject, options: { requireEligible?: boolean } = {}): JsonObject {
  const { kg, revisionHash } = canonicalDisclosureKG(kgInput);
  const state = kgExportState(kg);
  if ((options.requireEligible ?? true) && state.exportBlocked) {
    throw new KGExportBlockedError(state.blockReasons);
  }
  const nodes = eligibleNodes(kg);
  const edges = eligibleEdges(kg);
  const sourceIds = new Set<string>();
  for (const node of nodes) if (node.sourceId) sourceIds.add(node.sourceId);
  for (const edge of edges) if (edge.sourceId) sourceIds.add(edge.sourceId);
  const document = compact({
    schemaVersion: KG_SCHEMA_VERSION,
    sources: kg.sources.filter((source) => sourceIds.has(source.sourceId)).map((source) => compact({ ...source, metadata: source.metadata ?? {} })),
    nodes: nodes.map((node) => compact({ ...node, tags: node.tags ?? [] })),
    edges: edges.map((edge) => compact(edge)),
    hypotheses: [],
  });
  return {
    document,
    revisionHash,
    eligibleLinkCount: state.eligibleLinkCount,
  };
}

function nextId(prefix: string, existing: Iterable<string>): string {
  let max = 0;
  for (const value of existing) {
    const match = new RegExp(`^${prefix.replace(".", "\\.")}(\\d{4})$`).exec(value);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return `${prefix}${String(max + 1).padStart(4, "0")}`;
}

export function makeTextSource(sourceId: string, contentText: string, metadata: JsonObject = {}): KgSource {
  return { sourceId, kind: "text", contentSha256: sha256Hex(contentText), contentText, metadata };
}

export function makeDrawingSource(sourceId: string, contentSha256: string, metadata: JsonObject = {}): KgSource {
  if (!HASH_RE.test(contentSha256)) throw new DisclosureKGError("source_hash_invalid");
  return { sourceId, kind: "drawing", contentSha256, metadata };
}

export function addNode(
  kg: DisclosureKG,
  input: {
    type: NodeType; label: string; description: string; provenance: ProvenanceState;
    source?: KgSource; anchor?: TextAnchor | DrawingAnchor; derivationRuleId?: string; tags?: string[];
  },
): { kg: DisclosureKG; node: KgNode } {
  const sources = [...kg.sources];
  if (input.source) {
    const existing = sources.find((source) => source.sourceId === input.source!.sourceId);
    if (existing && existing.contentSha256 !== input.source.contentSha256) {
      throw new DisclosureKGError("source_content_conflict");
    }
    if (!existing) sources.push(input.source);
  }
  const node: KgNode = compact({
    id: nextId("KG.N", kg.nodes.map((item) => item.id)),
    type: input.type, label: input.label, description: input.description,
    provenance: input.provenance, derivationRuleId: input.derivationRuleId,
    sourceId: input.source?.sourceId, anchor: input.anchor, tags: input.tags ?? [],
  }) as KgNode;
  const updated = normalizeDisclosureKG({ ...kg, sources, nodes: [...kg.nodes, node] });
  return { kg: updated, node: updated.nodes.find((item) => item.id === node.id)! };
}

export function addEdge(
  kg: DisclosureKG,
  input: {
    type: EdgeType; fromNodeId: string; toNodeId: string; provenance: ProvenanceState;
    derivationRuleId?: string; source?: KgSource; anchor?: TextAnchor | DrawingAnchor;
  },
): { kg: DisclosureKG; edge: KgEdge } {
  const sources = [...kg.sources];
  if (input.source && !sources.some((source) => source.sourceId === input.source!.sourceId)) {
    sources.push(input.source);
  }
  const edge: KgEdge = compact({
    id: nextId("KG.E", kg.edges.map((item) => item.id)),
    type: input.type, fromNodeId: input.fromNodeId, toNodeId: input.toNodeId,
    provenance: input.provenance, derivationRuleId: input.derivationRuleId,
    sourceId: input.source?.sourceId, anchor: input.anchor,
  }) as KgEdge;
  const updated = normalizeDisclosureKG({ ...kg, sources, edges: [...kg.edges, edge] });
  return { kg: updated, edge: updated.edges.find((item) => item.id === edge.id)! };
}

export function addHypothesis(
  kg: DisclosureKG,
  input: { label: string; description: string; nodeType: NodeType; tags?: string[] },
): { kg: DisclosureKG; hypothesis: Hypothesis } {
  const hypothesis: Hypothesis = {
    id: nextId("HYP", kg.hypotheses.map((item) => item.id)),
    label: input.label, description: input.description, nodeType: input.nodeType,
    status: "pending", tags: input.tags ?? [],
  };
  const updated = normalizeDisclosureKG({ ...kg, hypotheses: [...kg.hypotheses, hypothesis] });
  return { kg: updated, hypothesis: updated.hypotheses.find((item) => item.id === hypothesis.id)! };
}

export function resolveSilence(kgInput: DisclosureKG | JsonObject): DisclosureKG {
  const { kg } = canonicalDisclosureKG(kgInput);
  return kg;
}

export function ratifyHypothesis(
  kgInput: DisclosureKG | JsonObject,
  hypothesisId: string,
  decision: "accept" | "edit" | "reject",
  options: { actorUserId: string; now: Date | string; edited?: JsonObject; reason?: string },
): { kg: DisclosureKG; auditEvents: JsonObject[] } {
  const { kg } = canonicalDisclosureKG(kgInput);
  const hypothesis = kg.hypotheses.find((item) => item.id === hypothesisId);
  if (!hypothesis) throw new DisclosureKGError("hypothesis_not_found");
  if (hypothesis.status !== "pending") throw new DisclosureKGError("hypothesis_already_decided");
  if (!["accept", "edit", "reject"].includes(decision)) throw new DisclosureKGError("invalid_hypothesis_decision");
  const stamp = options.now instanceof Date ? options.now.toISOString() : new Date(options.now).toISOString();
  const hypotheses = kg.hypotheses.map((item) => ({ ...item }));
  const target = hypotheses.find((item) => item.id === hypothesisId)!;
  const auditEvents: JsonObject[] = [];
  if (decision === "reject") {
    target.status = "rejected";
    target.decisionReason = options.reason;
    target.decidedBy = options.actorUserId;
    target.decidedAt = stamp;
    auditEvents.push({
      eventType: "hypothesis_rejected", subjectId: hypothesisId,
      actorUserId: options.actorUserId, details: { reason: options.reason ?? "" }, createdAt: stamp,
    });
    return { kg: normalizeDisclosureKG({ ...kg, hypotheses }), auditEvents };
  }
  const edited = options.edited ?? {};
  const label = typeof edited.label === "string" ? edited.label : target.label;
  const description = typeof edited.description === "string" ? edited.description : target.description;
  const nodeType = (typeof edited.nodeType === "string" ? edited.nodeType : target.nodeType) as NodeType;
  const tags = Array.isArray(edited.tags) ? edited.tags.map(String) : [...(target.tags ?? [])];
  const sourceId = nextId("SRC", kg.sources.map((source) => source.sourceId));
  const sourceText = `${label}: ${description}`;
  const source = makeTextSource(sourceId, sourceText, { kind: "ratification_attestation", hypothesisId });
  const nodeId = nextId("KG.N", kg.nodes.map((node) => node.id));
  const node: KgNode = {
    id: nodeId, type: nodeType, label, description,
    provenance: "INVENTOR_RATIFIED_PROPOSAL", sourceId,
    anchor: { kind: "text", sourceId, start: 0, end: sourceText.length }, tags,
  };
  target.status = decision === "accept" ? "accepted" : "edited";
  target.linkedNodeId = nodeId;
  target.decisionReason = options.reason;
  target.decidedBy = options.actorUserId;
  target.decidedAt = stamp;
  auditEvents.push({
    eventType: decision === "accept" ? "hypothesis_accepted" : "hypothesis_edited",
    subjectId: hypothesisId, actorUserId: options.actorUserId,
    details: { linkedNodeId: nodeId, provenance: "INVENTOR_RATIFIED_PROPOSAL" }, createdAt: stamp,
  });
  return {
    kg: normalizeDisclosureKG({
      ...kg, sources: [...kg.sources, source], nodes: [...kg.nodes, node], hypotheses,
    }),
    auditEvents,
  };
}

// ---------------------------------------------------------------------------
// Interview checklist & exit gate.
// ---------------------------------------------------------------------------
export type ChecklistItemDefinition = {
  key: string;
  category: "mandatory" | "conditional" | "advisory";
  title: string;
  question: string;
  dependentSlots: string[];
};

export const checklist: readonly ChecklistItemDefinition[] = [
  { key: "problem_field", category: "mandatory", title: "Problem and field",
    question: "What technical problem does the invention solve, and in which technical field does it operate?",
    dependentSlots: ["background"] },
  { key: "sequence", category: "mandatory", title: "Sequence",
    question: "What are the ordered steps of the method and which step precedes which?",
    dependentSlots: ["details-sequence"] },
  { key: "architecture_data_flow", category: "mandatory", title: "Architecture and data flow",
    question: "Which components form the architecture and how does data flow between them?",
    dependentSlots: ["details-architecture"] },
  { key: "worked_embodiment", category: "mandatory", title: "Worked embodiment / best method",
    question: "Describe at least one complete worked embodiment or the best method of using it.",
    dependentSlots: ["details-embodiment"] },
  { key: "technical_effect", category: "mandatory", title: "Technical effect",
    question: "What concrete technical effect does the invention produce and how is it caused?",
    dependentSlots: ["details-effect"] },
  { key: "parameters_thresholds", category: "conditional", title: "Parameters and thresholds",
    question: "Which parameters, ranges, or thresholds are required, and what values are operative?",
    dependentSlots: ["details-parameters"] },
  { key: "alternatives", category: "conditional", title: "Alternatives",
    question: "Which alternative components, steps, or arrangements are contemplated?",
    dependentSlots: ["details-alternatives"] },
  { key: "observability_artifacts", category: "conditional", title: "Observability artifacts",
    question: "What observable output, measurement, or artifact shows the technical effect occurred?",
    dependentSlots: ["details-observability"] },
  { key: "glossary_terms", category: "conditional", title: "Glossary terms",
    question: "Which acronyms or specialized terms need an explicit definition?",
    dependentSlots: ["details-terms"] },
  { key: "drawings_advisory", category: "advisory", title: "Drawing descriptions",
    question: "Which figures should be described and what does each view show?", dependentSlots: [] },
  { key: "commercial_advisory", category: "advisory", title: "Commercial context",
    question: "Who uses this embodiment and in what operational setting?", dependentSlots: [] },
];

const MEASURE_RE = /\b\d+(?:\.\d+)?\s*(?:%|percent|degrees?|mm|cm|ms|s\b|hz|khz|mhz|gb|mb|kb|v\b|w\b|a\b|kg|g\b)\b|\bthreshold\b|\brange\b|\bwithin\s+\d/i;
const OBSERVABLE_RE = /\b(measur\w*|observ\w*|sensor\w*|report\w*|display\w*|output\w*)\b/i;
const ALTERNATIVE_RE = /\b(alternativ\w*|variant\w*)\b/i;
const ACRONYM_RE = /\b[A-Z]{2,}[A-Z0-9]*\b/;

function eligibleText(kg: DisclosureKG): string {
  return eligibleNodes(kg).map((node) => `${node.label} ${node.description}`).join(" ");
}

function conditionalTriggered(kg: DisclosureKG, key: string): boolean {
  const types = new Set(eligibleNodes(kg).map((node) => node.type));
  const text = eligibleText(kg);
  if (key === "parameters_thresholds") return types.has("PARAMETER") || MEASURE_RE.test(text);
  if (key === "alternatives") return types.has("ALTERNATIVE") || ALTERNATIVE_RE.test(text);
  if (key === "observability_artifacts") {
    return types.has("OBSERVABLE_ARTIFACT") ||
      eligibleEdges(kg).some((edge) => edge.type === "OBSERVABLE_VIA") || OBSERVABLE_RE.test(text);
  }
  if (key === "glossary_terms") return types.has("TERM") || ACRONYM_RE.test(text);
  return false;
}

function checklistSatisfied(kg: DisclosureKG, key: string): boolean {
  const types = new Set(eligibleNodes(kg).map((node) => node.type));
  const edges = eligibleEdges(kg);
  switch (key) {
    case "problem_field": return types.has("PROBLEM") && types.has("FIELD");
    case "sequence": return types.has("STEP") && edges.some((edge) => edge.type === "PRECEDES");
    case "architecture_data_flow": return types.has("COMPONENT") && types.has("DATA_FLOW");
    case "worked_embodiment": return types.has("EMBODIMENT");
    case "technical_effect": return types.has("TECHNICAL_EFFECT");
    case "parameters_thresholds": return types.has("PARAMETER");
    case "alternatives": return types.has("ALTERNATIVE");
    case "observability_artifacts":
      return types.has("OBSERVABLE_ARTIFACT") || edges.some((edge) => edge.type === "OBSERVABLE_VIA");
    case "glossary_terms": return types.has("TERM");
    case "drawings_advisory":
      return kg.sources.some((source) => source.kind === "drawing") || types.has("OBSERVABLE_ARTIFACT");
    case "commercial_advisory": return types.has("EMBODIMENT");
    default: return false;
  }
}

export type ChecklistResult = ChecklistItemDefinition & {
  blocking: boolean;
  triggered: boolean;
  satisfied: boolean;
  status: "not_applicable" | "satisfied" | "waived" | "missing";
  openGap: boolean;
};

export function evaluateChecklist(
  kgInput: DisclosureKG | JsonObject,
  options: { waivedKeys?: Iterable<string>; openGapKeys?: Iterable<string> } = {},
): ChecklistResult[] {
  const { kg } = canonicalDisclosureKG(kgInput);
  const waived = new Set(options.waivedKeys ?? []);
  const openGaps = new Set(options.openGapKeys ?? []);
  return checklist.map((item) => {
    const triggered = item.category !== "conditional" || conditionalTriggered(kg, item.key);
    const satisfied = triggered ? checklistSatisfied(kg, item.key) : true;
    const blocking = (item.category === "mandatory" || (item.category === "conditional" && triggered)) &&
      triggered && !satisfied && !waived.has(item.key);
    const status = !triggered ? "not_applicable" : satisfied ? "satisfied" :
      waived.has(item.key) ? "waived" : "missing";
    return {
      ...item, triggered, satisfied, status, openGap: openGaps.has(item.key),
      blocking: blocking && status === "missing",
    };
  });
}

export function nextInterviewQuestions(
  kgInput: DisclosureKG | JsonObject,
  options: { budget?: number; waivedKeys?: Iterable<string>; openGapKeys?: Iterable<string> } = {},
): JsonObject[] {
  const budget = options.budget ?? 3;
  if (!Number.isInteger(budget) || budget < 1) throw new DisclosureKGError("budget_invalid");
  const open = new Set(options.openGapKeys ?? []);
  return evaluateChecklist(kgInput, options)
    .filter((item) => item.blocking && !open.has(item.key))
    .slice(0, budget)
    .map((item) => ({
      questionKey: item.key, checklistKey: item.key, text: item.question,
      blocking: item.blocking, dependentSlots: item.dependentSlots,
    }));
}

export function hypothesisCards(kg: DisclosureKG): JsonObject[] {
  return kg.hypotheses.filter((hyp) => hyp.status === "pending").slice(0, 8).map((hyp) => ({
    hypothesisId: hyp.id, label: hyp.label, description: hyp.description,
    nodeType: hyp.nodeType, provenance: "MODEL_HYPOTHESIS",
    quarantined: true, actions: ["accept", "edit", "reject"],
  }));
}

export type CoverageGap = {
  gapId: string;
  checklistKey: string;
  description: string;
  status: "open" | "waived" | "closed";
  dependentSlots: string[];
  waivedByUserId?: string | null;
  waiverReason?: string | null;
};

export function interviewExitState(
  kgInput: DisclosureKG | JsonObject,
  options: { openGaps?: CoverageGap[]; waivedGaps?: CoverageGap[]; humanConfirmed?: boolean } = {},
): {
  canExit: boolean;
  humanConfirmed: boolean;
  blockingItems: ChecklistResult[];
  openGaps: CoverageGap[];
  waivedGaps: CoverageGap[];
  blockedSlots: string[];
} {
  const { kg } = canonicalDisclosureKG(kgInput);
  const openGaps = options.openGaps ?? [];
  const waivedGaps = options.waivedGaps ?? [];
  const waivedKeys = new Set(waivedGaps.map((gap) => gap.checklistKey));
  const openKeys = new Set(openGaps.map((gap) => gap.checklistKey));
  const items = evaluateChecklist(kg, { waivedKeys, openGapKeys: openKeys });
  const blockingItems = items.filter((item) =>
    item.blocking || (openKeys.has(item.key) && !["satisfied", "waived"].includes(item.status)));
  const blockedSlots = new Set<string>();
  for (const gap of [...openGaps, ...waivedGaps]) for (const slot of gap.dependentSlots) blockedSlots.add(slot);
  for (const item of blockingItems) for (const slot of item.dependentSlots) blockedSlots.add(slot);
  const blockingOpen = openGaps.filter((gap) => !waivedKeys.has(gap.checklistKey));
  return {
    canExit: blockingItems.length === 0 && blockingOpen.length === 0 && Boolean(options.humanConfirmed),
    humanConfirmed: Boolean(options.humanConfirmed),
    blockingItems, openGaps, waivedGaps,
    blockedSlots: [...blockedSlots].sort(),
  };
}

// ---------------------------------------------------------------------------
// Evidence fingerprints and KG-edit invalidation.
// ---------------------------------------------------------------------------
export function evidenceFingerprint(kgInput: DisclosureKG | JsonObject, nodeIds: Iterable<string>): string {
  const { kg } = canonicalDisclosureKG(kgInput);
  const wanted = new Set(nodeIds);
  const eligibleIds = eligibleNodeIds(kg);
  const entries: JsonObject[] = [];
  for (const node of kg.nodes) {
    if (!wanted.has(node.id)) continue;
    entries.push({
      kind: "node", eligible: isEligibleProvenance(node.provenance, node.derivationRuleId),
      ...compact({ ...node }),
    });
  }
  for (const edge of kg.edges) {
    if (!wanted.has(edge.fromNodeId) && !wanted.has(edge.toNodeId)) continue;
    entries.push({
      kind: "edge",
      eligible: isEligibleProvenance(edge.provenance, edge.derivationRuleId) &&
        eligibleIds.has(edge.fromNodeId) && eligibleIds.has(edge.toNodeId),
      ...compact({ ...edge }),
    });
  }
  entries.sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`));
  return sha256Hex(stableStringify(entries));
}

export function changedClaimGroundingEvidence(
  previous: DisclosureKG | JsonObject | null,
  next: DisclosureKG | JsonObject,
  bindings: Array<{ slotId: string; claimElementId: string; kgNodeIds: string[]; evidenceFingerprint: string }>,
): { staleBindings: Array<{ slotId: string; claimElementId: string }>; blockReasons: string[] } {
  const staleBindings: Array<{ slotId: string; claimElementId: string }> = [];
  const blockReasons: string[] = [];
  if (!previous) return { staleBindings, blockReasons };
  for (const binding of bindings) {
    const nextFingerprint = evidenceFingerprint(next, binding.kgNodeIds);
    if (nextFingerprint !== binding.evidenceFingerprint) {
      staleBindings.push({ slotId: binding.slotId, claimElementId: binding.claimElementId });
      if (binding.claimElementId && !blockReasons.includes("CLAIM_GROUNDING_EVIDENCE_CHANGED")) {
        blockReasons.push("CLAIM_GROUNDING_EVIDENCE_CHANGED");
      }
    }
  }
  return { staleBindings, blockReasons };
}

// ---------------------------------------------------------------------------
// Postgres-backed operations (real RLS runtime role).
// ---------------------------------------------------------------------------
const headers = { "cache-control": "private, no-store" };
function jsonReply(body: unknown, status: number): Response {
  return Response.json(body, { status, headers });
}

function isRecordValue(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asObject(value: unknown): JsonObject {
  return isRecordValue(value) ? value : {};
}

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return new Date(String(value)).toISOString();
}

function sqlFailure(label: string): Response {
  process.stderr.write(`${label}\n`);
  return failure(503, "Disclosure KG service is temporarily unavailable.");
}

type StoredBinding = {
  binding_id: string;
  slot_id: string;
  claim_element_id: string;
  kg_node_ids: string[];
  evidence_fingerprint: string;
  status: string;
};

export function makeDisclosureOperations(pool: Pool, readIdentity: ReadIdentity, options: { now?: () => Date } = {}) {
  const now = options.now ?? (() => new Date());

  async function actor(): Promise<{ tenantId: string; userId: string; tenantKind: string } | { denied: Response }> {
    let identity;
    try { identity = await readIdentity(); } catch { return { denied: failure(503, "Disclosure KG service is temporarily unavailable.") }; }
    if (!identity) return { denied: failure(401, "Sign in with a verified account to continue.") };
    if (identity.emailVerified !== true || typeof identity.id !== "string" || !identity.id.trim()) {
      return { denied: failure(403, "Verify your email to continue.") };
    }
    try {
      const context = await provisionContext(pool, { ...identity, id: identity.id }, now());
      return { tenantId: context.tenantId, userId: identity.id, tenantKind: context.tenantKind };
    } catch {
      return { denied: sqlFailure("web.disclosure_provision_failed") };
    }
  }

  async function loadLatest(client: PoolClient, tenantId: string, matterId: string): Promise<{
    revisionId: string; document: JsonObject; revisionHash: string;
  } | null> {
    const row = await client.query<{ revision_id: string; document: JsonObject; revision_hash: string }>(
      `SELECT revision_id, document, revision_hash FROM patent.kg_revisions
        WHERE tenant_id = $1 AND matter_id = $2 ORDER BY created_seq DESC LIMIT 1`,
      [tenantId, matterId],
    );
    const found = row.rows[0];
    return found ? { revisionId: found.revision_id, document: found.document, revisionHash: found.revision_hash } : null;
  }

  async function currentGaps(client: PoolClient, tenantId: string, matterId: string, sessionId?: string | null): Promise<CoverageGap[]> {
    const result = await client.query<{
      gap_id: string; checklist_key: string; description: string; status: "open" | "waived" | "closed";
      dependent_slots: string[]; waived_by_user_id: string | null; waiver_reason: string | null;
    }>(
      `SELECT gap_id, checklist_key, description, status, dependent_slots, waived_by_user_id, waiver_reason
         FROM patent.kg_coverage_gaps
        WHERE tenant_id = $1 AND matter_id = $2 ${sessionId ? "AND session_id = $3" : ""}
        ORDER BY created_at, gap_id`,
      sessionId ? [tenantId, matterId, sessionId] : [tenantId, matterId],
    );
    return result.rows.map((row) => ({
      gapId: row.gap_id, checklistKey: row.checklist_key, description: row.description,
      status: row.status, dependentSlots: row.dependent_slots ?? [],
      waivedByUserId: row.waived_by_user_id, waiverReason: row.waiver_reason,
    }));
  }

  async function persistRevision(
    client: PoolClient,
    context: { tenantId: string; userId: string; matterId: string; now: Date },
    input: { kg: DisclosureKG; eventType: string; audits?: JsonObject[]; parentRevisionId?: string | null },
  ): Promise<Response> {
    const { tenantId, userId, matterId } = context;
    const canonical = canonicalDisclosureKG(input.kg);
    const kg = canonical.kg;
    for (const source of kg.sources) {
      const existing = await client.query<{ content_sha256: string }>(
        `SELECT content_sha256 FROM patent.kg_sources
          WHERE tenant_id = $1 AND matter_id = $2 AND source_id = $3`,
        [tenantId, matterId, source.sourceId],
      );
      if (existing.rows[0]) {
        if (existing.rows[0].content_sha256 !== source.contentSha256) {
          return failure(409, "A source id cannot be reused with different content.");
        }
      } else {
        await client.query(
          `INSERT INTO patent.kg_sources
             (tenant_id, matter_id, source_id, kind, content_sha256, content_text, metadata,
              created_by_user_id, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [tenantId, matterId, source.sourceId, source.kind, source.contentSha256,
           source.contentText ?? null, JSON.stringify(source.metadata ?? {}), userId,
           context.now.toISOString()],
        );
      }
    }
    const prevState = await client.query<{ current_revision_id: string | null; export_blocked: boolean }>(
      `SELECT current_revision_id, export_blocked FROM patent.kg_export_state
        WHERE tenant_id = $1 AND matter_id = $2 FOR UPDATE`,
      [tenantId, matterId],
    );
    const previousRevisionId = prevState.rows[0]?.current_revision_id ?? null;
    const parentRevisionId = input.parentRevisionId ?? previousRevisionId;
    let inserted = await client.query<{ revision_id: string }>(
      `INSERT INTO patent.kg_revisions
         (tenant_id, matter_id, parent_revision_id, schema_version, document, canonical_json,
          revision_hash, created_by_user_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (tenant_id, matter_id, revision_hash) DO NOTHING
       RETURNING revision_id`,
      [tenantId, matterId, parentRevisionId, KG_SCHEMA_VERSION, JSON.stringify(canonical.document),
       canonical.canonicalJson, canonical.revisionHash, userId, context.now.toISOString()],
    );
    if (!inserted.rows[0]) {
      inserted = await client.query<{ revision_id: string }>(
        `SELECT revision_id FROM patent.kg_revisions
          WHERE tenant_id = $1 AND matter_id = $2 AND revision_hash = $3`,
        [tenantId, matterId, canonical.revisionHash],
      );
    }
    const revisionId = inserted.rows[0]!.revision_id;
    for (const hypothesis of kg.hypotheses) {
      await client.query(
        `INSERT INTO patent.kg_hypotheses
           (tenant_id, matter_id, hypothesis_id, payload, status, decision_reason,
            decided_by_user_id, decided_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (tenant_id, matter_id, hypothesis_id) DO UPDATE
           SET payload = EXCLUDED.payload, status = EXCLUDED.status,
               decision_reason = EXCLUDED.decision_reason,
               decided_by_user_id = EXCLUDED.decided_by_user_id,
               decided_at = EXCLUDED.decided_at`,
        [tenantId, matterId, hypothesis.id, JSON.stringify(hypothesis), hypothesis.status,
         hypothesis.decisionReason ?? null, hypothesis.decidedBy ?? null,
         hypothesis.decidedAt ?? null, context.now.toISOString()],
      );
    }
    const exportState = kgExportState(kg);
    const blockReasons = [...exportState.blockReasons];
    const staleBindings: Array<{ slotId: string; claimElementId: string }> = [];
    if (previousRevisionId && previousRevisionId !== revisionId) {
      const previousRow = await client.query<{ document: JsonObject }>(
        "SELECT document FROM patent.kg_revisions WHERE revision_id = $1",
        [previousRevisionId],
      );
      const previous = previousRow.rows[0]?.document ?? null;
      const bindings = await client.query<StoredBinding>(
        `SELECT binding_id, slot_id, claim_element_id, kg_node_ids, evidence_fingerprint, status
           FROM patent.kg_spec_bindings
          WHERE tenant_id = $1 AND matter_id = $2`,
        [tenantId, matterId],
      );
      if (previous) {
        const changed = changedClaimGroundingEvidence(previous, kg, bindings.rows.map((row) => ({
          slotId: row.slot_id, claimElementId: row.claim_element_id,
          kgNodeIds: row.kg_node_ids ?? [], evidenceFingerprint: row.evidence_fingerprint,
        })));
        for (const binding of bindings.rows) {
          const nextFp = evidenceFingerprint(kg, binding.kg_node_ids ?? []);
          if (nextFp !== binding.evidence_fingerprint) {
            await client.query(
              `UPDATE patent.kg_spec_bindings
                  SET evidence_fingerprint = $1, status = 'stale', stale_reason = 'KG_EVIDENCE_CHANGED', updated_at = $2
                WHERE binding_id = $3`,
              [nextFp, context.now.toISOString(), binding.binding_id],
            );
            staleBindings.push({ slotId: binding.slot_id, claimElementId: binding.claim_element_id });
            if (binding.claim_element_id) {
              if (!blockReasons.includes("CLAIM_GROUNDING_EVIDENCE_CHANGED")) {
                blockReasons.push("CLAIM_GROUNDING_EVIDENCE_CHANGED");
              }
              await client.query(
                `UPDATE patent.spec_slots SET status = 'blocked_stale', updated_at = $1
                  WHERE tenant_id = $2 AND matter_id = $3 AND slot_id = $4 AND status <> 'pending'`,
                [context.now.toISOString(), tenantId, matterId, binding.slot_id],
              );
            } else {
              await client.query(
                `UPDATE patent.spec_slots SET status = 'needs_redraft', updated_at = $1
                  WHERE tenant_id = $2 AND matter_id = $3 AND slot_id = $4 AND status IN ('drafted','accepted')`,
                [context.now.toISOString(), tenantId, matterId, binding.slot_id],
              );
            }
          }
        }
        void changed;
      }
    }
    const exportBlocked = exportState.exportBlocked || blockReasons.length > 0;
    if (prevState.rows[0]) {
      await client.query(
        `UPDATE patent.kg_export_state
            SET current_revision_id = $1, export_blocked = $2, block_reasons = $3,
                eligible_link_count = $4, updated_at = $5
          WHERE tenant_id = $6 AND matter_id = $7`,
        [revisionId, exportBlocked, JSON.stringify(blockReasons), exportState.eligibleLinkCount,
         context.now.toISOString(), tenantId, matterId],
      );
    } else {
      await client.query(
        `INSERT INTO patent.kg_export_state
           (tenant_id, matter_id, current_revision_id, export_blocked, block_reasons,
            eligible_link_count, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [tenantId, matterId, revisionId, exportBlocked, JSON.stringify(blockReasons),
         exportState.eligibleLinkCount, context.now.toISOString()],
      );
    }
    await client.query(
      `INSERT INTO patent.kg_audit_events
         (tenant_id, matter_id, revision_id, event_type, subject_id, actor_user_id, details, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [tenantId, matterId, revisionId, input.eventType, revisionId, userId,
       JSON.stringify({ revisionHash: canonical.revisionHash, eligibleLinkCount: exportState.eligibleLinkCount,
         exportBlocked, staleBindings }), context.now.toISOString()],
    );
    for (const event of input.audits ?? []) {
      await client.query(
        `INSERT INTO patent.kg_audit_events
           (tenant_id, matter_id, revision_id, event_type, subject_id, actor_user_id, details, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [tenantId, matterId, revisionId, String(event.eventType), event.subjectId ?? null,
         String(event.actorUserId ?? userId), JSON.stringify(event.details ?? {}),
         String(event.createdAt ?? context.now.toISOString())],
      );
    }
    await recordAudit(client, {
      tenantId, matterId, actorUserId: userId, eventType: input.eventType,
      subjectId: revisionId, details: { revisionHash: canonical.revisionHash, exportBlocked },
      createdAt: context.now,
    });
    return jsonReply({
      revisionId, revisionHash: canonical.revisionHash, canonicalJson: canonical.canonicalJson,
      exportBlocked, blockReasons, eligibleLinkCount: exportState.eligibleLinkCount,
      staleBindings,
    }, 201);
  }

  return {
    async getState(matterId: string): Promise<Response> {
      const auth = await actor();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      try {
        return await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: now() }, async (client) => {
          const matter = await client.query("SELECT 1 FROM patent.matters WHERE matter_id = $1", [matterId]);
          if (!matter.rows[0]) return failure(404, "Matter not found.");
          const latest = await loadLatest(client, auth.tenantId, matterId);
          const state = await client.query<{
            export_blocked: boolean; block_reasons: string[]; eligible_link_count: number;
          }>(
            `SELECT export_blocked, block_reasons, eligible_link_count FROM patent.kg_export_state
              WHERE tenant_id = $1 AND matter_id = $2`,
            [auth.tenantId, matterId],
          );
          const gaps = await currentGaps(client, auth.tenantId, matterId);
          const session = await client.query<Record<string, unknown>>(
            `SELECT session_id, status, turn, pending_questions, pending_cards
               FROM patent.kg_interview_sessions
              WHERE tenant_id = $1 AND matter_id = $2
              ORDER BY updated_at DESC, created_at DESC LIMIT 1`,
            [auth.tenantId, matterId],
          );
          const current = session.rows[0];
          return jsonReply({
            interview: current ? {
              sessionId: current.session_id, status: current.status, turn: current.turn,
              questions: current.pending_questions, cards: current.pending_cards,
            } : null,
            revisionId: latest?.revisionId ?? null,
            revisionHash: latest?.revisionHash ?? null,
            document: latest?.document ?? null,
            exportBlocked: state.rows[0]?.export_blocked ?? true,
            blockReasons: state.rows[0]?.block_reasons ?? ["NO_KG_REVISION"],
            eligibleLinkCount: state.rows[0]?.eligible_link_count ?? 0,
            gaps,
          }, 200);
        });
      } catch {
        return sqlFailure("web.disclosure_get_failed");
      }
    },

    async createRevision(matterId: string, input: unknown): Promise<Response> {
      const auth = await actor();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const body = asObject(input);
      try {
        const normalized = canonicalDisclosureKG(body.kg ?? body.document ?? input);
        const at = now();
        return await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: at }, async (client) => {
          const matter = await client.query("SELECT 1 FROM patent.matters WHERE matter_id = $1", [matterId]);
          if (!matter.rows[0]) return failure(404, "Matter not found.");
          return persistRevision(client, { tenantId: auth.tenantId, userId: auth.userId, matterId, now: at }, {
            kg: normalized.kg,
            eventType: typeof body.eventType === "string" ? body.eventType : "kg_revision_created",
            parentRevisionId: typeof body.parentRevisionId === "string" ? body.parentRevisionId : null,
          });
        });
      } catch (error) {
        if (error instanceof DisclosureKGError) return failure(422, `Invalid Disclosure KG: ${error.code}`);
        return sqlFailure("web.disclosure_create_failed");
      }
    },

    async decideHypothesis(matterId: string, input: unknown): Promise<Response> {
      const auth = await actor();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const body = asObject(input);
      if (!isNonEmptyText(body.hypothesisId, 40)) return failure(422, "Provide a hypothesis id.");
      const hypothesisId = body.hypothesisId.trim();
      if (body.decision !== "accept" && body.decision !== "edit" && body.decision !== "reject") {
        return failure(422, "Decision must be accept, edit, or reject.");
      }
      const decision = body.decision;
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: at }, async (client) => {
          const latest = await loadLatest(client, auth.tenantId, matterId);
          if (!latest) return failure(404, "No Disclosure KG exists for this matter.");
          let result;
          try {
            result = ratifyHypothesis(latest.document, hypothesisId, decision, {
              actorUserId: auth.userId, now: at,
              edited: isRecordValue(body.edited) ? body.edited : undefined,
              reason: typeof body.reason === "string" ? body.reason : undefined,
            });
          } catch (error) {
            if (error instanceof DisclosureKGError) return failure(409, `Hypothesis decision rejected: ${error.code}`);
            throw error;
          }
          return persistRevision(client, { tenantId: auth.tenantId, userId: auth.userId, matterId, now: at }, {
            kg: result.kg, eventType: "kg_hypothesis_decision", audits: result.auditEvents,
            parentRevisionId: latest.revisionId,
          });
        });
      } catch {
        return sqlFailure("web.disclosure_hypothesis_failed");
      }
    },

    async registerSpecBinding(matterId: string, input: unknown): Promise<Response> {
      const auth = await actor();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const body = asObject(input);
      if (!isNonEmptyText(body.slotId, 120)) return failure(422, "Provide a slot id.");
      const slotId = body.slotId.trim();
      const nodeIds = Array.isArray(body.kgNodeIds) ? body.kgNodeIds.map(String) : [];
      if (nodeIds.length === 0) return failure(422, "Provide eligible KG node links.");
      const claimElementId = typeof body.claimElementId === "string" ? body.claimElementId : "";
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: at }, async (client) => {
          const latest = await loadLatest(client, auth.tenantId, matterId);
          if (!latest) return failure(409, "Create a Disclosure KG revision first.");
          const fingerprint = evidenceFingerprint(latest.document, nodeIds);
          const row = await client.query<{ binding_id: string }>(
            `INSERT INTO patent.kg_spec_bindings
               (tenant_id, matter_id, slot_id, claim_element_id, kg_revision_id, kg_node_ids,
                evidence_fingerprint, status, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'fresh', $8, $8)
             ON CONFLICT (tenant_id, matter_id, slot_id, claim_element_id) DO UPDATE
               SET kg_revision_id = EXCLUDED.kg_revision_id, kg_node_ids = EXCLUDED.kg_node_ids,
                   evidence_fingerprint = EXCLUDED.evidence_fingerprint, status = 'fresh',
                   stale_reason = NULL, updated_at = EXCLUDED.updated_at
             RETURNING binding_id`,
            [auth.tenantId, matterId, slotId, claimElementId, latest.revisionId,
             nodeIds, fingerprint, at.toISOString()],
          );
          return jsonReply({
            bindingId: row.rows[0]!.binding_id, slotId,
            claimElementId, evidenceFingerprint: fingerprint,
          }, 201);
        });
      } catch {
        return sqlFailure("web.disclosure_binding_failed");
      }
    },

    async checklist(matterId: string): Promise<Response> {
      const auth = await actor();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      try {
        return await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: now() }, async (client) => {
          const latest = await loadLatest(client, auth.tenantId, matterId);
          const gaps = await currentGaps(client, auth.tenantId, matterId);
          if (!latest) return failure(409, "Create a Disclosure KG revision first.");
          const open = gaps.filter((gap) => gap.status === "open");
          const waived = gaps.filter((gap) => gap.status === "waived");
          const { kg } = canonicalDisclosureKG(latest.document);
          return jsonReply({
            checklist: evaluateChecklist(kg, {
              waivedKeys: waived.map((gap) => gap.checklistKey),
              openGapKeys: open.map((gap) => gap.checklistKey),
            }),
            questions: nextInterviewQuestions(kg, {
              waivedKeys: waived.map((gap) => gap.checklistKey),
              openGapKeys: open.map((gap) => gap.checklistKey),
            }),
            cards: hypothesisCards(kg),
            exitState: interviewExitState(kg, { openGaps: open, waivedGaps: waived }),
          }, 200);
        });
      } catch {
        return sqlFailure("web.disclosure_checklist_failed");
      }
    },

    async startInterview(matterId: string, input: unknown): Promise<Response> {
      const auth = await actor();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const body = asObject(input);
      const budget = body.questionBudget === undefined ? 3 : body.questionBudget;
      if (!Number.isInteger(budget) || (budget as number) < 1 || (budget as number) > 8) {
        return failure(422, "Question budget must be 1-8.");
      }
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: at }, async (client) => {
          const latest = await loadLatest(client, auth.tenantId, matterId);
          if (!latest) return failure(409, "Create a Disclosure KG revision first.");
          const { kg } = canonicalDisclosureKG(latest.document);
          const gaps = await currentGaps(client, auth.tenantId, matterId);
          const open = gaps.filter((gap) => gap.status === "open");
          const waived = gaps.filter((gap) => gap.status === "waived");
          const questions = nextInterviewQuestions(kg, {
            budget: budget as number,
            waivedKeys: waived.map((gap) => gap.checklistKey),
            openGapKeys: open.map((gap) => gap.checklistKey),
          });
          const cards = hypothesisCards(kg);
          const session = await client.query<{ session_id: string }>(
            `INSERT INTO patent.kg_interview_sessions
               (tenant_id, matter_id, kg_revision_id, status, turn, question_budget,
                pending_questions, pending_cards, created_at, updated_at)
             VALUES ($1, $2, $3, 'awaiting_human', 1, $4, $5, $6, $7, $7)
             RETURNING session_id`,
            [auth.tenantId, matterId, latest.revisionId, budget as number,
             JSON.stringify(questions), JSON.stringify(cards), at.toISOString()],
          );
          const sessionId = session.rows[0]!.session_id;
          await client.query(
            `INSERT INTO patent.kg_interview_turns
               (session_id, tenant_id, matter_id, turn_seq, status, questions, cards, created_at)
             VALUES ($1, $2, $3, 1, 'awaiting_human', $4, $5, $6)`,
            [sessionId, auth.tenantId, matterId, JSON.stringify(questions), JSON.stringify(cards), at.toISOString()],
          );
          await client.query(
            `INSERT INTO patent.kg_audit_events
               (tenant_id, matter_id, revision_id, event_type, subject_id, actor_user_id, details, created_at)
             VALUES ($1, $2, $3, 'interview_awaiting_human', $4, $5, $6, $7)`,
            [auth.tenantId, matterId, latest.revisionId, sessionId, auth.userId,
             JSON.stringify({ turn: 1, questionCount: questions.length, cardCount: cards.length }),
             at.toISOString()],
          );
          return jsonReply({ sessionId, status: "awaiting_human", turn: 1, questions, cards }, 201);
        });
      } catch {
        return sqlFailure("web.disclosure_interview_start_failed");
      }
    },

    async answerInterview(matterId: string, sessionId: string, input: unknown): Promise<Response> {
      const auth = await actor();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId) || !isUuid(sessionId)) return failure(404, "Interview session not found.");
      const body = asObject(input);
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: at }, async (client) => {
          const sessionRow = await client.query<{
            session_id: string; kg_revision_id: string; status: string; turn: number;
            question_budget: number; answers: unknown;
          }>(
            `SELECT session_id, kg_revision_id, status, turn, question_budget, answers
               FROM patent.kg_interview_sessions WHERE matter_id = $1 AND session_id = $2 FOR UPDATE`,
            [matterId, sessionId],
          );
          const session = sessionRow.rows[0];
          if (!session) return failure(404, "Interview session not found.");
          if (session.status === "advanced") {
            return jsonReply({ sessionId, status: "advanced", advanced: true }, 200);
          }
          const latest = await loadLatest(client, auth.tenantId, matterId);
          if (!latest) return failure(409, "Disclosure KG is missing.");
          let { kg } = canonicalDisclosureKG(latest.document);
          let changed = false;
          const audits: JsonObject[] = [];
          const decisions = Array.isArray(body.hypothesisDecisions) ? body.hypothesisDecisions : [];
          for (const rawDecision of decisions) {
            if (!isRecordValue(rawDecision)) continue;
            try {
              const result = ratifyHypothesis(
                kg, String(rawDecision.hypothesisId ?? ""),
                String(rawDecision.decision ?? "") as "accept" | "edit" | "reject",
                {
                  actorUserId: auth.userId, now: at,
                  edited: isRecordValue(rawDecision.edited) ? rawDecision.edited : undefined,
                  reason: typeof rawDecision.reason === "string" ? rawDecision.reason : undefined,
                },
              );
              kg = result.kg;
              audits.push(...result.auditEvents);
              changed = true;
            } catch (error) {
              if (error instanceof DisclosureKGError) return failure(409, `Hypothesis decision rejected: ${error.code}`);
              throw error;
            }
          }
          const answers = Array.isArray(body.answers) ? body.answers : [];
          const compoundFields: Record<string, Array<{ key: string; type: NodeType }>> = {
            problem_field: [{ key: "problem", type: "PROBLEM" }, { key: "field", type: "FIELD" }],
            sequence: [{ key: "firstStep", type: "STEP" }, { key: "nextStep", type: "STEP" }],
            architecture_data_flow: [{ key: "component", type: "COMPONENT" }, { key: "dataFlow", type: "DATA_FLOW" }],
          };
          for (const rawAnswer of answers) {
            if (!isRecordValue(rawAnswer) || !checklist.some((item) => item.key === rawAnswer.checklistKey)) {
              return failure(422, "Select a valid interview question.");
            }
            const parts = rawAnswer.parts;
            if (parts !== undefined) {
              const fields = compoundFields[String(rawAnswer.checklistKey)];
              if (!fields || !isRecordValue(parts) || !fields.every(({ key }) =>
                typeof parts[key] === "string" && String(parts[key]).trim().length > 0)) {
                return failure(422, "Complete both fields for this interview question.");
              }
            }
          }
          for (const rawAnswer of answers) {
            if (!isRecordValue(rawAnswer)) continue;
            const checklistKey = typeof rawAnswer.checklistKey === "string" ? rawAnswer.checklistKey.trim() : "";
            if (!checklistKey) return failure(422, "Provide a checklistKey.");
            await client.query(
              `UPDATE patent.kg_interview_sessions SET answers = answers || $1::jsonb WHERE session_id = $2`,
              [JSON.stringify([rawAnswer]), sessionId],
            );
            const answerText = typeof rawAnswer.answer === "string" ? rawAnswer.answer.trim().toLowerCase() : "";
            const unknown = rawAnswer.decision === "I_DONT_KNOW" || rawAnswer.unknown === true ||
              ["i don't know", "i dont know", "don't know", "dont know", "unknown", "idk", "not sure"].includes(answerText);
            const definition = checklist.find((item) => item.key === checklistKey);
            if (unknown) {
              const existing = await client.query<{ gap_id: string }>(
                `SELECT gap_id FROM patent.kg_coverage_gaps
                  WHERE tenant_id = $1 AND matter_id = $2 AND session_id = $3
                    AND checklist_key = $4 AND status = 'open'`,
                [auth.tenantId, matterId, sessionId, checklistKey],
              );
              if (!existing.rows[0]) {
                const gap = await client.query<{ gap_id: string }>(
                  `INSERT INTO patent.kg_coverage_gaps
                     (tenant_id, matter_id, session_id, checklist_key, description, status,
                      dependent_slots, created_at, updated_at)
                   VALUES ($1, $2, $3, $4, $5, 'open', $6, $7, $7)
                   RETURNING gap_id`,
                  [auth.tenantId, matterId, sessionId, checklistKey,
                   (typeof rawAnswer.text === "string" && rawAnswer.text.trim()) ||
                     `Inventor does not know: ${checklistKey}`,
                   definition?.dependentSlots ?? [], at.toISOString()],
                );
                audits.push({
                  eventType: "coverage_gap_opened", subjectId: gap.rows[0]!.gap_id,
                  actorUserId: auth.userId, details: { checklistKey, dependentSlots: definition?.dependentSlots ?? [] },
                  createdAt: at.toISOString(),
                });
              }
            } else {
              if (isRecordValue(rawAnswer.parts)) {
                const fields = compoundFields[checklistKey]!;
                const parts = rawAnswer.parts;
                const sourceText = fields.map(({ key }) => String(parts[key]).trim()).join("\n");
                const sourceId = nextId("SRC", kg.sources.map((source) => source.sourceId));
                const source = makeTextSource(sourceId, sourceText, { kind: "inventor_answer", checklistKey });
                const nodeIds: string[] = [];
                let start = 0;
                for (const { key, type } of fields) {
                  const text = String(parts[key]).trim();
                  const added = addNode(kg, {
                    type, label: text.slice(0, 80), description: text,
                    provenance: "INVENTOR_ATTESTED", source,
                    anchor: { kind: "text", sourceId, start, end: start + text.length },
                    tags: ["interview_answer"],
                  });
                  kg = added.kg;
                  nodeIds.push(added.node.id);
                  start += text.length + 1;
                  audits.push({
                    eventType: "kg_node_attested", subjectId: added.node.id,
                    actorUserId: auth.userId, details: { checklistKey, nodeType: type },
                    createdAt: at.toISOString(),
                  });
                }
                if (checklistKey === "sequence") {
                  const added = addEdge(kg, {
                    type: "PRECEDES", fromNodeId: nodeIds[0], toNodeId: nodeIds[1],
                    provenance: "INVENTOR_ATTESTED", source,
                    anchor: { kind: "text", sourceId, start: 0, end: sourceText.length },
                  });
                  kg = added.kg;
                }
                changed = true;
                continue;
              }
              const text = typeof rawAnswer.text === "string" ? rawAnswer.text.trim() : "";
              if (!text) return failure(422, "Provide answer text or an explicit I don't know.");
              const sourceId = nextId("SRC", kg.sources.map((source) => source.sourceId));
              const source = makeTextSource(sourceId, text, { kind: "inventor_answer", checklistKey });
              const chosenType = (typeof rawAnswer.nodeType === "string" && (nodeTypes as readonly string[]).includes(rawAnswer.nodeType)
                ? rawAnswer.nodeType
                : checklistKey === "problem_field" ? "PROBLEM" :
                  checklistKey === "sequence" ? "STEP" :
                  checklistKey === "architecture_data_flow" ? "DATA_FLOW" :
                  checklistKey === "worked_embodiment" ? "EMBODIMENT" :
                  checklistKey === "technical_effect" ? "TECHNICAL_EFFECT" :
                  checklistKey === "parameters_thresholds" ? "PARAMETER" :
                  checklistKey === "alternatives" ? "ALTERNATIVE" :
                  checklistKey === "observability_artifacts" ? "OBSERVABLE_ARTIFACT" :
                  checklistKey === "glossary_terms" ? "TERM" : "EMBODIMENT") as NodeType;
              const added = addNode(kg, {
                type: chosenType, label: text.slice(0, 80), description: text,
                provenance: "INVENTOR_ATTESTED", source,
                anchor: { kind: "text", sourceId, start: 0, end: text.length },
                tags: ["interview_answer"],
              });
              kg = added.kg;
              changed = true;
              audits.push({
                eventType: "kg_node_attested", subjectId: added.node.id,
                actorUserId: auth.userId, details: { checklistKey, nodeType: chosenType },
                createdAt: at.toISOString(),
              });
            }
          }
          await client.query(
            `UPDATE patent.kg_interview_turns SET status = 'completed', response = $1, completed_at = $2
              WHERE session_id = $3 AND turn_seq = $4 AND status = 'awaiting_human'`,
            [JSON.stringify(body), at.toISOString(), sessionId, session.turn],
          );
          let revisionId = latest.revisionId;
          if (changed) {
            const updated = await persistRevision(client, { tenantId: auth.tenantId, userId: auth.userId, matterId, now: at }, {
              kg, eventType: "interview_turn_committed", audits, parentRevisionId: latest.revisionId,
            });
            if (updated.status >= 400) return updated;
            const payload = await updated.clone().json() as { revisionId: string };
            revisionId = payload.revisionId;
          } else {
            for (const event of audits) {
              await client.query(
                `INSERT INTO patent.kg_audit_events
                   (tenant_id, matter_id, revision_id, event_type, subject_id, actor_user_id, details, created_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
                [auth.tenantId, matterId, revisionId, String(event.eventType), event.subjectId ?? null,
                 String(event.actorUserId ?? auth.userId), JSON.stringify(event.details ?? {}),
                 String(event.createdAt ?? at.toISOString())],
              );
            }
          }
          // Close open gaps now satisfied by eligible evidence.
          const gapRows = await currentGaps(client, auth.tenantId, matterId, sessionId);
          for (const gap of gapRows.filter((item) => item.status === "open")) {
            if (checklistSatisfied(kg, gap.checklistKey)) {
              await client.query(
                "UPDATE patent.kg_coverage_gaps SET status = 'closed', updated_at = $1 WHERE gap_id = $2",
                [at.toISOString(), gap.gapId],
              );
              await client.query(
                `INSERT INTO patent.kg_audit_events
                   (tenant_id, matter_id, revision_id, event_type, subject_id, actor_user_id, details, created_at)
                 VALUES ($1, $2, $3, 'coverage_gap_closed', $4, $5, $6, $7)`,
                [auth.tenantId, matterId, revisionId, gap.gapId, auth.userId,
                 JSON.stringify({ checklistKey: gap.checklistKey }), at.toISOString()],
              );
            }
          }
          await client.query(
            "UPDATE patent.kg_interview_sessions SET kg_revision_id = $1, updated_at = $2 WHERE session_id = $3",
            [revisionId, at.toISOString(), sessionId],
          );
          const gaps = await currentGaps(client, auth.tenantId, matterId, sessionId);
          const open = gaps.filter((gap) => gap.status === "open");
          const waived = gaps.filter((gap) => gap.status === "waived");
          const exit = interviewExitState(kg, {
            openGaps: open, waivedGaps: waived, humanConfirmed: body.confirmAdvance === true,
          });
          if (body.confirmAdvance === true) {
            if (!exit.canExit) {
              await client.query(
                `INSERT INTO patent.kg_audit_events
                   (tenant_id, matter_id, revision_id, event_type, subject_id, actor_user_id, details, created_at)
                 VALUES ($1, $2, $3, 'interview_advance_blocked', $4, $5, $6, $7)`,
                [auth.tenantId, matterId, revisionId, sessionId, auth.userId,
                 JSON.stringify({ openGaps: open.length, blockingItems: exit.blockingItems.map((item) => item.key) }),
                 at.toISOString()],
              );
              return jsonReply({
                sessionId, kgRevisionId: revisionId, turn: session.turn,
                status: "blocked", advanced: false, error: "blocking_gaps_remain", exitState: exit,
              }, 200);
            }
            await client.query(
              `UPDATE patent.kg_interview_sessions
                  SET status = 'advanced', confirmed_by_user_id = $1, confirmed_at = $2, updated_at = $2
                WHERE session_id = $3`,
              [auth.userId, at.toISOString(), sessionId],
            );
            await client.query(
              `INSERT INTO patent.kg_audit_events
                 (tenant_id, matter_id, revision_id, event_type, subject_id, actor_user_id, details, created_at)
               VALUES ($1, $2, $3, 'interview_advanced', $4, $5, $6, $7)`,
              [auth.tenantId, matterId, revisionId, sessionId, auth.userId,
               JSON.stringify({ blockedSlots: exit.blockedSlots, waivedGaps: waived.map((gap) => gap.gapId) }),
               at.toISOString()],
            );
            return jsonReply({ sessionId, kgRevisionId: revisionId, status: "advanced", advanced: true, exitState: exit }, 200);
          }
          const questions = nextInterviewQuestions(kg, {
            budget: session.question_budget,
            waivedKeys: new Set(waived.map((gap) => gap.checklistKey)),
            openGapKeys: new Set(open.map((gap) => gap.checklistKey)),
          });
          const cards = hypothesisCards(kg);
          if (open.length || questions.length || cards.length) {
            const nextTurn = session.turn + 1;
            const turn = await client.query<{ turn_id: string }>(
              `INSERT INTO patent.kg_interview_turns
                 (session_id, tenant_id, matter_id, turn_seq, status, questions, cards, created_at)
               VALUES ($1, $2, $3, $4, 'awaiting_human', $5, $6, $7)
               RETURNING turn_id`,
              [sessionId, auth.tenantId, matterId, nextTurn, JSON.stringify(questions), JSON.stringify(cards), at.toISOString()],
            );
            await client.query(
              `UPDATE patent.kg_interview_sessions
                  SET status = 'awaiting_human', turn = $1, pending_questions = $2,
                      pending_cards = $3, updated_at = $4 WHERE session_id = $5`,
              [nextTurn, JSON.stringify(questions), JSON.stringify(cards), at.toISOString(), sessionId],
            );
            return jsonReply({
              sessionId, kgRevisionId: revisionId, status: "awaiting_human", advanced: false,
              turn: nextTurn, turnId: turn.rows[0]!.turn_id, questions, cards, exitState: exit,
            }, 200);
          }
          await client.query(
            `UPDATE patent.kg_interview_sessions
                SET status = 'ready_to_advance', pending_questions = '[]'::jsonb,
                    pending_cards = '[]'::jsonb, updated_at = $1 WHERE session_id = $2`,
            [at.toISOString(), sessionId],
          );
          return jsonReply({ sessionId, kgRevisionId: revisionId, status: "ready_to_advance", advanced: false, exitState: exit }, 200);
        });
      } catch {
        return sqlFailure("web.disclosure_interview_answer_failed");
      }
    },

    async waiveGap(matterId: string, sessionId: string, gapId: string, input: unknown): Promise<Response> {
      const auth = await actor();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId) || !isUuid(sessionId) || !isUuid(gapId)) return failure(404, "Coverage gap not found.");
      const body = asObject(input);
      if (!isNonEmptyText(body.reason, 1000)) return failure(422, "Provide a reason.");
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: at }, async (client) => {
          const updated = await client.query<{
            gap_id: string; checklist_key: string; dependent_slots: string[];
          }>(
            `UPDATE patent.kg_coverage_gaps
                SET status = 'waived', waived_by_user_id = $1, waiver_reason = $2,
                    waived_at = $3, updated_at = $3
              WHERE gap_id = $4 AND matter_id = $5 AND session_id = $6 AND status = 'open'
              RETURNING gap_id, checklist_key, dependent_slots`,
            [auth.userId, String(body.reason).trim(), at.toISOString(), gapId, matterId, sessionId],
          );
          if (!updated.rows[0]) return failure(404, "Coverage gap not found.");
          const row = updated.rows[0];
          for (const slot of row.dependent_slots ?? []) {
            await client.query(
              `INSERT INTO patent.spec_slots
                 (tenant_id, matter_id, slot_id, claim_revision_id, kind, heading, status, created_at, updated_at)
               VALUES ($1, $2, $3, NULL, 'details', $4, 'blocked_stale', $5, $5)
               ON CONFLICT (tenant_id, matter_id, slot_id) DO UPDATE
                 SET status = 'blocked_stale', updated_at = EXCLUDED.updated_at`,
              [auth.tenantId, matterId, slot, `Blocked by waived coverage gap: ${row.checklist_key}`, at.toISOString()],
            );
          }
          const gaps = await currentGaps(client, auth.tenantId, matterId, sessionId);
          const open = gaps.filter((gap) => gap.status === "open");
          const waived = gaps.filter((gap) => gap.status === "waived");
          const exit = interviewExitState(
            (await loadLatest(client, auth.tenantId, matterId))?.document ?? {},
            { openGaps: open, waivedGaps: waived },
          );
          await client.query(
            `INSERT INTO patent.kg_audit_events
               (tenant_id, matter_id, revision_id, event_type, subject_id, actor_user_id, details, created_at)
             VALUES ($1, $2, $3, 'coverage_gap_waived', $4, $5, $6, $7)`,
            [auth.tenantId, matterId, (await loadLatest(client, auth.tenantId, matterId))?.revisionId ?? null,
             gapId, auth.userId, JSON.stringify({
               checklistKey: row.checklist_key, dependentSlots: row.dependent_slots ?? [], reason: String(body.reason).trim(),
             }), at.toISOString()],
          );
          return jsonReply({
            gapId: row.gap_id, status: "waived", dependentSlots: row.dependent_slots ?? [],
            blockedSlots: exit.blockedSlots,
          }, 200);
        });
      } catch {
        return sqlFailure("web.disclosure_gap_waive_failed");
      }
    },

    async confirmAdvance(matterId: string, sessionId: string): Promise<Response> {
      const auth = await actor();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId) || !isUuid(sessionId)) return failure(404, "Interview session not found.");
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: at }, async (client) => {
          const sessionRow = await client.query<{ status: string; kg_revision_id: string }>(
            `SELECT status, kg_revision_id FROM patent.kg_interview_sessions
              WHERE matter_id = $1 AND session_id = $2 FOR UPDATE`,
            [matterId, sessionId],
          );
          const session = sessionRow.rows[0];
          if (!session) return failure(404, "Interview session not found.");
          if (session.status === "advanced") {
            return jsonReply({ sessionId, status: "advanced", advanced: true }, 200);
          }
          const latest = await loadLatest(client, auth.tenantId, matterId);
          if (!latest) return failure(409, "Disclosure KG is missing.");
          const gaps = await currentGaps(client, auth.tenantId, matterId, sessionId);
          const open = gaps.filter((gap) => gap.status === "open");
          const waived = gaps.filter((gap) => gap.status === "waived");
          const exit = interviewExitState(latest.document, {
            openGaps: open, waivedGaps: waived, humanConfirmed: true,
          });
          await client.query(
            `INSERT INTO patent.kg_audit_events
               (tenant_id, matter_id, revision_id, event_type, subject_id, actor_user_id, details, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [auth.tenantId, matterId, session.kg_revision_id,
             exit.canExit ? "interview_advanced" : "interview_advance_blocked",
             sessionId, auth.userId,
             JSON.stringify(exit.canExit ? { blockedSlots: exit.blockedSlots, waivedGaps: waived.map((gap) => gap.gapId) }
               : { openGaps: open.length, blockingItems: exit.blockingItems.map((item) => item.key) }),
             at.toISOString()],
          );
          if (!exit.canExit) {
            return jsonReply({
              sessionId, status: session.status, advanced: false,
              error: "blocking_gaps_remain", exitState: exit,
            }, 409);
          }
          await client.query(
            `UPDATE patent.kg_interview_sessions
                SET status = 'advanced', confirmed_by_user_id = $1, confirmed_at = $2, updated_at = $2
              WHERE session_id = $3`,
            [auth.userId, at.toISOString(), sessionId],
          );
          return jsonReply({ sessionId, status: "advanced", advanced: true, exitState: exit }, 200);
        });
      } catch {
        return sqlFailure("web.disclosure_confirm_advance_failed");
      }
    },

    async exportGate(matterId: string): Promise<Response> {
      const auth = await actor();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      try {
        return await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: now() }, async (client) => {
          const latest = await loadLatest(client, auth.tenantId, matterId);
          const gaps = await currentGaps(client, auth.tenantId, matterId);
          if (!latest) return jsonReply({ exportBlocked: true, blockReasons: ["NO_KG_REVISION"] }, 200);
          const { kg } = canonicalDisclosureKG(latest.document);
          const state = kgExportState(kg);
          const storedState = await client.query<{ export_blocked: boolean; block_reasons: string[] }>(
            `SELECT export_blocked, block_reasons FROM patent.kg_export_state
              WHERE tenant_id = $1 AND matter_id = $2`,
            [auth.tenantId, matterId],
          );
          const reasons = [...state.blockReasons];
          for (const reason of storedState.rows[0]?.block_reasons ?? []) {
            if (!reasons.includes(reason)) reasons.push(reason);
          }
          const open = gaps.filter((gap) => gap.status === "open");
          if (open.length > 0) reasons.push("OPEN_COVERAGE_GAPS");
          return jsonReply({
            exportBlocked: Boolean(storedState.rows[0]?.export_blocked) || reasons.length > 0,
            blockReasons: reasons,
            eligibleLinkCount: state.eligibleLinkCount,
            revisionHash: latest.revisionHash,
          }, 200);
        });
      } catch {
        return sqlFailure("web.disclosure_export_gate_failed");
      }
    },
  };
}
