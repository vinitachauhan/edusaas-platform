-- Local and CI only. In AWS these roles are created by Terraform, one set per cluster.
-- edusaas_owner: owns all objects and runs migrations.
-- edusaas_app:   regional runtime role for tenant requests. No ownership, no BYPASSRLS.
-- edusaas_auth:  regional identity service role (sessions, credentials). No BYPASSRLS.
-- edusaas_edge:  control-plane runtime role used by the auth edge (directory, edge sessions).
-- edusaas_control: control-plane runtime role used by the Admin console API (ADR 0004).
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('edusaas_owner', 'owner_local_pw'),
    ('edusaas_app',   'app_local_pw'),
    ('edusaas_auth',  'auth_local_pw'),
    ('edusaas_edge',  'edge_local_pw'),
    ('edusaas_control', 'control_local_pw')
  ) AS t(name, pw)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r.name) THEN
      EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L NOBYPASSRLS', r.name, r.pw);
    END IF;
  END LOOP;
END
$$;

-- Tenant copy tooling (ADR 0015 sections 2 and 4) runs as the owner with
-- session_replication_role = replica, so triggers and FK checks do not fire on copied rows.
GRANT SET ON PARAMETER session_replication_role TO edusaas_owner;
