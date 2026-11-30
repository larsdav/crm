-- A website domain used by many listings (franchise agents, chains, booking platforms)
-- doesn't identify one company: it is shown, but never used to match or merge companies.
ALTER TABLE places ADD COLUMN domain_shared INTEGER NOT NULL DEFAULT 0;
