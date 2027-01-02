import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { ReadIdentity } from "./access";
import {
  canonicalDisclosureKG, eligibleNodeIds, eligibleNodes, normalizeDisclosureKG,
  type DisclosureKG, type JsonObject,
} from "./disclosure-kg";
import {
  failure, isNonEmptyText, isUuid, provisionContext, recordAudit, reply, withTenantContext,
} from "./tenancy";

export const CLAIM_TREE_SCHEMA = "claim-tree-v1" as const;
export const claimTypes = ["system", "method", "crm"] as const;
export type ClaimType = (typeof claimTypes)[number];
export const defaultJurisdictions = ["IN", "US"] as const;
export const claimBudgets: Record<string, { maxTotal: number; maxIndependent: number | null }> = {
  IN: { maxTotal: 10, maxIndependent: null },
  US: { maxTotal: 20, maxIndependent: 3 },
};

export type ClaimElement = {
  id: string;
  text: string;
  start: number;
  end: number;
  kgNodeIds: string[];
};

export type Claim = {
  id: string;
  number: number;
  type: ClaimType;
  text: string;
  isIndependent: boolean;
  parentIds: string[];
  elements: ClaimElement[];
  source: "generated" | "supplied";
  multipleDependent: boolean;
};

export type ClaimTree = {
  schemaVersion: typeof CLAIM_TREE_SCHEMA;
  claims: Claim[];
};

export type Finding = {
  ruleId: string;
  targetId: string;
  code: string;
  severity: "hard_block" | "soft_block" | "warning" | "advisory";
  message: string;
  [key: string]: unknown;
};

export class ClaimTreeError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export class ClaimFreezeBlockedError extends Error {
  constructor(readonly findings: Finding[]) {
    super("claim_freeze_blocked");
  }
}

const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).filter((key) => value[key] !== undefined).sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function compact<T>(value: T): T {
  if (Array.isArray(value)) return value.map(compact) as T;
  if (isRecord(value)) {
    const output: JsonObject = {};
    for (const key of Object.keys(value).sort()) {
      const item = value[key];
      if (item === undefined || item === null) continue;
      output[key] = compact(item);
    }
    return output as T;
  }
  return value;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

export function normalizeClaimTree(input: unknown): ClaimTree {
  if (!isRecord(input)) throw new ClaimTreeError("claim_tree_invalid");
  if (input.schemaVersion !== undefined && input.schemaVersion !== CLAIM_TREE_SCHEMA) {
    throw new ClaimTreeError("claim_tree_schema_invalid");
  }
  const rawClaims = input.claims ?? [];
  if (!Array.isArray(rawClaims)) throw new ClaimTreeError("claims_invalid");
  const claims: Claim[] = [];
  for (const raw of rawClaims) {
    if (!isRecord(raw)) throw new ClaimTreeError("claim_invalid");
    const number = Number(raw.number);
    if (!Number.isInteger(number) || number < 1) throw new ClaimTreeError("claim_number_invalid");
    const id = String(raw.id ?? `C${number}`);
    const type = String(raw.type ?? "method");
    if (!(claimTypes as readonly string[]).includes(type)) throw new ClaimTreeError("claim_type_invalid");
    const text = typeof raw.text === "string" ? raw.text : "";
    const parentIds = asStringArray(raw.parentIds);
    const isIndependent = typeof raw.isIndependent === "boolean" ? raw.isIndependent : parentIds.length === 0;
    const rawElements = raw.elements ?? [];
    if (!Array.isArray(rawElements) || rawElements.length === 0) throw new ClaimTreeError("claim_elements_required");
    const elements: ClaimElement[] = rawElements.map((rawElement, index) => {
      if (!isRecord(rawElement)) throw new ClaimTreeError("claim_element_invalid");
      return {
        id: String(rawElement.id ?? `C${number}.E${index + 1}`),
        text: String(rawElement.text ?? ""),
        start: Number(rawElement.start ?? 0),
        end: Number(rawElement.end ?? 0),
        kgNodeIds: asStringArray(rawElement.kgNodeIds),
      };
    });
    claims.push({
      id, number, type: type as ClaimType, text, isIndependent, parentIds,
      elements, source: raw.source === "supplied" ? "supplied" : "generated",
      multipleDependent: typeof raw.multipleDependent === "boolean" ? raw.multipleDependent : parentIds.length > 1,
    });
  }
  return {
    schemaVersion: CLAIM_TREE_SCHEMA,
    claims: claims.sort((a, b) => a.number - b.number),
  };
}

export function canonicalClaimTree(input: unknown): { document: JsonObject; canonicalJson: string; hash: string; tree: ClaimTree } {
  const tree = normalizeClaimTree(input);
  const document = compact({
    schemaVersion: CLAIM_TREE_SCHEMA,
    claims: tree.claims.map((claim) => ({
      ...claim,
      elements: claim.elements.map((element) => ({ ...element })),
      parentIds: [...claim.parentIds],
      kgNodeIds: undefined,
    })),
  }) as JsonObject;
  const canonicalJson = stableStringify(document);
  return { document, canonicalJson, hash: sha256Hex(canonicalJson), tree };
}

export function claimTreeHash(input: unknown): string {
  return canonicalClaimTree(input).hash;
}

function addFinding(findings: Finding[], finding: Omit<Finding, "ruleId" | "targetId" | "code" | "severity" | "message"> & {
  ruleId: string; targetId: string; code: string; severity: Finding["severity"]; message: string;
}): void {
  findings.push(finding);
}

function tokenize(text: string): Set<string> {
  const stop = new Set(["the", "a", "an", "and", "or", "of", "for", "to", "with", "in", "by", "is",
    "are", "that", "which", "wherein", "comprising", "including", "said", "at", "least", "one", "from",
    "on", "as", "be", "configured", "based"]);
  const tokens = new Set<string>();
  for (const match of text.toLowerCase().matchAll(/[a-z0-9]+/g)) {
    const word = match[0];
    if (!stop.has(word) && word.length > 1) tokens.add(word.replace(/s$/, ""));
  }
  return tokens;
}

function eligibleNodeMap(kg: DisclosureKG): Map<string, ReturnType<typeof eligibleNodes>[number]> {
  return new Map(eligibleNodes(kg).map((node) => [node.id, node]));
}

export function validateClaimTree(
  treeInput: unknown,
  kgInput: unknown,
  options: {
    jurisdictions?: readonly string[];
    feeAcknowledgment?: JsonObject | null;
    allowMultipleDependent?: boolean;
  } = {},
): {
  passed: boolean;
  findings: Finding[];
  hardBlocks: Finding[];
  warnings: Finding[];
  gaps: JsonObject[];
  summary: { totalClaims: number; independentClaims: number; dependentClaims: number; families: string[]; feeAcknowledged: boolean };
} {
  const tree = normalizeClaimTree(treeInput);
  const kg = normalizeDisclosureKG(kgInput);
  const eligible = eligibleNodeMap(kg);
  const findings: Finding[] = [];
  const claimsById = new Map(tree.claims.map((claim) => [claim.id, claim]));
  const numbers: number[] = [];
  for (const claim of tree.claims) {
    numbers.push(claim.number);
    if (claim.id !== `C${claim.number}`) {
      addFinding(findings, {
        ruleId: "CLAIM_NUMBERING", targetId: claim.id, code: "CLAIM_ID_NUMBER_MISMATCH",
        severity: "hard_block", message: "Claim id must match sequential claim number.",
      });
    }
    if (!(claimTypes as readonly string[]).includes(claim.type)) {
      addFinding(findings, {
        ruleId: "CLAIM_TYPE", targetId: claim.id, code: "CLAIM_TYPE_INVALID",
        severity: "hard_block", message: "Claim type must be system, method, or crm.",
      });
    }
    if (!claim.text.trim()) {
      addFinding(findings, {
        ruleId: "CLAIM_TEXT", targetId: claim.id, code: "CLAIM_TEXT_EMPTY",
        severity: "hard_block", message: "Claim text is required.",
      });
    }
    if (claim.isIndependent !== (claim.parentIds.length === 0)) {
      addFinding(findings, {
        ruleId: "CLAIM_DEPENDENCY", targetId: claim.id, code: "CLAIM_INDEPENDENCE_MISMATCH",
        severity: "hard_block", message: "Independent flag must match parent links.",
      });
    }
    if (claim.parentIds.length > 1 && !options.allowMultipleDependent) {
      addFinding(findings, {
        ruleId: "CLAIM_DEPENDENCY", targetId: claim.id, code: "MULTIPLE_DEPENDENT_DISALLOWED",
        severity: "hard_block", message: "Multiple-dependent claims are disallowed by default.",
      });
    }
    for (const parentId of claim.parentIds) {
      const parent = claimsById.get(parentId);
      if (!parent) {
        addFinding(findings, {
          ruleId: "CLAIM_DEPENDENCY", targetId: claim.id, code: "CLAIM_PARENT_MISSING",
          severity: "hard_block", message: "Parent claim does not exist.",
        });
      } else if (parent.number >= claim.number || parentId === claim.id) {
        addFinding(findings, {
          ruleId: "CLAIM_DEPENDENCY", targetId: claim.id, code: "CLAIM_PARENT_NOT_EARLIER",
          severity: "hard_block", message: "Parent claim must be an earlier, non-cyclic claim.",
        });
      }
    }
    const elementIndices: number[] = [];
    let previousEnd = -1;
    for (const element of claim.elements) {
      const match = new RegExp(`^C${claim.number}\\.E(\\d+)$`).exec(element.id);
      if (!match) {
        addFinding(findings, {
          ruleId: "ELEMENT_SPAN", targetId: element.id, code: "ELEMENT_ID_INVALID",
          severity: "hard_block", message: "Element id must use C<claim>.E<index>.",
        });
      } else {
        elementIndices.push(Number(match[1]));
      }
      if (element.start < 0 || element.end > claim.text.length || element.end <= element.start) {
        addFinding(findings, {
          ruleId: "ELEMENT_SPAN", targetId: element.id, code: "ELEMENT_SPAN_INVALID",
          severity: "hard_block", message: "Element span is outside the claim text.",
        });
      } else if (claim.text.slice(element.start, element.end) !== element.text) {
        addFinding(findings, {
          ruleId: "ELEMENT_SPAN", targetId: element.id, code: "ELEMENT_SPAN_MISMATCH",
          severity: "hard_block", message: "Element text must equal the exact claim span.",
        });
      }
      if (element.start < previousEnd) {
        addFinding(findings, {
          ruleId: "ELEMENT_SPAN", targetId: element.id, code: "ELEMENT_SPAN_OVERLAP",
          severity: "hard_block", message: "Element spans must be ordered and non-overlapping.",
        });
      }
      previousEnd = Math.max(previousEnd, element.end);
      const eligibleLinks = element.kgNodeIds.filter((nodeId) => eligible.has(nodeId));
      if (eligibleLinks.length === 0) {
        addFinding(findings, {
          ruleId: "CLAIM_GROUNDING", targetId: element.id, code: "GROUNDING_GAP",
          severity: "hard_block",
          message: "Each claim element requires at least one eligible KG evidence link.",
          claimId: claim.id, elementId: element.id,
          targetedGap: { claimId: claim.id, elementId: element.id, missing: "eligible_kg_evidence_link" },
        });
      } else {
        const ignored = element.kgNodeIds.filter((nodeId) => !eligible.has(nodeId));
        if (ignored.length > 0) {
          addFinding(findings, {
            ruleId: "CLAIM_GROUNDING", targetId: element.id, code: "INELIGIBLE_KG_LINK_IGNORED",
            severity: "warning",
            message: "MODEL_HYPOTHESIS or unknown links never count as eligible evidence.",
            ignoredLinks: [...ignored].sort(),
          });
        }
      }
    }
    const expected = Array.from({ length: claim.elements.length }, (_, index) => index + 1);
    if (elementIndices.length !== expected.length || elementIndices.some((value, index) => value !== expected[index])) {
      addFinding(findings, {
        ruleId: "ELEMENT_SPAN", targetId: claim.id, code: "ELEMENT_SEQUENCE_INVALID",
        severity: "hard_block", message: "Element ids must be sequential C#.E1, E2, ...",
      });
    }
  }
  if (numbers.length !== Array.from({ length: numbers.length }, (_, index) => index + 1).length ||
      numbers.some((value, index) => value !== index + 1)) {
    addFinding(findings, {
      ruleId: "CLAIM_NUMBERING", targetId: "claims", code: "CLAIM_NUMBERING_NOT_SEQUENTIAL",
      severity: "hard_block", message: "Claims must be numbered sequentially starting at 1.",
    });
  }
  const jurisdictions = options.jurisdictions ?? defaultJurisdictions;
  const acknowledged = options.feeAcknowledgment?.acknowledged === true;
  const total = tree.claims.length;
  const independent = tree.claims.filter((claim) => claim.isIndependent).length;
  for (const jurisdiction of jurisdictions) {
    const budget = claimBudgets[jurisdiction];
    if (!budget) continue;
    const exceeded: Array<[string, string]> = [];
    if (jurisdiction === "IN" && total > budget.maxTotal) {
      exceeded.push(["INDIA_TOTAL_CLAIMS_EXCEEDED", `India total claim count ${total} exceeds ${budget.maxTotal}.`]);
    }
    if (jurisdiction === "US") {
      if (budget.maxIndependent !== null && independent > budget.maxIndependent) {
        exceeded.push(["US_INDEPENDENT_CLAIMS_EXCEEDED", `US independent claim count ${independent} exceeds ${budget.maxIndependent}.`]);
      }
      if (total > budget.maxTotal) {
        exceeded.push(["US_TOTAL_CLAIMS_EXCEEDED", `US total claim count ${total} exceeds ${budget.maxTotal}.`]);
      }
    }
    for (const [code, message] of exceeded) {
      addFinding(findings, {
        ruleId: "FEE_BUDGET", targetId: jurisdiction, code,
        severity: acknowledged ? "warning" : "hard_block",
        message: message + (acknowledged ? " Explicit fee acknowledgment recorded." : " Explicit fee acknowledgment is required."),
        acknowledged, jurisdiction,
      });
    }
  }
  const families = [...new Set(tree.claims.map((claim) => claim.type))].sort();
  if (families.length > 1) {
    addFinding(findings, {
      ruleId: "RESTRICTION_RISK", targetId: "tree", code: "RESTRICTION_RISK_MULTIPLE_FAMILIES",
      severity: "warning",
      message: "Claims span multiple families and may attract a restriction requirement.",
      families,
    });
  }
  const hardBlocks = findings.filter((finding) => finding.severity === "hard_block");
  return {
    passed: hardBlocks.length === 0,
    findings,
    hardBlocks,
    warnings: findings.filter((finding) => finding.severity === "warning"),
    gaps: findings.filter((finding) => finding.targetedGap).map((finding) => finding.targetedGap as JsonObject),
    summary: {
      totalClaims: total, independentClaims: independent, dependentClaims: total - independent,
      families, feeAcknowledged: acknowledged,
    },
  };
}

function detectClaimType(text: string): ClaimType | null {
  if (/\b(computer[- ]readable|non[- ]transitory|storage medium|memory)\b/i.test(text)) return "crm";
  if (/\b(method|process)\b/i.test(text)) return "method";
  if (/\b(system|apparatus|device|network|engine|platform)\b/i.test(text)) return "system";
  return null;
}

function extractParentNumbers(text: string): number[] {
  const match = /\b(?:of|according to|as claimed in|as in|in)\s+claims?\s+(\d+(?:\s*(?:,|or|and)\s*\d+)*)/i.exec(text);
  if (!match) return [];
  const numbers: number[] = [];
  for (const value of match[1].matchAll(/\d+/g)) {
    const number = Number(value[0]);
    if (!numbers.includes(number)) numbers.push(number);
  }
  return numbers;
}

function splitElements(text: string): Array<{ start: number; end: number; text: string }> {
  const segments: Array<[number, number]> = [];
  let cursor = 0;
  for (const match of text.matchAll(/;|\n/g)) {
    const index = match.index ?? 0;
    segments.push([cursor, index]);
    cursor = index + match[0].length;
  }
  segments.push([cursor, text.length]);
  const result: Array<{ start: number; end: number; text: string }> = [];
  for (const [rawStart, rawEnd] of segments) {
    const segment = text.slice(rawStart, rawEnd);
    if (!segment.trim()) continue;
    const lead = segment.length - segment.trimStart().length;
    const trail = segment.length - segment.trimEnd().length;
    const start = rawStart + lead;
    const end = rawEnd - trail;
    if (end > start) result.push({ start, end, text: text.slice(start, end) });
  }
  if (result.length === 0 && text.trim()) {
    const lead = text.length - text.trimStart().length;
    const trail = text.length - text.trimEnd().length;
    result.push({ start: lead, end: text.length - trail, text: text.slice(lead, text.length - trail) });
  }
  return result;
}

function linkElement(elementText: string, eligible: Map<string, ReturnType<typeof eligibleNodes>[number]>): string[] {
  const tokens = tokenize(elementText);
  if (tokens.size === 0) return [];
  const scored: Array<[number, string]> = [];
  for (const nodeId of [...eligible.keys()].sort()) {
    const node = eligible.get(nodeId)!;
    const nodeTokens = tokenize(`${node.label} ${node.description}`);
    let score = 0;
    for (const token of tokens) if (nodeTokens.has(token)) score += 1;
    if (score > 0) scored.push([score, nodeId]);
  }
  if (scored.length === 0) return [];
  const best = Math.max(...scored.map(([score]) => score));
  return scored.filter(([score]) => score === best).map(([, nodeId]) => nodeId).slice(0, 3);
}

export function parseSuppliedClaims(
  supplied: unknown,
  kgInput: unknown,
  options: { feeAcknowledgment?: JsonObject | null; jurisdictions?: readonly string[] } = {},
): JsonObject {
  const kg = normalizeDisclosureKG(kgInput);
  const eligible = eligibleNodeMap(kg);
  const rawClaims = Array.isArray(supplied) ? supplied : isRecord(supplied) && Array.isArray(supplied.claims) ? supplied.claims : null;
  if (!rawClaims || rawClaims.length === 0) throw new ClaimTreeError("supplied_claims_required");
  const entries = rawClaims.map((raw, index) => {
    if (typeof raw === "string") return { number: index + 1, text: raw, raw: {} as JsonObject };
    if (!isRecord(raw)) throw new ClaimTreeError("supplied_claim_invalid");
    const text = raw.text;
    if (typeof text !== "string" || !text.trim()) throw new ClaimTreeError("supplied_claim_text_required");
    const number = raw.number === undefined ? index + 1 : raw.number;
    if (!Number.isInteger(number) || (number as number) < 1) throw new ClaimTreeError("supplied_claim_number_invalid");
    return { number: number as number, text, raw };
  }).sort((a, b) => a.number - b.number);
  const numberMap = new Map(entries.map((entry) => [entry.number, `C${entry.number}`]));
  const types = new Map<number, ClaimType>();
  const claims: Claim[] = [];
  for (const entry of entries) {
    const { number, text, raw } = entry;
    const parentNumbers = extractParentNumbers(text).length > 0
      ? extractParentNumbers(text)
      : Array.isArray(raw.parentNumbers) ? raw.parentNumbers.map(Number) : [];
    const parentIds = Array.isArray(raw.parentIds)
      ? raw.parentIds.map(String)
      : parentNumbers.map((parentNumber) => numberMap.get(parentNumber) ?? `C${parentNumber}`);
    let detected: ClaimType | null = typeof raw.type === "string" && (claimTypes as readonly string[]).includes(raw.type)
      ? raw.type as ClaimType : detectClaimType(text);
    if (!detected && parentIds.length > 0) {
      for (const parentNumber of [...types.keys()].sort((a, b) => b - a)) {
        if (parentIds.includes(numberMap.get(parentNumber) ?? "")) {
          detected = types.get(parentNumber) ?? null;
          break;
        }
      }
    }
    const type: ClaimType = detected ?? "method";
    types.set(number, type);
    const spans = splitElements(text);
    if (spans.length === 0) throw new ClaimTreeError("supplied_claim_no_elements");
    const suppliedElements = Array.isArray(raw.elements) ? raw.elements : null;
    const claimNodeIds = Array.isArray(raw.kgNodeIds) ? raw.kgNodeIds.map(String) : null;
    const elements: ClaimElement[] = spans.map((span, index) => {
      let provided: string[] | null = null;
      if (suppliedElements && index < suppliedElements.length) {
        const candidate = suppliedElements[index];
        if (isRecord(candidate) && Array.isArray(candidate.kgNodeIds)) {
          provided = candidate.kgNodeIds.map(String);
        }
      }
      if (provided === null && claimNodeIds !== null) provided = claimNodeIds;
      return {
        id: `C${number}.E${index + 1}`, text: span.text, start: span.start, end: span.end,
        kgNodeIds: provided ?? linkElement(span.text, eligible),
      };
    });
    claims.push({
      id: `C${number}`, number, type, text,
      isIndependent: parentIds.length === 0, parentIds, elements,
      source: "supplied", multipleDependent: parentIds.length > 1,
    });
  }
  const tree: ClaimTree = normalizeClaimTree({ schemaVersion: CLAIM_TREE_SCHEMA, claims });
  const validation = validateClaimTree(tree, kg, {
    jurisdictions: options.jurisdictions ?? defaultJurisdictions,
    feeAcknowledgment: options.feeAcknowledgment ?? null,
  });
  const verbatimPreserved = tree.claims.length === entries.length &&
    tree.claims.every((claim, index) => claim.text === entries[index].text);
  return {
    tree: canonicalClaimTree(tree).document,
    claims: tree.claims,
    verbatimPreserved,
    ...validation,
    hash: claimTreeHash(tree),
  };
}

function makeGeneratedClaim(
  number: number,
  type: ClaimType,
  kind: "independent" | "dependent",
  nodes: Array<{ id: string; description: string; label: string }>,
  parent?: Claim,
): Claim {
  if (kind === "independent") {
    const prefix = type === "method" ? "A method comprising: " : "A system comprising: ";
    let cursor = prefix.length;
    const elementTexts: string[] = [];
    const elements: ClaimElement[] = [];
    nodes.forEach((node, index) => {
      const elementText = (node.description.trim().replace(/\.+$/, "") || node.label);
      if (index > 0) cursor += 2;
      const start = cursor;
      const end = start + elementText.length;
      cursor = end;
      elementTexts.push(elementText);
      elements.push({ id: `C${number}.E${index + 1}`, text: elementText, start, end, kgNodeIds: [node.id] });
    });
    const text = `${prefix}${elementTexts.join("; ")}.`;
    return {
      id: `C${number}`, number, type, text, isIndependent: true, parentIds: [],
      elements, source: "generated", multipleDependent: false,
    };
  }
  const parentClaim = parent!;
  const node = nodes[0];
  const elementText = (node.description.trim().replace(/\.+$/, "") || node.label);
  const parentPhrase = parentClaim.type === "system" ? "system" : "method";
  const prefix = `The ${parentPhrase} of claim ${parentClaim.number}, wherein `;
  const text = `${prefix}${elementText}.`;
  return {
    id: `C${number}`, number, type: parentClaim.type, text,
    isIndependent: false, parentIds: [parentClaim.id],
    elements: [{
      id: `C${number}.E1`, text: elementText, start: prefix.length,
      end: prefix.length + elementText.length, kgNodeIds: [node.id],
    }],
    source: "generated", multipleDependent: false,
  };
}

export function generateClaimTree(
  kgInput: unknown,
  options: {
    jurisdictions?: readonly string[];
    feeAcknowledgment?: JsonObject | null;
    maxClaims?: number;
  } = {},
): JsonObject {
  const kg = normalizeDisclosureKG(kgInput);
  const nodes = eligibleNodes(kg).sort((a, b) => a.id.localeCompare(b.id));
  if (nodes.length === 0) {
    const findings: Finding[] = [{
      ruleId: "CLAIM_GENERATION", targetId: "tree", code: "NO_ELIGIBLE_EVIDENCE",
      severity: "hard_block", message: "Cannot generate claims without Eligible Evidence.",
    }];
    const tree: ClaimTree = { schemaVersion: CLAIM_TREE_SCHEMA, claims: [] };
    return {
      tree: canonicalClaimTree(tree).document, claims: [], passed: false,
      findings, hardBlocks: findings, warnings: [], gaps: [], hash: claimTreeHash(tree),
    };
  }
  const steps = nodes.filter((node) => node.type === "STEP").slice(0, 6);
  const components = nodes.filter((node) => node.type === "COMPONENT").slice(0, 6);
  const methodNodes = steps.length ? steps : nodes.filter((node) => ["DATA_FLOW", "COMPONENT", "EMBODIMENT"].includes(node.type)).slice(0, 6);
  const systemNodes = components.length ? components : nodes.filter((node) => ["COMPONENT", "DATA_FLOW", "OBSERVABLE_ARTIFACT"].includes(node.type)).slice(0, 6);
  const claims: Claim[] = [];
  const used = new Set<string>();
  if (methodNodes.length) {
    claims.push(makeGeneratedClaim(1, "method", "independent", methodNodes));
    for (const node of methodNodes) used.add(node.id);
  }
  if (systemNodes.length) {
    claims.push(makeGeneratedClaim(claims.length + 1, "system", "independent", systemNodes));
    for (const node of systemNodes) used.add(node.id);
  }
  if (claims.length === 0) {
    claims.push(makeGeneratedClaim(1, "method", "independent", [nodes[0]]));
    used.add(nodes[0].id);
  }
  const jurisdictions = options.jurisdictions ?? defaultJurisdictions;
  const caps = jurisdictions.map((jurisdiction) => claimBudgets[jurisdiction]?.maxTotal).filter((value): value is number => typeof value === "number");
  let totalCap = caps.length ? Math.min(...caps) : 10;
  if (options.maxClaims !== undefined) totalCap = Math.min(totalCap, options.maxClaims);
  const dependentNodes = nodes.filter((node) => !used.has(node.id)).sort((a, b) => a.id.localeCompare(b.id));
  for (const node of dependentNodes) {
    if (claims.length >= totalCap) break;
    let parent = claims[0];
    if (["OBSERVABLE_ARTIFACT", "EMBODIMENT", "TERM"].includes(node.type) && claims.length > 1) {
      parent = claims.find((claim) => claim.isIndependent && claim.type === "system") ?? claims[0];
    } else if (["PARAMETER", "ALTERNATIVE", "TECHNICAL_EFFECT", "STEP", "DATA_FLOW"].includes(node.type)) {
      parent = claims.find((claim) => claim.isIndependent && claim.type === "method") ?? claims[0];
    }
    claims.push(makeGeneratedClaim(claims.length + 1, parent.type, "dependent", [node], parent));
  }
  const tree: ClaimTree = normalizeClaimTree({ schemaVersion: CLAIM_TREE_SCHEMA, claims });
  const validation = validateClaimTree(tree, kg, {
    jurisdictions, feeAcknowledgment: options.feeAcknowledgment ?? null,
  });
  return {
    tree: canonicalClaimTree(tree).document,
    claims: tree.claims,
    ...validation,
    hash: claimTreeHash(tree),
  };
}

const prohibitedPatterns: Array<[string, RegExp]> = [
  ["business_method", /\b(financial transaction|business method|payment processing|billing|invoice|tax|advertis\w*|market\w*|auction|trading|insurance|loan|credit score|commercial transaction)\b/i],
  ["mental_process", /\b(mental process|human thought|mental activity|by hand|in the mind)\b/i],
  ["mathematical_relation", /\b(mathematical (?:formula|relation|equation)|pure math|abstract equation|algorithm per se)\b/i],
  ["abstract_idea", /\b(abstract idea|laws? of nature|natural phenomenon)\b/i],
  ["signal_per_se", /\b(signal per se|propagating signal)\b/i],
];

export function findProhibitedCategories(treeInput: unknown): Finding[] {
  const tree = normalizeClaimTree(treeInput);
  const findings: Finding[] = [];
  for (const claim of tree.claims) {
    for (const [category, pattern] of prohibitedPatterns) {
      const match = pattern.exec(claim.text);
      if (match) {
        findings.push({
          ruleId: "PROHIBITED_CATEGORY", targetId: claim.id,
          code: `PROHIBITED_${category.toUpperCase()}`, severity: "hard_block",
          message: `Claim contains a prohibited ${category.replaceAll("_", " ")} limitation.`,
          matched: match[0],
        });
      }
    }
  }
  return findings;
}

export function detectabilityTag(text: string): "wire_api_observable" | "client_ui_binary" | "mixed" | "server_blackbox" {
  const wire = /\b(api|wire|network|packet|response|protocol|http|endpoint|request|bus|data flow)\b/i.test(text);
  const ui = /\b(display|screen|interface|render\w*|button|dashboard|ui|user interface)\b/i.test(text);
  if (wire && ui) return "mixed";
  if (wire) return "wire_api_observable";
  if (ui) return "client_ui_binary";
  return "server_blackbox";
}

export function evaluateDetectability(
  treeInput: unknown,
  options: { kg?: unknown; provided?: JsonObject } = {},
): JsonObject {
  const tree = normalizeClaimTree(treeInput);
  const independent = tree.claims.filter((claim) => claim.isIndependent);
  let entries: Array<{ claimId: string; score: number; tag: string }>;
  if (isRecord(options.provided) && Array.isArray(options.provided.claims)) {
    entries = options.provided.claims.map((entry) => {
      const record = isRecord(entry) ? entry : {};
      return {
        claimId: String(record.claimId ?? record.id ?? ""),
        score: Number(record.score ?? 0),
        tag: String(record.tag ?? "server_blackbox"),
      };
    });
  } else {
    let kgText = "";
    if (options.kg !== undefined) {
      const kg = normalizeDisclosureKG(options.kg);
      kgText = eligibleNodes(kg).map((node) => `${node.label} ${node.description}`).join(" ");
    }
    entries = independent.map((claim) => {
      let tag = detectabilityTag(claim.text);
      let score = tag !== "server_blackbox" ? 0.8 : 0.4;
      if (tag === "server_blackbox" && kgText) {
        const combined = detectabilityTag(`${claim.text} ${kgText}`);
        if (combined !== "server_blackbox") {
          tag = combined;
          score = 0.8;
        } else if (/\b(output|report|artifact|measure|observ|result|trace)\b/i.test(kgText)) {
          tag = "wire_api_observable";
          score = 0.72;
        }
      }
      return { claimId: claim.id, score, tag };
    });
  }
  const nonBlackbox = entries.filter((entry) => entry.tag !== "server_blackbox").map((entry) => entry.score);
  const best = nonBlackbox.length ? Math.max(...nonBlackbox) : null;
  const everyIndependentAtLeast050 = entries.length > 0 && entries.every((entry) => entry.score >= 0.50);
  let band: "pass" | "soft" | "hard";
  if (!everyIndependentAtLeast050 || best === null || best < 0.50) band = "hard";
  else if (best >= 0.70) band = "pass";
  else band = "soft";
  return {
    axis: "detectability", band, bestNonBlackboxScore: best, claims: entries,
    everyIndependentAtLeast050,
    requiresWaiverTier: band === "soft" ? "detectability_soft" : null,
  };
}

export function evaluateDividedInfringement(provided?: JsonObject): JsonObject {
  const data = provided ?? {};
  const singleActorClean = data.singleActorClean ?? true;
  const dividedActorsCount = Number(data.dividedActorsCount ?? 1);
  const attribution = isRecord(data.akamaiAttribution) ? data.akamaiAttribution : null;
  const attributionOk = Boolean(
    attribution &&
    ["direction_control", "joint_enterprise"].includes(String(attribution.theory)) &&
    typeof attribution.specificationBasis === "string" && attribution.specificationBasis.trim() &&
    attribution.judgeConfirmed === true,
  );
  if (singleActorClean !== true) {
    return {
      axis: "divided_infringement", band: "hard", reason: "single_actor_clean_false",
      singleActorClean: false, dividedActorsCount, akamaiAttributionAccepted: false,
    };
  }
  if (dividedActorsCount > 1 && !attributionOk) {
    return {
      axis: "divided_infringement", band: "hard",
      reason: "divided_actors_without_akamai_basis",
      singleActorClean: true, dividedActorsCount, akamaiAttributionAccepted: false,
    };
  }
  return {
    axis: "divided_infringement", band: "pass", reason: "single_actor_clean",
    singleActorClean: true, dividedActorsCount, akamaiAttributionAccepted: attributionOk,
  };
}

export function claimFreezeGate(
  treeInput: unknown,
  kgInput: unknown,
  options: {
    gateChecks?: JsonObject;
    feeAcknowledgment?: JsonObject | null;
    jurisdictions?: readonly string[];
    waiver?: JsonObject | null;
  } = {},
): JsonObject {
  const findings: Finding[] = [];
  const validation = validateClaimTree(treeInput, kgInput, {
    jurisdictions: options.jurisdictions ?? defaultJurisdictions,
    feeAcknowledgment: options.feeAcknowledgment ?? null,
  });
  findings.push(...validation.findings);
  findings.push(...findProhibitedCategories(treeInput));
  const checks = options.gateChecks ?? {};
  const detectability = evaluateDetectability(treeInput, {
    kg: kgInput,
    provided: isRecord(checks.detectability) ? checks.detectability : undefined,
  });
  const divided = evaluateDividedInfringement(
    isRecord(checks.dividedInfringement) ? checks.dividedInfringement : undefined,
  );
  const waivedTiers: JsonObject[] = [];
  if (detectability.band === "hard") {
    findings.push({
      ruleId: "DETECTABILITY", targetId: "tree", code: "DETECTABILITY_HARD_BLOCK",
      severity: "hard_block", message: "Detectability is below the hard-block threshold.",
      score: detectability.bestNonBlackboxScore,
    });
  } else if (detectability.band === "soft") {
    const waiver = isRecord(options.waiver) ? options.waiver : null;
    const waiverOk = Boolean(
      waiver && waiver.tier === "detectability_soft" &&
      (waiver.axis === undefined || waiver.axis === "detectability") &&
      ((typeof waiver.waiverId === "string" && waiver.waiverId.trim()) ||
       (typeof waiver.reason === "string" && waiver.reason.trim().length > 0)),
    );
    if (waiverOk) {
      waivedTiers.push(waiver!);
      findings.push({
        ruleId: "DETECTABILITY", targetId: "tree", code: "DETECTABILITY_SOFT_TIER_WAIVED",
        severity: "warning", message: "Detectability soft tier waived under audited authority.",
        waiverId: waiver!.waiverId ?? waiver!.id,
      });
    } else {
      findings.push({
        ruleId: "DETECTABILITY", targetId: "tree", code: "DETECTABILITY_SOFT_TIER",
        severity: "hard_block",
        message: "Detectability is in the soft tier and requires revision or an audited soft-tier waiver.",
        score: detectability.bestNonBlackboxScore,
      });
    }
  }
  if (divided.band === "hard") {
    findings.push({
      ruleId: "DIVIDED_INFRINGEMENT", targetId: "tree", code: "DIVIDED_INFRINGEMENT_HARD_BLOCK",
      severity: "hard_block",
      message: "Divided infringement requires single-actor clean or confirmed Akamai attribution with factual basis.",
      reason: divided.reason,
    });
  }
  const advisories: string[] = [];
  const kg = normalizeDisclosureKG(kgInput);
  if (!eligibleNodes(kg).some((node) => node.type === "TECHNICAL_EFFECT")) {
    advisories.push("ELIGIBILITY_ADVISORY: no eligible TECHNICAL_EFFECT node grounds a technical effect.");
  }
  const tree = normalizeClaimTree(treeInput);
  if (tree.claims.some((claim) => claim.isIndependent && /\b(configured to|adapted to|means for|operative to)\b/i.test(claim.text))) {
    advisories.push("ENABLEMENT_ADVISORY: independent claim includes functional language requiring spec mechanism support.");
  }
  const hardBlocks = findings.filter((finding) => finding.severity === "hard_block");
  return {
    passed: hardBlocks.length === 0,
    findings, hardBlocks,
    warnings: findings.filter((finding) => finding.severity === "warning"),
    advisories, waivedTiers,
    checks: {
      structure: validation.passed,
      grounding: !findings.some((finding) => finding.code === "GROUNDING_GAP"),
      prohibited: !findings.some((finding) => finding.ruleId === "PROHIBITED_CATEGORY"),
      detectability,
      dividedInfringement: divided,
    },
    validation,
    treeHash: claimTreeHash(tree),
  };
}

export function impactedSlots(
  previousTreeInput: unknown | null,
  nextTreeInput: unknown,
  slots: Array<{ slotId: string; claimElementIds?: string[]; claimIds?: string[] }>,
): { changedElementIds: string[]; impacts: Array<{ slotId: string; impacted: boolean; reason: string }>; impactedSlots: string[]; retainedSlots: string[] } {
  const previous = previousTreeInput ? normalizeClaimTree(previousTreeInput) : { schemaVersion: CLAIM_TREE_SCHEMA, claims: [] } as ClaimTree;
  const next = normalizeClaimTree(nextTreeInput);
  const elements = (tree: ClaimTree) => new Map(tree.claims.flatMap((claim) =>
    claim.elements.map((element) => [element.id, `${claim.id}|${element.text}|${[...element.kgNodeIds].sort().join(",")}`] as const)));
  const prevMap = elements(previous);
  const nextMap = elements(next);
  const changed = new Set<string>();
  for (const id of new Set([...prevMap.keys(), ...nextMap.keys()])) {
    if (prevMap.get(id) !== nextMap.get(id)) changed.add(id);
  }
  const impacts = slots.map((slot) => {
    const referenced = new Set(slot.claimElementIds ?? []);
    for (const claimId of slot.claimIds ?? []) {
      for (const claim of [...previous.claims, ...next.claims]) {
        if (claim.id === claimId) for (const element of claim.elements) referenced.add(element.id);
      }
    }
    const hit = [...referenced].some((id) => changed.has(id));
    return { slotId: slot.slotId, impacted: hit, reason: hit ? "CLAIM_BINDING_CHANGED" : "UNAFFECTED" };
  });
  return {
    changedElementIds: [...changed].sort(),
    impacts,
    impactedSlots: impacts.filter((item) => item.impacted).map((item) => item.slotId).sort(),
    retainedSlots: impacts.filter((item) => !item.impacted).map((item) => item.slotId).sort(),
  };
}

// ---------------------------------------------------------------------------
// Postgres-backed operations.
// ---------------------------------------------------------------------------
function asObject(value: unknown): JsonObject {
  return isRecord(value) ? value : {};
}

function sqlFailure(label: string): Response {
  process.stderr.write(`${label}\n`);
  return failure(503, "Claim Tree service is temporarily unavailable.");
}

async function loadLatestKg(client: PoolClient, tenantId: string, matterId: string): Promise<{ document: JsonObject; revisionId: string } | null> {
  const result = await client.query<{ revision_id: string; document: JsonObject }>(
    `SELECT revision_id, document FROM patent.kg_revisions
      WHERE tenant_id = $1 AND matter_id = $2 ORDER BY created_seq DESC LIMIT 1`,
    [tenantId, matterId],
  );
  const row = result.rows[0];
  return row ? { revisionId: row.revision_id, document: row.document } : null;
}

async function insertClaimRevision(
  client: PoolClient,
  context: { tenantId: string; matterId: string; userId: string; now: Date },
  input: {
    tree: ClaimTree;
    revisionNumber: number;
    parentRevisionId: string | null;
    status: "draft" | "frozen" | "blocked";
    isFrozen: boolean;
    feeAcknowledgment: JsonObject | null;
    freezeReport: JsonObject | null;
    eligibleIds: Set<string>;
  },
): Promise<{ revisionId: string; revisionNumber: number; contentHash: string; status: string }> {
  const canonical = canonicalClaimTree(input.tree);
  const timestamp = context.now.toISOString();
  const row = await client.query<{ revision_id: string; content_hash: string; revision_number: number; status: string }>(
    `INSERT INTO patent.claim_revisions
       (tenant_id, matter_id, revision_number, parent_revision_id, claim_tree, canonical_json,
        content_hash, status, is_frozen, frozen_by_user_id, frozen_at, fee_acknowledgment,
        freeze_report, created_by_user_id, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $15)
     RETURNING revision_id, content_hash, revision_number, status`,
    [context.tenantId, context.matterId, input.revisionNumber, input.parentRevisionId,
     JSON.stringify(canonical.document), canonical.canonicalJson, canonical.hash,
     input.status, input.isFrozen, input.isFrozen ? context.userId : null,
     input.isFrozen ? timestamp : null,
     input.feeAcknowledgment ? JSON.stringify(input.feeAcknowledgment) : null,
     input.freezeReport ? JSON.stringify(input.freezeReport) : null,
     context.userId, timestamp],
  );
  const created = row.rows[0]!;
  for (const claim of canonical.tree.claims) {
    for (const element of claim.elements) {
      const eligibleLinks = element.kgNodeIds.filter((nodeId) => input.eligibleIds.has(nodeId));
      await client.query(
        `INSERT INTO patent.claim_elements
           (tenant_id, matter_id, revision_id, element_id, claim_id, text, start_offset,
            end_offset, kg_node_ids, eligible_link_count, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [context.tenantId, context.matterId, created.revision_id, element.id, claim.id,
         element.text, element.start, element.end, element.kgNodeIds, eligibleLinks.length, timestamp],
      );
    }
  }
  return {
    revisionId: created.revision_id, revisionNumber: created.revision_number,
    contentHash: created.content_hash, status: created.status,
  };
}

async function nextRevisionNumber(client: PoolClient, tenantId: string, matterId: string): Promise<number> {
  const row = await client.query<{ latest: number }>(
    `SELECT COALESCE(MAX(revision_number), 0)::int AS latest FROM patent.claim_revisions
      WHERE tenant_id = $1 AND matter_id = $2`,
    [tenantId, matterId],
  );
  return Number(row.rows[0]?.latest ?? 0) + 1;
}

export function makeClaimTreeOperations(pool: Pool, readIdentity: ReadIdentity, options: { now?: () => Date } = {}) {
  const now = options.now ?? (() => new Date());

  async function actor(): Promise<{ tenantId: string; userId: string; tenantKind: string } | { denied: Response }> {
    let identity;
    try { identity = await readIdentity(); } catch { return { denied: failure(503, "Claim Tree service is temporarily unavailable.") }; }
    if (!identity) return { denied: failure(401, "Sign in with a verified account to continue.") };
    if (identity.emailVerified !== true || typeof identity.id !== "string" || !identity.id.trim()) {
      return { denied: failure(403, "Verify your email to continue.") };
    }
    try {
      const context = await provisionContext(pool, { ...identity, id: identity.id }, now());
      return { tenantId: context.tenantId, userId: identity.id, tenantKind: context.tenantKind };
    } catch {
      return { denied: sqlFailure("web.claim_tree_provision_failed") };
    }
  }

  return {
    async generate(matterId: string, input: unknown): Promise<Response> {
      const auth = await actor();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const body = asObject(input);
      const jurisdictions = Array.isArray(body.jurisdictions) ? body.jurisdictions.map(String) : [...defaultJurisdictions];
      const feeAcknowledgment = isRecord(body.feeAcknowledgment) ? body.feeAcknowledgment : null;
      const maxClaims = typeof body.maxClaims === "number" ? body.maxClaims : undefined;
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: at }, async (client) => {
          const matter = await client.query("SELECT 1 FROM patent.matters WHERE matter_id = $1", [matterId]);
          if (!matter.rows[0]) return failure(404, "Matter not found.");
          const latest = await loadLatestKg(client, auth.tenantId, matterId);
          if (!latest) return failure(409, "Create a Disclosure KG revision first.");
          const generated = generateClaimTree(latest.document, { jurisdictions, feeAcknowledgment, maxClaims });
          if (body.persist === true && generated.passed) {
            const tree = normalizeClaimTree(generated.tree);
            const inserted = await insertClaimRevision(client, { tenantId: auth.tenantId, matterId, userId: auth.userId, now: at }, {
              tree, revisionNumber: await nextRevisionNumber(client, auth.tenantId, matterId),
              parentRevisionId: null, status: "draft", isFrozen: false,
              feeAcknowledgment, freezeReport: null, eligibleIds: eligibleNodeIds(normalizeDisclosureKG(latest.document)),
            });
            return reply({ ...generated, revision: inserted }, 201);
          }
          return reply(generated, 200);
        });
      } catch {
        return sqlFailure("web.claim_tree_generate_failed");
      }
    },

    async importSupplied(matterId: string, input: unknown): Promise<Response> {
      const auth = await actor();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const body = asObject(input);
      const jurisdictions = Array.isArray(body.jurisdictions) ? body.jurisdictions.map(String) : [...defaultJurisdictions];
      const feeAcknowledgment = isRecord(body.feeAcknowledgment) ? body.feeAcknowledgment : null;
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: at }, async (client) => {
          const latest = await loadLatestKg(client, auth.tenantId, matterId);
          if (!latest) return failure(409, "Create a Disclosure KG revision first.");
          let imported: JsonObject;
          try {
            imported = parseSuppliedClaims(body.claims ?? body, latest.document, { jurisdictions, feeAcknowledgment });
          } catch (error) {
            if (error instanceof ClaimTreeError) return failure(422, `Supplied claims rejected: ${error.code}`);
            throw error;
          }
          if (body.persist === true && imported.verbatimPreserved === true && imported.gaps && (imported.gaps as unknown[]).length === 0) {
            const tree = normalizeClaimTree(imported.tree);
            const inserted = await insertClaimRevision(client, { tenantId: auth.tenantId, matterId, userId: auth.userId, now: at }, {
              tree, revisionNumber: await nextRevisionNumber(client, auth.tenantId, matterId),
              parentRevisionId: null, status: "draft", isFrozen: false,
              feeAcknowledgment, freezeReport: null,
              eligibleIds: eligibleNodeIds(normalizeDisclosureKG(latest.document)),
            });
            return reply({ ...imported, revision: inserted }, 201);
          }
          return reply(imported, 200);
        });
      } catch {
        return sqlFailure("web.claim_tree_import_failed");
      }
    },

    async createDraft(matterId: string, input: unknown): Promise<Response> {
      const auth = await actor();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const body = asObject(input);
      const feeAcknowledgment = isRecord(body.feeAcknowledgment) ? body.feeAcknowledgment : null;
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: at }, async (client) => {
          const latest = await loadLatestKg(client, auth.tenantId, matterId);
          if (!latest) return failure(409, "Create a Disclosure KG revision first.");
          const tree = normalizeClaimTree(body.claimTree ?? body.tree);
          const inserted = await insertClaimRevision(client, { tenantId: auth.tenantId, matterId, userId: auth.userId, now: at }, {
            tree, revisionNumber: await nextRevisionNumber(client, auth.tenantId, matterId),
            parentRevisionId: typeof body.parentRevisionId === "string" ? body.parentRevisionId : null,
            status: "draft", isFrozen: false, feeAcknowledgment, freezeReport: null,
            eligibleIds: eligibleNodeIds(normalizeDisclosureKG(latest.document)),
          });
          return reply(inserted, 201);
        });
      } catch (error) {
        if (error instanceof ClaimTreeError) return failure(422, `Invalid claim tree: ${error.code}`);
        return sqlFailure("web.claim_tree_draft_failed");
      }
    },

    async freeze(matterId: string, input: unknown): Promise<Response> {
      const auth = await actor();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const body = asObject(input);
      if (body.confirmHumanFreeze !== true) {
        return failure(422, "Explicit human Claim Freeze confirmation is required.");
      }
      const feeAcknowledgment = isRecord(body.feeAcknowledgment) ? body.feeAcknowledgment : null;
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: at }, async (client) => {
          const latest = await loadLatestKg(client, auth.tenantId, matterId);
          if (!latest) return failure(409, "Create a Disclosure KG revision first.");
          const gate = await client.query<{ status: string; facts: JsonObject }>(
            "SELECT status, facts FROM patent.compliance_gates WHERE matter_id = $1 AND tenant_id = $2",
            [matterId, auth.tenantId],
          );
          if (gate.rows[0]?.status !== "cleared") {
            return failure(409, "Complete the matter compliance declarations before freezing claims.");
          }
          const intended = gate.rows[0].facts.intendedJurisdictions;
          const jurisdictions = Array.isArray(intended) ? intended.map(String) : [...defaultJurisdictions];
          const kg = normalizeDisclosureKG(latest.document);
          const tree = normalizeClaimTree(body.claimTree ?? body.tree);
          let waiver: JsonObject | null = null;
          const preliminary = claimFreezeGate(tree, latest.document, {
            feeAcknowledgment, jurisdictions, waiver: null,
          });
          if (preliminary.passed !== true && isRecord(body.waiverRequest)) {
            const detect = (preliminary.checks as JsonObject).detectability as JsonObject;
            if (detect.band === "soft") {
              const request = body.waiverRequest;
              const waiverRow = await client.query<{
                waiver_id: string; mode: string; verified_practitioner: boolean;
              }>(
                `SELECT waiver_id, mode, verified_practitioner, authority_action_id
                   FROM patent.record_soft_tier_waiver(NULL, $1, 'detectability', 'detectability_soft', $2, $3, $4, $5)`,
                [matterId, typeof request.jurisdiction === "string" ? request.jurisdiction : "US",
                 typeof request.reason === "string" ? request.reason : "",
                 JSON.stringify(isRecord(request.details) ? request.details : {}), at.toISOString()],
              );
              if (!waiverRow.rows[0]) return failure(422, "Soft-tier waiver could not be recorded.");
              waiver = {
                waiverId: waiverRow.rows[0].waiver_id, tier: "detectability_soft",
                axis: "detectability", reason: typeof request.reason === "string" ? request.reason : "",
                mode: waiverRow.rows[0].mode,
                verifiedPractitioner: waiverRow.rows[0].verified_practitioner,
              };
            }
          }
          const report = claimFreezeGate(tree, latest.document, {
            feeAcknowledgment, jurisdictions, waiver,
          });
          if (report.passed !== true) {
            return reply({ error: "Claim Freeze is blocked.", findings: report.hardBlocks, report }, 409);
          }
          const parentRevisionId = typeof body.parentRevisionId === "string" ? body.parentRevisionId : null;
          const inserted = await insertClaimRevision(client, { tenantId: auth.tenantId, matterId, userId: auth.userId, now: at }, {
            tree, revisionNumber: await nextRevisionNumber(client, auth.tenantId, matterId),
            parentRevisionId, status: "frozen", isFrozen: true,
            feeAcknowledgment, freezeReport: report,
            eligibleIds: eligibleNodeIds(kg),
          });
          await client.query(
            `INSERT INTO patent.claim_freeze_events
               (tenant_id, matter_id, revision_id, frozen_by_user_id, content_hash, freeze_report, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [auth.tenantId, matterId, inserted.revisionId, auth.userId,
             inserted.contentHash, JSON.stringify(report), at.toISOString()],
          );
          let impacts: JsonObject | null = null;
          if (parentRevisionId) {
            const parentRow = await client.query<{ claim_tree: JsonObject }>(
              "SELECT claim_tree FROM patent.claim_revisions WHERE revision_id = $1 AND matter_id = $2",
              [parentRevisionId, matterId],
            );
            if (parentRow.rows[0]) {
              const slotRows = await client.query<{ slot_id: string; content: JsonObject | null }>(
                `SELECT slot_id, content FROM patent.spec_slots
                  WHERE tenant_id = $1 AND matter_id = $2 ORDER BY slot_id`,
                [auth.tenantId, matterId],
              );
              const slots = slotRows.rows.map((row) => ({
                slotId: row.slot_id,
                claimElementIds: Array.isArray(row.content?.claimElementIds) ? row.content!.claimElementIds as string[] : [],
                claimIds: Array.isArray(row.content?.claimIds) ? row.content!.claimIds as string[] : [],
              }));
              impacts = impactedSlots(parentRow.rows[0].claim_tree, tree, slots) as unknown as JsonObject;
              for (const impact of impacts.impacts as Array<{ slotId: string; impacted: boolean; reason: string }>) {
                await client.query(
                  `INSERT INTO patent.claim_revision_impacts
                     (tenant_id, matter_id, from_revision_id, to_revision_id, slot_id,
                      impacted, reason, created_at)
                   VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
                  [auth.tenantId, matterId, parentRevisionId, inserted.revisionId,
                   impact.slotId, impact.impacted, impact.reason, at.toISOString()],
                );
                if (impact.impacted) {
                  await client.query(
                    `UPDATE patent.spec_slots SET status = 'needs_redraft', updated_at = $1
                      WHERE tenant_id = $2 AND matter_id = $3 AND slot_id = $4 AND status IN ('drafted','accepted')`,
                    [at.toISOString(), auth.tenantId, matterId, impact.slotId],
                  );
                }
              }
            }
          }
          await recordAudit(client, {
            tenantId: auth.tenantId, matterId, actorUserId: auth.userId,
            eventType: "claim_revision_frozen", subjectId: inserted.revisionId,
            details: { contentHash: inserted.contentHash, revisionNumber: inserted.revisionNumber },
            createdAt: at,
          });
          return reply({
            ...inserted, isFrozen: true, freezeReport: report, waiver, impacts,
          }, 201);
        });
      } catch (error) {
        if (isRecord(error) && typeof error.message === "string" &&
            ["hard_block_not_waivable", "mode_a_legal_waiver_forbidden", "verified_practitioner_required",
             "reason_required", "waiver_axis_invalid"].includes(error.message)) {
          return failure(error.message === "verified_practitioner_required" || error.message === "mode_a_legal_waiver_forbidden" ? 403 : 422,
            "The requested soft-tier waiver is not authorized.");
        }
        if (error instanceof ClaimTreeError) return failure(422, `Invalid claim tree: ${error.code}`);
        return sqlFailure("web.claim_tree_freeze_failed");
      }
    },

    async editFrozen(matterId: string, input: unknown): Promise<Response> {
      const auth = await actor();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const body = asObject(input);
      if (!isUuid(body.baseRevisionId)) return failure(422, "Provide a frozen base revision.");
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: at }, async (client) => {
          const baseRow = await client.query<{ claim_tree: JsonObject; is_frozen: boolean }>(
            "SELECT claim_tree, is_frozen FROM patent.claim_revisions WHERE revision_id = $1 AND matter_id = $2",
            [body.baseRevisionId, matterId],
          );
          const base = baseRow.rows[0];
          if (!base) return failure(404, "Claim revision not found.");
          if (!base.is_frozen) return failure(409, "Base claim revision is not frozen.");
          const latest = await loadLatestKg(client, auth.tenantId, matterId);
          if (!latest) return failure(409, "Disclosure KG is missing.");
          const tree = normalizeClaimTree(body.claimTree ?? body.tree);
          const inserted = await insertClaimRevision(client, { tenantId: auth.tenantId, matterId, userId: auth.userId, now: at }, {
            tree, revisionNumber: await nextRevisionNumber(client, auth.tenantId, matterId),
            parentRevisionId: body.baseRevisionId as string, status: "draft", isFrozen: false,
            feeAcknowledgment: isRecord(body.feeAcknowledgment) ? body.feeAcknowledgment : null,
            freezeReport: null, eligibleIds: eligibleNodeIds(normalizeDisclosureKG(latest.document)),
          });
          const slotRows = await client.query<{ slot_id: string; content: JsonObject | null }>(
            `SELECT slot_id, content FROM patent.spec_slots
              WHERE tenant_id = $1 AND matter_id = $2 ORDER BY slot_id`,
            [auth.tenantId, matterId],
          );
          const slots = slotRows.rows.map((row) => ({
            slotId: row.slot_id,
            claimElementIds: Array.isArray(row.content?.claimElementIds) ? row.content!.claimElementIds as string[] : [],
            claimIds: Array.isArray(row.content?.claimIds) ? row.content!.claimIds as string[] : [],
          }));
          const impact = impactedSlots(base.claim_tree, tree, slots);
          for (const item of impact.impacts) {
            await client.query(
              `INSERT INTO patent.claim_revision_impacts
                 (tenant_id, matter_id, from_revision_id, to_revision_id, slot_id,
                  impacted, reason, created_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
              [auth.tenantId, matterId, body.baseRevisionId, inserted.revisionId,
               item.slotId, item.impacted, item.reason, at.toISOString()],
            );
            if (item.impacted) {
              await client.query(
                `UPDATE patent.spec_slots SET status = 'needs_redraft', updated_at = $1
                  WHERE tenant_id = $2 AND matter_id = $3 AND slot_id = $4`,
                [at.toISOString(), auth.tenantId, matterId, item.slotId],
              );
            }
          }
          return reply({
            ...inserted, requiresRefreeze: true, ...impact,
          }, 201);
        });
      } catch (error) {
        if (error instanceof ClaimTreeError) return failure(422, `Invalid claim tree: ${error.code}`);
        return sqlFailure("web.claim_tree_edit_failed");
      }
    },

    async getLatest(matterId: string): Promise<Response> {
      const auth = await actor();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      try {
        return await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: now() }, async (client) => {
          const row = await client.query<{
            revision_id: string; revision_number: number; content_hash: string; status: string;
            is_frozen: boolean; claim_tree: JsonObject; freeze_report: JsonObject | null; created_at: Date;
          }>(
            `SELECT revision_id, revision_number, content_hash, status, is_frozen, claim_tree,
                    freeze_report, created_at
               FROM patent.claim_revisions
              WHERE tenant_id = $1 AND matter_id = $2
              ORDER BY revision_number DESC, created_at DESC LIMIT 1`,
            [auth.tenantId, matterId],
          );
          const found = row.rows[0];
          if (!found) return failure(404, "No Claim Revision exists for this matter.");
          return reply({
            revisionId: found.revision_id, revisionNumber: found.revision_number,
            contentHash: found.content_hash, status: found.status,
            isFrozen: found.is_frozen, claimTree: found.claim_tree,
            freezeReport: found.freeze_report, createdAt: new Date(found.created_at).toISOString(),
          }, 200);
        });
      } catch {
        return sqlFailure("web.claim_tree_get_failed");
      }
    },

    async listRevisions(matterId: string): Promise<Response> {
      const auth = await actor();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      try {
        return await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: now() }, async (client) => {
          const rows = await client.query<{
            revision_id: string; revision_number: number; content_hash: string; status: string;
            is_frozen: boolean; parent_revision_id: string | null; created_at: Date;
          }>(
            `SELECT revision_id, revision_number, content_hash, status, is_frozen,
                    parent_revision_id, created_at
               FROM patent.claim_revisions
              WHERE tenant_id = $1 AND matter_id = $2 ORDER BY revision_number`,
            [auth.tenantId, matterId],
          );
          return reply(rows.rows.map((row) => ({
            revisionId: row.revision_id, revisionNumber: row.revision_number,
            contentHash: row.content_hash, status: row.status, isFrozen: row.is_frozen,
            parentRevisionId: row.parent_revision_id,
            createdAt: new Date(row.created_at).toISOString(),
          })), 200);
        });
      } catch {
        return sqlFailure("web.claim_tree_list_failed");
      }
    },
  };
}
