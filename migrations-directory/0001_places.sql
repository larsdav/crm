-- Shared company directory (read-only for customers). One row per place from
-- open data (Overture Maps). Companies only: no people, only shared inboxes.
CREATE TABLE places (
  id TEXT PRIMARY KEY,              -- Overture GERS id
  name TEXT NOT NULL,
  category TEXT,                    -- Overture category key, e.g. dental_clinic
  website TEXT,
  domain TEXT,                      -- website host without www, for dedupe
  phone TEXT,                       -- E.164
  email TEXT,                       -- shared inbox only (info@, sales@ ...)
  street TEXT,
  city TEXT,
  city_key TEXT,                    -- normalised city for filtering ("st paul" -> "saint paul")
  state TEXT,                       -- two letters
  postal_code TEXT,
  lat REAL,
  lon REAL,
  confidence REAL,
  low_confidence INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL,             -- meta, Microsoft, Foursquare ...
  license TEXT NOT NULL,            -- CDLA-Permissive-2.0, Apache-2.0, CC0-1.0
  release TEXT NOT NULL             -- Overture release the row came from
);
CREATE INDEX places_browse ON places(state, low_confidence, city_key, category, name);
CREATE INDEX places_category ON places(state, category, name);
CREATE INDEX places_domain ON places(domain) WHERE domain IS NOT NULL;

CREATE VIRTUAL TABLE places_fts USING fts5(
  name, category, city,
  content = 'places', content_rowid = 'rowid',
  tokenize = 'unicode61 remove_diacritics 2',
  prefix = '2 3'
);
CREATE TRIGGER places_ai AFTER INSERT ON places BEGIN
  INSERT INTO places_fts(rowid, name, category, city) VALUES (new.rowid, new.name, replace(coalesce(new.category, ''), '_', ' '), new.city);
END;
CREATE TRIGGER places_ad AFTER DELETE ON places BEGIN
  INSERT INTO places_fts(places_fts, rowid, name, category, city) VALUES ('delete', old.rowid, old.name, replace(coalesce(old.category, ''), '_', ' '), old.city);
END;
CREATE TRIGGER places_au AFTER UPDATE ON places BEGIN
  INSERT INTO places_fts(places_fts, rowid, name, category, city) VALUES ('delete', old.rowid, old.name, replace(coalesce(old.category, ''), '_', ' '), old.city);
  INSERT INTO places_fts(rowid, name, category, city) VALUES (new.rowid, new.name, replace(coalesce(new.category, ''), '_', ' '), new.city);
END;

-- Precomputed facets for the filter menus (rebuilt by the loader).
CREATE TABLE facet_categories (state TEXT NOT NULL, category TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (state, category));
CREATE TABLE facet_cities (state TEXT NOT NULL, city_key TEXT NOT NULL, city TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (state, city_key));

-- Provenance: which release and sources are loaded, for the attribution line.
CREATE TABLE directory_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
