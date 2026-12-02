-- Browsing a state (or a city) in name order reads the next page from an index
-- instead of sorting every listing in the state for each page.
CREATE INDEX places_state_name ON places(state, low_confidence, name, id);
CREATE INDEX places_city_name ON places(state, low_confidence, city_key, name, id);
