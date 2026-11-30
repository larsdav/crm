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

Queues, Workflows, Workers AI, Vectorize and Browser Run are planned for Phases 2 and 3 (see the spec). They aren't wired in yet, so there are no unused bindings.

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
```

## Deploy

1. Log in and create resources:
   ```bash
   npx wrangler login
   ```
   ```bash
   npx wrangler d1 create crm-control
   ```
   ```bash
   npx wrangler r2 bucket create crm-files
   ```
   Put the D1 `database_id` into `wrangler.jsonc`.
2. Set production values in `wrangler.jsonc` `vars`: `ENVIRONMENT: "production"`, `APP_URL` (your app's URL), `MAIL_FROM`, `INBOUND_DOMAIN`, and `TURNSTILE_SITE_KEY` (create a Turnstile widget in the dashboard).
3. Add the Turnstile secret:
   ```bash
   npx wrangler secret put TURNSTILE_SECRET
   ```
   With `ENVIRONMENT=production` sign-in refuses to work without it (fails closed).
4. Email: in the dashboard, onboard your domain to **Email Service** (for sending). Then add an **Email Routing** catch-all rule on `INBOUND_DOMAIN` that sends to this Worker.
5. Migrate and deploy:
   ```bash
   npm run db:migrate:remote
   ```
   ```bash
   npm run deploy
   ```
6. Attach a custom domain to the Worker and set a Workers spending limit.

**Verify after first deploy:** send a real email from a member address to the workspace address and confirm it's logged. Inbound mail is only accepted when the `Authentication-Results` header shows SPF, DKIM or DMARC passing for the sender's own domain. That logic is unit-tested against the RFC 8601 format, but I couldn't confirm Cloudflare's exact header output from here.

## Security notes

- Session tokens and invite/sign-in tokens are stored only as SHA-256 hashes. Cookies are `__Host-`, `HttpOnly`, `Secure`, `SameSite=Lax`, with idle and absolute expiry.
- Sign-in links are consumed by a POST from the landing page, so email link scanners can't burn them. The token travels in the URL fragment, so it is never sent to servers or logged.
- CSRF: every state-changing request and every WebSocket handshake must come from the app's own origin.
- Tenant isolation is structural: each workspace's data is in its own Durable Object, reachable only after a membership check. Non-members get 404, not 403, so workspace ids can't be probed.
- All input is validated with zod at the API boundary. SQL is fully parameterized; column names come from allow-lists. Search input is sanitized before reaching FTS5.
- Email content is rendered as plain text, never HTML. Inbound mail is only accepted from authenticated workspace members (not viewers).
- Strict CSP (no inline scripts or styles), HSTS, `X-Frame-Options: DENY`, `nosniff`, and `no-store` on API responses. Hashed assets are cached immutably and `index.html` revalidates.
