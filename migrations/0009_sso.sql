-- SAML single sign-on, one connection per workspace. A connection only signs people in once its
-- email domain is proven with a DNS TXT record (verified_at), and only one workspace can hold a
-- verified domain. Enforcement can only be switched on after a successful SSO sign-in.
CREATE TABLE sso_connections (
  id              TEXT PRIMARY KEY,
  workspace_id    TEXT NOT NULL UNIQUE REFERENCES workspaces(id) ON DELETE CASCADE,
  domain          TEXT NOT NULL,
  idp_entity_id   TEXT NOT NULL,
  idp_sso_url     TEXT NOT NULL,
  idp_cert        TEXT NOT NULL,
  verify_token    TEXT NOT NULL,
  verified_at     INTEGER,
  enforce         INTEGER NOT NULL DEFAULT 0,
  auto_join_role  TEXT CHECK (auto_join_role IN ('member', 'viewer')),
  last_success_at INTEGER,
  created_by      TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE UNIQUE INDEX sso_verified_domain ON sso_connections(domain) WHERE verified_at IS NOT NULL;

-- Outstanding SAML AuthnRequests (InResponseTo): single use, ten minutes.
CREATE TABLE saml_requests (
  id         TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
