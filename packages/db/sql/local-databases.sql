-- Local and CI only: one control-plane database and one database per data region.
-- In AWS each lives in its own cluster and region (IMPLEMENTATION_PLAN §1).
CREATE DATABASE edusaas_global OWNER edusaas_owner;
CREATE DATABASE edusaas_in OWNER edusaas_owner;
CREATE DATABASE edusaas_us OWNER edusaas_owner;

REVOKE CONNECT ON DATABASE edusaas_global FROM PUBLIC;
REVOKE CONNECT ON DATABASE edusaas_in FROM PUBLIC;
REVOKE CONNECT ON DATABASE edusaas_us FROM PUBLIC;
GRANT CONNECT ON DATABASE edusaas_global TO edusaas_owner, edusaas_edge, edusaas_control;
GRANT CONNECT ON DATABASE edusaas_in TO edusaas_owner, edusaas_app, edusaas_auth;
GRANT CONNECT ON DATABASE edusaas_us TO edusaas_owner, edusaas_app, edusaas_auth;
