-- One-time 6-digit sign-in codes paired with magic-link tokens so users who
-- open the sign-in email on a different device can enter the code instead.
ALTER TABLE login_tokens ADD COLUMN code_hash TEXT;
ALTER TABLE login_tokens ADD COLUMN code_attempts INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS login_tokens_email_active ON login_tokens(email, created_at);
