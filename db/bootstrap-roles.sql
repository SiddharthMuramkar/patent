-- Run once per isolated environment with a role administrator.
-- Set unique passwords through your secret handling workflow; do not embed them here.
BEGIN;
-- Serialize concurrent bootstrap callers on the same setup database.
SELECT pg_advisory_xact_lock(74129, 1);
DO $roles$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'patent_schema') THEN
        CREATE ROLE patent_schema LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    END IF;
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'patent_web') THEN
        CREATE ROLE patent_web LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    END IF;
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'patent_worker') THEN
        CREATE ROLE patent_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    END IF;
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbos_worker') THEN
        CREATE ROLE dbos_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    END IF;
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'search_worker') THEN
        CREATE ROLE search_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    END IF;
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'drafting_worker') THEN
        CREATE ROLE drafting_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    END IF;
    -- Internal NOLOGIN owner of the SECURITY DEFINER ethical-wall evaluator.
    -- BYPASSRLS lets the evaluator read wall/break-glass tables without recursing through RLS.
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'patent_wall_eval') THEN
        CREATE ROLE patent_wall_eval NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS;
    END IF;
END;
$roles$;
-- Let the schema migration role transfer evaluator function ownership to patent_wall_eval.
GRANT patent_wall_eval TO patent_schema;
-- Needed by the schema owner for its own schema, not by either runtime role.
DO $db$
BEGIN
    EXECUTE format('GRANT CREATE ON DATABASE %I TO patent_schema', current_database());
END;
$db$;
COMMIT;
