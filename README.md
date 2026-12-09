# CRM on Cloudflare

A fast, keyboard-first CRM for sales teams, built entirely on Cloudflare's developer platform (Workers Paid plan). See [`docs/SPEC.md`](docs/SPEC.md) for the product research, architecture and roadmap.

## What works today (Phase 0 + Phase 1)

- **Sign-in** with email magic links (no passwords), Turnstile bot protection, hardened sessions.
- **Workspaces** with owner / admin / member / viewer roles, email invites bound to the invited address.
- **People, Companies, Deals, Tasks** with inline editing, soft delete + undo, duplicate blocking (one person per email, one company per domain), and typed **custom fields**.
- **Deal pipeline board** with drag and drop (mouse, touch long-press, and keyboard), stage totals, "gone quiet" warnings, and a table view. Multiple pipelines.
- **Activity timeline** per record: notes, calls, meetings, emails and stage changes, rolled up from people to their company.
- **Email capture**: BCC or forward to your workspace address (`<alias>@INBOUND_DOMAIN`). Emails are matched to people, companies and open deals. Unknown contacts and their companies are created, and forwarded threads use the original participants.
- **Today view**: overdue and due tasks, deals closing in 14 days, deals gone quiet.
- **⌘K command palette** with full-text search across records and notes.
- **Live updates**: changes appear in every open browser instantly.
- **CSV import** with column auto-mapping and dedupe, and **full JSON export**. Nightly backups of every workspace go to R2.

## Phase 2 (built)

- **Public REST API** with workspace-scoped API keys (read & write, or read only), stored hashed and shown once. OpenAPI document at `/api/openapi.json`.
- **Webhooks**: subscribe to events like `deals.stage_changed` or `people.created`. Each delivery is signed with HMAC-SHA256 (`X-CRM-Signature: t=…,v1=…`) and carries a unique `X-CRM-Delivery` id for deduping. Failures retry with backoff for about an hour, then go to a dead-letter queue. An endpoint is disabled after 25 failures in a row. URLs must be public `https://` hostnames.
- **Automations**: "when a deal enters Proposal, wait 3 days, and if it's still there, create a follow-up task for the owner". Triggers: record created, stage entered, deal won or lost. Actions: create task, assign owner, email owner. Delays run as durable **Workflows**.
- **Duplicates**: same-name people at the same company and same-name companies are grouped; merging moves deals, tasks and timeline over and fills empty fields.
- **Send email from the CRM**: from a person's page. It's logged to their timeline, company and open deals, and replies go to the rep's inbox.

## Phase 3 (built)

- **Deal health**: explainable rules, no AI. Flags past close date, gone quiet (14+ days), no next step, a single contact, and stuck in stage (30+ days). Shown on the board, the deal page, the dashboard and over MCP.
- **Catch me up**: an AI summary of any person, company or deal (Workers AI `llama-3.3-70b-instruct-fp8-fast`, JSON output). Cached until the record or its timeline changes.
- **Suggestions from email**: captured emails are mined for job titles, phone numbers (from signatures) and follow-ups the rep committed to. These become suggestions you accept or dismiss. Only empty fields are suggested, and only for people actually on the email.
- **Semantic search**: notes and emails are embedded (`bge-base-en-v1.5` → Vectorize `crm-activities`, filtered per workspace) and merged with keyword search, so "pricing concerns" finds "too expensive".
- **Dashboard**: pipeline by stage, 6-month weighted forecast, wins by month, win rate and sales cycle, activity, and deals needing attention. Charts have hover tooltips and a table view.
- **MCP server** at `/api/w/<workspace_id>/mcp` (Streamable HTTP, API-key auth) so Claude and other agents can search, read and update the CRM. Read-only keys get read-only tools.
- AI calls go through **AI Gateway** `crm` (caching, logs, 300 requests/min) and are rate-limited per user (`RL_AI`, 30/min). Without the AI bindings, every AI feature switches off and the rest of the CRM is unaffected.

Runtime settings: `limits.cpu_ms = 10000` (runaway-cost guard; normal requests use well under 50 ms) and Smart Placement.

How events flow: every change writes an event row in the same transaction as the change (outbox). A Durable Object alarm drains new events, fans webhook deliveries out to a **Queue**, and runs or schedules automations. Delivery is at-least-once.

## Architecture

```
Browser (React SPA) ──HTTPS/WebSocket──▶ Worker (Hono, /api/*) ──▶ D1: users, sessions, workspaces, memberships
                                             │
                                             ├──▶ WorkspaceDO (one SQLite Durable Object per workspace)
                                             │      records, timeline, FTS5 search, audit log, live WebSockets
                                             ├──▶ R2: raw inbound emails, nightly backups
Email Routing ──▶ email() handler ───────────┘
Cron (03:17 UTC) ──▶ backups + auth cleanup
```

| Cloudflare product | Used for |
|---|---|
| Workers + Static Assets | API and the React app, one deploy |
| Durable Objects (SQLite) | Per-workspace database: hard tenant isolation, serialized writes, live updates |
| D1 | Control plane (accounts, sessions, memberships) |
| R2 | Raw emails, backups |
| Email Routing / Email Service | Inbound capture, sign-in and invite emails |
| Rate Limiting binding | Per-IP / per-email / per-user limits |
| Analytics Engine | Per-request API metrics by workspace |
| Turnstile | Bot protection on sign-in |
| Cron Triggers | Nightly backups |
| Queues | Webhook delivery, AI jobs (embeddings, email extraction), website lookups |
| Workflows | Delayed automations, exports, backups, restores, workspace deletion |
| Workers AI + AI Gateway | Summaries, email suggestions, plain-English reports, industry labels |
| Vectorize | Semantic search over notes and emails |
| Browser Run | Quote PDFs; rendering JavaScript-only company websites |

## Develop

Requires Node 22+.

```bash
npm ci
```

```bash
npm run db:migrate:local
```

```bash
npm run dev
```

Open http://localhost:5173. On localhost the sign-in page shows the sign-in link directly instead of emailing it.

```bash
npm test          # Worker integration tests (real D1, Durable Objects, R2 in workerd)
npm run typecheck
npm run preview   # production build served locally on :4173
npm run e2e       # browser smoke test against the preview (needs Playwright)
CRM_LOCAL_ONLY=1 npm run preview   # fully offline preview: no remote AI/Vectorize bindings
```

## Deploy

**Live at https://crm.predigg.com** (first deployed 30 Nov 2026).

**Email is turned off in production** (`EMAILS_OFF = "1"` in `wrangler.jsonc`, the owner's choice, Dec 2026). The CRM then emails nobody except the sign-in link and code, without which no one could sign in:
- Daily summaries, sequences, quote nudges, scheduled reports, "email owner" automations and booking confirmations don't send. Sequences, nudges and reports stand still and carry on from where they were once email is back on. Bookings still stand, unconfirmed: the booking page says no confirmation email is sent.
- Replies captured through reply capture are still logged, but not passed on to the rep.
- Sending from a person's page, emailing a quote, "Send next step now", a scheduled report's "Send now" and invites are refused with "Email is turned off for this CRM, so nothing was sent."
- Notices (a new passkey, an SSO change, a quote accepted, a booking for the host, ops alerts) are dropped. Ops alerts are still logged.

Remove the line to send email again. The Turnstile secret is stored in the Worker, and predigg.com's Email Routing catch-all points at the Worker. The Worker rejects any address that isn't a `@crm.predigg.com` workspace alias.

Production is `crm.predigg.com` (the `production` environment in `wrangler.jsonc`). These already exist in the Cloudflare account:
- **D1:** `crm-control`. Migrations are applied automatically by the deploy command.
- **R2:** the `crm-files` bucket.
- **Queues:** `crm-events` and `crm-events-dlq`.
- **Turnstile:** the sign-in widget.
- **Email:** sending (DKIM/SPF/DMARC) and inbound MX for `crm.predigg.com`.

**Deploys run on Cloudflare Workers Builds** (the Cloudflare ↔ GitHub integration) on every push to `main`:
- Build command: `CLOUDFLARE_ENV=production npm run build`
- Deploy command: `npx wrangler d1 migrations apply crm-control --remote --env production && npx wrangler d1 migrations apply crm-directory --remote --env production && npx wrangler deploy`

Builds run on Cloudflare with its own build token, so the static asset upload works normally. GitHub Actions only runs the checks (typecheck, tests, audit, browser smoke test).

After the first deploy, two steps need the Worker to exist:
- Store the Turnstile secret in the Worker. Sign-in stays off (it fails closed) until this is done.
- Point Email Routing's catch-all for predigg.com at the Worker. predigg.com currently has no active routing rules.

To deploy by hand instead:

```bash
npm run deploy
```

**Verify after first deploy:** send a real email from a member address to the workspace address and confirm it's logged. Inbound mail is only accepted when the `Authentication-Results` header shows SPF, DKIM or DMARC passing for the sender's own domain. That logic is unit-tested against the RFC 8601 format, but Cloudflare's exact header output hasn't been checked yet.

## Launch readiness (built)

- **Exports** run in the background (Workflow → NDJSON parts in R2) and download as one streamed file. They're kept for 7 days.
- **Nightly backups** of every workspace are kept for 30 days. **Restore** creates a new workspace from a backup, so live data is never overwritten. The restore drill is covered by tests.
- **Privacy:**
  - Erase a person: records, private emails and notes, raw `.eml` files and search vectors are deleted; shared emails are redacted.
  - Export one person's data.
  - Delete a workspace: access is revoked at once, then everything is purged.
  - Delete your account, and transfer workspace ownership.
- **Alerts** (Cloudflare Notifications, emailed to the account address): new Worker error types, and major or critical Cloudflare incidents. The existing billing budget alert is unchanged.
- **Switch from another CRM:** import HubSpot, Pipedrive or Salesforce exports with their relationships kept (companies ↔ contacts ↔ deals ↔ notes and tasks). Stages are matched by name or created, won/lost status is kept, re-imports are idempotent, and existing edits are never overwritten.

## Phase 4

- **Custom objects**: admins add record types beyond people, companies and deals (Projects, Contracts, Properties…) in Settings → Custom objects. Each one gets:
  - its own page in the sidebar, custom fields, inline editing with conflict checks, undo, timeline, notes and tasks;
  - optional links to companies, people and deals. Linked records show on those pages, and notes roll up to the company;
  - search, live updates, the REST API (`/api/w/<id>/records?object_id=…`), MCP tools (`list_custom_objects`, `list_records`), webhooks (`records.*`), and exports, backups and restores.

  Up to 20 objects per workspace and 100 fields per object. Deleting an object hides it and its records (they remain in backups).
- **Reports**: ask in plain English ("won revenue by owner this quarter") or build a report by hand.
  - You can count, total, average, or take the lowest or highest of any field.
  - Reports cover deals, people, companies, tasks, activities and custom objects, including custom fields.
  - Results can be grouped (by stage, owner, or per day/week/month/quarter/year) and filtered, with date presets.
  - Every report is shown as a sentence, so you can check exactly what was counted. Reports can be saved and shared with the workspace.
  - **Safety:** the AI only fills in a report description. The server checks it against a fixed list of fields and builds parameterized SQL, so neither the AI nor the user ever writes SQL. Money is never added across currencies. Agents can run the same reports over MCP (`report_fields`, `run_report`).
  - Tested against the real model: revenue questions always get a "won" filter, and a time bucket on a non-date field is dropped.
- **Company enrichment**: when a company gets a domain (or you click "Look up"), the CRM reads its homepage.
  - **What it picks up:** description, employee count, founding year, a shared contact inbox (never a named person's address), phone, address, and LinkedIn/X/GitHub/etc. links, from meta tags, Open Graph and schema.org data. With AI on, it also suggests an industry label.
  - **Nothing is overwritten:** empty fields become suggestions you accept or dismiss, and a name guessed from an email domain ("Globex") can be replaced by the real one.
  - **Fetching rules:** plain fetch first. Browser Run renders a page only if it comes back as an empty JavaScript shell.
  - **Safety:** robots.txt is respected, and every redirect is re-checked against the outbound-URL guard (public https hosts only). In Browser Run the same guard is applied to every request the page makes, and images, fonts and media are never loaded. Lookups are capped at 300 per workspace per day. Pages are capped at 1.5 MB and 8 seconds, and the page text is treated as untrusted data in the AI prompt.
  - **Tested** on real homepages (Basecamp, Shopify, Linear), including a prompt-injection attempt in the page text.
  - **Limit:** automatic lookups are capped at 100 per workspace per day, so a big import doesn't fire thousands of fetches. "Look up" on a company page works past the cap.

- **PDF quotes**: on any deal, "New quote" creates a numbered draft (Q-1001, Q-1002…).
  - **Building a quote:** add lines from the price book (Settings → Price book) or as custom lines, with quantities (decimals allowed), unit prices and per-line discounts, plus a quote discount, tax, a valid-until date, notes and terms.
  - **Totals:** calculated in integer cents by one shared function, so the editor, the stored quote and the PDF always match.
  - **Preview:** a printable page that works anywhere (Print → Save as PDF).
  - **Download PDF:** rendered by Browser Run with JavaScript off and every network request blocked, then cached in R2 per quote version.
  - **Send to customer:** emails the PDF to the deal's contact, logs the email on the timeline, and marks the quote sent. Sent quotes are locked; "Duplicate" starts a new draft.
  - **Accepting** a quote sets the deal's amount to the quote total.
  - **Settings:** seller details, default terms, tax, validity and paper size (Letter/A4) live in Settings → Quotes.
  - **Data handling:** quotes are included in backups. Erasing a person scrubs them from quotes and deletes affected PDFs. Webhooks: `quotes.created`, `quotes.sent`, `quotes.accepted`, `quotes.declined`.

- **Find companies**: search 285,000+ Minnesota businesses from Overture Maps open data, and add them to the CRM as companies.
  - **Searching:** by name, type or city, with filters for city, category, has website, has phone, and unverified listings (hidden by default).
  - **Adding:** "Add to CRM" copies a listing in with phone, address and industry. It dedupes by an earlier link, then website domain, then the same name in the same city; existing companies only get empty fields filled. The website lookup then fills in the rest.
  - **Data policy:** companies only. No people, and email only for shared inboxes (info@, sales@ …). Closed places and non-businesses (lakes, parks, monuments…) are dropped. Booking and social platforms aren't treated as a company's website.
  - **Shared domains:** a domain used by more than 3 listings (franchise agents such as Edward Jones or State Farm, and chains) is shown but never used to merge companies.
  - **Storage:** a separate shared D1 database (`crm-directory`, binding `DIRECTORY`) with FTS5 search; customer data never goes in it. Attribution is shown on the page.
  - **Loading or refreshing a state:** export an Overture places CSV with the same columns, then run:

    ```bash
    CLOUDFLARE_ACCOUNT_ID=… DIRECTORY_DB_ID=… CLOUDFLARE_API_TOKEN=… node scripts/directory/load.ts places.csv --state MN --remote
    ```

    It upserts in batches, prunes listings the new release dropped, and rebuilds the filter counts. Use `--sql out.sql` with `wrangler d1 execute crm-directory --local --file out.sql` for local development.

- **Daily summary email**: at 7am in each user's own timezone (taken from their browser), one email covers overdue and due-today tasks, deals closing in the next two weeks, and deals gone quiet, across all their workspaces.
  - Only sent on days with something to do, and never twice for the same day.
  - Turn it off in Settings → Your account, or with the one-click unsubscribe link (`List-Unsubscribe`, RFC 8058). Visiting the link only shows a confirm button, so mail scanners can't unsubscribe anyone.
  - An hourly cron (`7 * * * *`) queues the users who are due.

- **Reply capture** (opt-in, Settings → Email capture, admins).
  - **How it works:** emails sent from the CRM (including quotes) get a per-message Reply-To (`<alias>+r<token>@INBOUND_DOMAIN`). Replies are logged on the person, their company and open deals, and passed on to the rep's inbox with attachments. Replying to the passed-on copy goes straight to the customer.
  - **Safety:** only replies whose sender domain passes SPF, DKIM or DMARC are logged; others are still passed on, with a note. Unknown tokens are rejected, and duplicate deliveries are logged once.

- **Offline mode**: recently viewed pages open without a connection.
  - **What's saved:** the app shell is cached by a service worker (`public/sw.js`; it never caches `/api`). Successful workspace reads are kept in IndexedDB for 24 hours and used only when the app starts without a connection (online, pages always load fresh); directory, report and search results are not kept.
  - **While offline:** a banner shows. Edits wait and are sent on reconnect while the tab stays open.
  - **Clearing:** saved data is removed on sign-out, sign-out everywhere and account deletion.

- **Warehouse feed** for BI tools (BigQuery, Snowflake, Fivetran/Airbyte HTTP sources, spreadsheets). Use an API key or an admin session.
  - `GET /api/w/:wid/warehouse/tables` lists the tables.
  - `GET /api/w/:wid/warehouse/<table>.csv` streams a whole table.
  - `GET /api/w/:wid/changes?after=<seq>&limit=` is an incremental change feed; keep `next_after` as the cursor.
  - **Excluded:** webhook signing secrets and internal tables. Money is in minor units, and timestamps are Unix milliseconds.
- **Public records** on each company page, looked up on demand (nothing is bulk-loaded, so no database storage is used beyond the records people link):
  - **SEC EDGAR:** publicly traded companies (ticker, SIC industry, state of incorporation, latest 10-K/10-Q). The SEC asks for a contact address in each request's user agent: set the `SEC_CONTACT_EMAIL` variable to a monitored mailbox (it falls back to `MAIL_FROM`).
  - **IRS nonprofit records** via ProPublica Nonprofit Explorer: EIN, 501(c) status, NTEE category, revenue and assets, latest Form 990.
  - **SAM.gov:** federal contractors (UEI, CAGE, registration status, NAICS). Off until a free SAM.gov API key is added as the `SAM_API_KEY` secret (`npx wrangler secret put SAM_API_KEY --env production`, or Worker → Settings → Variables and Secrets). Points of contact are never requested.
  - People pick the right match; its facts are stored on the company, and empty fields (industry, phone, address, domain) come back as suggestions. 300 lookups per workspace per day.
  - API: `GET /api/w/:wid/companies/:id/public-records/search`, `POST .../public-records` `{ source, id }`, `DELETE .../public-records/:source`. MCP tools: `search_public_records`, `link_public_record`.
- **Nationwide directory (not loaded).** A U.S.-wide Overture extract (17.3M places, release 2026-11-18) is kept in Google Drive. Loaded into D1 it would take roughly 12 GB, beyond one D1 database's 10 GB limit and the plan's included 5 GB, so only Minnesota is loaded for now.

## Platform features added after the November 2026 review

- **Two queues.** `crm-events` carries webhook deliveries; `crm-jobs` carries slower background work (website lookups, AI jobs, nightly backups, erasure clean-up). Each has a dead-letter queue. Both must exist before deploying: `npx wrangler queues create crm-jobs` and `crm-jobs-dlq` (already created in production).
- **Nightly backups fan out** through `crm-jobs`, one message per workspace, so a slow workspace can't hold up the rest.
- **Browser Run reuse.** Lookups reconnect to an idle browser when one is warm (browsers stay up for 60 seconds after use), each in its own private context.
- **D1 read replication.** Each request runs in one D1 session, and a `__Host-db` cookie carries the session bookmark so a user always sees their own writes. Read replication is switched on for `crm-control` (`read_replication.mode: auto`).
- **Rewind (point-in-time recovery).** `POST /api/w/:wid/rewind` with `{ "to": "<ISO time>", "confirm_name": "<workspace name>" }` returns the live workspace to any moment in the last 30 days. Owner-only; the response includes an `undo_bookmark`, and posting `{ "bookmark": ..., "confirm_name": ... }` undoes it. Files and search vectors created after that moment are not removed. Not available in local development.
- **R2 lifecycle rules** on `crm-files` delete `backups/` after 31 days and `exports/` after 8, as a safety net behind the nightly clean-up (30 and 7 days).
- **Edge rate limit.** A zone rate-limiting rule blocks an IP for 10 seconds after 30 requests in 10 seconds to `crm.predigg.com/api/auth/*`, before the Worker runs.
- **Per-IP ceiling.** The zone is on the Free plan, which allows one edge rate-limit rule, so the general cap is in the Worker: 1,500 API requests a minute per IP, checked before any database work.
- **Daily caps.** Emails sent from the CRM: 100 per user and 500 per workspace per day. Website lookups: 300 per workspace per day.

## December 2026 sweep: behaviour to know about

- **Sequence emails** carry an unsubscribe link and one-click `List-Unsubscribe` headers. Unsubscribing puts the address (stored as a hash, so it survives erasure) on the workspace's suppression list and pauses its sequences; the person page shows `email_unsubscribed`.
- **Steps are claimed before sending.** A sequence step or quote reminder is marked as sent before the email goes out, and put back only if the send itself fails, so retries and overlapping runs never send twice.
- **Hourly work** (sequences, quote reminders, scheduled reports) is queued per workspace on `crm-jobs` (`kind: "hourly"`), like nightly backups.
- **Scheduled reports** go to workspace members only, and run with their creator's visibility.
- **Email limits** (100 per user per day, plus the per-minute limit) now cover invites, "send next" on sequences and "send report now"; invites are capped at 50 per workspace per day; API keys can't send email.
- **Owner-only mode** now also covers quotes, dashboard, reports, duplicates, AI summaries, suggestions, website and public-record lookups, and related lists on record pages.
- **Public quote links** can't accept an expired quote or one replaced by a newer revision; revising turns off the old link.
- **Booking links** accept only their own slots, computed in the link's time zone (DST-aware) on both the page and the server; 40 bookings per link per day.
- **Login codes:** only the newest code for an email works; 10 wrong codes in an hour locks the code path (the emailed link still works).
- **Inbound email** identifies the member by the authenticated From header, not the envelope sender.

### Follow-ups (same week)

- **Lists keep their state in the URL** (`q`, `sort`, `owner`, `quiet`, `tag`, `filters`, `sv` for the saved view): Back restores a filtered list and filtered lists can be bookmarked or shared. People and Companies share one list component (`RecordList`); the Deals table uses the same `useListState` hook.
- **Saved views** also keep the tag and "Quiet 14d+" filters and store the owner as `"me"`, so a shared "Mine" view means the viewer.
- **Columns:** a "Columns" menu on People, Companies and the Deals table shows any built-in or custom field (remembered per workspace and list on this device). Headers sort where the API can: name (A–Z/Z–A), last activity, amount, close date (tenant migration 21 adds the indexes).
- **Tasks follow their record to the trash** (same timestamp), so they leave Today, the digest and the calendar feed, and come back when the record is restored.
- **Inbound email** is read once up front; if processing fails it's kept in R2 (`inbound-retry/`) and retried from `crm-jobs` (`kind: "inbound"`) instead of bouncing.
- **Offline:** field edits, notes and completed tasks made offline are kept across reloads and sent on reconnect (`lib/offlineMutations.ts`).
- **Theme:** Settings → Your account → Appearance (system, light, dark), on this device.
- **Keyboard shortcuts** (press `?`): `⌘K` or `/` search, `c` create, `g` then `t/p/c/d/k/h/r/s` to go to a page, `j`/`k` to move through a list, `Enter` to open, `x` to select.

### Reliability follow-ups

- **Bounces and complaints:** Email Service already suppresses hard-bounced and complaining addresses. When it refuses one (`E_RECIPIENT_SUPPRESSED`), the CRM records it on the workspace suppression list, pauses that person's sequences, shows "emails to this address bounce" on the person, and doesn't retry.
- **Backups:** the newest seven successful backups are always kept, whatever their age; a workspace with no successful backup for two days raises an ops alert.
- **Ops alerts** (`lib/ops.ts`) are logged at error level and, if the `OPS_ALERT_EMAIL` variable is set, emailed there.
- **Erasure clean-up** that runs out of queue retries is kept (`pending_purges`, tenant migration 22) and re-queued every night until it succeeds, with an ops alert.
- **Delayed automations** record each finished action, so a retry resumes after them (no duplicate tasks or emails).
- **Scheduled reports** run in the sender's time zone (DST-aware); older schedules stay UTC. Quotes stay valid through the end of their date in every time zone.
- **Background AI** has a per-workspace daily budget (3,000 indexings, 300 email extractions), and redelivered jobs can't add suggestions twice.
- **Notifications** reach only their recipient's tabs and are pruned (read after 30 days, unread after 90).
- **CSV import** matches people by email and companies by domain (or exact name): fill blank fields (default), overwrite, or skip (`?on_match=`).
- **Offline notes** carry a client id, so a note replayed after a reload is only added once.

## Sign-in methods

- **Email link** (always on) with Turnstile bot protection.
- **Passkeys** (always on): add one in Settings → Passkeys, then use "Sign in with a passkey". Bound to the app's domain, so they're phishing-resistant.
- **Google / Microsoft** (off until configured). They appear on the sign-in page once both the client ID and secret are set:
  - **Google:** Google Cloud console → APIs & Services → Credentials → Create OAuth client ID (Web application).
    - Authorized redirect URI: `https://crm.predigg.com/api/auth/oauth/google/callback`
    - Then run `npx wrangler secret put GOOGLE_CLIENT_ID --env production` and `npx wrangler secret put GOOGLE_CLIENT_SECRET --env production`.
  - **Microsoft:** Microsoft Entra → App registrations → New registration.
    - Supported account types: any organizational directory and personal accounts.
    - Web redirect URI: `https://crm.predigg.com/api/auth/oauth/microsoft/callback`
    - Under Token configuration, add the optional ID-token claims `email` and `xms_edov`. Microsoft sign-ins are refused unless Microsoft confirms the email's domain is verified; otherwise anyone could claim any address.
    - Create a client secret, then set `MICROSOFT_CLIENT_ID` and `MICROSOFT_CLIENT_SECRET` the same way.
  - A first Google/Microsoft sign-in links to an existing account with the same verified email.
- **SAML single sign-on** (per workspace; Okta, Microsoft Entra ID, Google Workspace, OneLogin, JumpCloud). An admin sets it up in Settings → People:
  1. Enter the company email domain and the IdP's sign-in URL, entity ID (issuer) and signing certificate.
  2. In the IdP, create a SAML app using the entity ID, ACS URL or metadata URL shown on the card. Use the email-address NameID format.
  3. Add the `_clearline-sso.<domain>` TXT record shown and press "Check DNS record". Only one workspace can hold a verified domain, and free mail domains are refused.
  4. Sign out and use "Sign in with SSO" once. Then "Require SSO" can be switched on: email links, codes, passkeys and Google/Microsoft sign-in are then refused for that domain.
  - Sign-in is SP-initiated only: every response must answer a request made in the last ten minutes, once. The assertion must be signed by the configured certificate for our audience, and the email must be at the verified domain.
  - Changing the IdP details turns "Require SSO" off until a sign-in works again, so a bad certificate can't lock everyone out.
  - Optionally, people from the domain join the workspace as members or viewers on their first SSO sign-in.

## Roles and the audit log

- **Roles:** owner, admin, member, viewer. In Settings → People, admins can switch individual powers off for members: exporting CSVs, deleting, bulk changes, sending email (one-off, quotes, sequence steps) and editing sequences and templates. The server enforces these (`requirePermission`), and the app hides the buttons. Owners and admins are never restricted.
- **Audit log** (Settings → People, admins): every change, filterable by security and admin events, person, record type and period, paged on the server. "Download CSV" exports up to 10,000 matching rows, and the download is itself logged.

## Security notes

- Session tokens and invite/sign-in tokens are stored only as SHA-256 hashes. Cookies are `__Host-`, `HttpOnly`, `Secure`, `SameSite=Lax`, with idle and absolute expiry.
- Sign-in links are consumed by a POST from the landing page, so email link scanners can't burn them. The token travels in the URL fragment, so it is never sent to servers or logged.
- CSRF: every state-changing request and every WebSocket handshake must come from the app's own origin.
- Tenant isolation is structural: each workspace's data is in its own Durable Object, reachable only after a membership check. Non-members get 404, not 403, so workspace ids can't be probed.
- All input is validated with zod at the API boundary. SQL is fully parameterized; column names come from allow-lists. Search input is sanitized before reaching FTS5.
- Email content is rendered as plain text, never HTML. Inbound mail is only accepted from authenticated workspace members (not viewers).
- Strict CSP (no inline scripts or styles), HSTS, `X-Frame-Options: DENY`, `nosniff`, and `no-store` on API responses. Hashed assets are cached immutably and `index.html` revalidates.
