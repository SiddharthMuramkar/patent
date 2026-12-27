import type { Job } from "./database";
import type { AnswerProvenance } from "./evidence-followup";
import type { Intake } from "./intake";

export type DraftQuestion = { id: string; slotId: string; elementId: string; text: string };
export type DraftParagraph = { id: string; text: string; sourceIds: string[]; elementIds: string[]; paragraphRefs: string[]; figureIds?: string[] };
export type DraftFinding = {
  code: string;
  severity: "block" | "warning";
  slotId?: string;
  paragraphId?: string;
  relatedParagraphId?: string;
  elementId?: string;
  questionId?: string;
};

export type DraftReport = {
  outcome: "blocked" | "structural_pass";
  title: string;
  drawings?: Pick<NonNullable<Intake["drawings"]>[number], "id" | "label" | "description">[];
  claims: Intake["claims"];
  sources: { id: string; locator: string; text: string; claimTextOnly: boolean; answerTo?: AnswerProvenance }[];
  sections: {
    slotId: string;
    kind: "background" | "details" | "summary" | "abstract";
    heading: string;
    state: "accepted" | "questions" | "failed" | "pending";
    paragraphs: DraftParagraph[];
    questions: DraftQuestion[];
  }[];
  trace: {
    claimId: string;
    elementId: string;
    paragraphs: { paragraphId: string; sourceIds: string[]; hasTechnicalSource: boolean }[];
  }[];
  findings: DraftFinding[];
  questions: DraftQuestion[];
};

export type DraftReview = Job & {
  report: DraftReport | null;
  exports: { current: boolean; history: string[] };
};
