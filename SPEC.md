# Patent drafting agent — production spec

## Outcome

Turn supplied claims, inventor notes, and optional labeled drawings into an editable patent specification **for human review**. A hosted LLM drafts the prose. Code owns the workflow, checks, and document assembly. No local model, fine-tuning, or training data.

Deliver a live web app on Vercel with WorkOS sign-in and OpenRouter for approved model calls. Authorized users can submit intake, see job progress and review findings, resume interrupted drafts, and privately download the correct revision's DOCX. A local CLI is optional developer tooling, not a deliverable or release milestone.

Support one English-language, jurisdiction-neutral utility patent **review** template. It is not an office-specific filing format. Generating or rewriting claims, prior-art search, drawing generation, and filing are out of scope.

## Inputs and outputs

These names describe data and export contracts, not a requirement to use local files in production.

| File | Contract |
| --- | --- |
| `intake.json` | Working title; numbered claims with verbatim text and explicit parent claim IDs; reviewer-confirmed claim elements identified by stable IDs and exact text spans in their claims; inventor-approved source excerpts with IDs and locators. Excerpts explain what was built or proposed and how it works. Optional: glossary and a registry of supplied drawings with labels, image files, and descriptions. |
| `draft.json` | Saved outline and accepted drafting blocks, including stable paragraph IDs, source links, and claim-element links. Save the intake revision, profile, and prompt versions with the draft. This is the source of truth for rerendering. |
| `review.json` | Status, blocking errors, warnings, inventor questions, and the element → paragraph → source map. Write it even when drafting or export is blocked. |
| `draft.docx` | Editable document marked **Draft — for review, not for filing**. Produce it only when structural checks pass. A blocked revision must not present an earlier DOCX as its output. Word edits are outside the validated snapshot. |

## Workflow

1. **Validate intake.** Code checks claim numbering, parent references to earlier claims, element spans, and unique source and figure IDs. Incomplete inputs return specific questions. Never silently fix or rewrite a claim.
2. **Plan.** Code creates the fixed section slots. The model proposes ordered technical topics for Detailed Description, with claim-element and source IDs for each topic. Code validates the plan, assigns slot IDs, and saves it. Missing technical facts become questions tied to the affected element, not invented content.
3. **Draft by slot.** Draft Background and drawing descriptions first, then each technical topic. Draft Summary and Abstract last from the accepted description so both reflect what it actually says. Each model response must match the requested slot and contain either paragraphs with source IDs and applicable claim-element IDs, or questions. Give it only the relevant supplied claims, evidence, vocabulary, and accepted text needed for continuity. Earlier model prose is not independent evidence. Do not invent embodiments, dimensions, test results, citations, or drawings. Retry an invalid response once; if it still fails, report the slot and keep accepted blocks for resume.
4. **Validate and render.** Code assembles blocks in the saved order: Title → Background → Summary → Brief Description of Drawings (if supplied) → Detailed Description → Claims → Abstract. Append supplied drawings in registry order if present. Code inserts headings, sequential `[0001]`-style numbers on description paragraphs, and reference labels. Copy claim text verbatim. No final LLM rewrite, placement, or renumbering.

## Checks and review

| Severity | Rule |
| --- | --- |
| **Block export** | Wrong or missing required section/slot, malformed block, invalid figure/paragraph/source reference, missing inventor answer needed to draft a slot, or any confirmed claim element without a Detailed Description paragraph linked to an inventor-approved technical source beyond claim text. Generated prose uses typed figure/paragraph references; code resolves their labels and rejects raw figure/numbered-paragraph references that bypass the registry. |
| **Warn** | Exact duplicate paragraphs, apparent glossary inconsistencies, direct references to numbered claims in the description, and potentially limiting or promotional wording. Flag locations; do not auto-rewrite them. |
| **Human review** | Follow the element → paragraph → source trail to check that the text actually supports the element, explains how it works, and adds no unverified facts. Review tone and repetition. A valid link is not proof of support. A qualified patent reviewer decides legal sufficiency, claim scope, and filing requirements. |

**Example:** Claim element `C2.E1` is “a spring biases the latch closed.” Inventor note `S4` explains where the spring attaches and how it returns the latch. The reviewer sees `C2.E1 → [0007] → S4`. If the note only repeats the claim, ask how the spring is mounted and operates; do not guess.

## Reproducibility and confidentiality

- Same frozen intake, draft, drawings, and renderer/profile versions → same section order, text, numbering, and references. Re-export without a model call. Fresh model prose can differ; DOCX zip metadata is not part of the guarantee.
- Only the approved model adapter can send drafting excerpts from the workflow to an external inference provider. Block model calls until OpenRouter and the exact upstream endpoint and its retention/training settings are approved and the project explicitly opts in to sharing. Send only relevant excerpts. No web retrieval, raw prompts/responses in telemetry, or undisclosed fallback provider. Use synthetic inputs until approved.
- Keep the review template versioned. Add filing profiles only when a jurisdiction and application type are chosen and their current rules are verified. Never infer the jurisdiction from location.

## Done when

- On the production URL, a signed-in authorized user submits synthetic intake, sees the review findings and trace map, and downloads the correct DOCX. Anonymous and unauthorized users cannot access intake, job status, or artifacts.
- In production, a worker restart preserves accepted blocks and resumes the job without restarting the draft. Verify failure reporting, backup/restore, and the procedure for rolling back a release. Keep real invention material disabled until the confidentiality gate is approved.
- A synthetic case with independent and dependent claims and a labeled drawing yields a readable DOCX, verbatim claim bodies, and a complete trace map. A no-drawing case omits the drawing section.
- Fixtures with a bad dependency, missing element mapping, invalid source ID, dangling figure reference, or unresolved technical gap produce actionable blockers and no DOCX for that revision.
- A malformed model response cannot change the template or claim text. Resume after a failed slot without regenerating accepted blocks for that intake revision.
- Rendering a frozen draft offline twice yields identical extracted text, headings, numbering, and references. An unapproved project makes zero outbound model requests.

## Basis

[Shea & Yu, AutoSpec](https://arxiv.org/abs/2509.19640v1), §4 and Fig. 2 (outline → slot drafting → assembly), §5 (review rubric). This spec replaces the paper’s fine-tuned model, web retrieval, and model-driven paragraph placement with a hosted API, inventor-supplied evidence, and code-owned export. [WIPO PCT Article 3](https://www.wipo.int/en/web/pct-system/texts/articles/a3) illustrates why the draft is not a full filing package; [USPTO AI guidance](https://www.federalregister.gov/d/2024-07629) informs the provider disclosure gate.
