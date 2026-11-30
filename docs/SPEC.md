# CRM on Cloudflare: Product & Technical Spec (DRAFT v0.1, for review)

Status: **Approved; Phases 0–3 built and live at https://crm.predigg.com** (see README). Section 11 records the decisions.

---

## 1. Research summary: what people hate and love about CRMs

### 1.1 Top complaints and how this CRM fixes them

| # | Complaint (what users say) | Evidence | Our fix |
|---|---|---|---|
| 1 | **Manual data entry is a chore.** Reps lose hours a week typing; most deal data never reaches the CRM. | Introhive survey via HubSpot: ~5.5 h/week of manual entry. ESNA via Nutshell: 79% of opportunity data is never entered. | **Capture first, type last.** A BCC/forward address logs email automatically (Cloudflare Email Routing). Calendar sync logs meetings. AI pulls contacts, companies, next steps and amounts out of emails and notes as *suggestions* you accept in one click. Paste a signature or a LinkedIn URL to create a contact. |
| 2 | **Too many clicks, clunky UI.** Logging a call takes several screens. | Monday.com CRM survey; KPI.com; Nutshell. | **Keyboard-first.** A ⌘K command palette for every action. Inline cell editing in table views. Quick-log with one shortcut (`L`). Our budget is ≤3 interactions for any common action. |
| 3 | **Slow.** Pages take seconds to load. | A frequent theme in G2/Capterra reviews. | **Edge-native.** The app shell is served from static assets at the edge. Tenant data lives in a Durable Object near the team. Optimistic UI, prefetching, virtualized lists. Budgets: p75 interaction <100 ms, API p95 <150 ms. |
| 4 | **Pricing traps.** Big jumps between tiers, paywalled features, API access as an add-on, auto-renew surprises. | 88 of 258 HubSpot reviews cite pricing or tier jumps (reechee.io). Lock-in and hidden-fee write-ups. | **No feature paywalls.** API, webhooks, custom fields, reporting and export ship in the core product. Hosting is your own Cloudflare account (about $5/month base plus usage), so there are no seat fees. |
| 5 | **Lock-in, hard export.** Relationships and customizations don't export cleanly. | Salesforce ToS analysis; migration-cost articles. | **Your data, portable.** One-click full export (JSON + CSV per object, with relationships and custom-field schema) to R2. Public, documented REST API (OpenAPI). Full import from CSV, HubSpot, Pipedrive and Salesforce exports. |
| 6 | **Weak reporting.** Rigid reports, hard to answer simple questions. | HubSpot's second most cited complaint; Monday.com survey. | **Ask in plain English** ("deals won last quarter by source"), backed by safe, read-only, tenant-scoped query generation. Also: pipeline/forecast dashboards, saved views, and charts on any filtered list. |
| 7 | **Duplicate and dirty data.** 15–25% duplicates are commonly cited. | Copper, Nutshell, Baserow. | **Dedupe at the door.** Normalized email, domain and phone are checked on every create and import. Fuzzy matching (name + domain + embeddings) feeds a merge queue. Merges keep full history. |
| 8 | **Too complex / needs an admin.** Salesforce is "big, clunky, hard to implement". | Capterra reviews; comparison articles. | **Sensible defaults, progressive power.** Works on day one with People, Companies, Deals, Tasks and a default pipeline. Custom objects, fields and automations come when you need them, with no admin certification required. |
| 9 | **Feels like surveillance; no value for the rep.** | G2 adoption article; Nutshell. | **Built for the rep.** A daily "Today" view (what to do, who went quiet, follow-ups due), AI-drafted follow-ups and meeting prep. Managers get the data as a side effect of reps being helped. |
| 10 | **Poor mobile.** | Copper and Nutshell list it; Reddit-based write-ups. | **Responsive PWA.** Installable, offline read cache, quick-log and call-log flows designed for a phone. |
| 11 | **Weak or "bolted-on" AI.** | TrustRadius 1/5 review: "AI far behind other tools." | **AI woven in, not bolted on.** Workers AI for extraction, summaries, drafts, semantic search and enrichment. An **MCP server**, so Claude or any agent can work with your CRM. AI never writes without a visible suggestion you accept. |
| 12 | **Slow support / opaque failures.** | HubSpot reviews (multi-day waits). | You own it. Plus: in-app health page, user-visible audit log, clear error messages and integration status. |

### 1.2 What people love (keep it)

- **Ease of use and intuitive design.** This is the #1 praise for Pipedrive (574 G2 mentions), Attio and folk.
- **A visual pipeline** (Pipedrive): drag-and-drop kanban with deal value and stage age shown.
- **A flexible data model** (Attio): custom objects, relationship fields, spreadsheet-like views.
- **Simple contact management and enrichment** (folk).
- **An all-in-one timeline** (HubSpot): every email, meeting, note and change on one record.
- **A free core** (HubSpot Free): low cost to start.
- **Ecosystem and integrations** (Salesforce/HubSpot). We cover this with webhooks, the API, Zapier/Make compatibility and MCP.

---

## 2. Product scope

### 2.1 Core objects
- **People**, **Companies**, **Deals** (with pipelines and stages), **Tasks**, **Activities** (email, meeting, call, note, stage change, field change), **Lists/Views** (saved filter + sort + columns + layout).
- **Custom fields** on every object. Types: text, number, currency, date, select, multi-select, user, relation, URL, email, phone, checkbox, rating.
- **Custom objects** (Phase 3), for example "Projects" or "Properties", using the same engine.

### 2.2 Key features by phase

**Phase 0: Foundation (infra, auth, CI)**
- Monorepo, Wrangler config, CI/CD, auth (passkeys + Google/Microsoft OIDC + magic link), workspaces and invites, RBAC, audit log, design system.

**Phase 1: Core CRM MVP**
- CRUD for People, Companies and Deals, with custom fields.
- Table view (inline edit, bulk edit, virtualized), Kanban pipeline view, record page with a unified timeline.
- Tasks with due dates, a "Today" view, and reminders by email.
- ⌘K command palette, global keyword search (SQLite FTS5).
- CSV import with field mapping and dedupe preview. Full export.
- Real-time collaboration: live updates and presence on records (Durable Object WebSockets).

**Phase 2: Automatic capture and automation**
- Inbound email logging: forward or BCC to `log@<workspace>.yourdomain`, matched to people, companies and deals.
- Outbound email from the CRM (Cloudflare Email Service), with templates and open-free tracking (privacy-respecting by default).
- Google/Microsoft calendar and mail sync (OAuth). This is the biggest integration effort; see Section 11.
- Automations: triggers (record created or updated, stage changed, date reached, inactivity) → actions (create task, send email, update field, webhook, wait/delay). Built on Cloudflare Workflows for durable waits and retries.
- Outbound webhooks (HMAC-signed, retried through Queues) and a public REST API with API keys and OpenAPI docs.
- Duplicate detection and a merge queue.

**Phase 3: Intelligence**
- AI extraction from emails and notes into suggested field updates.
- Summaries: record "catch me up", meeting prep brief, deal-risk signals (gone quiet, close date slipped, single-threaded).
- Semantic search across notes and emails (Vectorize + Workers AI embeddings), combined with keyword (hybrid search).
- Natural-language reporting.
- Enrichment of company websites (Browser Run → extract description, logo, socials).
- **MCP server** and an in-app AI assistant (Agents SDK).
- Dashboards: pipeline, forecast (weighted and commit), activity, win/loss.

**Phase 4: Polish and scale**
- Custom objects, PWA offline mode, quote/PDF generation (Browser Run), Zapier/Make app, importers for HubSpot, Pipedrive and Salesforce, a data warehouse export (Pipelines → R2 Iceberg).

---

## 3. Architecture

### 3.1 Cloudflare products used (Workers Paid plan)

| Product | Use in this CRM | Paid-plan inclusion (verified Nov 2026) |
|---|---|---|
| **Workers** + **Static Assets** | API (Hono) and the SPA shell, one deploy | 5 min CPU/request, 10k subrequests, static asset requests free |
| **Durable Objects (SQLite)** | **One DO per workspace** = system of record for tenant data, serialized writes, WebSocket fan-out (hibernation) for live updates | Included in the $5 plan, with usage-based overage |
| **D1** | **Control plane**: users, workspaces, memberships, sessions index, billing/usage, global lookups (email-alias → workspace) | 10 GB/DB, 25B row reads and 50M row writes per month included, 30-day Time Travel |
| **KV** | Read-mostly caches: feature flags, workspace config, public share links, rate-limit-free config reads | 10M reads and 1M writes per month included |
| **R2** | Attachments, avatars, exports, imports, nightly backups | Separate free tier (10 GB-month, 1M Class A, 10M Class B), zero egress |
| **Queues** | Async jobs: email ingest, embeddings, enrichment, webhooks out, imports, search indexing | 1M operations per month included |
| **Workflows** | Durable automations (sleep until date, multi-step sequences, retries), large imports and exports | 10M requests and 500k steps per month included |
| **Cron Triggers** | Daily digest, stale-deal detection, reminders, backup kickoff | Up to 1,000 per account |
| **Workers AI** | Embeddings, extraction, summaries, drafting, NL→query | 10k Neurons/day free, then $0.011 per 1k |
| **AI Gateway** | Caching, logging, rate limiting and model fallback for all AI calls | Free core features |
| **Vectorize** | Semantic search index (per-workspace namespace/metadata filter) | 50M queried and 10M stored dimensions included |
| **Email Routing** + **Email Service** | Inbound BCC/forward logging; outbound transactional and CRM email | Inbound unlimited; 3,000 outbound/month included |
| **Browser Run** | Company website enrichment, PDF quotes and reports | 10 browser-hours/month included |
| **Images** | Avatar and logo resizing and format conversion | Usage-based |
| **Analytics Engine** | Product analytics, per-workspace usage metering, API usage dashboards | Usage-based |
| **Rate Limiting binding** | Per-user and per-API-key limits; weighted for expensive ops like search and AI | Included |
| **Turnstile** | Bot protection on signup, login and public forms (web-to-lead) | Free |
| **Secrets Store / Worker secrets** | OAuth client secrets, signing keys, encryption keys | Included |
| **Workers Logs + Traces, Logpush** | Observability | 20M log events/month (pricing moves to Observability pricing on 1 Dec 2026) |
| **Agents SDK** | In-app AI assistant and MCP server (DO-backed state) | Uses DO pricing |
| **Pipelines + R2 Data Catalog** (Phase 4) | Event stream to Iceberg tables for BI | Usage-based |

**Deliberately not used:** Hyperdrive (no external Postgres needed), Containers (nothing needs a full Linux runtime), Realtime/Calls (possible later for in-app calling and transcription). If you truly want *everything* on the plan, Realtime click-to-call with Whisper transcription is the natural add.

### 3.2 Data placement: recommendation and alternative

**Recommended: one Durable Object (SQLite) per workspace + D1 control plane.**
- *Why:* hard tenant isolation by construction (a workspace's data physically lives in its own database). Strongly consistent, serialized writes, so there are no race conditions on dedupe or sequence numbers. The same object hosts WebSockets for live collaboration. Up to 10 GB per workspace. D1 can't bind databases dynamically per tenant, whereas DOs scale per tenant natively.
- *Trade-off:* cross-workspace queries need fan-out. That only matters for a multi-tenant SaaS admin, and Analytics Engine plus D1 cover it. Very large single workspaces (>10 GB) would need sharding or offloading attachments and email bodies to R2, which we do anyway.

**Alternative: a single D1 database with a `workspace_id` on every row.**
- Simpler, with 30-day Time Travel and read replicas. But isolation relies on every query being correctly scoped (enforced by a repository layer + tests), there's a 10 GB ceiling for *all* tenants, and live collaboration still needs a DO.
- Reasonable if this is **one company's internal CRM** with no plan to sell it.

### 3.3 Request flow

```
Browser (React SPA, TanStack Query cache, IndexedDB offline cache)
   │  HTTPS / WebSocket
   ▼
Worker (Hono)
   ├─ middleware: security headers → rate limit → session/API-key auth → zod validation
   ├─ control-plane reads/writes ──► D1
   ├─ tenant ops ──► WorkspaceDO (RPC)  ──► DO SQLite (+FTS5)
   │                     └─ broadcasts changes over hibernating WebSockets
   ├─ files ──► R2 (signed, short-lived URLs)
   └─ async ──► Queues ──► consumers: embeddings→Vectorize, webhooks, enrichment, email
                Workflows: automations, imports/exports, sequences
Email Routing ──► email() handler ──► Queue ──► WorkspaceDO (log activity)
Cron ──► digests, stale-deal scan, R2 backups
```

### 3.4 Domain events (outbox pattern)
Every write inside the WorkspaceDO appends to an `events` table in the **same transaction**. A drainer pushes the events to Queues. This one mechanism drives webhooks, search indexing, embeddings, automations and the audit log, with no "wrote the record but lost the webhook" bugs.

---

## 4. Data model (tenant DB, abbreviated)

```
people(id, first_name, last_name, emails[], phones[], company_id, owner_id, custom JSON, created_at, updated_at, version, deleted_at)
companies(id, name, domain(normalized, unique), owner_id, custom JSON, ...)
deals(id, name, pipeline_id, stage_id, amount_minor, currency, close_date, owner_id, probability, custom JSON, ...)
pipelines(id, name, position) / stages(id, pipeline_id, name, position, probability, is_won, is_lost)
deal_people(deal_id, person_id, role)
activities(id, type, subject, body_ref(R2 key for large bodies), occurred_at, actor_id, source, external_id(unique per source))
activity_links(activity_id, object_type, object_id)
tasks(id, title, due_at, assignee_id, status, linked object, ...)
field_defs(id, object_type, key, label, type, options JSON, required, position)
views(id, object_type, name, filters JSON, sort JSON, columns JSON, layout, shared)
attachments(id, r2_key, filename, mime, size, sha256, linked object)
automations(id, trigger JSON, actions JSON, enabled)
webhooks(id, url, events[], secret_ref, enabled)
events(seq, type, object_type, object_id, payload JSON, actor_id, at)   -- outbox + audit
search_fts (FTS5 virtual table over names, emails, notes)
```
Conventions: ULIDs for IDs; money as integer minor units + ISO currency; UTC timestamps; `version` column for optimistic concurrency; soft delete with 30-day restore; custom values in a typed JSON column validated against `field_defs`, with generated columns + indexes for frequently filtered custom fields.

**Control plane (D1):** `users`, `credentials` (passkeys), `oauth_accounts`, `sessions`, `workspaces`, `memberships(role)`, `invites`, `api_keys(hash, scopes)`, `email_aliases`, `usage_daily`.

---

## 5. Engineering best practices

### 5.1 Frontend / UI
- **Stack:** React + TypeScript (strict), Vite, TanStack Router (type-safe routes) + TanStack Query (server cache) + TanStack Table/Virtual, Tailwind with design tokens, Radix primitives (accessible headless components).
- **Accessibility:** WCAG 2.2 AA. Full keyboard operability, visible focus, ARIA only where semantics don't suffice, colour contrast ≥4.5:1, `prefers-reduced-motion` respected. axe checks in CI.
- **Speed:** route-level code splitting, skeletons instead of spinners, optimistic mutations with rollback, prefetch on hover/intent, virtualized lists for 100k+ rows. Budgets: initial JS ≤180 KB gzip, LCP <1.5 s, INP <100 ms, enforced in CI.
- **UX:** command palette, keyboard shortcuts (discoverable via `?`), undo toasts instead of "are you sure?" dialogs, empty states that teach, dark mode, responsive down to 360 px, installable PWA.
- **i18n-ready:** all strings externalized; locale-aware dates, numbers and currency (`Intl`).

### 5.2 Caching (layered, never leaks tenant data)
1. **Hashed static assets:** `Cache-Control: public, max-age=31536000, immutable`. `index.html` gets `no-cache` (revalidate) so deploys are instant.
2. **Client:** TanStack Query stale-while-revalidate; WebSocket change events invalidate exact query keys, so there's no polling. IndexedDB persistence for offline reads.
3. **API responses:** `Cache-Control: private, no-store` for authenticated data. `ETag` + `If-None-Match` for conditional GETs on large lists.
4. **KV:** workspace config and feature flags (read-heavy), with explicit invalidation on write plus a short `cacheTtl`.
5. **In-DO memory:** hot metadata (field defs, pipelines) cached in the DO instance and invalidated in the same code path that writes it.
6. **AI Gateway cache:** deterministic AI calls (e.g. embeddings of identical text).
7. **Never** put authenticated responses in the shared edge cache. Cache keys always include the workspace where caching applies.

### 5.3 Security (aligned with OWASP ASVS L2 and the OWASP API Top 10)
- **AuthN:** passkeys (WebAuthn) as the primary method, Google/Microsoft OIDC (PKCE), and email magic links as a fallback; optional TOTP. Turnstile on signup, login and magic-link requests.
- **Sessions:** opaque random tokens (stored hashed), `__Host-` cookie with `HttpOnly; Secure; SameSite=Lax`, idle and absolute timeouts, rotation on privilege change, a revoke-all-sessions option.
- **CSRF:** SameSite plus Origin/`Sec-Fetch-Site` checks on state-changing requests.
- **AuthZ:** RBAC (owner, admin, member, viewer, plus custom roles later) checked in **one policy layer** in the DO, not in route handlers. Record-level ownership rules. API keys are scoped and hashed (shown once).
- **Tenant isolation:** with a DO per workspace, a request can only reach the DO it was authorized for. The workspace ID comes from the verified membership, never from the client.
- **Input/output:** zod validation on every boundary (shared schemas client and server), parameterized SQL only, output encoding by React, sanitized rich text (allow-list), and a strict CSP with nonces and no `unsafe-inline`. Also `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`, HSTS, and `frame-ancestors 'none'`.
- **Files:** uploads go straight to R2 via short-lived signed URLs; MIME and size checks; served with `Content-Disposition: attachment` from a separate origin.
- **Abuse:** per-user, per-IP and per-key rate limits (weighted for search and AI); request body size caps; pagination caps.
- **Webhooks:** outbound HMAC-SHA256 signatures with timestamps (replay protection); SSRF guard on webhook and enrichment URLs (block private ranges).
- **AI safety:** prompts treat email and note content as untrusted data; AI output is never executed; NL→query generates a constrained query AST (not raw SQL) against an allow-listed schema.
- **Data protection:** encryption at rest by the platform; app-level encryption (AES-GCM, key in Secrets Store) for OAuth refresh tokens; GDPR tools (export a person, erase a person, retention settings); full audit log visible to admins.
- **Supply chain:** lockfile, Dependabot/Renovate, `npm audit` in CI, minimal dependencies, pinned GitHub Actions.

### 5.4 Backend
- **TypeScript strict**, Hono router, **RPC to Durable Objects** (typed), and a shared `packages/schema` (zod) generating the OpenAPI spec and the client SDK.
- **API design:** REST, resource-oriented, cursor pagination, `Idempotency-Key` support on POST, `If-Match` (version) for updates returning `409` on conflict, RFC 9457 problem+json errors, versioned `/v1`.
- **Migrations:** versioned SQL migrations for D1 (Wrangler) and for DOs (applied lazily on DO startup, tracked in a `_migrations` table).
- **Reliability:** Queues consumers are idempotent (dedupe on event `seq`); retries with backoff plus a dead-letter queue; Workflows for anything that waits or spans minutes.
- **Backups:** nightly per-workspace export to R2 (JSON/NDJSON) on top of platform PITR; tested restore runbook.
- **Observability:** structured JSON logs (request ID, workspace ID, user ID; no PII in logs), Workers Traces, Analytics Engine metrics, alerts on error rate and queue backlog.

### 5.5 Testing and delivery
- **Unit + integration:** Vitest with `@cloudflare/vitest-pool-workers` (real D1, DO, KV and R2 in Miniflare).
- **E2E:** Playwright for critical flows (signup, create deal, drag stage, import, search), with axe accessibility assertions.
- **Contract:** OpenAPI schema diff check in CI. **Security:** authorization test matrix (every route × every role × cross-tenant attempt).
- **CI/CD:** GitHub Actions → lint, typecheck, test, build → `wrangler versions upload` for preview URLs on PRs → **gradual deployments** to production with instant rollback.
- **Environments:** local (Miniflare), preview, production; separate Cloudflare resources per environment.

---

## 6. Repository layout

A single Worker serves both the API and the SPA (Cloudflare Vite plugin). This is simpler than the monorepo first proposed, and shared code lives in `src/shared`.

```
src/shared/        zod schemas + types used by both sides
src/worker/        Hono API, email handler, cron
src/worker/do/     WorkspaceDO + tenant schema migrations
src/web/           React SPA (routes, components, lib)
migrations/        D1 control-plane migrations
test/              Worker integration tests (vitest-pool-workers)
e2e/               Browser smoke test
docs/              this spec
```

## 7. Performance and scale targets
- 50 concurrent users per workspace with live updates; 1M records per workspace; table views over 100k rows stay smooth (virtualization + server-side filter/sort with indexes).
- API p95 <150 ms for reads, <250 ms for writes (same-region). Search p95 <300 ms (keyword), <600 ms (hybrid).

## 8. Cost estimate (small team, ~10 users, ~50k records)
The $5/month base covers Workers, KV and DO usage at this scale. D1, Queues, Workflows, Vectorize, Browser Run and Email are expected to stay within included allotments. Workers AI usage beyond 10k Neurons/day is the main variable cost; budget about $1–10/month at moderate use. **Expected total: about $5–15/month.** A Workers spending limit will be configured. (Note: Workers Logs moves to Observability pricing on 1 Dec 2026, so re-check then.)

## 9. Risks
- **Google/Microsoft mail sync:** restricted Gmail scopes need Google verification and possibly a security assessment for external users. Mitigation: start with BCC/forward capture (no OAuth) and add sync for internal-only use first.
- **DO per workspace at very large size:** keep large blobs in R2; monitor size; a shard plan is documented.
- **AI cost or quality drift:** AI Gateway for caching and fallbacks; every AI feature is optional and suggestion-based.
- **Email deliverability:** SPF, DKIM and DMARC setup is part of onboarding; volume caps.

## 10. Milestones (proposed)
| Phase | Outcome |
|---|---|
| 0 | Repo, CI/CD, auth, workspaces, design system, deploy to your account |
| 1 | Usable CRM: People, Companies, Deals, pipeline, timeline, tasks, search, import/export, live updates |
| 2 | Auto-capture email, outbound email, automations, webhooks + API, dedupe |
| 3 | AI features, semantic search, MCP server and assistant, dashboards |
| 4 | Custom objects, offline PWA, PDFs, importers, warehouse export |

## 11. Decisions (confirmed)
1. **Built for growth / multi-tenant**: one Durable Object per workspace with a D1 control plane.
2. **Email**: forwarding/BCC capture for now; Gmail/Outlook sync later.
3. **Sales motion**: B2B deals and contacts for salespeople (People, Companies, Deals, pipelines).
4. **Frontend**: React + TanStack Router/Query + Tailwind.
5. Everything else follows the recommendations in this spec.

### Changes made during the build
- **Auth v1** is email magic links + Turnstile. Passkeys and Google/Microsoft sign-in move to Phase 2.
- **Inbound email** also requires SPF/DKIM/DMARC to pass for the *sender's own domain*. Email Routing alone accepts mail that passes for any domain, so a member's address could otherwise be forged.
- **Rate limiting** uses a separate search limiter instead of weighted `delta`. The local test runtime doesn't support `delta` yet.
- **Phase 2** shipped API keys + OpenAPI, webhooks (outbox → Queue, HMAC-signed), automations (delays via Workflows), duplicate merge, and sending email from the CRM. Still to come from the Phase 2 list: passkeys and Google/Microsoft sign-in, and a Zapier/Make app. The API and webhooks already make the latter possible.
- **Phase 3** shipped deal health, AI summaries, email suggestions, hybrid semantic search, dashboards and an MCP server. Natural-language reporting and website enrichment (Browser Run) move to Phase 4. Vectors are separated per workspace with an indexed `ws` metadata filter rather than Vectorize namespaces, which are capped at 1,000 per index.
- **Email replies** to CRM-sent email are captured with the opt-in reply-capture setting: each email gets its own reply address (`alias+r<token>@`); replies from verified senders are logged and every reply is relayed to the rep.

---

## Sources
- HubSpot complaints, 258 reviews: https://reechee.io/complaints/hubspot-crm
- HubSpot pros and cons: https://www.sybill.ai/blogs/hubspot-pros-and-cons
- HubSpot vs Salesforce: https://work-management.org/crm/hubspot-vs-salesforce/
- Why reps hate CRM: https://blog.hubspot.com/sales/why-your-sales-reps-hate-crm-software
- CRM adoption: https://learn.g2.com/crm-adoption
- CRM adoption: https://www.outreach.io/blog/crm-adoption
- Why reps quit CRMs: https://www.nutshell.com/sv/blog/6-reasons-why-sales-reps-quit-their-crms
- CRM issues: https://www.nutshell.com/blog/crm-issues-and-how-to-address-them
- CRM issues: https://www.copper.com/resources/crm-issues
- CRM pain points: https://www.destinationcrm.com/Articles/Web-Exclusives/Viewpoints/The-Biggest-CRM-Pain-Points-for-Sales-Reps-and-How-to-Solve-Them-120178.aspx
- monday.com CRM survey: https://learn.monday.com/hubfs/Gated%20content-CRM%20survey%20Q125.pdf
- CRM vendor lock-in: https://www.lowcode.agency/blog/crm-vendor-lock-in
- CRM hidden costs: https://lowcode.agency/blog/crm-hidden-pricing-total-cost-of-ownership
- G2, Attio vs Pipedrive: https://www.g2.com/compare/attio-vs-pipedrive
- G2, Pipedrive vs folk: https://www.g2.com/compare/pipedrive-vs-folk-folk
- Workers pricing: https://developers.cloudflare.com/workers/platform/pricing/
- Workers limits: https://developers.cloudflare.com/workers/platform/limits/
- D1 limits: https://developers.cloudflare.com/d1/platform/limits/
- Workers AI pricing: https://developers.cloudflare.com/workers-ai/platform/pricing/
- Browser Run pricing: https://developers.cloudflare.com/browser-run/pricing/
- Email Service pricing: https://developers.cloudflare.com/email-service/platform/pricing/
- Rate Limiting binding: https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/
