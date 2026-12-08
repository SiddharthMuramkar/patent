-- Apply as patent_schema. Pending answers live outside frozen intake and the worker cannot read them.
BEGIN;

CREATE TABLE patent.evidence_followups (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id uuid NOT NULL REFERENCES patent.jobs (id),
    element_id text NOT NULL,
    slot_id text NOT NULL,
    paragraph_id text,
    source_id text,
    draft_question_id text,
    question text NOT NULL CHECK (char_length(btrim(question)) BETWEEN 1 AND 600),
    answer_id uuid,
    answer text CHECK (char_length(btrim(answer)) BETWEEN 1 AND 1600),
    next_job_id uuid UNIQUE REFERENCES patent.jobs (id),
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK ((paragraph_id IS NOT NULL AND source_id IS NOT NULL AND draft_question_id IS NULL)
        OR (paragraph_id IS NULL AND source_id IS NULL AND draft_question_id IS NOT NULL)),
    CHECK ((answer IS NULL) = (answer_id IS NULL)),
    CHECK (next_job_id IS NULL OR answer_id IS NOT NULL),
    UNIQUE (job_id, paragraph_id, element_id, source_id),
    UNIQUE (job_id, draft_question_id)
);

CREATE FUNCTION patent.read_evidence_followups(target_project text, target_job uuid)
RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', f.id, 'elementId', f.element_id, 'slotId', f.slot_id,
        'paragraphId', f.paragraph_id, 'sourceId', f.source_id, 'draftQuestionId', f.draft_question_id,
        'question', f.question, 'state', CASE WHEN f.next_job_id IS NOT NULL THEN 'approved'
                                             WHEN f.answer_id IS NOT NULL THEN 'pending' ELSE 'requested' END,
        'answer', CASE WHEN f.answer_id IS NOT NULL THEN jsonb_build_object('id', f.answer_id, 'text', f.answer) END,
        'nextJobId', f.next_job_id
    ) ORDER BY f.created_at, f.id) FILTER (WHERE f.id IS NOT NULL), '[]'::jsonb)
      FROM patent.jobs j JOIN patent.revisions r ON r.id = j.revision_id
      LEFT JOIN patent.evidence_followups f ON f.job_id = j.id
     WHERE j.id = target_job AND r.project_id = target_project
     GROUP BY j.id
$$;

CREATE FUNCTION patent.change_evidence_followup(
    target_project text, target_job uuid, command jsonb, new_versions jsonb
)
RETURNS TABLE (result_status integer, result_body jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    current_status text;
    frozen_intake jsonb;
    frozen_drawings bytea[];
    frozen_versions jsonb;
    current_report jsonb;
    answer_length integer;
    item patent.evidence_followups%ROWTYPE;
    draft_question jsonb;
    next_revision uuid;
    next_job uuid;
    next_intake jsonb;
BEGIN
    SELECT j.status, r.intake, r.drawing_files, r.versions, d.report
      INTO current_status, frozen_intake, frozen_drawings, frozen_versions, current_report
      FROM patent.jobs j JOIN patent.revisions r ON r.id = j.revision_id
      LEFT JOIN patent.drafts d ON d.job_id = j.id
     WHERE j.id = target_job AND r.project_id = target_project
       FOR SHARE OF j;
    IF NOT FOUND THEN
        RETURN QUERY SELECT 404, NULL::jsonb;
        RETURN;
    END IF;
    IF current_status NOT IN ('blocked', 'succeeded', 'failed') OR current_report IS NULL THEN
        RETURN QUERY SELECT 409, NULL::jsonb;
        RETURN;
    END IF;

    CASE command->>'action'
    WHEN 'flag' THEN
        IF NOT COALESCE(command->'syntheticAttestation' = 'true'::jsonb
                        AND char_length(btrim(command->>'question')) BETWEEN 1 AND 600, false) THEN
            RETURN QUERY SELECT 422, NULL::jsonb;
            RETURN;
        END IF;
        -- Derive authorization for the specific edge from the immutable report.
        IF NOT EXISTS (
            SELECT 1
              FROM jsonb_array_elements(current_report->'sections') AS s(slot)
              CROSS JOIN LATERAL jsonb_array_elements(s.slot->'paragraphs') AS p(paragraph)
             WHERE s.slot->>'kind' = 'details' AND s.slot->>'slotId' = command->>'slotId'
               AND p.paragraph->>'id' = command->>'paragraphId'
               AND p.paragraph->'elementIds' ? (command->>'elementId')
               AND p.paragraph->'sourceIds' ? (command->>'sourceId')
        ) THEN
            RETURN QUERY SELECT 409, NULL::jsonb;
            RETURN;
        END IF;
        INSERT INTO patent.evidence_followups (job_id, element_id, slot_id, paragraph_id, source_id, question)
        VALUES (target_job, command->>'elementId', command->>'slotId', command->>'paragraphId',
                command->>'sourceId', command->>'question')
        ON CONFLICT DO NOTHING;
        RETURN QUERY SELECT CASE WHEN FOUND THEN 200 ELSE 409 END, NULL::jsonb;
    WHEN 'answer' THEN
        answer_length := char_length(btrim(command->>'answer'));
        IF NOT COALESCE(command->'syntheticAttestation' = 'true'::jsonb AND answer_length BETWEEN 1 AND 1600, false) THEN
            RETURN QUERY SELECT 422, NULL::jsonb;
            RETURN;
        END IF;
        IF command ? 'draftQuestionId' THEN
            SELECT q.question INTO draft_question
              FROM jsonb_array_elements(current_report->'questions') AS q(question)
             WHERE q.question->>'id' = command->>'draftQuestionId';
            IF NOT FOUND THEN
                RETURN QUERY SELECT 404, NULL::jsonb;
                RETURN;
            END IF;
            INSERT INTO patent.evidence_followups (job_id, element_id, slot_id, draft_question_id, question)
            VALUES (target_job, draft_question->>'elementId', draft_question->>'slotId',
                    draft_question->>'id', draft_question->>'text')
            ON CONFLICT DO NOTHING;
        END IF;
        UPDATE patent.evidence_followups f
           SET answer_id = gen_random_uuid(), answer = command->>'answer'
         WHERE f.job_id = target_job AND f.next_job_id IS NULL
           AND ((f.id = (command->>'questionId')::uuid)
             OR (f.draft_question_id = command->>'draftQuestionId'));
        RETURN QUERY SELECT CASE WHEN FOUND THEN 200 ELSE 409 END, NULL::jsonb;
    WHEN 'approve' THEN
        SELECT f.* INTO item FROM patent.evidence_followups f
         WHERE f.job_id = target_job AND f.id = (command->>'questionId')::uuid
           FOR UPDATE;
        IF NOT FOUND OR item.next_job_id IS NOT NULL OR item.answer_id IS NULL
           OR item.answer_id IS DISTINCT FROM (command->>'answerId')::uuid THEN
            RETURN QUERY SELECT 409, NULL::jsonb;
            RETURN;
        END IF;

        next_intake := jsonb_set(frozen_intake, '{excerpts}', (frozen_intake->'excerpts') || jsonb_build_array(
            jsonb_build_object('id', 'A-' || item.id, 'locator', 'Approved inventor answer',
                'text', item.answer, 'approved', true, 'answerTo', jsonb_build_object(
                    'questionId', item.id, 'jobId', target_job, 'slotId', item.slot_id, 'elementId', item.element_id))
        ));
        IF octet_length(next_intake::text) +
           (SELECT COALESCE(sum(octet_length(image)), 0) FROM unnest(frozen_drawings) AS images(image)) > 2097152 THEN
            RETURN QUERY SELECT 413, NULL::jsonb;
            RETURN;
        END IF;
        -- Question IDs are server allocated; this cannot collide with a normal intake fingerprint.
        -- No checkpoint or accepted draft block is copied to the new job.
        -- Keep the drawing-aware renderer and intake contract when copying the
        -- exact approved original images into the new revision.
        IF cardinality(frozen_drawings) > 0 THEN
            new_versions := new_versions || jsonb_build_object('intake', frozen_versions->'intake',
                                                               'renderer', frozen_versions->'renderer');
        END IF;
        INSERT INTO patent.revisions (project_id, fingerprint, intake, versions, drawing_files)
        VALUES (target_project, 'inventor-answer:' || item.id, next_intake, new_versions, frozen_drawings)
        RETURNING id INTO next_revision;
        INSERT INTO patent.jobs (revision_id) VALUES (next_revision) RETURNING id INTO next_job;
        UPDATE patent.evidence_followups f SET next_job_id = next_job WHERE f.id = item.id;
        RETURN QUERY SELECT 200, jsonb_build_object('jobId', next_job, 'revisionId', next_revision,
                                                   'status', 'queued', 'stage', 'queued', 'errorCode', NULL);
    ELSE
        RETURN QUERY SELECT 422, NULL::jsonb;
    END CASE;
END
$$;

REVOKE ALL ON FUNCTION patent.read_evidence_followups(text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.change_evidence_followup(text, uuid, jsonb, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.read_evidence_followups(text, uuid) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.change_evidence_followup(text, uuid, jsonb, jsonb) TO patent_web;

COMMIT;
