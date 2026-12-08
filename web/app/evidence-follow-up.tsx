"use client";

import { useEffect, useId, useState, type FormEvent, type ReactNode } from "react";
import type { EvidenceCommand, EvidenceFollowUp } from "../src/evidence-followup";

export type EvidenceTarget = { elementId: string; slotId: string; paragraphId: string; sourceId: string };

export function useEvidenceFollowUps(endpoint?: string) {
  const [items, setItems] = useState<EvidenceFollowUp[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    if (!endpoint) return;
    const controller = new AbortController();
    async function read() {
      try {
        const response = await fetch(endpoint!, { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error("evidence_unavailable");
        const data: EvidenceFollowUp[] = await response.json();
        if (!controller.signal.aborted) {
          setItems(data);
          setLoadError(false);
        }
      } catch {
        if (!controller.signal.aborted) setLoadError(true);
      }
    }
    void read();
    return () => controller.abort();
  }, [endpoint, reload]);

  useEffect(() => {
    if (!items) return;
    const anchor = window.location.hash.slice(1);
    if (!items.some(({ id }) => anchor === `evidence-question-${id}`)) return;
    document.getElementById(anchor)?.scrollIntoView({ block: "center" });
  }, [items]);

  const refresh = () => setReload((value) => value + 1);
  return { items, loadError, refresh };
}

type Send = (form: FormData) => EvidenceCommand;
type FormProps = {
  endpoint: string;
  label: string;
  button: string;
  command: Send;
  onSaved: () => void;
  children?: ReactNode;
};

function EvidenceForm({ endpoint, label, button, command, onSaved, children }: FormProps) {
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const form = new FormData(event.currentTarget);
    const body = command(form);
    if (body.action !== "approve" && form.get("synthetic") !== "yes") {
      setFeedback("Confirm that this is fictional pilot material.");
      return;
    }
    setPending(true);
    setFeedback("");
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        cache: "no-store",
      });
      if (!response.ok) {
        const error = await response.json().catch(() => null);
        setFeedback(typeof error?.error === "string" ? error.error : "Could not save this change. Try again.");
        return;
      }
      setFeedback("Saved.");
      onSaved();
    } catch {
      setFeedback("Could not save this change. Try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <form method="post" action={endpoint} aria-label={label} onSubmit={submit} className="pilot-followup-form">
      {children}
      <button type="submit" disabled={pending}>{pending ? "Saving…" : button}</button>
      <span role="status">{feedback}</span>
    </form>
  );
}

function FictionalText({ name, label, help, maxLength, defaultValue }: {
  name: string;
  label: string;
  help: string;
  maxLength: number;
  defaultValue?: string;
}) {
  const id = useId();
  return (
    <>
      <label htmlFor={id}>{label}</label>
      <p className="pilot-hint" id={`${id}-help`}>{help}</p>
      <textarea id={id} name={name} aria-describedby={`${id}-help`} rows={3} maxLength={maxLength} defaultValue={defaultValue} required />
      <label className="pilot-check" htmlFor={`${id}-attest`}>
        <input id={`${id}-attest`} name="synthetic" type="checkbox" value="yes" required /> This is fictional pilot material.
      </label>
    </>
  );
}

type WorkflowProps = { endpoint: string; items: EvidenceFollowUp[]; onSaved: () => void };

function AnswerForm({ endpoint, onSaved, question, defaultValue }: Omit<WorkflowProps, "items"> & {
  question: { questionId: string } | { draftQuestionId: string };
  defaultValue?: string;
}) {
  const button = defaultValue ? "Replace pending answer" : "Save pending answer";
  return (
    <EvidenceForm endpoint={endpoint} onSaved={onSaved} button={button} label={button}
      command={(form) => ({
        action: "answer", ...question, answer: String(form.get("answer") ?? ""), syntheticAttestation: true,
      })}>
      <FictionalText name="answer" label="Inventor answer (required)" maxLength={1600} defaultValue={defaultValue}
        help="Enter the fictional inventor’s concrete explanation. It will not be used as evidence until you approve it." />
    </EvidenceForm>
  );
}

function EvidenceProgress({ item, endpoint, onSaved, showQuestion }: Omit<WorkflowProps, "items"> & {
  item: EvidenceFollowUp;
  showQuestion?: boolean;
}) {
  const answer = item.answer;
  return (
    <div className="pilot-followup" id={`evidence-question-${item.id}`}>
      {showQuestion && <p><strong>Weak source flagged.</strong> {item.question}</p>}
      {!answer ? (
        <>
          <p>No answer recorded. Copy the question to ask the fictional inventor; this app does not send it.</p>
          <AnswerForm endpoint={endpoint} onSaved={onSaved} question={{ questionId: item.id }} />
        </>
      ) : (
        <>
          <p><strong>{item.nextJobId ? "Approved answer" : "Pending answer — not evidence"}</strong></p>
          <p className="pilot-span">{answer.text}</p>
          {item.nextJobId ? (
            <p><a href={`?job=${encodeURIComponent(item.nextJobId)}`}>Open fresh draft</a> · This earlier revision is unchanged.</p>
          ) : (
            <>
              <p>Approve this exact answer to add it as evidence and draft afresh. This revision stays unchanged.</p>
              <EvidenceForm endpoint={endpoint} onSaved={onSaved} button="Approve answer and start fresh draft"
                label="Approve this inventor answer"
                command={() => ({ action: "approve", questionId: item.id, answerId: answer.id })} />
              <details>
                <summary>Replace pending answer</summary>
                <AnswerForm key={answer.id} endpoint={endpoint} onSaved={onSaved}
                  question={{ questionId: item.id }} defaultValue={answer.text} />
              </details>
            </>
          )}
        </>
      )}
    </div>
  );
}

export function WeakSourceFollowUp({ target, endpoint, items, onSaved }: WorkflowProps & { target: EvidenceTarget }) {
  const existing = items.find((item) => item.paragraphId === target.paragraphId
    && item.slotId === target.slotId && item.sourceId === target.sourceId && item.elementId === target.elementId);
  if (existing) return <EvidenceProgress item={existing} endpoint={endpoint} onSaved={onSaved} showQuestion />;

  return (
    <details className="pilot-followup">
      <summary>Flag weak source {target.sourceId} for {target.elementId}</summary>
      <EvidenceForm endpoint={endpoint} onSaved={onSaved} button="Flag and save question"
        label={`Flag ${target.sourceId} for ${target.elementId} in ${target.paragraphId}`}
        command={(form) => ({
          action: "flag", ...target, question: String(form.get("question") ?? ""), syntheticAttestation: true,
        })}>
        <FictionalText name="question" label="Targeted inventor question (required)" maxLength={600}
          help={`For ${target.paragraphId} in ${target.slotId}, ask what is missing or how this element works. No message is sent.`} />
      </EvidenceForm>
    </details>
  );
}

export function DraftQuestionFollowUp({ questionId, endpoint, items, onSaved }: WorkflowProps & { questionId: string }) {
  const existing = items.find((item) => item.draftQuestionId === questionId);
  if (existing) return <EvidenceProgress item={existing} endpoint={endpoint} onSaved={onSaved} />;
  return (
    <details className="pilot-followup">
      <summary>Record inventor answer</summary>
      <AnswerForm endpoint={endpoint} onSaved={onSaved} question={{ draftQuestionId: questionId }} />
    </details>
  );
}
