-- Distinguish intentionally created sample matters from custom inventions.
-- Existing rows are conservatively treated as custom matters.
ALTER TABLE patent.matters ADD COLUMN IF NOT EXISTS is_sample boolean NOT NULL DEFAULT false;

GRANT INSERT (is_sample) ON patent.matters TO patent_web;
