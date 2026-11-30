import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { api, createWorkspace, ORIGIN, type Session, signIn, uniqueEmail } from "./helpers";

let owner: Session;
let wid: string;
let key: string;
let readKey: string;
const w = (p: string) => `/w/${wid}${p}`;

async function rpc(k: string, method: string, params?: unknown) {
  const res = await exports.default.fetch(`${ORIGIN}/api${w("/mcp")}`, {
    method: "POST",
    headers: { authorization: `Bearer ${k}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return res.json<any>();
}
const call = async (k: string, name: string, args: unknown) => {
  const r = await rpc(k, "tools/call", { name, arguments: args });
  if (r.result?.isError) throw new Error(r.result.content[0].text);
  return r.result.structuredContent;
};

beforeAll(async () => {
  owner = await signIn(uniqueEmail("apicov"));
  wid = await createWorkspace(owner, "API coverage");
  key = (await api(w("/api-keys"), { body: { name: "Agent", role: "member" }, session: owner })).json.key;
  readKey = (await api(w("/api-keys"), { body: { name: "Reader", role: "viewer" }, session: owner })).json.key;
});

describe("OpenAPI document", () => {
  it("describes custom objects, reports, quotes, products and the directory", async () => {
    const doc = (await api("/openapi.json")).json;
    for (const path of [
      "/w/{workspace_id}/records",
      "/w/{workspace_id}/objects",
      "/w/{workspace_id}/reports/run",
      "/w/{workspace_id}/quotes",
      "/w/{workspace_id}/quotes/{id}/pdf",
      "/w/{workspace_id}/products",
      "/w/{workspace_id}/directory/search",
      "/w/{workspace_id}/directory/add",
      "/w/{workspace_id}/notes",
    ]) {
      expect(doc.paths[path], path).toBeTruthy();
    }
    const runSchema = doc.paths["/w/{workspace_id}/reports/run"].post.requestBody.content["application/json"].schema;
    expect(runSchema.properties.spec.properties.object.enum).toContain("deals");
    const quoteSchema = doc.paths["/w/{workspace_id}/quotes"].post.requestBody.content["application/json"].schema;
    expect(quoteSchema.required).toContain("deal_id");
    expect(doc["x-webhooks"].events).toEqual(expect.arrayContaining(["quotes.accepted", "records.created"]));
  });
});

describe("MCP tools for agents", () => {
  it("lists the new tools, and hides write tools from read-only keys", async () => {
    const names = (await rpc(key, "tools/list")).result.tools.map((t: any) => t.name);
    expect(names).toEqual(expect.arrayContaining(["create_record", "list_products", "list_quotes", "get_quote", "create_quote", "search_directory", "add_from_directory"]));
    const ro = (await rpc(readKey, "tools/list")).result.tools.map((t: any) => t.name);
    expect(ro).toEqual(expect.arrayContaining(["list_quotes", "get_quote", "search_directory", "list_products"]));
    for (const w of ["create_record", "create_quote", "add_from_directory"]) expect(ro).not.toContain(w);
  });

  it("finds a business in the directory and adds it to the CRM", async () => {
    await env.DIRECTORY.prepare(
      `INSERT INTO places (id, name, category, website, domain, phone, city, city_key, state, low_confidence, source, license, release)
       VALUES ('11111111-1111-4111-8111-111111111111', 'Agentic Bakery', 'food_and_beverage_store', 'https://agenticbakery.example/', 'agenticbakery.example', '+16125550199', 'Saint Paul', 'saint paul', 'MN', 0, 'meta', 'CDLA-Permissive-2.0', '2026-11-18')`,
    ).run();
    const found = await call(readKey, "search_directory", { query: "agentic bakery" });
    expect(found.items[0]).toMatchObject({ name: "Agentic Bakery", city: "Saint Paul", website: "agenticbakery.example", in_crm: null });
    const added = await call(key, "add_from_directory", { ids: [found.items[0].id] });
    expect(added).toMatchObject({ added: 1, linked: 0 });
    const again = await call(readKey, "search_directory", { query: "agentic bakery", city: "Saint Paul" });
    expect(again.items[0].in_crm).toBe(added.items[0].company_id);
  });

  it("creates custom-object records and logs notes on them", async () => {
    const obj = (await api(w("/objects"), { body: { singular: "Project", plural: "Projects" }, session: owner })).json.id;
    const rec = await call(key, "create_record", { object_id: obj, name: "Agent-made project" });
    expect(rec.name).toBe("Agent-made project");
    const note = await call(key, "create_note", { target_type: "records", target_id: rec.id, body: "Kicked off by an agent" });
    expect(note.body).toBe("Kicked off by an agent");
  });

  it("drafts a quote from the price book and reads it back", async () => {
    const product = (await api(w("/products"), { body: { name: "Seat licence", unit_price_minor: 48000, currency: "USD" }, session: owner })).json;
    const deal = (await api(w("/deals"), { body: { name: "Agent deal" }, session: owner })).json;
    const listed = await call(readKey, "list_products", {});
    expect(listed.items[0]).toMatchObject({ name: "Seat licence", unit_price: 480 });
    const q = await call(key, "create_quote", {
      deal_id: deal.id,
      lines: [{ product_id: product.id, quantity: 10 }, { name: "Onboarding", unit_price: 1500, discount_pct: 10 }],
    });
    expect(q).toMatchObject({ number: "Q-1001", status: "draft", total: 6150, currency: "USD" });
    expect(q.url).toContain(`/quotes/${q.id}`);
    const full = await call(readKey, "get_quote", { id: q.id });
    expect(full.lines).toEqual([
      { name: "Seat licence", quantity: "10", unit_price: 480, discount_pct: 0, total: 4800 },
      { name: "Onboarding", quantity: "1", unit_price: 1500, discount_pct: 10, total: 1350 },
    ]);
    expect((await call(readKey, "list_quotes", { deal_id: deal.id })).items.map((x: any) => x.number)).toEqual(["Q-1001"]);
    await expect(call(key, "create_quote", { deal_id: deal.id, lines: [{ name: "No price" }] })).rejects.toThrow(/unit_price/);
    await expect(call(readKey, "create_quote", { deal_id: deal.id, lines: [{ name: "x", unit_price: 1 }] })).rejects.toThrow();
  });
});
