-- Apply directly as patent_schema. Only anonymous UTC day/count state is retained.
BEGIN;

CREATE TABLE patent.public_reference_quota (
    singleton boolean PRIMARY KEY CHECK (singleton),
    utc_day date NOT NULL,
    sends integer NOT NULL CHECK (sends BETWEEN 1 AND 20)
);
GRANT SELECT (singleton, utc_day, sends), INSERT (singleton, utc_day, sends),
      UPDATE (utc_day, sends) ON patent.public_reference_quota TO patent_web;

COMMIT;
