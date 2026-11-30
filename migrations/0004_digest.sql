-- Daily summary email: on by default, sent at 7am in the user's own timezone.
ALTER TABLE users ADD COLUMN timezone TEXT;
ALTER TABLE users ADD COLUMN digest INTEGER NOT NULL DEFAULT 1;
-- Local date (YYYY-MM-DD) of the last digest, so a retry never sends twice.
ALTER TABLE users ADD COLUMN digest_sent_on TEXT;
-- Random token for one-click unsubscribe links (no sign-in needed).
ALTER TABLE users ADD COLUMN unsubscribe_token TEXT;
