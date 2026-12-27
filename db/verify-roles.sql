-- After all migrations, run with each of the three actual logins. Read-only:
-- no application data, secrets, or identifiers beyond the login name.
SELECT current_user AS login,
       r.rolcanlogin AND NOT (
           r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls
       ) AND NOT EXISTS (
           SELECT FROM pg_catalog.pg_roles n
            WHERE n.rolname = 'neon_superuser' AND pg_has_role(n.oid, 'MEMBER')
       ) AND (
           current_user = 'patent_schema' OR NOT pg_has_role('patent_wall_eval', 'MEMBER')
       ) AS restricted_login,
       CASE WHEN current_user = 'patent_schema' THEN
           p.nspowner = r.oid AND has_database_privilege(current_database(), 'CREATE')
           AND EXISTS (
               SELECT 1 FROM pg_catalog.pg_roles we
                WHERE we.rolname = 'patent_wall_eval'
                  AND NOT we.rolcanlogin AND NOT we.rolsuper AND NOT we.rolcreatedb
                  AND NOT we.rolcreaterole AND NOT we.rolreplication AND we.rolbypassrls
           )
           AND EXISTS (
               SELECT 1 FROM pg_catalog.pg_proc f
                 JOIN pg_catalog.pg_namespace fn ON fn.oid = f.pronamespace
                 JOIN pg_catalog.pg_roles fo ON fo.oid = f.proowner
                WHERE fn.nspname = 'patent' AND f.proname = 'ethical_wall_denied'
                  AND f.pronargs = 3 AND fo.rolname = 'patent_wall_eval'
           )
           AND has_schema_privilege('patent_wall_eval', 'patent', 'USAGE')
           AND NOT has_schema_privilege('patent_wall_eval', 'patent', 'CREATE')
       ELSE
           current_user IN ('patent_web', 'patent_worker')
           AND p.nspowner <> r.oid AND NOT pg_has_role(p.nspowner, 'MEMBER')
           AND has_schema_privilege(p.oid, 'USAGE') AND NOT has_schema_privilege(p.oid, 'CREATE')
           AND NOT has_database_privilege(current_database(), 'CREATE')
           AND NOT pg_has_role('patent_wall_eval', 'MEMBER')
           AND EXISTS (
               SELECT 1 FROM pg_catalog.pg_roles we
                WHERE we.rolname = 'patent_wall_eval'
                  AND NOT we.rolcanlogin AND NOT we.rolsuper AND NOT we.rolcreatedb
                  AND NOT we.rolcreaterole AND NOT we.rolreplication AND we.rolbypassrls
           )
           AND EXISTS (
               SELECT 1 FROM pg_catalog.pg_proc f
                 JOIN pg_catalog.pg_namespace fn ON fn.oid = f.pronamespace
                 JOIN pg_catalog.pg_roles fo ON fo.oid = f.proowner
                WHERE fn.nspname = 'patent' AND f.proname = 'ethical_wall_denied'
                  AND f.pronargs = 3 AND fo.rolname = 'patent_wall_eval'
           )
           AND has_schema_privilege('patent_wall_eval', 'patent', 'USAGE')
           AND NOT has_schema_privilege('patent_wall_eval', 'patent', 'CREATE')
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
           AND NOT has_any_column_privilege('patent.ethical_wall_blocks', 'INSERT,UPDATE')
           AND NOT has_any_column_privilege('patent.break_glass_sessions', 'INSERT,UPDATE')
           AND NOT has_any_column_privilege('patent.break_glass_approvals', 'INSERT,UPDATE')
           AND NOT has_any_column_privilege('patent.practitioner_verifications', 'INSERT,UPDATE')
           AND NOT has_any_column_privilege('patent.practitioner_authority_actions', 'INSERT,UPDATE')
           AND NOT has_any_column_privilege('patent.policy_acceptances', 'INSERT,UPDATE')
           AND NOT has_any_column_privilege('patent.client_authority_attestations', 'INSERT,UPDATE')
           AND NOT has_any_column_privilege('patent.cross_border_disclosures', 'INSERT,UPDATE')
           AND NOT has_any_column_privilege('patent.matter_handoffs', 'INSERT,UPDATE')
           AND NOT has_any_column_privilege('patent.compliance_policies', 'INSERT,UPDATE')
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
               AND has_function_privilege('patent.provision_identity(text,text,text,text,timestamp with time zone)', 'EXECUTE')
               AND has_function_privilege('patent.ethical_wall_denied(uuid,uuid,text)', 'EXECUTE')
               AND has_function_privilege('patent.block_ethical_wall(uuid,text,text,timestamp with time zone)', 'EXECUTE')
               AND has_function_privilege('patent.request_break_glass(uuid,text,text,timestamp with time zone,integer)', 'EXECUTE')
               AND has_function_privilege('patent.approve_break_glass(uuid,timestamp with time zone)', 'EXECUTE')
               AND has_function_privilege('patent.list_matter_members(uuid)', 'EXECUTE')
               AND has_function_privilege('patent.revoke_matter_member(uuid,uuid,timestamp with time zone,text)', 'EXECUTE')
               AND has_function_privilege('patent.invite_external_guest(uuid,text,text,timestamp with time zone)', 'EXECUTE')
               AND has_function_privilege('patent.request_handoff(uuid,text,text,text,timestamp with time zone)', 'EXECUTE')
               AND has_function_privilege('patent.decide_handoff(uuid,text,text,timestamp with time zone)', 'EXECUTE')
               AND has_function_privilege('patent.register_practitioner_verification(text,text,text,text,jsonb,timestamp with time zone,timestamp with time zone)', 'EXECUTE')
               AND has_function_privilege('patent.exercise_practitioner_authority(uuid,text,text,text,jsonb,timestamp with time zone)', 'EXECUTE')
               AND has_function_privilege('patent.accept_policy(text,text,text,jsonb,timestamp with time zone)', 'EXECUTE')
               AND has_function_privilege('patent.attest_client_authority(uuid,text,boolean,boolean,jsonb,timestamp with time zone)', 'EXECUTE')
               AND has_function_privilege('patent.accept_cross_border_disclosure(text,text,timestamp with time zone)', 'EXECUTE')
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
               AND has_function_privilege('patent.ethical_wall_denied(uuid,uuid,text)', 'EXECUTE')
               AND NOT has_function_privilege('patent.provision_identity(text,text,text,text,timestamp with time zone)', 'EXECUTE')
               AND NOT has_function_privilege('patent.request_handoff(uuid,text,text,text,timestamp with time zone)', 'EXECUTE')
               AND NOT has_any_column_privilege('patent.matter_uploads', 'INSERT,UPDATE')
           ELSE false END
       END AS table_permissions
  FROM pg_catalog.pg_roles r CROSS JOIN pg_catalog.pg_namespace p
 WHERE r.rolname = current_user AND p.nspname = 'patent';
