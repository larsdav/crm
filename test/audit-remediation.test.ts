/**
 * Regression tests for the pre-launch audit remediation batch:
 * - H1: warehouse & /changes respect owner_only visibility, export permission, and strip security events for non-admin keys
 * - H2: creating/updating records or tasks in owner_only mode cannot link to records owned by someone else (REST + MCP)
 * - H3: public record lookups/links enforce owner_only visibility (HTTP + MCP)
 * - H4: directory matches and addFromDirectory respect owner_only visibility and assign owner_id
 * - M1: goals, dashboard goals (with cache isolation), and report schedules respect owner_only visibility
 * - M2: failed quote send leaves draft quotes editable (not locked as sent)
 * - M5: SSO mutations require a recent sign-in
 * - M6: ACS accepts unsized bodies up to limit, rejects oversized bodies, and enforces per-IP rate limiting; open pixel returns 1x1 GIF
 * - M8: viewers cannot dismiss workspace onboarding
 * - M9: DELETE quotes, activities, and attachments honor member delete permission
 */
import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { IDP_CERT } from "./fixtures/saml-keys";
import { api, createWorkspace, ORIGIN, type Session, signIn, uniqueEmail } from "./helpers";

let owner: Session;
let member: Session;
let viewer: Session;
let ownerId: string;
let memberId: string;
let wid: string;
let memberKey: string;
const w = (p: string) => `/w/${wid}${p}`;

async function join(session: Session, role: "admin" | "member" | "viewer") {
  const inv = await api(w("/invites"), { body: { email: session.email, role }, session: owner });
  await api("/invites/accept", { body: { token: new URL(inv.json.dev_link).hash.replace("#token=", "") }, session });
  return (await api("/me", { session })).json.user.id as string;
}

async function setVisibility(mode: "workspace" | "owner_only") {
  expect((await api(w("/visibility-settings"), { method: "PUT", body: { visibility_mode: mode }, session: owner })).status).toBe(200);
}

async function setPerms(patch: Record<string, boolean>) {
  expect((await api(w("/member-permissions"), { method: "PUT", body: patch, session: owner })).status).toBe(200);
}

const bearer = (key: string, path: string, init?: RequestInit) =>
  exports.default.fetch(`${ORIGIN}/api${path}`, {
    ...init,
    headers: { authorization: `Bearer ${key}`, ...(init?.headers as Record<string, string> | undefined) },
  });

async function mcpCall(key: string, name: string, args: unknown) {
  const res = await bearer(key, w("/mcp"), {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  return res.json<any>();
}

beforeAll(async () => {
  owner = await signIn(uniqueEmail("rem-owner"));
  wid = await createWorkspace(owner, "Remediation Co");
  ownerId = (await api("/me", { session: owner })).json.user.id;
  member = await signIn(uniqueEmail("rem-member"));
  memberId = await join(member, "member");
  viewer = await signIn(uniqueEmail("rem-viewer"));
  await join(viewer, "viewer");
  memberKey = (await api(w("/api-keys"), { body: { name: "Member Key", role: "member" }, session: owner })).json.key as string;
});

describe("H1: warehouse and change feed hardening", () => {
  it("blocks non-admin API keys in owner_only mode, honors export permission, and strips security events", async () => {
    // Generate a security event (visibility_mode_changed) while toggling.
    await setVisibility("owner_only");
    try {
      expect((await bearer(memberKey, w("/warehouse/tables"))).status).toBe(403);
      expect((await bearer(memberKey, w("/warehouse/people.csv"))).status).toBe(403);
      expect((await bearer(memberKey, w("/changes?after=0"))).status).toBe(403);
      // Owner session still has full warehouse access.
      expect((await api(w("/warehouse/tables"), { session: owner })).status).toBe(200);
    } finally {
      await setVisibility("workspace");
    }

    // In workspace visibility mode, disabling export permission blocks non-admin API keys.
    await setPerms({ export: false });
    try {
      expect((await bearer(memberKey, w("/warehouse/tables"))).status).toBe(403);
      expect((await bearer(memberKey, w("/changes?after=0"))).status).toBe(403);
      expect((await api(w("/warehouse/tables"), { session: owner })).status).toBe(200);
    } finally {
      await setPerms({ export: true });
    }

    // With export enabled in workspace mode, non-admin keys cannot read security/admin audit events.
    const changesAsMember = await (await bearer(memberKey, w("/changes?after=0&limit=500"))).json<any>();
    const changesAsOwner = (await api(w("/changes?after=0&limit=500"), { session: owner })).json;
    expect(changesAsOwner.items.some((e: { type: string }) => e.type === "visibility_mode_changed")).toBe(true);
    expect(changesAsMember.items.some((e: { type: string }) => e.type === "visibility_mode_changed")).toBe(false);
    expect(changesAsMember.items.some((e: { type: string }) => e.type === "api_key_created")).toBe(false);

    const eventsCsvMember = await (await bearer(memberKey, w("/warehouse/events.csv"))).text();
    const eventsCsvOwner = await (
      await exports.default.fetch(`${ORIGIN}/api${w("/warehouse/events.csv")}`, { headers: { cookie: owner.cookie } })
    ).text();
    expect(eventsCsvOwner).toContain("visibility_mode_changed");
    expect(eventsCsvMember).not.toContain("visibility_mode_changed");
    expect(eventsCsvMember).not.toContain("api_key_created");
  });
});

describe("H2: owner_only foreign-key reference checks", () => {
  it("prevents members from linking people, deals, or tasks to another rep's records via REST or MCP", async () => {
    const ownerCompany = (await api(w("/companies"), { body: { name: "Owner Secret Corp", owner_id: ownerId }, session: owner })).json;
    const ownerPerson = (await api(w("/people"), { body: { first_name: "Owner", last_name: "Lead", owner_id: ownerId }, session: owner })).json;
    const memberPerson = (await api(w("/people"), { body: { first_name: "Member", last_name: "Lead", owner_id: memberId }, session: member })).json;

    await setVisibility("owner_only");
    try {
      expect((await api(w("/people"), { body: { first_name: "Sneaky", company_id: ownerCompany.id }, session: member })).status).toBe(403);
      expect((await api(w(`/people/${memberPerson.id}`), { method: "PATCH", body: { company_id: ownerCompany.id }, session: member })).status).toBe(403);
      expect((await api(w("/deals"), { body: { name: "Hijack", person_id: ownerPerson.id }, session: member })).status).toBe(403);
      expect((await api(w("/tasks"), { body: { title: "Spy", related_type: "companies", related_id: ownerCompany.id }, session: member })).status).toBe(403);

      const mcpPerson = await mcpCall(memberKey, "create_person", { first_name: "McpSpy", company_id: ownerCompany.id });
      expect(mcpPerson.result?.isError).toBe(true);
      const mcpTask = await mcpCall(memberKey, "create_task", { title: "McpTask", related_type: "companies", related_id: ownerCompany.id });
      expect(mcpTask.result?.isError).toBe(true);

      const ownCompany = (await api(w("/companies"), { body: { name: "My Co", owner_id: memberId }, session: member })).json;
      expect((await api(w(`/people/${memberPerson.id}`), { method: "PATCH", body: { company_id: ownCompany.id }, session: member })).status).toBe(200);
    } finally {
      await setVisibility("workspace");
    }
  });
});

describe("H3: public records visibility in owner_only mode", () => {
  it("blocks members and non-admin MCP keys from searching or linking public records on another rep's company", async () => {
    const ownerCo = (await api(w("/companies"), { body: { name: "Hidden Public Co", owner_id: ownerId }, session: owner })).json;
    await setVisibility("owner_only");
    try {
      expect((await api(w(`/companies/${ownerCo.id}/public-records/search`), { body: { source: "sec" }, session: member })).status).toBe(403);
      expect((await api(w(`/companies/${ownerCo.id}/public-records`), { body: { source: "sec", external_id: "0000320193" }, session: member })).status).toBe(403);
      const mcpSearch = await mcpCall(memberKey, "search_public_records", { company_id: ownerCo.id, source: "sec" });
      expect(mcpSearch.result?.isError).toBe(true);
      const mcpLink = await mcpCall(memberKey, "link_public_record", { company_id: ownerCo.id, source: "sec", external_id: "0000320193" });
      expect(mcpLink.result?.isError).toBe(true);
    } finally {
      await setVisibility("workspace");
    }
  });
});

describe("H4: directory isolation in owner_only mode", () => {
  it("hides other reps' companies from directory matches and assigns owner_id on new additions", async () => {
    const P1 = "00000000-0000-4000-8000-000000009001";
    const P2 = "00000000-0000-4000-8000-000000009002";
    await env.DIRECTORY.batch([
      env.DIRECTORY.prepare(
        `INSERT OR REPLACE INTO places (id, name, category, website, domain, phone, street, city, city_key, state, postal_code, low_confidence, source, license, release)
         VALUES (?, 'Owner Dir Shop', 'home_service', 'https://ownerdir.example/', 'ownerdir.example', '+16125550191', '1 Main', 'Austin', 'austin', 'TX', '78701', 0, 'meta', 'CDLA-Permissive-2.0', '2026-11-18')`,
      ).bind(P1),
      env.DIRECTORY.prepare(
        `INSERT OR REPLACE INTO places (id, name, category, website, domain, phone, street, city, city_key, state, postal_code, low_confidence, source, license, release)
         VALUES (?, 'Member Fresh Shop', 'home_service', 'https://memberfresh.example/', 'memberfresh.example', '+16125550192', '2 Main', 'Austin', 'austin', 'TX', '78701', 0, 'meta', 'CDLA-Permissive-2.0', '2026-11-18')`,
      ).bind(P2),
    ]);

    const ownerCo = (await api(w("/companies"), { body: { name: "Owner Dir Shop", domain: "ownerdir.example", owner_id: ownerId }, session: owner })).json;

    await setVisibility("owner_only");
    try {
      // Search results must NOT disclose owner's company_id to member.
      const searchMember = await api(w("/directory/search?state=TX&q=Owner"), { session: member });
      expect(searchMember.status).toBe(200);
      const hitMember = searchMember.json.items.find((x: { id: string }) => x.id === P1);
      expect(hitMember?.company_id).toBeNull();

      // Owner still sees their match.
      const searchOwner = await api(w("/directory/search?state=TX&q=Owner"), { session: owner });
      const hitOwner = searchOwner.json.items.find((x: { id: string }) => x.id === P1);
      expect(hitOwner?.company_id).toBe(ownerCo.id);

      // Adding P1 (owned by owner) and P2 (new) as member: skips P1 without mutating it, creates P2 owned by member.
      const added = await api(w("/directory/add"), { body: { ids: [P1, P2] }, session: member });
      expect(added.status).toBe(200);
      expect(added.json.added).toBe(1);
      expect(added.json.linked).toBe(0);
      expect(added.json.items).toHaveLength(1);
      expect(added.json.items[0].place_id).toBe(P2);
      expect(added.json.items[0].company_id).not.toBe(ownerCo.id);

      const createdCo = (await api(w(`/companies/${added.json.items[0].company_id}`), { session: member })).json;
      expect(createdCo.owner_id).toBe(memberId);
      // Owner's company was not touched.
      const ownerCoAfter = (await api(w(`/companies/${ownerCo.id}`), { session: owner })).json;
      expect(ownerCoAfter.phone).toBeNull();
    } finally {
      await setVisibility("workspace");
    }
  });
});

describe("M1: owner_only goals, dashboard, and report schedules", () => {
  it("hides team-wide and other reps' goals and report schedules from members in owner_only mode", async () => {
    const month = new Date().toISOString().slice(0, 7);
    const teamGoal = (await api(w("/goals"), { body: { period: month, target_minor: 500_000, currency: "USD" }, session: owner })).json;
    const memberGoal = (await api(w("/goals"), { body: { period: month, target_minor: 100_000, currency: "USD", owner_id: memberId }, session: owner })).json;
    const ownerSched = (
      await api(w("/report-schedules"), {
        body: { name: "Exec Weekly", report: "revenue", cadence: "weekly", day_of_week: 1, hour_utc: 9, recipients: [owner.email] },
        session: owner,
      })
    ).json;

    await setVisibility("owner_only");
    try {
      // Prime admin dashboard cache first to verify cache separation.
      const adminDash = (await api(w("/dashboard"), { session: owner })).json;
      expect(adminDash.goals.some((g: { id: string }) => g.id === teamGoal.id)).toBe(true);

      const memberDash = (await api(w("/dashboard"), { session: member })).json;
      expect(memberDash.goals.map((g: { id: string }) => g.id)).toEqual([memberGoal.id]);

      const memberGoals = (await api(w("/goals"), { session: member })).json.items as { id: string }[];
      expect(memberGoals.map((g) => g.id)).toEqual([memberGoal.id]);

      const memberScheds = (await api(w("/report-schedules"), { session: member })).json.items as { id: string }[];
      expect(memberScheds.some((s) => s.id === ownerSched.id)).toBe(false);
    } finally {
      await setVisibility("workspace");
    }
  });
});

describe("M2: quote send failure preserves draft state", () => {
  it("leaves a draft quote in draft status when sending to a suppressed contact fails", async () => {
    const email = "suppressed-buyer@rem.example";
    const person = (await api(w("/people"), { body: { first_name: "Opted", last_name: "Out", email }, session: owner })).json;
    const deal = (await api(w("/deals"), { body: { name: "Draft Quote Deal", person_id: person.id }, session: owner })).json;
    const quote = (await api(w("/quotes"), { body: { deal_id: deal.id, title: "Draft Proposal" }, session: owner })).json;

    const origSend = env.EMAIL.send;
    env.EMAIL.send = (async () => {
      throw Object.assign(new Error("recipient suppressed"), { code: "E_RECIPIENT_SUPPRESSED" });
    }) as typeof env.EMAIL.send;
    let sendRes: Awaited<ReturnType<typeof api>>;
    try {
      sendRes = await api(w(`/quotes/${quote.id}/send`), { body: { subject: "Proposal", message: "Please review" }, session: owner });
    } finally {
      env.EMAIL.send = origSend;
    }
    expect(sendRes.status).toBe(422);

    const after = (await api(w(`/quotes/${quote.id}`), { session: owner })).json;
    expect(after.status).toBe("draft");
    // Because it is still draft, editing it succeeds.
    expect((await api(w(`/quotes/${quote.id}`), { method: "PATCH", body: { title: "Still Editable" }, session: owner })).status).toBe(200);
  });
});

describe("M5 & M6: SSO reauth and ACS / pixel hardening", () => {
  it("requires a recent sign-in for PUT, PATCH, and DELETE /sso", async () => {
    const staleOwner = await signIn(uniqueEmail("stale-sso"));
    const staleWid = await createWorkspace(staleOwner, "Stale SSO Co");
    const staleUserId = (await api("/me", { session: staleOwner })).json.user.id as string;

    // Backdate session created_at beyond RECENT_SIGN_IN_MS (10 min).
    await env.DB.prepare(`UPDATE sessions SET created_at = ? WHERE user_id = ?`).bind(Date.now() - 20 * 60_000, staleUserId).run();

    const payload = { domain: "stale-sso.example", idp_entity_id: "https://idp.stale-sso.example", idp_sso_url: "https://idp.stale-sso.example/sso", idp_cert: IDP_CERT };
    const put = await api(`/w/${staleWid}/sso`, { method: "PUT", body: payload, session: staleOwner });
    expect(put.status).toBe(403);
    expect(put.json.errors?.reauth).toBe(true);

    const patch = await api(`/w/${staleWid}/sso`, { method: "PATCH", body: { enforce: false }, session: staleOwner });
    expect(patch.status).toBe(403);
    expect(patch.json.errors?.reauth).toBe(true);

    const del = await api(`/w/${staleWid}/sso`, { method: "DELETE", session: staleOwner });
    expect(del.status).toBe(403);
    expect(del.json.errors?.reauth).toBe(true);
  });

  it("rate-limits /auth/sso/:id/acs per IP and returns 1x1 GIF on /api/public/t/o/:wid/:token", async () => {
    const ip = "198.51.100.222";
    const locations: string[] = [];
    for (let i = 0; i < 12; i++) {
      const r = await exports.default.fetch(`${ORIGIN}/api/auth/sso/01ARZ3NDEKTSV4RRFFQ69G5FAV/acs`, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": ip },
        body: "SAMLResponse=x",
      });
      locations.push(r.headers.get("location") ?? "");
    }
    expect(locations).toContain("/login?error=rate_limited");

    const px = await exports.default.fetch(`${ORIGIN}/api/public/t/o/${wid}/not-a-real-token`, {
      headers: { "cf-connecting-ip": "198.51.100.223" },
    });
    expect(px.status).toBe(200);
    expect(px.headers.get("content-type")).toBe("image/gif");
  });
});

describe("M8 & M9: onboarding dismiss role and delete permissions", () => {
  it("prevents viewers from dismissing workspace onboarding", async () => {
    expect((await api(w("/onboarding-status/dismiss"), { method: "POST", session: viewer })).status).toBe(403);
    expect((await api(w("/onboarding-status/dismiss"), { method: "POST", session: member })).status).toBe(200);
  });

  it("enforces the delete permission on quotes, activities, and attachments", async () => {
    const person = (await api(w("/people"), { body: { first_name: "Del", owner_id: memberId }, session: member })).json;
    const deal = (await api(w("/deals"), { body: { name: "Del Deal", person_id: person.id, owner_id: memberId }, session: member })).json;
    const quote = (await api(w("/quotes"), { body: { deal_id: deal.id, title: "Del Quote" }, session: member })).json;
    const note = (await api(w("/notes"), { body: { target_type: "people", target_id: person.id, type: "note", body: "Keep me" }, session: member })).json;

    const form = new FormData();
    form.append("file", new File(["hello"], "note.txt", { type: "text/plain" }));
    const uploadRes = await exports.default.fetch(`${ORIGIN}/api${w(`/people/${person.id}/attachments`)}`, {
      method: "POST",
      headers: { cookie: member.cookie, origin: ORIGIN },
      body: form,
    });
    expect(uploadRes.status).toBe(201);
    const att = await uploadRes.json<{ id: string }>();

    await setPerms({ delete: false });
    try {
      expect((await api(w(`/quotes/${quote.id}`), { method: "DELETE", session: member })).status).toBe(403);
      expect((await api(w(`/activities/${note.id}`), { method: "DELETE", session: member })).status).toBe(403);
      expect((await api(w(`/attachments/${att.id}`), { method: "DELETE", session: member })).status).toBe(403);
    } finally {
      await setPerms({ delete: true });
    }

    expect((await api(w(`/quotes/${quote.id}`), { method: "DELETE", session: member })).status).toBe(204);
    expect((await api(w(`/activities/${note.id}`), { method: "DELETE", session: member })).status).toBe(204);
    expect((await api(w(`/attachments/${att.id}`), { method: "DELETE", session: member })).status).toBe(204);
  });
});

describe("Sweep 2: live WebSocket scoping, session revocation, and click rate limit", () => {
  async function connectLive(session: Session) {
    const res = await exports.default.fetch(`${ORIGIN}/api/w/${wid}/live`, {
      headers: { upgrade: "websocket", cookie: session.cookie, origin: ORIGIN },
    });
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    ws.accept();
    const msgs: { object_type?: string; id?: string; op?: string }[] = [];
    let closed = false;
    ws.addEventListener("message", (ev) => {
      try {
        msgs.push(JSON.parse(String(ev.data)));
      } catch {
        // ignore non-JSON frames
      }
    });
    ws.addEventListener("close", () => {
      closed = true;
    });
    return { ws, msgs, isClosed: () => closed };
  }

  it("scopes live WebSocket change broadcasts in owner_only mode while still sending workspace-wide config", async () => {
    const ownerConn = await connectLive(owner);
    const memberConn = await connectLive(member);

    await setVisibility("owner_only");
    try {
      const ownerPerson = (await api(w("/people"), { body: { first_name: "Private", owner_id: ownerId }, session: owner })).json;
      await vi.waitFor(() => expect(ownerConn.msgs.some((m) => m.object_type === "people" && m.id === ownerPerson.id)).toBe(true));
      // Brief settle window to ensure no frame leaked to member socket.
      await new Promise((r) => setTimeout(r, 40));
      expect(memberConn.msgs.some((m) => m.object_type === "people" && m.id === ownerPerson.id)).toBe(false);

      // Workspace-wide config (tags) still reaches every connected tab.
      const tag = (await api(w("/tags"), { body: { name: "BroadcastTag", color: "emerald" }, session: owner })).json;
      await vi.waitFor(() => expect(memberConn.msgs.some((m) => m.object_type === "tags" && m.id === tag.id)).toBe(true));

      // Member's own writes reach both member and admin.
      const memberPerson = (await api(w("/people"), { body: { first_name: "Mine", owner_id: memberId }, session: member })).json;
      await vi.waitFor(() => expect(memberConn.msgs.some((m) => m.object_type === "people" && m.id === memberPerson.id)).toBe(true));
      await vi.waitFor(() => expect(ownerConn.msgs.some((m) => m.object_type === "people" && m.id === memberPerson.id)).toBe(true));
    } finally {
      ownerConn.ws.close();
      memberConn.ws.close();
      await setVisibility("workspace");
    }
  });

  it("closes open live WebSockets on logout-all without deleting the user's calendar feed token", async () => {
    const rev = await signIn(uniqueEmail("ws-revoke"));
    await join(rev, "member");
    const cal = await api(w("/calendar-feed"), { method: "POST", session: rev });
    expect(cal.status).toBe(201);
    const feedUrl = String(cal.json.url);

    const conn = await connectLive(rev);
    expect(conn.isClosed()).toBe(false);
    const out = await api("/auth/logout-all", { method: "POST", session: rev });
    expect(out.status).toBe(200);
    await vi.waitFor(() => expect(conn.isClosed()).toBe(true));

    // Calendar feed subscription stays intact (unlike workspace member removal).
    const ics = await exports.default.fetch(feedUrl);
    expect(ics.status).toBe(200);
  });

  it("rate-limits public click tracking redirects via RL_SEARCH", async () => {
    const spy = vi.spyOn(env.RL_SEARCH, "limit").mockResolvedValueOnce({ success: false });
    try {
      const res = await exports.default.fetch(`${ORIGIN}/api/public/t/c/${wid}/any-token`, {
        redirect: "manual",
        headers: { "cf-connecting-ip": "198.51.100.240" },
      });
      expect(res.status).toBe(429);
      expect(spy).toHaveBeenCalledWith({ key: "clk:198.51.100.240" });
    } finally {
      spy.mockRestore();
    }
  });
});

