-- After all migrations (001-031), run with each login role:
--   patent_schema, patent_web, patent_worker, dbos_worker, search_worker, drafting_worker.
-- Read-only audit across all 7 roles (incl. NOLOGIN patent_wall_eval) and all 3 schemas (patent, dbos, search).
SELECT current_user AS login,
       r.rolcanlogin AND NOT (
           r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls
       ) AND NOT EXISTS (
           SELECT FROM pg_catalog.pg_roles n
            WHERE n.rolname = 'neon_superuser' AND pg_has_role(n.oid, 'MEMBER')
       ) AND (
           current_user = 'patent_schema' OR NOT pg_has_role('patent_wall_eval', 'MEMBER')
       ) AS restricted_login,
       CASE current_user WHEN 'patent_schema' THEN
           p.nspowner = r.oid
           AND has_database_privilege(current_database(), 'CREATE')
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
       WHEN 'dbos_worker' THEN
           has_schema_privilege('dbos', 'USAGE')
           AND NOT has_schema_privilege('dbos', 'CREATE')
           AND NOT has_schema_privilege('patent', 'USAGE')
           AND NOT has_schema_privilege('search', 'USAGE')
           AND NOT has_database_privilege(current_database(), 'CREATE')
           AND NOT pg_has_role('patent_wall_eval', 'MEMBER')
       WHEN 'search_worker' THEN
           has_schema_privilege('search', 'USAGE')
           AND NOT has_schema_privilege('search', 'CREATE')
           AND NOT has_schema_privilege('patent', 'USAGE')
           AND NOT has_schema_privilege('dbos', 'USAGE')
           AND NOT has_database_privilege(current_database(), 'CREATE')
           AND NOT pg_has_role('patent_wall_eval', 'MEMBER')
       WHEN 'drafting_worker' THEN
           has_schema_privilege('patent', 'USAGE')
           AND NOT has_schema_privilege('patent', 'CREATE')
           AND NOT has_schema_privilege('search', 'USAGE')
           AND NOT has_schema_privilege('dbos', 'USAGE')
           AND NOT has_database_privilege(current_database(), 'CREATE')
           AND NOT pg_has_role('patent_wall_eval', 'MEMBER')
       WHEN 'patent_web' THEN
           p.nspowner <> r.oid AND NOT pg_has_role(p.nspowner, 'MEMBER')
           AND has_schema_privilege(p.oid, 'USAGE') AND NOT has_schema_privilege(p.oid, 'CREATE')
           AND NOT has_schema_privilege('search', 'USAGE')
           AND NOT has_schema_privilege('dbos', 'USAGE')
           AND NOT has_database_privilege(current_database(), 'CREATE')
           AND NOT pg_has_role('patent_wall_eval', 'MEMBER')
       WHEN 'patent_worker' THEN
           p.nspowner <> r.oid AND NOT pg_has_role(p.nspowner, 'MEMBER')
           AND has_schema_privilege(p.oid, 'USAGE') AND NOT has_schema_privilege(p.oid, 'CREATE')
           AND NOT has_schema_privilege('search', 'USAGE')
           AND NOT has_schema_privilege('dbos', 'USAGE')
           AND NOT has_database_privilege(current_database(), 'CREATE')
           AND NOT pg_has_role('patent_wall_eval', 'MEMBER')
       ELSE false END AS schema_permissions,
       CASE current_user WHEN 'patent_schema' THEN
           NOT EXISTS (
               SELECT FROM pg_catalog.pg_class c
                WHERE c.relnamespace = p.oid AND c.relkind = 'r' AND c.relowner <> r.oid
           )
           AND NOT EXISTS (
               SELECT FROM pg_catalog.pg_class c
                WHERE c.relnamespace = (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = 'search')
                  AND c.relkind = 'r' AND c.relowner <> r.oid
           )
           AND NOT EXISTS (
               SELECT FROM pg_catalog.pg_class c
                WHERE c.relnamespace = (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = 'dbos')
                  AND c.relkind = 'r' AND c.relowner <> r.oid
           )
           -- No USING (true) policy for patent_web on tenant-scoped compliance_evidence_* tables.
           AND NOT EXISTS (
               SELECT 1 FROM pg_catalog.pg_policies pol
                WHERE pol.schemaname = 'patent'
                  AND pol.tablename IN ('compliance_evidence_records', 'compliance_evidence_drafts')
                  AND (pol.qual = 'true' OR pol.with_check = 'true')
           )
           -- Global reference tables must have ENABLE + FORCE RLS.
           AND NOT EXISTS (
               SELECT 1 FROM pg_catalog.pg_class c
                WHERE c.relnamespace = p.oid
                  AND c.relname IN ('schema_migrations', 'deadline_rule_packs', 'office_holidays',
                                    'legal_clause_matrices', 'subprocessor_reviews',
                                    'profile_package_artifacts', 'matter_upload_blobs',
                                    'matter_legacy_links')
                  AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity)
           )
           -- patent_web has zero INSERT grant on global admin tables and zero access on schema_migrations.
           AND NOT has_table_privilege('patent_web', 'patent.subprocessor_reviews', 'INSERT,UPDATE,DELETE')
           AND NOT has_table_privilege('patent_web', 'patent.compliance_evidence_records', 'INSERT,UPDATE,DELETE')
           AND NOT has_table_privilege('patent_web', 'patent.compliance_evidence_drafts', 'INSERT,UPDATE,DELETE')
           AND NOT has_table_privilege('patent_web', 'patent.application_versions', 'INSERT')
           AND NOT has_table_privilege('patent_web', 'patent.schema_migrations', 'SELECT,INSERT,UPDATE,DELETE')
           -- Zero functions in patent/search/dbos grant EXECUTE to PUBLIC.
           AND NOT EXISTS (
               SELECT 1 FROM pg_catalog.pg_proc f
                 JOIN pg_catalog.pg_namespace fn ON fn.oid = f.pronamespace
                WHERE fn.nspname IN ('patent', 'search', 'dbos')
                  AND (f.proacl IS NULL OR has_function_privilege('public', f.oid, 'EXECUTE'))
           )
           -- Strict cross-plane isolation: drafting_worker has zero search.* grants; search_worker has zero patent.* grants.
           AND NOT EXISTS (
               SELECT 1 FROM pg_catalog.pg_class c
                WHERE c.relnamespace = (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = 'search')
                  AND c.relkind = 'r'
                  AND has_table_privilege('drafting_worker', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
           )
           AND NOT EXISTS (
               SELECT 1 FROM pg_catalog.pg_class c
                WHERE c.relnamespace = p.oid
                  AND c.relkind = 'r'
                  AND has_table_privilege('search_worker', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
           )
       WHEN 'dbos_worker' THEN
           NOT EXISTS (
               SELECT FROM pg_catalog.pg_class c
                WHERE c.relnamespace = p.oid AND c.relkind = 'r'
                  AND has_table_privilege(c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
           )
           AND NOT EXISTS (
               SELECT FROM pg_catalog.pg_class c
                WHERE c.relnamespace = (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = 'search')
                  AND c.relkind = 'r'
                  AND has_table_privilege(c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
           )
           AND has_table_privilege('dbos.dbos_migrations', 'SELECT,INSERT,UPDATE')
           AND has_table_privilege('dbos.workflow_status', 'SELECT,INSERT,UPDATE')
           AND has_table_privilege('dbos.operation_outputs', 'SELECT,INSERT,UPDATE')
       WHEN 'search_worker' THEN
           NOT EXISTS (
               SELECT FROM pg_catalog.pg_class c
                WHERE c.relnamespace = p.oid AND c.relkind = 'r'
                  AND has_table_privilege(c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
           )
           AND NOT EXISTS (
               SELECT FROM pg_catalog.pg_class c
                WHERE c.relnamespace = (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = 'dbos')
                  AND c.relkind = 'r'
                  AND has_table_privilege(c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
           )
           AND has_table_privilege('search.search_sessions', 'SELECT,INSERT,UPDATE')
           AND has_table_privilege('search.odp_key_locks', 'SELECT,INSERT,UPDATE,DELETE')
       WHEN 'drafting_worker' THEN
           NOT EXISTS (
               SELECT FROM pg_catalog.pg_class c
                WHERE c.relnamespace = (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = 'search')
                  AND c.relkind = 'r'
                  AND has_table_privilege(c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
           )
           AND NOT EXISTS (
               SELECT FROM pg_catalog.pg_class c
                WHERE c.relnamespace = (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = 'dbos')
                  AND c.relkind = 'r'
                  AND has_table_privilege(c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
           )
           AND NOT EXISTS (
               SELECT FROM pg_catalog.pg_class c
                WHERE c.relnamespace = p.oid AND c.relkind = 'r'
                  AND (c.relowner = r.oid OR has_table_privilege(c.oid, 'DELETE,TRUNCATE,TRIGGER'))
           )
           AND NOT has_table_privilege('patent.schema_migrations', 'SELECT,INSERT,UPDATE,DELETE')
           AND has_table_privilege('patent.kg_revisions', 'SELECT,INSERT')
           AND has_table_privilege('patent.verification_runs', 'SELECT,INSERT,UPDATE')
           AND has_table_privilege('patent.profile_package_artifacts', 'SELECT,INSERT')
           AND has_table_privilege('patent.matter_upload_blobs', 'SELECT,INSERT,UPDATE')
           AND has_table_privilege('patent.docket_workflow_commands', 'SELECT')
           AND has_function_privilege('patent.has_matter_access(uuid,uuid)', 'EXECUTE')
           AND has_function_privilege('patent.is_platform_operator()', 'EXECUTE')
       ELSE
           NOT EXISTS (
               SELECT FROM pg_catalog.pg_class c
                WHERE c.relnamespace = p.oid AND c.relkind = 'r'
                  AND (c.relowner = r.oid OR has_table_privilege(c.oid, 'DELETE,TRUNCATE,TRIGGER'))
           )
           AND NOT EXISTS (
               SELECT FROM pg_catalog.pg_class c
                WHERE c.relnamespace = (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = 'search')
                  AND c.relkind = 'r'
                  AND has_table_privilege(c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
           )
           AND NOT EXISTS (
               SELECT FROM pg_catalog.pg_class c
                WHERE c.relnamespace = (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = 'dbos')
                  AND c.relkind = 'r'
                  AND has_table_privilege(c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
           )
           AND NOT has_table_privilege('patent.schema_migrations', 'SELECT,INSERT,UPDATE,DELETE')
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
               AND NOT has_any_column_privilege('patent.subprocessor_reviews', 'INSERT,UPDATE')
               AND NOT has_any_column_privilege('patent.compliance_evidence_records', 'INSERT,UPDATE')
               AND NOT has_any_column_privilege('patent.compliance_evidence_drafts', 'INSERT,UPDATE')
               AND NOT has_any_column_privilege('patent.application_versions', 'INSERT')
               AND has_function_privilege('patent.has_matter_access(uuid,uuid)', 'EXECUTE')
               AND has_function_privilege('patent.can_write_matter(uuid,uuid)', 'EXECUTE')
               AND has_function_privilege('patent.is_platform_operator()', 'EXECUTE')
               AND NOT has_function_privilege('patent.set_real_data_unlock(boolean,text,timestamp with time zone)', 'EXECUTE')
               AND NOT has_function_privilege('patent.pin_application_version(text,text,text,timestamp with time zone)', 'EXECUTE')
               AND NOT has_function_privilege('patent.record_zdr_catalog_verification(text,text,text,timestamp with time zone,timestamp with time zone,jsonb)', 'EXECUTE')
               AND NOT has_function_privilege('patent.register_profile_verification(jsonb,timestamp with time zone)', 'EXECUTE')
               AND NOT has_function_privilege('patent.enable_profile_route(text,text,uuid,text,timestamp with time zone)', 'EXECUTE')
               AND NOT has_function_privilege('patent.register_eval_fixture(text,text,text,text,jsonb,timestamp with time zone)', 'EXECUTE')
               AND NOT has_function_privilege('patent.transition_eval_fixture(text,text,jsonb,timestamp with time zone)', 'EXECUTE')
               AND NOT has_function_privilege('patent.record_escaped_defect(text,text,text,timestamp with time zone)', 'EXECUTE')
               AND NOT has_function_privilege('patent.record_eval_tier_result(text,text,text,text,integer,jsonb,integer,timestamp with time zone,timestamp with time zone,timestamp with time zone)', 'EXECUTE')
               AND NOT has_function_privilege('patent.record_eval_signoff(text,text,text,text,text,text,text,text,text,timestamp with time zone,timestamp with time zone)', 'EXECUTE')
               AND NOT has_function_privilege('patent.reserve_eval_spend(text,text,text,uuid,integer,boolean,timestamp with time zone)', 'EXECUTE')
               AND NOT has_function_privilege('patent.record_hosted_release_run(text,text,text,timestamp with time zone,timestamp with time zone,timestamp with time zone,jsonb,text)', 'EXECUTE')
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
               AND has_table_privilege('patent.search_litigation_holds', 'SELECT')
               AND has_table_privilege('patent.word_addin_verification_queue', 'SELECT')
               AND has_table_privilege('patent.profile_package_artifacts', 'SELECT,INSERT')
               AND has_table_privilege('patent.matter_upload_blobs', 'SELECT,INSERT,UPDATE')
               AND has_function_privilege('patent.has_matter_access(uuid,uuid)', 'EXECUTE')
               AND has_function_privilege('patent.pin_application_version(text,text,text,timestamp with time zone)', 'EXECUTE')
               AND has_function_privilege('patent.complete_ephemeral_purge(uuid,jsonb,timestamp with time zone)', 'EXECUTE')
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
