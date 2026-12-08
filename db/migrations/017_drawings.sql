-- Store drawing files in registry order on the locked revision row. Neither
-- runtime can amend a revision, and the web role cannot read the raw images.
BEGIN;

ALTER TABLE patent.revisions
    ADD COLUMN drawing_files bytea[] NOT NULL DEFAULT '{}',
    ADD CONSTRAINT revision_drawing_count
        CHECK (cardinality(drawing_files) = jsonb_array_length(COALESCE(intake->'drawings', '[]'::jsonb)));

GRANT INSERT (drawing_files) ON patent.revisions TO patent_web;
GRANT SELECT (drawing_files) ON patent.revisions TO patent_worker;

COMMIT;
