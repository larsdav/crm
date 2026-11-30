-- Minimal "Find companies" directory for local browser tests (e2e/smoke.cjs), matching
-- the rows test/directory.test.ts uses. Load it into the local crm-directory D1 after
-- migrating:
--   npx wrangler d1 execute crm-directory --local --file e2e/directory-fixture.sql
-- Safe to run repeatedly. Places are deleted before they're re-inserted (rather than only
-- INSERT OR REPLACE) because REPLACE's implicit delete doesn't fire the places_ad trigger,
-- which would leave stale rows in the places_fts full-text index.

DELETE FROM places WHERE id IN (
  '00000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002',
  '00000000-0000-4000-8000-000000000003',
  '00000000-0000-4000-8000-000000000004',
  '00000000-0000-4000-8000-000000000005',
  '00000000-0000-4000-8000-000000000006'
);

INSERT OR REPLACE INTO places (id, name, category, website, domain, phone, street, city, city_key, state, postal_code, low_confidence, source, license, release) VALUES
  ('00000000-0000-4000-8000-000000000001', 'Rochester Dental Clinic', 'dental_clinic', 'https://rochesterdental.example/', 'rochesterdental.example', '+15075550101', '1 Main St', 'Rochester', 'rochester', 'MN', '55901', 0, 'meta', 'CDLA-Permissive-2.0', '2026-11-18'),
  ('00000000-0000-4000-8000-000000000002', 'Park Dental Rochester', 'dental_clinic', 'https://parkdental.example/', 'parkdental.example', '+15075550102', '2 Main St', 'Rochester', 'rochester', 'MN', '55901', 0, 'meta', 'CDLA-Permissive-2.0', '2026-11-18'),
  ('00000000-0000-4000-8000-000000000003', 'Sketchy Dental', 'dental_clinic', NULL, NULL, NULL, '3 Main St', 'Rochester', 'rochester', 'MN', '55901', 1, 'meta', 'CDLA-Permissive-2.0', '2026-11-18'),
  ('00000000-0000-4000-8000-000000000004', 'Twin Cities Plumbing', 'home_service', 'https://tcplumbing.example/', 'tcplumbing.example', '+16125550104', '4 Main St', 'Saint Paul', 'saint paul', 'MN', '55101', 0, 'meta', 'CDLA-Permissive-2.0', '2026-11-18'),
  ('00000000-0000-4000-8000-000000000005', 'Grand Ave Diner', 'restaurant', NULL, NULL, '+16515550105', '5 Main St', 'Saint Paul', 'saint paul', 'MN', '55101', 0, 'meta', 'CDLA-Permissive-2.0', '2026-11-18'),
  ('00000000-0000-4000-8000-000000000006', 'Northwind Traders', 'wholesaler', 'https://northwind.example/', 'northwind.example', NULL, '6 Main St', 'Minneapolis', 'minneapolis', 'MN', '55401', 0, 'meta', 'CDLA-Permissive-2.0', '2026-11-18');

-- Filter menus and the "N Minnesota businesses from open data" line read these.
INSERT OR REPLACE INTO facet_categories (state, category, n) VALUES
  ('MN', 'dental_clinic', 3),
  ('MN', 'home_service', 1),
  ('MN', 'restaurant', 1),
  ('MN', 'wholesaler', 1);

INSERT OR REPLACE INTO facet_cities (state, city_key, city, n) VALUES
  ('MN', 'rochester', 'Rochester', 3),
  ('MN', 'saint paul', 'Saint Paul', 2),
  ('MN', 'minneapolis', 'Minneapolis', 1);

INSERT OR REPLACE INTO directory_meta (key, value) VALUES ('state:MN', '{"release":"2026-11-18","places":6}');
