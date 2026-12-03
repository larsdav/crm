import { Hono } from "hono";
import { z } from "zod";
import { aiEnabled } from "../ai";
import { batchesBySize } from "../lib/batch";
import { type AppEnv, type Ctx, jsonBody, parse, requireRole, workspaceStub } from "../lib/context";
import { AppError } from "../lib/errors";
import { requireRecentSignIn } from "../lib/session";
import { destroySession } from "../lib/session";
import { enqueuePurge, type QueueMessage } from "../queue";

const ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const humanOnly = (c: Ctx) => {
  if (c.get("apiKey")) throw new AppError("forbidden", "This can only be done from the app");
};

/** Workspace-scoped privacy routes, mounted at /api/w/:wid. */
export const privacy = new Hono<AppEnv>();
const stub = (c: Ctx) => workspaceStub(c.env, c.get("membership").workspace_id);

/** Data subject access request: everything held about one person. */
privacy.get("/people/:id/privacy-export", async (c) => {
  requireRole(c, "admin");
  const id = c.req.param("id");
  if (!ID.test(id)) throw new AppError("not_found", "Person not found");
  const data = await stub(c).exportPerson(id);
  await stub(c).logSecurityEvent("privacy_exported", "people", id, c.get("user").id, {});
  return new Response(JSON.stringify(data, null, 2), {
    headers: { "content-type": "application/json", "content-disposition": `attachment; filename="person-${id}.json"`, "cache-control": "no-store" },
  });
});

/** Right to erasure: permanently remove a person and their data. */
privacy.post("/people/:id/erase", async (c) => {
  requireRole(c, "admin");
  humanOnly(c);
  const id = c.req.param("id");
  if (!ID.test(id)) throw new AppError("not_found", "Person not found");
  const r = (await stub(c).erasePerson(id, { id: c.get("user").id })) as {
    raw_keys: string[];
    activity_ids: string[];
    redacted_activity_ids: string[];
    deleted: number;
    redacted: number;
  };
  const wid = c.get("membership").workspace_id;
  // Stored email files and search vectors are purged from the queue, which
  // retries until it succeeds: an erasure must not be left half done by a blip.
  await enqueuePurge(c.env, wid, r.raw_keys, r.activity_ids);
  if (r.redacted_activity_ids.length && aiEnabled(c.env)) {
    const msgs: { body: QueueMessage }[] = r.redacted_activity_ids.map((activity_id) => ({
      body: { kind: "embed", workspace_id: wid, activity_id },
    }));
    for (const batch of batchesBySize(msgs)) await c.env.JOBS.sendBatch(batch);
  }
  return c.json({ ok: true, activities_deleted: r.deleted, activities_redacted: r.redacted });
});

/** Hand the workspace to another member; the current owner becomes an admin. */
privacy.post("/transfer-ownership", async (c) => {
  requireRole(c, "owner");
  humanOnly(c);
  const { user_id } = parse(z.object({ user_id: z.string().regex(ID) }), await jsonBody(c, 1000));
  const wid = c.get("membership").workspace_id;
  const me = c.get("user").id;
  if (user_id === me) throw new AppError("validation", "You already own this workspace");
  const target = await c.env.DB.prepare(`SELECT 1 FROM memberships WHERE workspace_id = ? AND user_id = ?`).bind(wid, user_id).first();
  if (!target) throw new AppError("not_found", "Member not found");
  const results = await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE memberships SET role = 'owner' WHERE workspace_id = ? AND user_id = ?`).bind(wid, user_id),
    c.env.DB.prepare(
      `UPDATE memberships SET role = 'admin' WHERE workspace_id = ? AND user_id = ?
       AND EXISTS (SELECT 1 FROM memberships WHERE workspace_id = ? AND user_id = ? AND role = 'owner')`,
    ).bind(wid, me, wid, user_id),
  ]);
  if (!results[0]?.meta?.changes) throw new AppError("not_found", "Member not found");
  await stub(c).logSecurityEvent("ownership_transferred", "workspace", wid, me, { new_owner: user_id });
  return c.json({ ok: true });
});

/** Delete the workspace and all of its data. Type the workspace name to confirm. */
privacy.delete("/", async (c) => {
  requireRole(c, "owner");
  humanOnly(c);
  const { confirm_name } = parse(z.object({ confirm_name: z.string() }), await jsonBody(c, 1000));
  const m = c.get("membership");
  if (confirm_name.trim() !== m.workspace_name) throw new AppError("validation", "Type the workspace name exactly to confirm");
  await deleteWorkspace(c.env, m.workspace_id);
  return c.json({ ok: true }, 202);
});

/** Revoke access immediately (D1 cascade), then purge everything in the background. */
export async function deleteWorkspace(env: Env, workspaceId: string) {
  await env.DB.prepare(`DELETE FROM workspaces WHERE id = ?`).bind(workspaceId).run();
  try {
    await env.DELETIONS.create({ id: `delete-${workspaceId}`, params: { workspace_id: workspaceId } });
  } catch (err) {
    if (!/already exists/i.test(String(err))) throw err;
  }
}

/** Account-level routes, mounted at /api. */
export const account = new Hono<AppEnv>();

/**
 * Delete your own account. Workspaces you own alone are deleted with it; if
 * you own a workspace other people use, transfer it first.
 */
account.delete("/me", async (c) => {
  humanOnly(c);
  await requireRecentSignIn(c);
  const user = c.get("user");
  const { confirm_email } = parse(z.object({ confirm_email: z.string() }), await jsonBody(c, 1000));
  if (confirm_email.trim().toLowerCase() !== user.email) throw new AppError("validation", "Type your email address exactly to confirm");
  const { results: owned } = await c.env.DB.prepare(
    `SELECT w.id, w.name, (SELECT count(*) FROM memberships x WHERE x.workspace_id = w.id) AS members
     FROM memberships m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ? AND m.role = 'owner'`,
  )
    .bind(user.id)
    .all<{ id: string; name: string; members: number }>();
  const shared = owned.filter((w) => w.members > 1);
  if (shared.length) {
    throw new AppError("conflict", `Transfer ownership of ${shared.map((w) => `"${w.name}"`).join(", ")} to another member first`);
  }
  const ownedIds = new Set(owned.map((w) => w.id));
  const { results: otherWorkspaces } = await c.env.DB.prepare(`SELECT workspace_id FROM memberships WHERE user_id = ?`)
    .bind(user.id)
    .all<{ workspace_id: string }>();
  for (const w of owned) await deleteWorkspace(c.env, w.id);
  await c.env.DB.batch([
    c.env.DB.prepare(`DELETE FROM sessions WHERE user_id = ?`).bind(user.id),
    c.env.DB.prepare(`DELETE FROM memberships WHERE user_id = ?`).bind(user.id),
    c.env.DB.prepare(`DELETE FROM api_keys WHERE created_by = ?`).bind(user.id),
    c.env.DB.prepare(`DELETE FROM daily_usage WHERE user_id = ?`).bind(user.id),
    c.env.DB.prepare(`DELETE FROM login_tokens WHERE email = ?`).bind(user.email),
    c.env.DB.prepare(`DELETE FROM invites WHERE invited_by = ?`).bind(user.id),
    c.env.DB.prepare(`UPDATE workspaces SET created_by = (SELECT user_id FROM memberships WHERE workspace_id = workspaces.id AND role = 'owner' LIMIT 1) WHERE created_by = ?`).bind(user.id),
    c.env.DB.prepare(`DELETE FROM users WHERE id = ?`).bind(user.id),
  ]);
  await Promise.allSettled(
    otherWorkspaces.filter((w) => !ownedIds.has(w.workspace_id)).map((w) => workspaceStub(c.env, w.workspace_id).disconnectUser(user.id)),
  );
  await destroySession(c, undefined);
  return c.json({ ok: true, workspaces_deleted: owned.length });
});
