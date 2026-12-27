import type { Intake } from "./intake";

export type DraftProfile = "scripted" | "live-synthetic";
export const liveDraftRequestKiB = 48;
export const liveDraftLimitMessage =
  "The outline exceeds the live drafting limit of 48 KiB per request. Shorten the relevant excerpts or split the work into separate intakes, then submit again.";

export function readDraftProfile(): DraftProfile | null {
  const profile = process.env.PATENT_DRAFT_PROFILE ?? "scripted";
  return profile === "scripted" || profile === "live-synthetic" ? profile : null;
}

export function exceedsLiveOutlineLimit(intake: Intake): boolean {
  // The model sees a JSON string inside the HTTP JSON. This lower bound
  // excludes prompt, schema, relevant glossary and later generated context.
  // The worker checks each complete outgoing body; neither layer truncates.
  const claims = intake.claims.map(({ id, number, parentIds, elements }) => ({
    id, number, parentIds, elements: elements.filter(({ confirmed }) => confirmed).map(({ id, text }) => ({ id, text })),
  }));
  const sources = intake.excerpts.filter(({ approved }) => approved).map(({ id, text }) => ({ id, text }));
  return Buffer.byteLength(JSON.stringify(JSON.stringify({ claims, sources }))) > liveDraftRequestKiB * 1024;
}
