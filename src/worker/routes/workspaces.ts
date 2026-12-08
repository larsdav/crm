import { Hono } from "hono";
import { countEvent } from "../lib/metrics";
import { requireEmailBudget, takeUserDaily } from "../lib/usage";
import { reassignMemberInput } from "../../shared/extras";
import { inviteInput, roleInput, tokenInput, workspaceInput } from "../../shared/schema";
import { type AppEnv, exposeDevLinks, jsonBody, parse, requireRole, workspaceStub } from "../lib/context";
import { AppError } from "../lib/errors";
import { requireEmailsOn, sendActionEmail } from "../lib/mail";
import { DAY, randomAlias, randomToken, sha256, ulid } from "../lib/util";

/** Routes that don't need an existing membership. */
export const workspaces = new Hono<AppEnv>();

workspaces.post("/workspaces", async (c) => {
  const { name } = parse(workspaceInput, await jsonBody(c, 10_000));
  // Each workspace has its own daily email and AI allowances, so making them is capped too.
  if (!(await takeUserDaily(c.env.DB, c.get("user").id, "workspaces"))) {
    throw new AppError("rate_limited", "You've created several workspaces today. You can create more tomorrow.");
  }
  const id = await createWorkspaceFor(c.env, c.get("user").id, name);
  return c.json({ id, name }, 201);
});

/** Create a workspace owned by `userId`. `seed: false` leaves it empty (used for restores). */
export async function createWorkspaceFor(env: Env, userId: string, name: string, opts: { seed?: boolean } = {}): Promise<string> {
  const count = await env.DB.prepare(`SELECT count(*) AS n FROM memberships WHERE user_id = ? AND role = 'owner'`).bind(userId).first<number>("n");
  if ((count ?? 0) >= 20) throw new AppError("forbidden", "Workspace limit reached");
  const id = ulid();
  const now = Date.now();
  // Initialise the tenant database first so a workspace row never points at nothing.
  await workspaceStub(env, id).init(id, opts);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO workspaces (id, name, inbound_alias, created_by, created_at) VALUES (?, ?, ?, ?, ?)`).bind(id, name.slice(0, 80), randomAlias(), userId, now),
    env.DB.prepare(`INSERT INTO memberships (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)`).bind(id, userId, now),
  ]);
  countEvent(env, "workspace_created", opts.seed === false ? "restore" : "new");
  return id;
}

workspaces.post("/invites/accept", async (c) => {
  const { token } = parse(tokenInput, await jsonBody(c, 10_000));
  const user = c.get("user");
  const now = Date.now();
  const invite = await c.env.DB.prepare(
    `SELECT id, workspace_id, email, role FROM invites WHERE token_hash = ? AND accepted_at IS NULL AND expires_at > ?`,
  )
    .bind(await sha256(token), now)
    .first<{ id: string; workspace_id: string; email: string; role: string }>();
  if (!invite) throw new AppError("not_found", "This invite is invalid or has expired");
  // An invite is bound to the address it was sent to.
  if (invite.email !== user.email) throw new AppError("forbidden", `This invite was sent to ${invite.email}. Sign in with that address.`);
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO memberships (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (workspace_id, user_id) DO NOTHING`,
    ).bind(invite.workspace_id, user.id, invite.role, now),
    c.env.DB.prepare(`UPDATE invites SET accepted_at = ? WHERE id = ?`).bind(now, invite.id),
  ]);
  return c.json({ workspace_id: invite.workspace_id });
});

/** Routes mounted under /w/:wid (membership already verified). */
export const workspaceAdmin = new Hono<AppEnv>();

workspaceAdmin.get("/", (c) => {
  const m = c.get("membership");
  return c.json({
    id: m.workspace_id,
    name: m.workspace_name,
    role: m.role,
    inbound_address: `${m.inbound_alias}@${c.env.INBOUND_DOMAIN}`,
  });
});

workspaceAdmin.patch("/", async (c) => {
  requireRole(c, "admin");
  const { name } = parse(workspaceInput, await jsonBody(c, 10_000));
  await c.env.DB.prepare(`UPDATE workspaces SET name = ? WHERE id = ?`).bind(name, c.get("membership").workspace_id).run();
  return c.json({ ok: true });
});

workspaceAdmin.get("/members", async (c) => {
  const wid = c.get("membership").workspace_id;
  const { results: members } = await c.env.DB.prepare(
    `SELECT u.id, u.email, u.name, m.role, m.created_at FROM memberships m JOIN users u ON u.id = m.user_id
     WHERE m.workspace_id = ? ORDER BY m.created_at`,
  )
    .bind(wid)
    .all();
  let invites: unknown[] = [];
  if (["owner", "admin"].includes(c.get("membership").role)) {
    invites = (
      await c.env.DB.prepare(
        `SELECT id, email, role, created_at, expires_at FROM invites WHERE workspace_id = ? AND accepted_at IS NULL AND expires_at > ?`,
      )
        .bind(wid, Date.now())
        .all()
    ).results;
  }
  return c.json({ members, invites });
});

workspaceAdmin.post("/invites", async (c) => {
  requireRole(c, "admin");
  if (!exposeDevLinks(c)) requireEmailsOn(c.env); // the invite link only reaches them by email
  const { email, role } = parse(inviteInput, await jsonBody(c, 10_000));
  const m = c.get("membership");
  const existing = await c.env.DB.prepare(
    `SELECT 1 FROM memberships mm JOIN users u ON u.id = mm.user_id WHERE mm.workspace_id = ? AND u.email = ?`,
  )
    .bind(m.workspace_id, email)
    .first();
  if (existing) throw new AppError("conflict", "That person is already a member");
  // Invites email any address from our domain: cap them per workspace and count them as the sender's email.
  if (!exposeDevLinks(c)) await requireEmailBudget(c);
  if (!(await workspaceStub(c.env, m.workspace_id).reserveDaily("invites"))) {
    throw new AppError("rate_limited", "This workspace has sent today's maximum of 50 invites. Try again tomorrow.");
  }

  const token = randomToken();
  const id = ulid();
  const now = Date.now();
  await c.env.DB.prepare(
    `INSERT INTO invites (id, workspace_id, email, role, token_hash, invited_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, m.workspace_id, email, role, await sha256(token), c.get("user").id, now, now + 7 * DAY)
    .run();
  await workspaceStub(c.env, m.workspace_id).logSecurityEvent("member_invited", "members", id, c.get("user").id, { email, role });
  const url = `${c.env.APP_URL}/invite#token=${token}`;
  if (exposeDevLinks(c)) {
    console.log(`[dev] invite link for ${email}: ${url}`);
    return c.json({ id, dev_link: url }, 201);
  }
  c.executionCtx.waitUntil(
    sendActionEmail(c.env, {
      to: email,
      subject: `You're invited to ${m.workspace_name}`,
      intro: `${c.get("user").name ?? c.get("user").email} invited you to join ${m.workspace_name}. The invite expires in 7 days.`,
      cta: "Accept invite",
      url,
    }).catch((err) => console.error("invite email failed", err)),
  );
  return c.json({ id }, 201);
});

workspaceAdmin.delete("/invites/:id", async (c) => {
  requireRole(c, "admin");
  await c.env.DB.prepare(`DELETE FROM invites WHERE id = ? AND workspace_id = ?`)
    .bind(c.req.param("id"), c.get("membership").workspace_id)
    .run();
  return c.body(null, 204);
});

workspaceAdmin.patch("/members/:uid", async (c) => {
  requireRole(c, "admin");
  const { role } = parse(roleInput, await jsonBody(c, 10_000));
  const wid = c.get("membership").workspace_id;
  const uid = c.req.param("uid");
  // Only admins make API keys, so anyone who stops being one loses theirs, in the same transaction.
  const [res] = await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE memberships SET role = ? WHERE workspace_id = ? AND user_id = ? AND role <> 'owner'`).bind(role, wid, uid),
    c.env.DB.prepare(
      `UPDATE api_keys SET revoked_at = ? WHERE workspace_id = ? AND created_by = ? AND revoked_at IS NULL
         AND EXISTS (SELECT 1 FROM memberships WHERE workspace_id = ? AND user_id = ? AND role IN ('member', 'viewer'))`,
    ).bind(Date.now(), wid, uid, wid, uid),
  ]);
  if (!res.meta.changes) throw new AppError("not_found", "Member not found (owners can't be changed)");
  await workspaceStub(c.env, wid).logSecurityEvent("member_role_changed", "members", uid, c.get("user").id, { role });
  return c.json({ ok: true });
});

/**
 * Remove a (non-owner) member, revoke the API keys they made and drop invites they sent, in one
 * transaction: a failure part-way must not leave a removed person's keys working.
 */
async function removeMembership(env: Env, wid: string, uid: string): Promise<boolean> {
  const [res] = await env.DB.batch([
    env.DB.prepare(`DELETE FROM memberships WHERE workspace_id = ? AND user_id = ? AND role <> 'owner'`).bind(wid, uid),
    env.DB.prepare(
      `UPDATE api_keys SET revoked_at = ? WHERE workspace_id = ? AND created_by = ? AND revoked_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM memberships WHERE workspace_id = ? AND user_id = ?)`,
    ).bind(Date.now(), wid, uid, wid, uid),
    env.DB.prepare(
      `DELETE FROM invites WHERE workspace_id = ? AND invited_by = ? AND accepted_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM memberships WHERE workspace_id = ? AND user_id = ?)`,
    ).bind(wid, uid, wid, uid),
  ]);
  return (res.meta.changes ?? 0) > 0;
}

workspaceAdmin.delete("/members/:uid", async (c) => {
  const uid = c.req.param("uid");
  const self = uid === c.get("user").id;
  if (!self) requireRole(c, "admin");
  const wid = c.get("membership").workspace_id;
  if (!(await removeMembership(c.env, wid, uid))) throw new AppError("not_found", "Member not found (owners can't be removed)");
  await workspaceStub(c.env, wid).disconnectUser(uid);
  await workspaceStub(c.env, wid).logSecurityEvent("member_removed", "members", uid, c.get("user").id, { self });
  return c.body(null, 204);
});

workspaceAdmin.post("/members/:uid/reassign", async (c) => {
  requireRole(c, "admin");
  const uid = c.req.param("uid");
  const wid = c.get("membership").workspace_id;
  const input = parse(reassignMemberInput, await jsonBody(c, 5_000));
  if (input.to_user_id === uid) throw new AppError("validation", "Choose a different teammate to receive the reassigned records.");

  const [fromMem, toMem] = await Promise.all([
    c.env.DB.prepare(`SELECT role FROM memberships WHERE workspace_id = ? AND user_id = ?`).bind(wid, uid).first<{ role: string }>(),
    c.env.DB.prepare(`SELECT role FROM memberships WHERE workspace_id = ? AND user_id = ?`).bind(wid, input.to_user_id).first<{ role: string }>(),
  ]);
  if (!toMem) throw new AppError("not_found", "Target teammate is not a member of this workspace.");
  if (input.remove_member && fromMem?.role === "owner") {
    throw new AppError("forbidden", "Workspace owners cannot be removed. Reassign records without removing the owner.");
  }

  const doStub = workspaceStub(c.env, wid);
  const counts = await doStub.reassignOwner(uid, input.to_user_id, { id: c.get("user").id });

  let removed = false;
  if (input.remove_member && fromMem) {
    if (await removeMembership(c.env, wid, uid)) {
      removed = true;
      await doStub.disconnectUser(uid);
      await doStub.logSecurityEvent("member_removed", "members", uid, c.get("user").id, { offboarded_to: input.to_user_id });
    }
  }
  return c.json({ ok: true, reassigned: counts, removed });
});

