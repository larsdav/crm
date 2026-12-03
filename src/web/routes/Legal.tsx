import { Link, useParams } from "@tanstack/react-router";
import { CONTACT } from "../../shared/contact";
import { LegalLinks } from "../components/LegalFooter";
import { cx } from "../components/ui";
import { useDocumentTitle } from "../lib/title";

export type LegalSlug = "privacy" | "terms" | "security" | "cookies" | "dpa" | "subprocessors";

interface LegalSection {
  id: string;
  heading: string;
  paragraphs: string[];
  bullets?: string[];
}

interface LegalDoc {
  slug: LegalSlug;
  title: string;
  shortTitle: string;
  updated: string;
  summary: string;
  sections: LegalSection[];
}

export const LEGAL_DOCS: Record<LegalSlug, LegalDoc> = {
  privacy: {
    slug: "privacy",
    title: "Privacy Policy",
    shortTitle: "Privacy Policy",
    updated: "November 30, 2026",
    summary: "How Clearline collects, uses, stores, and protects account information and customer workspace data, plus your privacy rights under GDPR, CCPA/CPRA, and similar laws.",
    sections: [
      {
        id: "overview",
        heading: "1. Scope & Roles",
        paragraphs: [
          "This Privacy Policy explains how Clearline handles personal information when you visit our website, sign up for an account, submit a public web-to-lead form, accept a quote, or use the Clearline CRM application (collectively, the \"Service\").",
          "For your Clearline account and authentication records, Clearline acts as a Data Controller. For CRM records you or your team upload, import, or capture into your workspace (such as contacts, companies, deals, emails, notes, quotes, and file attachments), your organization is the Data Controller and Clearline acts strictly as a Data Processor on your documented instructions.",
        ],
      },
      {
        id: "data-collected",
        heading: "2. Information We Collect",
        paragraphs: ["We collect only the information needed to operate, secure, and deliver the Service:"],
        bullets: [
          "Account & authentication data: Email address, display name, workspace memberships, timezone and digest preferences, passkey public keys, and optional SSO identifiers.",
          "Workspace CRM data: Contacts, companies, deals, tasks, notes, captured or sent emails, quotes, line items, web-to-lead submissions, custom fields, and file attachments uploaded by workspace members.",
          "Security & operational telemetry: Request IDs, IP addresses for rate limiting and abuse prevention, login timestamps, quote acceptance records (name, email, note, timestamp, IP), and workspace security audit logs.",
          "Optional email engagement events (workspace-controlled): When a workspace admin enables open or click tracking for outbound CRM emails and sequences, Clearline embeds a 1×1 transparent pixel or tracked redirect link to record open/click counts and timestamps on that workspace's timeline. No third-party ad network receives these events.",
          "No third-party ad tracking: Clearline does not sell personal data, does not run third-party advertising pixels, and does not share workspace CRM data with data brokers.",
        ],
      },
      {
        id: "how-we-use",
        heading: "3. How We Use Information",
        paragraphs: ["We process personal information solely to:"],
        bullets: [
          "Authenticate users securely via magic links, passkeys (WebAuthn), or configured OAuth/SSO providers.",
          "Store, index, search, back up, and sync your workspace data across your authorized team members.",
          "Send transactional emails you initiate (sign-in links, workspace invites, daily digests, outbound CRM emails, sequence steps, quote notifications, and @mention alerts) and, when enabled by a workspace admin, record open and link-click counts on those outbound emails.",
          "Provide optional AI-assisted summaries and follow-up drafts strictly when triggered by a user action; we do not use your private workspace data to train public foundation models.",
          "Prevent spam, fraud, brute-force attacks, and service abuse.",
        ],
      },
      {
        id: "retention",
        heading: "4. Storage, Isolation & Retention",
        paragraphs: [
          "Each Clearline workspace is stored in its own logically isolated SQLite database backed by Cloudflare Durable Objects, with file attachments and backups stored under workspace-scoped prefixes in encrypted object storage.",
          "We retain workspace data while your workspace remains active. Soft-deleted records can be restored until permanently erased. When a workspace owner deletes a workspace, access is revoked immediately and our automated deletion workflow purges the workspace database, search vectors, emails, quotes, exports, backups, and file attachments.",
        ],
      },
      {
        id: "rights",
        heading: "5. Your Privacy Rights (GDPR, UK GDPR & CCPA/CPRA)",
        paragraphs: [
          "Clearline provides built-in self-service tools to fulfill privacy rights quickly and transparently:",
        ],
        bullets: [
          "Right of access & portability: Admins can export any individual's complete record (Person Privacy Export JSON) or export the entire workspace (CSV / full NDJSON backup) at any time.",
          "Right to erasure: Admins can permanently erase any individual contact (Right to Erasure), which removes personal details, rewrites shared records where needed, and queues deletion of associated email files, attachments, and search vectors.",
          "Account deletion: Any user can permanently delete their account from Settings → Your account.",
          "Opt-out of digests: Daily digest emails include one-click RFC 8058 unsubscribe links and an in-app toggle.",
        ],
      },
      {
        id: "contact",
        heading: "6. Contact & Privacy Requests",
        paragraphs: [
          `If you are a contact whose data was entered by a Clearline customer, please reach out directly to that organization (the Data Controller). For questions about this policy or to exercise rights regarding your Clearline account, contact our privacy team at ${CONTACT.privacy}.`,
        ],
      },
    ],
  },

  terms: {
    slug: "terms",
    title: "Terms of Service",
    shortTitle: "Terms of Service",
    updated: "November 30, 2026",
    summary: "The rules governing access to Clearline, customer data ownership, acceptable use, availability, and termination.",
    sections: [
      {
        id: "agreement",
        heading: "1. Acceptance of Terms",
        paragraphs: [
          "By creating a Clearline account, accessing a workspace, or using any Clearline API, embeddable form, or quote page, you agree to these Terms of Service. If you use Clearline on behalf of an organization, you represent that you have authority to bind that organization to these Terms.",
        ],
      },
      {
        id: "accounts",
        heading: "2. Accounts, Workspaces & Access",
        paragraphs: [
          "You are responsible for maintaining the security of your sign-in email, passkeys, API keys, webhook secrets, and private calendar feed URLs. Workspace owners and admins control member invitations, roles (Owner, Admin, Member, Viewer), and access revocation.",
          "You must promptly revoke compromised API keys, calendar feeds, or member access using the controls provided in Workspace Settings.",
        ],
      },
      {
        id: "ownership",
        heading: "3. Customer Data Ownership",
        paragraphs: [
          "You retain 100% ownership of all CRM data, contacts, deals, notes, quotes, templates, and files you submit to Clearline (\"Customer Data\"). Clearline claims no ownership rights over Customer Data.",
          "You grant Clearline a limited, non-exclusive license to host, copy, transmit, index, and display Customer Data solely as necessary to provide, secure, and support the Service.",
        ],
      },
      {
        id: "acceptable-use",
        heading: "4. Acceptable Use Policy",
        paragraphs: ["You agree not to misuse the Service. In particular, you will not:"],
        bullets: [
          "Send unsolicited bulk spam, phishing messages, or communications violating CAN-SPAM, GDPR, CASL, or applicable telemarketing laws.",
          "Upload malware, active scripts disguised as benign attachments, or unlawful, infringing, or abusive content.",
          "Attempt to bypass rate limits, probe other workspaces, scrape non-public endpoints, or interfere with Service availability.",
          "Store regulated payment card numbers (PCI-DSS) or protected health information (HIPAA PHI) unless explicitly authorized under a separate written agreement.",
        ],
      },
      {
        id: "quotes-forms",
        heading: "5. Public Quotes & Embedded Forms",
        paragraphs: [
          "Clearline enables you to publish shareable quote links and embeddable web-to-lead forms. You are solely responsible for the accuracy of your quote terms, pricing, tax calculations, and any privacy disclosures required on websites where you embed lead capture forms. Online quote acceptance records the buyer's submitted name, optional email, note, timestamp, and IP address as an audit record; consult legal counsel if specific jurisdictions require qualified digital signatures.",
        ],
      },
      {
        id: "termination",
        heading: "6. Export, Suspension & Termination",
        paragraphs: [
          "You may export your workspace data and delete your workspace or account at any time—with zero lock-in. We may suspend or terminate access if required by law or in the event of severe abuse, security threats, or material breach of these Terms.",
        ],
      },
      {
        id: "disclaimers",
        heading: "7. Disclaimers & Limitation of Liability",
        paragraphs: [
          "THE SERVICE IS PROVIDED \"AS IS\" AND \"AS AVAILABLE\" WITHOUT WARRANTIES OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, OR NON-INFRINGEMENT. TO THE MAXIMUM EXTENT PERMITTED BY LAW, CLEARLINE SHALL NOT BE LIABLE FOR INDIRECT, INCIDENTAL, SPECIAL, CONSEQUENTIAL, OR PUNITIVE DAMAGES, OR LOSS OF PROFITS, REVENUE, OR DATA.",
        ],
      },
    ],
  },

  security: {
    slug: "security",
    title: "Security & Data Protection",
    shortTitle: "Security",
    updated: "November 30, 2026",
    summary: "Clearline's architectural security controls, tenant isolation model, encryption, authentication, and responsible vulnerability disclosure.",
    sections: [
      {
        id: "isolation",
        heading: "1. Per-Workspace Tenant Isolation",
        paragraphs: [
          "Unlike multi-tenant CRMs that store all customers' rows in shared database tables, Clearline provisions a dedicated SQLite database per workspace inside Cloudflare Durable Objects. Cross-tenant SQL leaks are prevented at the storage architecture layer, and every API request verifies workspace membership and role before touching a tenant Durable Object.",
        ],
      },
      {
        id: "auth",
        heading: "2. Passwordless Authentication & Access Controls",
        paragraphs: ["Clearline eliminates password reuse risk by design:"],
        bullets: [
          "WebAuthn Passkeys, one-time magic links (hashed with SHA-256 and atomically single-use), and optional OAuth/SSO.",
          "HttpOnly, Secure, SameSite session cookies paired with Origin/Sec-Fetch-Site CSRF enforcement.",
          "Role-based access control (Owner, Admin, Member, Viewer) with workspace-scoped API keys (SHA-256 hashed, shown once on creation).",
          "Instant offboarding: removing a member immediately terminates active WebSockets, revokes API keys they created, cancels pending invites they sent, and revokes their private calendar feed token.",
        ],
      },
      {
        id: "encryption",
        heading: "3. Encryption, Headers & Upload Safety",
        paragraphs: ["We apply defense-in-depth across transport, browser, and storage layers:"],
        bullets: [
          "TLS 1.3 in transit with Strict-Transport-Security (HSTS preload) and encryption at rest across Durable Objects, D1, and R2 object storage.",
          "Strict Content Security Policy (CSP), X-Content-Type-Options: nosniff, and X-Frame-Options: DENY (with scoped framing only for explicitly embeddable /f/* lead forms).",
          "Attachment security: 10 MB per-file and 250 MB per-workspace quotas, magic-byte inspection blocking disguised HTML/SVG/scripts, and forced Content-Disposition: attachment downloads.",
          "Spreadsheet formula neutralization on all CSV exports and Turnstile + honeypot + per-IP rate limiting on public forms and quote actions.",
        ],
      },
      {
        id: "backups-audit",
        heading: "4. Backups, Point-in-Time Recovery & Audit Logs",
        paragraphs: [
          "Nightly automated backups are streamed to workspace-scoped R2 storage, and workspace owners can restore backups or rewind a workspace up to 30 days using Durable Object point-in-time bookmarks. Security-sensitive events—including member invitations, role changes, removals, API key lifecycle, ownership transfers, privacy exports, and CSV exports—are recorded in the workspace Audit Log.",
        ],
      },
      {
        id: "disclosure",
        heading: "5. Responsible Vulnerability Disclosure",
        paragraphs: [
          `If you discover a potential security vulnerability in Clearline, please report it responsibly to ${CONTACT.security} with reproduction steps. Please do not test against other customers' workspaces or publicly disclose issues before we have had a reasonable opportunity to investigate and remediate.`,
        ],
      },
    ],
  },

  cookies: {
    slug: "cookies",
    title: "Cookie Policy",
    shortTitle: "Cookies",
    updated: "December 3, 2026",
    summary: "Clearline uses only strictly necessary cookies and local browser storage—no ad networks, no cross-site tracking.",
    sections: [
      {
        id: "essential",
        heading: "1. Strictly Necessary Cookies Only",
        paragraphs: [
          "Clearline respects your privacy and keeps cookie usage minimal. We use only strictly necessary cookies required to keep you signed in and protect your account against cross-site attacks:",
        ],
        bullets: [
          "Session cookie (HttpOnly, Secure, SameSite=Lax): Identifies your authenticated Clearline session. Automatically cleared on sign-out or expiration.",
          "D1 read-session bookmark cookie: Ensures read-your-own-writes consistency across edge replicas.",
          "Cloudflare Turnstile (on sign-in, public lead forms, and public quote sign-off): Performs privacy-preserving bot verification without behavioral ad profiling.",
        ],
      },
      {
        id: "local-storage",
        heading: "2. Local Browser Storage & Offline Cache",
        paragraphs: [
          "To make Clearline fast and usable offline as a Progressive Web App, we store lightweight preferences (such as your last visited workspace ID) in localStorage and cache recently viewed workspace data in IndexedDB via our Service Worker. Signing out immediately clears all cached workspace data from IndexedDB.",
        ],
      },
      {
        id: "no-ads",
        heading: "3. No Advertising or Behavioral Tracking Cookies",
        paragraphs: [
          "Clearline does not load Google Analytics, Meta Pixel, LinkedIn Insight Tag, or any third-party advertising or cross-site tracking scripts. Because we only use strictly necessary storage, there is no tracking profile to opt out of.",
          "To know which pages are used and how fast they load, we use Cloudflare Web Analytics. It sets no cookies, stores nothing on your device, doesn't fingerprint your browser, and doesn't follow you across sites; it counts page views and load times in aggregate.",
          "Separately, workspace admins may optionally enable open-tracking pixels and click-redirect links on outbound CRM emails sent from their workspace. Those signals set no browser cookies, stay strictly inside the sender's workspace timeline, and are controlled by the sending organization.",
        ],
      },
    ],
  },

  dpa: {
    slug: "dpa",
    title: "Data Processing Addendum (DPA)",
    shortTitle: "DPA",
    updated: "November 30, 2026",
    summary: "Standard GDPR Article 28 and UK/CCPA data processing commitments governing how Clearline processes Customer Personal Data.",
    sections: [
      {
        id: "definitions",
        heading: "1. Subject Matter, Duration & Nature of Processing",
        paragraphs: [
          "This Data Processing Addendum (\"DPA\") forms part of the Clearline Terms of Service whenever Customer uses Clearline to process personal data subject to GDPR, UK GDPR, Swiss FADP, or CCPA/CPRA (\"Customer Personal Data\").",
          "Customer is the Data Controller (or Business) and Clearline is the Data Processor (or Service Provider). Processing continues for the duration of the workspace subscription until Customer deletes the workspace or requests deletion.",
        ],
      },
      {
        id: "instructions",
        heading: "2. Processor Obligations",
        paragraphs: ["Clearline agrees that it shall:"],
        bullets: [
          "Process Customer Personal Data solely on Customer's documented instructions (including actions performed through the Clearline app, API, and integrations), and never sell or share Customer Personal Data.",
          "Ensure personnel authorized to access production infrastructure are bound by strict confidentiality obligations.",
          "Maintain appropriate technical and organizational security measures as described in our Security & Data Protection documentation.",
          "Assist Customer in responding to Data Subject Requests (access, portability, rectification, and erasure) via built-in privacy export and permanent erasure tooling.",
        ],
      },
      {
        id: "subprocessors-dpa",
        heading: "3. Sub-processors & International Transfers",
        paragraphs: [
          "Customer grants general written authorization for Clearline to engage the vetted infrastructure sub-processors listed on our Sub-processors page. Clearline binds every sub-processor to data protection obligations substantially equivalent to this DPA and remains responsible for their performance.",
          "Where Customer Personal Data is transferred outside the EEA, UK, or Switzerland, transfers rely on EU Standard Contractual Clauses (SCCs) and applicable adequacy frameworks maintained with our infrastructure providers.",
        ],
      },
      {
        id: "breach-deletion",
        heading: "4. Security Incidents & Return/Deletion of Data",
        paragraphs: [
          "Clearline will notify Customer without undue delay (and within 72 hours where feasible) upon confirming a personal data breach affecting Customer Personal Data, providing timely details to assist with regulatory obligations.",
          "Upon workspace deletion, Clearline immediately revokes access and executes automated deletion across Durable Object SQLite storage, R2 object prefixes (attachments, emails, quotes, exports, backups), and search indexes.",
        ],
      },
    ],
  },

  subprocessors: {
    slug: "subprocessors",
    title: "Sub-processors",
    shortTitle: "Sub-processors",
    updated: "November 30, 2026",
    summary: "Third-party infrastructure providers Clearline uses to host, deliver, and optionally enrich workspace functionality.",
    sections: [
      {
        id: "list",
        heading: "1. Authorized Infrastructure Sub-processors",
        paragraphs: [
          "Clearline keeps its infrastructure stack intentionally lean to minimize third-party data exposure. Below are the sub-processors used to operate the Service:",
        ],
        bullets: [
          "Cloudflare, Inc. (Global Edge / US & EU) — Application runtime (Workers), isolated workspace databases (Durable Objects SQLite), control-plane database (D1), encrypted file & backup storage (R2), background queues/workflows, optional Workers AI inference, and bot protection (Turnstile).",
          "Transactional Email Provider (Configured per deployment, e.g., Cloudflare Email Routing / Resend / Postmark) — Delivery of magic sign-in links, workspace invitations, daily digests, outbound CRM emails, and quote notifications.",
          "Optional AI Inference Provider (Cloudflare Workers AI or workspace-configured provider) — Invoked only on explicit user action (Catch Me Up summary, AI follow-up email drafting, or semantic search embeddings).",
          "Optional SSO Identity Providers (Google, Microsoft, or configured OIDC provider) — Used only if a user chooses to sign in via third-party SSO.",
        ],
      },
      {
        id: "changes",
        heading: "2. Updates & Notice",
        paragraphs: [
          `We review sub-processors for security, privacy, and compliance before onboarding and update this page before authorizing any new sub-processor that handles Customer Personal Data. Questions or objections can be sent to ${CONTACT.privacy}.`,
        ],
      },
    ],
  },
};

export const LEGAL_LIST: LegalDoc[] = [
  LEGAL_DOCS.privacy,
  LEGAL_DOCS.terms,
  LEGAL_DOCS.security,
  LEGAL_DOCS.cookies,
  LEGAL_DOCS.dpa,
  LEGAL_DOCS.subprocessors,
];

export function LegalPage({ forcedSlug }: { forcedSlug?: LegalSlug }) {
  const params = useParams({ strict: false }) as { doc?: string };
  const raw = (forcedSlug ?? params.doc ?? "privacy").toLowerCase() as LegalSlug;
  const doc = LEGAL_DOCS[raw] ?? LEGAL_DOCS.privacy;
  useDocumentTitle(doc.title);

  return (
    <div className="min-h-full overflow-x-clip bg-bg text-fg">
      {/* Header */}
      <header className="sticky top-0 z-30 border-b border-border/80 bg-bg/90 backdrop-blur print:hidden">
        <div className="mx-auto flex h-14 max-w-6xl items-center justify-between gap-2 px-4 sm:px-6">
          <Link to="/" search={{ landing: "1" }} className="flex min-w-0 items-center gap-2 font-semibold tracking-tight sm:gap-2.5">
            <img src="/favicon.svg" alt="" className="size-7 shrink-0 rounded-md" />
            <span className="truncate text-base">Clearline</span>
            <span className="shrink-0 rounded bg-surface-2 px-1.5 py-0.5 text-[11px] font-medium text-muted">Legal</span>
          </Link>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => window.print()}
              className="hidden h-8 items-center rounded-md border border-border px-2.5 text-xs font-medium text-muted transition hover:bg-surface-2 hover:text-fg sm:inline-flex"
            >
              Print
            </button>
            <Link
              to="/app"
              className="inline-flex h-8 items-center whitespace-nowrap rounded-md bg-accent px-3 text-xs font-medium text-accent-fg transition hover:opacity-90"
            >
              Open Clearline
            </Link>
          </div>
        </div>
      </header>

      <div className="mx-auto grid max-w-6xl grid-cols-1 gap-8 px-4 py-8 sm:px-6 md:grid-cols-[220px_minmax(0,1fr)] md:py-14">
        {/* Sidebar nav */}
        <aside className="min-w-0 print:hidden">
          <div className="space-y-6 md:sticky md:top-20">
            <div>
              <div className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted">Legal &amp; Trust</div>
              <nav aria-label="Legal documents" className="flex flex-wrap gap-1.5 md:flex-col md:gap-1">
                {LEGAL_LIST.map((item) => {
                  const active = item.slug === doc.slug;
                  return (
                    <Link
                      key={item.slug}
                      to="/legal/$doc"
                      params={{ doc: item.slug }}
                      className={cx(
                        "whitespace-nowrap rounded-md px-3 py-1.5 text-sm transition md:py-2",
                        active ? "bg-accent-soft font-medium text-accent" : "bg-surface text-muted hover:bg-surface-2 hover:text-fg md:bg-transparent",
                      )}
                    >
                      {item.shortTitle}
                    </Link>
                  );
                })}
              </nav>
            </div>
            <div className="hidden border-t border-border pt-4 md:block">
              <div className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted">On this page</div>
              <ul className="space-y-1.5 text-xs text-muted">
                {doc.sections.map((s) => (
                  <li key={s.id}>
                    <a href={`#${s.id}`} className="transition hover:text-fg">
                      {s.heading}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </aside>

        {/* Main document */}
        <main className="min-w-0 max-w-3xl break-words">
          <div className="border-b border-border pb-6">
            <div className="text-xs font-semibold uppercase tracking-wider text-accent">Clearline Legal</div>
            <h1 className="mt-1.5 text-2xl font-bold tracking-tight sm:text-4xl">{doc.title}</h1>
            <p className="mt-3 text-sm leading-relaxed text-muted sm:text-base">{doc.summary}</p>
            <p className="mt-3 text-xs text-muted">Last updated: {doc.updated}</p>
          </div>

          <div className="mt-8 space-y-9">
            {doc.sections.map((section) => (
              <section key={section.id} id={section.id} className="scroll-mt-20 space-y-3">
                <h2 className="text-lg font-semibold tracking-tight">{section.heading}</h2>
                {section.paragraphs.map((p, idx) => (
                  <p key={idx} className="text-sm leading-7 text-muted">
                    {p}
                  </p>
                ))}
                {section.bullets && (
                  <ul className="list-disc space-y-2 pl-5 text-sm leading-6 text-muted">
                    {section.bullets.map((b, idx) => (
                      <li key={idx}>{b}</li>
                    ))}
                  </ul>
                )}
              </section>
            ))}
          </div>

          <div className="mt-12 rounded-xl border border-border bg-surface p-4 text-xs leading-relaxed text-muted sm:p-5">
            <strong className="font-semibold text-fg">Questions about legal or compliance?</strong> Reach out to{" "}
            <a href={`mailto:${CONTACT.privacy}`} className="break-all text-accent hover:underline">
              {CONTACT.privacy}
            </a>{" "}
            or{" "}
            <a href={`mailto:${CONTACT.security}`} className="break-all text-accent hover:underline">
              {CONTACT.security}
            </a>
            . Need a signed copy of the DPA for your vendor review? Contact us with your workspace ID.
          </div>
        </main>
      </div>

      <footer className="border-t border-border py-8 text-xs text-muted print:hidden">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-4 sm:px-6">
          <span>© {new Date().getFullYear()} Clearline — The fast CRM built for closing, not data entry.</span>
          <LegalLinks />
        </div>
      </footer>
    </div>
  );
}
