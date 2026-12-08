import { z } from "zod";
import { drawingFormats, inspectDrawing, maxDrawings } from "./drawing-files";

export const rawIntakeLimit = 2 * 1024 * 1024;
// Base64 expands raw data by at most 4/3, plus per-file padding. This
// independent pre-parse cap also bounds hostile/whitespace-heavy JSON.
const wireIntakeLimit = 3 * 1024 * 1024;
const oversized = { status: 413, error: "Intake exceeds 2 MiB total. Reduce the text or remove or resize drawings, then try again." };
export const syntheticOnly = "Only fictional, synthetic intake is accepted in this pilot.";

const text = z.string().refine((value) => value.trim().length > 0 && !value.includes("\0") && value.isWellFormed(), {
  error: "Enter non-empty text without invalid characters.",
});
const id = z.string().regex(/^[A-Za-z][A-Za-z0-9._-]{0,63}$/, {
  error: "Use an ID of 1–64 letters, digits, dots, underscores or hyphens, starting with a letter.",
});
const offset = z.number().int().min(0);
const intakeSchema = z.strictObject({
  dataClass: z.literal("synthetic"),
  syntheticAttestation: z.literal(true),
  title: text,
  claims: z.array(z.strictObject({
    id,
    number: z.number().int().positive(),
    text,
    parentIds: z.array(id),
    elements: z.array(z.strictObject({
      id, start: offset, end: offset, text, confirmed: z.boolean(),
    })).min(1),
  })).min(1),
  excerpts: z.array(z.strictObject({ id, locator: text, text, approved: z.boolean() })).min(1),
  glossary: z.array(z.strictObject({ term: text, definition: text })).optional(),
  drawings: z.array(z.strictObject({
    id,
    label: text.pipe(z.string().max(120).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u, { error: "Enter a single-line label." })),
    description: text.pipe(z.string().max(1600)),
    approved: z.literal(true, { error: "Approve this fictional drawing and its description." }),
    mime: z.enum(drawingFormats, { error: "Select a PNG or JPEG drawing." }),
    data: z.string(),
  })).max(maxDrawings).optional(),
});

type Incoming = z.infer<typeof intakeSchema>;
export type Drawing = Omit<NonNullable<Incoming["drawings"]>[number], "data" | "approved"> & {
  width: number;
  height: number;
};
export type Intake = Omit<Incoming, "drawings"> & { drawings?: Drawing[] };
export type IntakeIssue = { path: string; message: string };
type IntakeResult =
  | { intake: Intake; drawingFiles: Buffer[] }
  | { status: number; error: string; issues?: IntakeIssue[] };

async function validateIntake(input: unknown, wireBytes: number): Promise<IntakeResult> {
  if (!input || typeof input !== "object" || !("dataClass" in input) || input.dataClass !== "synthetic" ||
      !("syntheticAttestation" in input) || input.syntheticAttestation !== true) {
    return { status: 422, error: syntheticOnly };
  }

  if (wireBytes > rawIntakeLimit && (!("drawings" in input) || !Array.isArray(input.drawings) || !input.drawings.length)) return oversized;

  const parsed = intakeSchema.safeParse(input);
  const error = "Correct the fields below and submit again. No claims were changed.";
  if (!parsed.success) {
    // Do not use messages that reflect unknown property names or submitted values.
    const issues = parsed.error.issues.slice(0, 20).map((issue) => ({
      path: issue.path.join(".") || "intake",
      message: issue.code === "unrecognized_keys" ? "Remove unsupported fields." : issue.message,
    }));
    return { status: 422, error, issues };
  }

  const issues: IntakeIssue[] = [];
  const add = (path: string, message: string) => {
    if (issues.length < 20) issues.push({ path, message });
  };
  const ids = new Set<string>();
  const markId = (value: string, path: string) => {
    if (ids.has(value)) add(path, "Choose a stable ID not used elsewhere in this intake.");
    ids.add(value);
  };
  const earlierClaims = new Set<string>();
  parsed.data.claims.forEach((claim, index) => {
    const path = `claims.${index}`;
    markId(claim.id, `${path}.id`);
    const expected = index + 1;
    if (claim.number !== expected) add(`${path}.number`, `Enter claim number ${expected}; claims must start at 1 and be consecutive.`);
    const writtenNumber = /^\s*(\d+)[.)]/.exec(claim.text);
    if (writtenNumber && Number(writtenNumber[1]) !== claim.number) {
      add(`${path}.text`, "The leading number in the supplied claim text must match the claim number.");
    }
    const parents = new Set<string>();
    claim.parentIds.forEach((parentId, parentIndex) => {
      const parentPath = `${path}.parentIds.${parentIndex}`;
      if (!earlierClaims.has(parentId) || parentId === claim.id) add(parentPath, "Use the ID of an earlier claim as the parent.");
      else if (parents.has(parentId)) add(parentPath, "List each parent ID only once.");
      parents.add(parentId);
    });
    claim.elements.forEach((element, elementIndex) => {
      const elementPath = `${path}.elements.${elementIndex}`;
      markId(element.id, `${elementPath}.id`);
      if (element.end <= element.start || element.end > claim.text.length ||
          claim.text.slice(element.start, element.end) !== element.text) {
        add(elementPath, "Provide the exact text at the supplied start (inclusive) and end (exclusive) UTF-16 positions.");
      }
      if (!element.confirmed) add(`${elementPath}.confirmed`, "Confirm this claim element against the original text.");
    });
    earlierClaims.add(claim.id);
  });
  parsed.data.excerpts.forEach((excerpt, index) => {
    markId(excerpt.id, `excerpts.${index}.id`);
    if (!excerpt.approved) add(`excerpts.${index}.approved`, "Approve this excerpt separately from the claim elements.");
  });
  const { drawings, ...intake } = parsed.data;
  const drawingFiles: Buffer[] = [];
  const labels = new Set<string>();
  let rawBytes = wireBytes;
  for (const [index, drawing] of (drawings ?? []).entries()) {
    const path = `drawings.${index}`;
    markId(drawing.id, `${path}.id`);
    const label = drawing.label.trim().toLowerCase();
    if (labels.has(label)) add(`${path}.label`, "Use a different label for each drawing.");
    labels.add(label);
    const bytes = Buffer.from(drawing.data, "base64");
    if (!bytes.length || bytes.toString("base64") !== drawing.data) {
      add(`${path}.data`, "Select the drawing file again; its base64 data is invalid.");
    }
    rawBytes += bytes.length - drawing.data.length;
    drawingFiles.push(bytes);
  }
  if (rawBytes > rawIntakeLimit) return oversized;
  if (issues.length) return { status: 422, error, issues };

  const registry: Drawing[] = [];
  for (const [index, drawing] of (drawings ?? []).entries()) {
    const inspected = await inspectDrawing(drawingFiles[index], drawing.mime);
    if ("error" in inspected) add(`drawings.${index}.data`, inspected.error);
    else registry.push({ id: drawing.id, label: drawing.label, description: drawing.description,
      mime: drawing.mime, ...inspected });
  }
  if (issues.length) return { status: 422, error, issues };
  return { intake: registry.length ? { ...intake, drawings: registry } : intake, drawingFiles };
}

export async function readIntake(request: Request): Promise<IntakeResult> {
  const wireTooLarge = { status: 413, error: "The JSON upload exceeds 3 MiB. Reduce text or remove drawings, then try again." };
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json" ||
      ![null, "identity"].includes(request.headers.get("content-encoding"))) {
    return { status: 415, error: "Send uncompressed JSON (application/json)." };
  }
  if (Number(request.headers.get("content-length")) > wireIntakeLimit) return wireTooLarge;
  const reader = request.body?.getReader();
  if (!reader) return { status: 400, error: "Provide a JSON intake body." };
  const chunks: Uint8Array[] = [];
  let length = 0;
  let input: unknown;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > wireIntakeLimit) {
        void reader.cancel().catch(() => undefined);
        return wireTooLarge;
      }
      chunks.push(chunk.value);
    }
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, length));
    input = JSON.parse(decoded);
  } catch {
    return { status: 400, error: "Provide valid UTF-8 JSON." };
  } finally {
    reader.releaseLock();
  }
  return validateIntake(input, length);
}
