import { Link } from "@tanstack/react-router";
import { useState } from "react";

type PreviewTab = "pipeline" | "today" | "quote" | "ai";

const PAIN_POINTS = [
  {
    eyebrow: "Zero manual entry",
    title: "Capture leads & emails automatically",
    body: "BCC or forward emails to your workspace address, embed hosted web-to-lead forms on your site, and enrich company records from public data — no copy-pasting.",
  },
  {
    eyebrow: "Buying committees",
    title: "Track real deals, not single contacts",
    body: "Drag deals across custom stages, attach champions, technical buyers, and finance leads with roles, and spot stalled deals before a quarter slips.",
  },
  {
    eyebrow: "Faster sign-off",
    title: "Quotes buyers accept in one click",
    body: "Build line-item quotes from your price book, share a live link or PDF, and let buyers sign off online. Accepted quotes update the deal amount and notify you instantly.",
  },
  {
    eyebrow: "Instant recall",
    title: "Saved views, bulk actions & 50ms search",
    body: "Stack multi-condition filters across standard and custom fields, save team views, reassign or update in bulk, and export clean CSVs anytime.",
  },
  {
    eyebrow: "Practical AI",
    title: "Catch up and draft follow-ups in seconds",
    body: "Open any contact or deal for a crisp timeline briefing, or generate a context-aware follow-up email draft right inside the composer — no prompt wrestling.",
  },
  {
    eyebrow: "Calm daily focus",
    title: "Today view, digest & calendar sync",
    body: "Start every morning with overdue tasks, deals closing soon, and quiet accounts — plus a private .ics feed that keeps due dates inside Google, Apple, or Outlook Calendar.",
  },
] as const;

const WORKFLOW_STEPS = [
  {
    step: "01",
    title: "Capture without friction",
    body: "Leads flow in from web forms, forwarded emails, CSV imports, or the company finder — automatically deduped and linked to their company.",
  },
  {
    step: "02",
    title: "Work the pipeline at edge speed",
    body: "Dedicated SQLite storage per workspace means boards, filters, command palette (⌘K), and timelines feel instant — even offline as an installable PWA.",
  },
  {
    step: "03",
    title: "Send quotes & close cleanly",
    body: "Share a branded quote link, collect online acceptance, trigger automations or webhooks, and keep every file, note, and decision on one timeline.",
  },
] as const;

export function LandingPage({ signedIn = false }: { signedIn?: boolean }) {
  const [tab, setTab] = useState<PreviewTab>("pipeline");

  return (
    <div className="min-h-full bg-bg text-fg">
      {/* Sticky header */}
      <header className="sticky top-0 z-30 border-b border-border/80 bg-bg/90 backdrop-blur">
        <div className="mx-auto flex h-14 max-w-6xl items-center justify-between px-4 sm:px-6">
          <Link to="/" search={{ landing: "1" }} className="flex items-center gap-2.5 font-semibold tracking-tight">
            <img src="/favicon.svg" alt="" className="size-7 rounded-md" />
            <span className="text-base">Clearline</span>
          </Link>
          <nav aria-label="Landing" className="hidden items-center gap-6 text-sm text-muted md:flex">
            <a href="#features" className="transition hover:text-fg">
              Features
            </a>
            <a href="#workflow" className="transition hover:text-fg">
              How it works
            </a>
            <a href="#ownership" className="transition hover:text-fg">
              Security &amp; data
            </a>
          </nav>
          <div className="flex items-center gap-2">
            {signedIn ? (
              <Link
                to="/app"
                className="inline-flex h-9 items-center rounded-md bg-accent px-3.5 text-sm font-medium text-accent-fg transition hover:opacity-90"
              >
                Open workspace →
              </Link>
            ) : (
              <>
                <Link
                  to="/login"
                  search={{ next: undefined, error: undefined }}
                  className="inline-flex h-9 items-center rounded-md px-3 text-sm font-medium text-muted transition hover:bg-surface-2 hover:text-fg"
                >
                  Sign in
                </Link>
                <Link
                  to="/login"
                  search={{ next: undefined, error: undefined }}
                  className="inline-flex h-9 items-center rounded-md bg-accent px-3.5 text-sm font-medium text-accent-fg transition hover:opacity-90"
                >
                  Get started
                </Link>
              </>
            )}
          </div>
        </div>
      </header>

      <main>
        {/* Hero */}
        <section className="relative overflow-hidden border-b border-border">
          <div className="mx-auto max-w-6xl px-4 pb-16 pt-14 sm:px-6 sm:pb-24 sm:pt-20">
            <div className="mx-auto max-w-3xl text-center">
              <div className="mb-5 inline-flex items-center gap-2 rounded-full border border-border bg-surface px-3 py-1 text-xs font-medium text-muted">
                <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
                Edge-fast CRM · Pipelines, Quotes, Forms &amp; AI in one workspace
              </div>
              <h1 className="text-balance text-4xl font-semibold tracking-tight sm:text-5xl lg:text-6xl">
                The fast CRM built for closing, not data entry.
              </h1>
              <p className="mx-auto mt-5 max-w-2xl text-pretty text-base leading-relaxed text-muted sm:text-lg">
                Clearline gives revenue teams an uncluttered workspace for contacts, deals, quotes, and follow-ups — with automatic email capture,
                online quote acceptance, and built-in AI, backed by your own isolated database.
              </p>
              <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
                {signedIn ? (
                  <Link
                    to="/app"
                    className="inline-flex h-11 items-center rounded-md bg-accent px-5 text-sm font-medium text-accent-fg shadow-sm transition hover:opacity-90"
                  >
                    Open your workspace →
                  </Link>
                ) : (
                  <>
                    <Link
                      to="/login"
                      search={{ next: undefined, error: undefined }}
                      className="inline-flex h-11 items-center rounded-md bg-accent px-5 text-sm font-medium text-accent-fg shadow-sm transition hover:opacity-90"
                    >
                      Start your workspace →
                    </Link>
                    <a
                      href="#features"
                      className="inline-flex h-11 items-center rounded-md border border-border bg-surface px-5 text-sm font-medium text-fg transition hover:bg-surface-2"
                    >
                      See what&apos;s inside
                    </a>
                  </>
                )}
              </div>
              <p className="mt-4 text-xs text-muted">
                Passwordless magic links, passkeys, and SSO · Optional 1-click sample workspace · Full JSON/CSV export anytime
              </p>
            </div>

            {/* Interactive Product Preview */}
            <div className="mt-12 rounded-2xl border border-border bg-surface p-2 shadow-sm sm:p-3">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-2 pb-2.5 pt-1">
                <div className="flex items-center gap-1.5" aria-hidden="true">
                  <span className="size-2.5 rounded-full bg-border" />
                  <span className="size-2.5 rounded-full bg-border" />
                  <span className="size-2.5 rounded-full bg-border" />
                  <span className="ml-2 text-xs font-medium text-muted">clearline / northstar-workspace</span>
                </div>
                <div role="tablist" aria-label="Product preview" className="flex flex-wrap gap-1">
                  {(
                    [
                      ["pipeline", "Pipeline"],
                      ["today", "Today"],
                      ["quote", "Quote & Accept"],
                      ["ai", "AI Timeline"],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      role="tab"
                      aria-selected={tab === id}
                      onClick={() => setTab(id)}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
                        tab === id ? "bg-accent text-accent-fg" : "text-muted hover:bg-surface-2 hover:text-fg"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="mt-2 rounded-xl border border-border bg-bg p-4 sm:p-5">
                {tab === "pipeline" && <PipelinePreview />}
                {tab === "today" && <TodayPreview />}
                {tab === "quote" && <QuotePreview />}
                {tab === "ai" && <AiPreview />}
              </div>
            </div>
          </div>
        </section>

        {/* Features grid */}
        <section id="features" className="mx-auto max-w-6xl px-4 py-16 sm:px-6 sm:py-24">
          <div className="max-w-2xl">
            <p className="text-xs font-semibold uppercase tracking-wider text-accent">Why teams switch</p>
            <h2 className="mt-2 text-2xl font-semibold tracking-tight sm:text-3xl">
              Built to fix what sales teams hate about legacy CRMs.
            </h2>
            <p className="mt-3 text-sm leading-relaxed text-muted sm:text-base">
              No labyrinth of admin screens, no 8-second page loads, and no bolt-on tools just to send a quote or capture a web lead.
            </p>
          </div>
          <div className="mt-10 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {PAIN_POINTS.map((item) => (
              <article
                key={item.title}
                className="flex flex-col rounded-xl border border-border bg-surface p-5 transition hover:border-accent/50"
              >
                <span className="text-xs font-medium text-accent">{item.eyebrow}</span>
                <h3 className="mt-2 text-base font-semibold tracking-tight">{item.title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-muted">{item.body}</p>
              </article>
            ))}
          </div>
        </section>

        {/* Workflow */}
        <section id="workflow" className="border-y border-border bg-surface">
          <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6 sm:py-24">
            <div className="max-w-2xl">
              <p className="text-xs font-semibold uppercase tracking-wider text-accent">How it works</p>
              <h2 className="mt-2 text-2xl font-semibold tracking-tight sm:text-3xl">
                From first inquiry to signed quote in one clear line.
              </h2>
            </div>
            <div className="mt-10 grid gap-6 md:grid-cols-3">
              {WORKFLOW_STEPS.map((s) => (
                <div key={s.step} className="rounded-xl border border-border bg-bg p-6">
                  <div className="font-mono text-xs font-semibold text-accent">{s.step}</div>
                  <h3 className="mt-3 text-base font-semibold">{s.title}</h3>
                  <p className="mt-2 text-sm leading-relaxed text-muted">{s.body}</p>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* Security & ownership */}
        <section id="ownership" className="mx-auto max-w-6xl px-4 py-16 sm:px-6 sm:py-24">
          <div className="grid items-start gap-10 lg:grid-cols-2">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-accent">Architecture &amp; ownership</p>
              <h2 className="mt-2 text-2xl font-semibold tracking-tight sm:text-3xl">
                Your data stays fast, isolated, and portable.
              </h2>
              <p className="mt-3 text-sm leading-relaxed text-muted sm:text-base">
                Every Clearline workspace runs on its own isolated SQLite database at the edge — no noisy neighbors, no fragile sync layers, and no
                hostage data.
              </p>
            </div>
            <dl className="grid gap-4 sm:grid-cols-2">
              {[
                ["Isolated per-tenant storage", "Each workspace gets a dedicated edge SQLite database with strict role-based access."],
                ["Modern passwordless auth", "Passkeys (WebAuthn), magic links, and SSO — with zero passwords to leak or reset."],
                ["Built for extensibility", "Custom objects, custom fields, automations, signed webhooks, REST API keys, and MCP support."],
                ["Zero lock-in, GDPR-ready", "Export your entire workspace as JSON or CSV anytime, or erase a contact cleanly in one click."],
              ].map(([dt, dd]) => (
                <div key={dt} className="rounded-xl border border-border bg-surface p-4">
                  <dt className="text-sm font-semibold">{dt}</dt>
                  <dd className="mt-1.5 text-xs leading-relaxed text-muted">{dd}</dd>
                </div>
              ))}
            </dl>
          </div>
        </section>

        {/* Comparison strip */}
        <section id="compare" className="border-t border-border bg-surface/60">
          <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6 sm:py-24">
            <div className="max-w-2xl">
              <p className="text-xs font-semibold uppercase tracking-wider text-accent">Clearline vs. legacy CRMs</p>
              <h2 className="mt-2 text-2xl font-semibold tracking-tight sm:text-3xl">
                Everything you need to close, without the enterprise drag.
              </h2>
            </div>
            <div className="mt-8 overflow-x-auto rounded-xl border border-border bg-bg">
              <table className="w-full min-w-[540px] border-collapse text-left text-sm">
                <thead>
                  <tr className="border-b border-border bg-surface text-xs uppercase tracking-wider text-muted">
                    <th className="px-4 py-3 font-semibold">Capability</th>
                    <th className="px-4 py-3 font-semibold text-accent">Clearline</th>
                    <th className="px-4 py-3 font-semibold">Legacy CRMs</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/70">
                  {[
                    ["Speed & search", "Sub-50ms edge search, keyboard-first ⌘K, offline PWA", "Multi-second reloads and cluttered menus"],
                    ["Data isolation", "Dedicated SQLite database per workspace", "Shared multi-tenant tables"],
                    ["Quotes & sign-off", "Built-in price book, PDF, and 1-click online acceptance", "Separate CPQ & e-sign add-ons"],
                    ["Lead capture & sequences", "Embeddable forms, email BCC/reply capture & follow-up sequences", "Paid marketing hubs & fragile Zapier chains"],
                    ["Data ownership", "1-click full JSON/CSV export, 30-day rewind, GDPR erasure", "Export caps and vendor lock-in"],
                  ].map(([cap, ours, theirs]) => (
                    <tr key={cap}>
                      <td className="px-4 py-3 font-medium">{cap}</td>
                      <td className="px-4 py-3 text-fg">
                        <span className="mr-1.5 text-success">✓</span>
                        {ours}
                      </td>
                      <td className="px-4 py-3 text-muted">{theirs}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </section>

        {/* FAQ */}
        <section id="faq" className="mx-auto max-w-4xl px-4 py-16 sm:px-6 sm:py-24">
          <div className="text-center">
            <p className="text-xs font-semibold uppercase tracking-wider text-accent">FAQ</p>
            <h2 className="mt-2 text-2xl font-semibold tracking-tight sm:text-3xl">Common questions</h2>
          </div>
          <FaqList />
        </section>

        {/* Final CTA */}
        <section className="border-t border-border bg-surface">
          <div className="mx-auto flex max-w-4xl flex-col items-center px-4 py-16 text-center sm:px-6 sm:py-20">
            <h2 className="text-balance text-2xl font-semibold tracking-tight sm:text-3xl">
              Spend less time updating your CRM and more time closing deals.
            </h2>
            <p className="mt-3 max-w-xl text-sm text-muted sm:text-base">
              Create your workspace in under a minute — load sample data to explore right away, or start clean with a CSV import.
            </p>
            <div className="mt-7 flex flex-wrap justify-center gap-3">
              <Link
                to={signedIn ? "/app" : "/login"}
                search={signedIn ? undefined : { next: undefined, error: undefined }}
                className="inline-flex h-11 items-center rounded-md bg-accent px-6 text-sm font-medium text-accent-fg shadow-sm transition hover:opacity-90"
              >
                {signedIn ? "Open workspace →" : "Create your workspace →"}
              </Link>
            </div>
          </div>
        </section>
      </main>

      <footer className="border-t border-border bg-bg">
        <div className="mx-auto max-w-6xl px-4 py-10 text-xs text-muted sm:px-6">
          <div className="flex flex-col justify-between gap-6 md:flex-row md:items-center">
            <div className="flex items-center gap-2">
              <img src="/favicon.svg" alt="" className="size-5 rounded" />
              <span className="font-medium text-fg">Clearline</span>
              <span>·</span>
              <span>The fast CRM built for closing, not data entry.</span>
            </div>
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
              <a href="#features" className="hover:text-fg">
                Features
              </a>
              <a href="#compare" className="hover:text-fg">
                Compare
              </a>
              <a href="#faq" className="hover:text-fg">
                FAQ
              </a>
              <Link to={signedIn ? "/app" : "/login"} search={signedIn ? undefined : { next: undefined, error: undefined }} className="font-medium text-fg hover:text-accent">
                {signedIn ? "Workspace" : "Sign in"}
              </Link>
            </div>
          </div>
          <div className="mt-6 flex flex-col justify-between gap-3 border-t border-border/70 pt-6 sm:flex-row sm:items-center">
            <span>© {new Date().getFullYear()} Clearline. All rights reserved.</span>
            <nav aria-label="Legal" className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
              <Link to="/legal/$doc" params={{ doc: "privacy" }} className="hover:text-fg">
                Privacy Policy
              </Link>
              <Link to="/legal/$doc" params={{ doc: "terms" }} className="hover:text-fg">
                Terms of Service
              </Link>
              <Link to="/legal/$doc" params={{ doc: "security" }} className="hover:text-fg">
                Security
              </Link>
              <Link to="/legal/$doc" params={{ doc: "cookies" }} className="hover:text-fg">
                Cookies
              </Link>
              <Link to="/legal/$doc" params={{ doc: "dpa" }} className="hover:text-fg">
                DPA
              </Link>
              <Link to="/legal/$doc" params={{ doc: "subprocessors" }} className="hover:text-fg">
                Sub-processors
              </Link>
            </nav>
          </div>
        </div>
      </footer>
    </div>
  );
}

const FAQS = [
  {
    q: "How hard is it to import our existing contacts and deals?",
    a: "You can drag-and-drop CSV files from HubSpot, Pipedrive, Salesforce, or spreadsheets directly in Settings → Data. Clearline auto-maps columns, links contacts to companies, and deduplicates by email and domain.",
  },
  {
    q: "How is our workspace data isolated and secured?",
    a: "Every workspace runs in its own isolated SQLite database backed by Cloudflare Durable Objects—never mixed into shared multi-tenant tables. Auth is passwordless (passkeys, magic links, SSO), with role-based access, nightly backups, 30-day point-in-time rewind, and an admin security audit log.",
  },
  {
    q: "Does Clearline train AI models on our customer records?",
    a: "No. AI briefings and follow-up drafts run only when a team member explicitly triggers them, and your workspace data is never used to train public AI models.",
  },
  {
    q: "Can we export all our data if we ever leave?",
    a: "Yes—zero lock-in. Export filtered views as formula-safe CSVs anytime, or download a complete workspace backup in NDJSON plus GDPR per-person privacy exports and one-click erasure.",
  },
  {
    q: "Does Clearline work offline or on mobile?",
    a: "Clearline is a responsive Progressive Web App (PWA). Recently viewed workspace data is cached locally in IndexedDB and cleared automatically on sign-out, so you can check accounts and deal notes even on a flight.",
  },
] as const;

function FaqList() {
  const [openIdx, setOpenIdx] = useState<number | null>(0);
  return (
    <div className="mt-8 divide-y divide-border rounded-xl border border-border bg-surface">
      {FAQS.map((item, i) => {
        const open = openIdx === i;
        return (
          <div key={item.q}>
            <button
              type="button"
              aria-expanded={open}
              onClick={() => setOpenIdx(open ? null : i)}
              className="flex w-full items-center justify-between gap-4 px-5 py-4 text-left text-sm font-medium transition hover:bg-surface-2/60"
            >
              <span>{item.q}</span>
              <span className="shrink-0 font-mono text-base text-muted">{open ? "−" : "+"}</span>
            </button>
            {open && <p className="px-5 pb-4 text-sm leading-relaxed text-muted">{item.a}</p>}
          </div>
        );
      })}
    </div>
  );
}

function PipelinePreview() {
  const cols = [
    {
      name: "Qualified",
      total: "$46,500",
      deals: [
        { name: "Cinder Pilot Program", company: "Cinder Robotics", amount: "$18,500", contacts: "2 contacts", tag: "In 18d" },
        { name: "Beacon Ops Suite", company: "Beacon Freight", amount: "$28,000", contacts: "3 contacts", tag: "In 24d" },
      ],
    },
    {
      name: "Proposal",
      total: "$120,000",
      deals: [
        { name: "Northstar Annual Rollout", company: "Northstar Logistics", amount: "$48,000", contacts: "2 contacts · Quote shared", tag: "Hot" },
        { name: "Harbor Clinic Expansion", company: "Harbor Health", amount: "$72,000", contacts: "3 contacts", tag: "In 12d" },
      ],
    },
    {
      name: "Won",
      total: "$52,400",
      deals: [
        { name: "Redwood Team License", company: "Redwood Studio", amount: "$14,400", contacts: "Accepted online", tag: "Won" },
        { name: "Pinecone Fleet CRM", company: "Pinecone Transit", amount: "$38,000", contacts: "Signed Q-1019", tag: "Won" },
      ],
    },
  ];
  return (
    <div className="grid gap-3 md:grid-cols-3">
      {cols.map((col) => (
        <div key={col.name} className="rounded-lg border border-border bg-surface p-3">
          <div className="mb-2.5 flex items-center justify-between text-xs">
            <span className="font-semibold">{col.name}</span>
            <span className="font-mono text-muted">{col.total}</span>
          </div>
          <div className="space-y-2">
            {col.deals.map((d) => (
              <div key={d.name} className="rounded-md border border-border bg-bg p-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="text-sm font-medium leading-snug">{d.name}</div>
                  <span className="shrink-0 rounded bg-accent-soft px-1.5 py-0.5 text-[11px] font-medium text-accent">{d.tag}</span>
                </div>
                <div className="mt-1 text-xs text-muted">{d.company}</div>
                <div className="mt-2.5 flex items-center justify-between text-xs">
                  <span className="font-semibold">{d.amount}</span>
                  <span className="text-muted">{d.contacts}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function TodayPreview() {
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <div className="rounded-lg border border-border bg-surface p-4">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold">Due today &amp; overdue</h3>
          <span className="rounded-full bg-accent-soft px-2 py-0.5 text-xs font-medium text-accent">Synced via .ics</span>
        </div>
        <ul className="mt-3 space-y-2 text-sm">
          {[
            ["Send revised security checklist to Marcus", "Northstar Annual Rollout", "Overdue · 1d", true],
            ["Follow up with Elena on rollout quote", "Northstar Annual Rollout", "Today · 2:00 PM", false],
            ["Prep discovery agenda for Harbor Health", "Harbor Clinic Expansion", "Tomorrow", false],
          ].map(([title, deal, when, overdue]) => (
            <li key={title as string} className="flex items-start justify-between gap-2 rounded-md border border-border bg-bg p-2.5">
              <div>
                <div className="font-medium">{title as string}</div>
                <div className="text-xs text-muted">{deal as string}</div>
              </div>
              <span className={`shrink-0 text-xs font-medium ${overdue ? "text-danger" : "text-muted"}`}>{when as string}</span>
            </li>
          ))}
        </ul>
      </div>
      <div className="rounded-lg border border-border bg-surface p-4">
        <h3 className="text-sm font-semibold">Needs attention</h3>
        <div className="mt-3 space-y-2 text-sm">
          <div className="rounded-md border border-border bg-bg p-3">
            <div className="flex items-center justify-between">
              <span className="font-medium">Harbor Clinic Expansion</span>
              <span className="text-xs font-medium text-warning">Quiet 11 days</span>
            </div>
            <p className="mt-1 text-xs text-muted">$72,000 · Last email from Priya Nair was 11 days ago</p>
          </div>
          <div className="rounded-md border border-border bg-bg p-3">
            <div className="flex items-center justify-between">
              <span className="font-medium">New web form lead</span>
              <span className="text-xs font-medium text-success">Just captured</span>
            </div>
            <p className="mt-1 text-xs text-muted">Jordan Park (Apex Bio) submitted &ldquo;Request a Demo&rdquo; · Deal created</p>
          </div>
        </div>
      </div>
    </div>
  );
}

function QuotePreview() {
  const [accepted, setAccepted] = useState(false);
  return (
    <div className="mx-auto max-w-2xl rounded-lg border border-border bg-surface p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-3">
        <div>
          <div className="text-xs font-medium text-muted">QUOTE Q-1024 · VALID UNTIL NEXT MONTH</div>
          <div className="mt-0.5 text-base font-semibold">Northstar Annual Rollout</div>
          <div className="text-xs text-muted">Prepared for Elena Vance · Northstar Logistics</div>
        </div>
        <span
          className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
            accepted ? "bg-success/15 text-success" : "bg-accent-soft text-accent"
          }`}
        >
          {accepted ? "Accepted online" : "Awaiting acceptance"}
        </span>
      </div>
      <div className="mt-3 space-y-1.5 text-sm">
        <div className="flex justify-between">
          <span>Annual Team Plan (45 seats)</span>
          <span className="font-mono">$36,000.00</span>
        </div>
        <div className="flex justify-between">
          <span>Guided Onboarding &amp; Migration</span>
          <span className="font-mono">$12,000.00</span>
        </div>
        <div className="mt-2 flex justify-between border-t border-border pt-2 font-semibold">
          <span>Total</span>
          <span className="font-mono">$48,000.00</span>
        </div>
      </div>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-muted">
          {accepted ? "Deal amount synced & rep notified automatically." : "Try clicking Accept to see the buyer experience."}
        </span>
        <button
          type="button"
          onClick={() => setAccepted((v) => !v)}
          className="rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-accent-fg transition hover:opacity-90"
        >
          {accepted ? "Reset preview" : "Accept quote"}
        </button>
      </div>
    </div>
  );
}

function AiPreview() {
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <div className="rounded-lg border border-border bg-surface p-4">
        <div className="text-xs font-semibold uppercase tracking-wider text-accent">Catch me up</div>
        <p className="mt-2 text-sm leading-relaxed">
          Elena (VP Ops) and Marcus (IT) want 45 seats across 3 regional hubs. Pricing is approved; Marcus is reviewing the security checklist before
          final sign-off.
        </p>
        <div className="mt-3 flex flex-wrap gap-1.5 text-xs">
          <span className="rounded-full border border-border bg-bg px-2.5 py-0.5 text-muted">Champion: Elena Vance</span>
          <span className="rounded-full border border-border bg-bg px-2.5 py-0.5 text-muted">Technical: Marcus Chen</span>
        </div>
      </div>
      <div className="rounded-lg border border-border bg-surface p-4">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold uppercase tracking-wider text-accent">One-click AI follow-up draft</span>
          <span className="text-xs text-muted">Ready to send</span>
        </div>
        <div className="mt-2 rounded-md border border-border bg-bg p-3 text-xs leading-relaxed">
          <div className="font-semibold text-fg">Subject: Quick check-in on the security checklist</div>
          <p className="mt-1.5 text-muted">
            Hi Elena &amp; Marcus — sharing the updated security checklist we promised on Tuesday&apos;s call. Let me know if IT needs anything else
            before signing off on the rollout quote.
          </p>
        </div>
      </div>
    </div>
  );
}
