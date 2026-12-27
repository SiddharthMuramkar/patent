import { z } from "zod";

const id = z.string().regex(/^[A-Za-z][A-Za-z0-9._-]{0,71}$/);
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const text = (length: number) => z.string().trim().min(1).max(length)
  .refine((value) => !value.includes("\0") && value.isWellFormed());

const commandSchema = z.union([
  z.strictObject({
    action: z.literal("flag"), elementId: id, slotId: id, paragraphId: id, sourceId: id, question: text(600), syntheticAttestation: z.literal(true),
  }),
  z.strictObject({ action: z.literal("answer"), questionId: uuid, answer: text(1600), syntheticAttestation: z.literal(true) }),
  z.strictObject({ action: z.literal("answer"), draftQuestionId: id, answer: text(1600), syntheticAttestation: z.literal(true) }),
  z.strictObject({ action: z.literal("approve"), questionId: uuid, answerId: uuid }),
]);

export type EvidenceCommand = z.infer<typeof commandSchema>;

export type EvidenceFollowUp = {
  id: string;
  elementId: string;
  slotId: string;
  paragraphId: string | null;
  sourceId: string | null;
  draftQuestionId: string | null;
  question: string;
  answer: { id: string; text: string } | null;
  state: "requested" | "pending" | "approved";
  nextJobId: string | null;
};

export type AnswerProvenance = { questionId: string; jobId: string; elementId: string; slotId: string };

export async function readEvidenceCommand(request: Request): Promise<{ command: EvidenceCommand } | { status: number }> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json" ||
      ![null, "identity"].includes(request.headers.get("content-encoding"))) return { status: 415 };
  const limit = 12_288; // generous envelope even for escaped Unicode in the answer.
  if (Number(request.headers.get("content-length")) > limit) return { status: 413 };
  const reader = request.body?.getReader();
  if (!reader) return { status: 400 };
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        void reader.cancel().catch(() => undefined);
        return { status: 413 };
      }
      chunks.push(value);
    }
    const json = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, length));
    const result = commandSchema.safeParse(JSON.parse(json));
    return result.success ? { command: result.data } : { status: 422 };
  } catch {
    return { status: 400 };
  } finally {
    reader.releaseLock();
  }
}
