-- Per-user daily counters for actions that cost money or reputation (outbound email).
-- Counted across all of a user's workspaces so creating more workspaces doesn't raise the cap.
CREATE TABLE daily_usage (
  user_id TEXT NOT NULL,
  day     TEXT NOT NULL,          -- UTC date, YYYY-MM-DD
  kind    TEXT NOT NULL,
  n       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day, kind)
) WITHOUT ROWID;
CREATE INDEX daily_usage_day ON daily_usage(day);

CREATE INDEX oauth_states_expires ON oauth_states(expires_at);
CREATE INDEX webauthn_challenges_expires ON webauthn_challenges(expires_at);
