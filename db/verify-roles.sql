-- After all migrations, run with each of the three actual logins. Read-only:
-- no application data, secrets, or identifiers beyond the login name.
SELECT current_user AS login,
       r.rolcanlogin AND NOT (
           r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls
       ) AND NOT EXISTS (
           SELECT FROM pg_catalog.pg_roles n
            WHERE n.rolname = 'neon_superuser' AND pg_has_role(n.oid, 'MEMBER')
       ) AS restricted_login,
       CASE WHEN current_user = 'patent_schema' THEN
           p.nspowner = r.oid AND has_database_privilege(current_database(), 'CREATE')
       ELSE
           current_user IN ('patent_web', 'patent_worker')
           AND p.nspowner <> r.oid AND NOT pg_has_role(p.nspowner, 'MEMBER')
           AND has_schema_privilege(p.oid, 'USAGE') AND NOT has_schema_privilege(p.oid, 'CREATE')
           AND NOT has_database_privilege(current_database(), 'CREATE')
       END AS schema_permissions,
       CASE WHEN current_user = 'patent_schema' THEN
           NOT EXISTS (
               SELECT FROM pg_catalog.pg_class c
                WHERE c.relnamespace = p.oid AND c.relkind = 'r' AND c.relowner <> r.oid
           )
       ELSE
           NOT EXISTS (
               SELECT FROM pg_catalog.pg_class c
                WHERE c.relnamespace = p.oid AND c.relkind = 'r'
                  AND (c.relowner = r.oid OR has_table_privilege(c.oid, 'DELETE,TRUNCATE,TRIGGER'))
           )
           AND NOT has_any_column_privilege('patent.revisions', 'UPDATE')
           AND NOT has_any_column_privilege('patent.docx_exports', 'UPDATE')
           AND NOT has_any_column_privilege('patent.evidence_followups', 'SELECT,INSERT,UPDATE')
           AND NOT has_any_column_privilege('patent.inference_route_approvals', 'INSERT,UPDATE')
           AND NOT has_any_column_privilege('patent.inference_project_opt_ins', 'INSERT,UPDATE')
           AND CASE current_user WHEN 'patent_web' THEN
               has_column_privilege('patent.revisions', 'drawing_files', 'INSERT')
               AND NOT has_column_privilege('patent.revisions', 'drawing_files', 'SELECT')
               AND NOT has_column_privilege('patent.revisions', 'intake', 'SELECT')
               AND NOT has_any_column_privilege('patent.jobs', 'UPDATE')
               AND NOT has_any_column_privilege('patent.drafts', 'INSERT,UPDATE')
               AND NOT has_any_column_privilege('patent.inference_route_approvals', 'SELECT')
               AND NOT has_any_column_privilege('patent.inference_project_opt_ins', 'SELECT')
               AND has_column_privilege('patent.docx_exports', 'contents', 'SELECT')
               AND NOT has_any_column_privilege('patent.docx_exports', 'INSERT')
               AND has_function_privilege('patent.resume_paused_job(text,uuid)', 'EXECUTE')
               AND has_function_privilege('patent.read_evidence_followups(text,uuid)', 'EXECUTE')
               AND has_function_privilege('patent.change_evidence_followup(text,uuid,jsonb,jsonb)', 'EXECUTE')
           WHEN 'patent_worker' THEN
               has_column_privilege('patent.revisions', 'intake', 'SELECT')
               AND has_column_privilege('patent.revisions', 'drawing_files', 'SELECT')
               AND NOT has_any_column_privilege('patent.revisions', 'INSERT')
               AND NOT has_any_column_privilege('patent.jobs', 'INSERT')
               AND has_column_privilege('patent.jobs', 'lease_token', 'UPDATE')
               AND has_column_privilege('patent.drafts', 'blocks', 'UPDATE')
               AND has_table_privilege('patent.inference_route_approvals', 'SELECT')
               AND has_table_privilege('patent.inference_project_opt_ins', 'SELECT')
               AND has_column_privilege('patent.docx_exports', 'contents', 'INSERT')
               AND NOT has_any_column_privilege('patent.docx_exports', 'SELECT')
               AND NOT has_any_column_privilege('patent.public_reference_quota', 'SELECT,INSERT,UPDATE')
               AND NOT has_function_privilege('patent.resume_paused_job(text,uuid)', 'EXECUTE')
               AND NOT has_function_privilege('patent.read_evidence_followups(text,uuid)', 'EXECUTE')
               AND NOT has_function_privilege('patent.change_evidence_followup(text,uuid,jsonb,jsonb)', 'EXECUTE')
           ELSE false END
       END AS table_permissions
  FROM pg_catalog.pg_roles r CROSS JOIN pg_catalog.pg_namespace p
 WHERE r.rolname = current_user AND p.nspname = 'patent';
