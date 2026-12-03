# Operations

How the production service is run and checked. Production is the `crm` Worker at
https://crm.predigg.com, on the Cloudflare account that owns `predigg.com`.

## Deploys

- Every push to `main` is built and deployed by Cloudflare Workers Builds.
- Build command: `npm run verify && CLOUDFLARE_ENV=production npm run build`.
  `verify` runs the typecheck and the worker test suite. If any test fails, the build stops, and
  neither the D1 migrations nor the deploy run.
- Deploy command: applies the `crm-control` and `crm-directory` migrations, then `wrangler deploy`.
- GitHub Actions (`.github/workflows/ci.yml`) also runs the two browser suites. They don't block a
  deploy, so check the run after pushing.

## Alerts and logs

- `opsAlert` (`src/worker/lib/ops.ts`) always writes an error-level log line
  (`"where":"ops-alert"`). It also emails `OPS_ALERT_EMAIL` when that variable is set on the
  Worker. It fires for:
  - a workspace with no successful backup for 2 days;
  - erasure clean-up that ran out of retries.
- Browser errors reach Workers Logs as `"type":"client_error"` lines, with share tokens and email
  addresses removed. They are also counted in Analytics Engine.
- Query strings are redacted from logs (`observability.redact_query_string`).

## Metrics (Analytics Engine dataset `crm_api`)

- Per request: `blob1` method, `blob2` route, `blob3` workspace, `double1` status, `double2` ms.
- Product events: `blob1` is `signup`, `workspace_created` or `client_error`.

```sql
SELECT blob2 AS method, sum(_sample_interval) AS signups
FROM crm_api
WHERE blob1 = 'signup' AND timestamp > NOW() - INTERVAL '7' DAY
GROUP BY method
```

- For page-view analytics without cookies, enable **Cloudflare Web Analytics** on the `predigg.com`
  zone (Cloudflare dashboard → Web Analytics → enable automatic script injection for
  `crm.predigg.com`). No third-party script or cookie banner is needed.

## Backups and the restore drill

- Nightly per-workspace backups are stored under `backups/<workspace>/<date>/` in R2 `crm-files`.
- The app deletes backups older than 30 days, but always keeps the newest seven successful ones.
- The R2 lifecycle rule `crm-expire-backups` deletes anything older than 365 days. It is only a
  safety net, and must stay longer than the app's own retention.
- Deleting a workspace deletes its backups straight away.

**Restore drill (do it once before launch, then quarterly):**

1. Open a real workspace and go to Settings → Data → Backups.
2. Choose Restore on the newest backup. This creates a new workspace called
   "<name> (restored <date>)"; the original is not touched.
3. Wait for the restore to finish. Then compare the restored workspace with the original:
   - counts of people, companies, deals and tasks;
   - one record's timeline;
   - an attachment download;
   - a quote PDF.
4. Delete the restored workspace (Settings → Workspace → Delete).
5. Note the date and the time the restore took.

## Workspace databases

- Each workspace is its own SQLite database inside a Durable Object. A statement can bind at most
  100 values, so code that builds `IN (...)` lists must split them into chunks (`MAX_IN` in
  `src/worker/do/workspace.ts`).
- The nightly prune also runs `PRAGMA optimize`, so the query planner's statistics stay current.
- Automatic sequence emails go out 50 at a time. If a batch fills up, the hourly job queues another
  round a minute later, up to 10 rounds an hour.
- `test/audit-db.test.ts` seeds a large workspace and fails if a common screen reads more rows than
  its budget. Run it after changing a query or an index.

## Email

- DMARC for `predigg.com` is `p=reject`. Aggregate reports go to Cloudflare DMARC Management
  (`rua=...@dmarc-reports.cloudflare.net`). Read them in the dashboard under the zone's Email
  → DMARC Management.

## Secrets

These are set on the Worker. Never commit them.

- `TURNSTILE_SECRET`: bot checks on sign-in and on the public forms.
- `AUTH_PEPPER`: the HMAC key for sign-in codes. Rotating it invalidates codes that are in flight
  (10-minute lifetime) and nothing else.
- `OPS_ALERT_EMAIL`: address that receives `opsAlert` emails when nightly backups stall or erasure
  clean-up exhausts retries (set in Cloudflare Workers Variables/Secrets before launch).
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET`:
  optional OAuth credentials to enable "Sign in with Google" / "Sign in with Microsoft".

## Contacts

- `privacy@predigg.com` and `security@predigg.com` are published in the legal pages and in
  `/.well-known/security.txt`. They are defined in `src/shared/contact.ts`.
- These mailboxes must exist, for example through Cloudflare Email Routing.
- `security.txt` expires on 2027-12-01. Renew it before then.
