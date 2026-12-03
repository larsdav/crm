-- How each session was signed in to, so "Require SSO" can sign out the others.
ALTER TABLE sessions ADD COLUMN method TEXT;

-- SAML requests are bound to the browser that started them (nonce cookie), and
-- expired ones are purged hourly.
ALTER TABLE saml_requests ADD COLUMN nonce_hash TEXT;
CREATE INDEX saml_requests_expires ON saml_requests(expires_at);

-- Indexes for clean-up and revocation paths that were scanning whole tables.
CREATE INDEX IF NOT EXISTS invites_expires ON invites(expires_at);
CREATE INDEX IF NOT EXISTS api_keys_creator ON api_keys(workspace_id, created_by);
