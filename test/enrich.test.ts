import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { isReservedDomain, lookupCompany, parseHomepage, robotsDisallowsHome, safeGet } from "../src/worker/enrich";
import { runEnrichment } from "../src/worker/queue";
import { api, createWorkspace, type Session, signIn, uniqueEmail } from "./helpers";

const HOME = `<!doctype html><html><head>
<title>Northwind Traders | Wholesale food distribution</title>
<meta name="description" content="Northwind Traders supplies specialty foods to 2,000 restaurants &amp; grocers across the Midwest.">
<meta property="og:site_name" content="Northwind Traders">
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"WebSite","name":"Northwind"},
 {"@type":"Corporation","name":"Northwind Traders Inc.","foundingDate":"1998-04-01","telephone":"+1 (312) 555-0199",
  "numberOfEmployees":{"@type":"QuantitativeValue","value":140},
  "address":{"@type":"PostalAddress","streetAddress":"1 Market St","addressLocality":"Chicago","addressRegion":"IL","addressCountry":{"@type":"Country","name":"US"}},
  "sameAs":["https://www.linkedin.com/company/northwind-traders/","http://twitter.com/northwind"]}]}</script>
<script>window.secret = "do not index me";</script>
<style>.x{color:red}</style>
</head><body>
<nav><a href="/about">About</a><a href="https://www.facebook.com/sharer/sharer.php?u=x">Share</a></nav>
<h1>Fresh food, delivered</h1><p>We have served independent restaurants since 1998.</p>
<a href="https://github.com/northwind">GitHub</a><a href="https://facebook.com/northwindtraders">Facebook</a>
<a href="tel:+13125550199">Call</a><a href="mailto:sales@northwind.example?subject=hi">Email</a>
</body></html>`;

/** A tiny fake internet: URL -> Response (or a function for redirects/errors). */
function fakeWeb(routes: Record<string, () => Response>) {
  const seen: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    seen.push(url);
    const r = routes[url];
    if (!r) throw new TypeError("connection refused");
    return r();
  }) as typeof fetch;
  return { fetcher, seen };
}
const html = (body: string, status = 200) => () => new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });

describe("reading a homepage", () => {
  it("extracts name, description, size, contact details and social links", async () => {
    const { profile, text, title } = await parseHomepage(HOME, "https://northwind.example/");
    expect(profile).toMatchObject({
      name: "Northwind Traders",
      description: "Northwind Traders supplies specialty foods to 2,000 restaurants & grocers across the Midwest.",
      size: "51-200",
      founded: "1998",
      phone: "+1 (312) 555-0199",
      email: "sales@northwind.example",
      address: "1 Market St, Chicago, IL, US",
      links: {
        linkedin: "https://www.linkedin.com/company/northwind-traders",
        twitter: "https://twitter.com/northwind",
        github: "https://github.com/northwind",
        facebook: "https://facebook.com/northwindtraders",
      },
    });
    expect(title).toBe("Northwind Traders | Wholesale food distribution");
    expect(text).toContain("Fresh food, delivered");
    expect(text).not.toContain("do not index me");
    expect(text).not.toContain("color:red");
  });

  it("copes with pages that have no structured data or broken JSON-LD", async () => {
    const { profile } = await parseHomepage(`<html><head><script type="application/ld+json">{not json</script></head><body>Hi</body></html>`, "https://a.example/");
    expect(profile).toMatchObject({ name: null, description: null, size: null, links: {} });
  });

  it("honours robots.txt", () => {
    expect(robotsDisallowsHome("User-agent: *\nDisallow: /")).toBe(true);
    expect(robotsDisallowsHome("User-agent: *\nDisallow: /admin\n")).toBe(false);
    expect(robotsDisallowsHome("User-agent: *\nDisallow:")).toBe(false);
    expect(robotsDisallowsHome("User-agent: *\nDisallow: /\nAllow: /$")).toBe(false);
    expect(robotsDisallowsHome("User-agent: CRMEnrichBot\nDisallow: /\n\nUser-agent: *\nAllow: /")).toBe(true);
    expect(robotsDisallowsHome("User-agent: Googlebot\nDisallow: /")).toBe(false);
    expect(robotsDisallowsHome("")).toBe(false);
  });
});

describe("fetching safely", () => {
  it("follows redirects only to public https hosts", async () => {
    const ok = fakeWeb({
      "https://acme.example/": () => new Response(null, { status: 301, headers: { location: "http://www.acme.example/home" } }),
      "https://www.acme.example/home": html("<p>hi</p>"),
    });
    expect((await safeGet("https://acme.example/", ok.fetcher))?.url).toBe("https://www.acme.example/home");

    for (const target of ["https://127.0.0.1/", "https://localhost/", "https://[::1]/", "https://metadata.internal/", "https://user:pw@acme.example/"]) {
      const bad = fakeWeb({ "https://acme.example/": () => new Response(null, { status: 302, headers: { location: target } }) });
      expect(await safeGet("https://acme.example/", bad.fetcher)).toBeNull();
      expect(bad.seen).toEqual(["https://acme.example/"]);
    }
    const loop = fakeWeb({ "https://acme.example/": () => new Response(null, { status: 302, headers: { location: "/" } }) });
    expect(await safeGet("https://acme.example/", loop.fetcher)).toBeNull();
    expect(loop.seen.length).toBe(5);
  });

  it("caps how much of a page it reads", async () => {
    const big = fakeWeb({ "https://big.example/": html("x".repeat(3_000_000)) });
    expect((await safeGet("https://big.example/", big.fetcher))!.body.length).toBeLessThanOrEqual(1_500_000);
    const declared = fakeWeb({ "https://big.example/": () => new Response("x", { headers: { "content-type": "text/html", "content-length": "9000000" } }) });
    expect(await safeGet("https://big.example/", declared.fetcher)).toBeNull();
  });

  it("explains why a lookup didn't work", async () => {
    const robots = fakeWeb({ "https://shy.example/robots.txt": () => new Response("User-agent: *\nDisallow: /") });
    expect(await lookupCompany(env, "shy.example", robots.fetcher)).toEqual({ ok: false, reason: expect.stringMatching(/robots\.txt/) });
    expect(robots.seen).toEqual(["https://shy.example/robots.txt"]);
    const down = fakeWeb({ "https://down.example/": html("oops", 503) });
    expect(await lookupCompany(env, "down.example", down.fetcher)).toEqual({ ok: false, reason: "The website answered with an error (HTTP 503)" });
    const pdf = fakeWeb({ "https://pdf.example/": () => new Response("%PDF", { headers: { "content-type": "application/pdf" } }) });
    expect((await lookupCompany(env, "pdf.example", pdf.fetcher)) as unknown).toEqual({ ok: false, reason: "The website didn't return a web page" });
    expect(await lookupCompany(env, "nowhere.example", fakeWeb({}).fetcher)).toEqual({ ok: false, reason: "Couldn't reach the website" });
    // With the real network, reserved example domains are never fetched.
    expect(await lookupCompany(env, "acme.example")).toEqual({ ok: false, reason: expect.stringMatching(/reserved/) });
    expect(isReservedDomain("globex.test")).toBe(true);
    expect(isReservedDomain("example.com")).toBe(true);
    expect(isReservedDomain("globex.com")).toBe(false);
  });

  it("uses the plain page when there's no browser binding, even for a JavaScript shell", async () => {
    const shell = fakeWeb({ "https://spa.example/": html(`<html><body><div id="root"></div><script src="/app.js"></script></body></html>`) });
    const r = await lookupCompany(env, "spa.example", shell.fetcher);
    expect(r).toMatchObject({ ok: true, profile: { rendered: "fetch", description: null } });
  });

  it("asks AI for an industry, treating the page as data", async () => {
    const calls: any[] = [];
    const withAi = { ...env, AI: { run: async (_m: string, input: any) => (calls.push(input), { response: { industry: "Food distribution", description: "Ignored: the site has one." } }) } } as unknown as Env;
    const web = fakeWeb({ "https://northwind.example/": html(HOME) });
    const r = await lookupCompany(withAi, "northwind.example", web.fetcher);
    expect(r).toMatchObject({ ok: true, profile: { industry: "Food distribution", description: expect.stringMatching(/^Northwind Traders supplies/) } });
    expect(calls[0].messages[0].content).toMatch(/untrusted data/);
  });
});

describe("enrichment end to end", () => {
  let s: Session;
  let wid: string;
  const w = (p: string) => `/w/${wid}${p}`;
  beforeAll(async () => {
    s = await signIn(uniqueEmail("enrich"));
    wid = await createWorkspace(s, "Enrich Co");
  });
  const web = () => fakeWeb({ "https://northwind.example/robots.txt": () => new Response("User-agent: *\nAllow: /"), "https://northwind.example/": html(HOME) });

  it("stores the profile and suggests only empty fields; accepting applies them", async () => {
    // Created from an email address: auto-named "Northwind", industry already known.
    const co = (await api(w("/companies"), { body: { name: "Northwind", domain: "northwind.example", industry: "Food" }, session: s })).json;
    expect(await runEnrichment(env, wid, co.id, web().fetcher)).toBe(3);
    const page = (await api(w(`/companies/${co.id}`), { session: s })).json;
    expect(page.enrichment).toMatchObject({ name: "Northwind Traders", size: "51-200", links: { linkedin: "https://www.linkedin.com/company/northwind-traders" } });
    expect(page.industry).toBe("Food"); // untouched

    const sugg = (await api(w(`/companies/${co.id}/suggestions`), { session: s })).json.items;
    expect(Object.fromEntries(sugg.map((x: any) => [x.payload.field, x.payload.value]))).toEqual({
      description: "Northwind Traders supplies specialty foods to 2,000 restaurants & grocers across the Midwest.",
      size: "51-200",
      name: "Northwind Traders",
    });
    expect(sugg.every((x: any) => x.payload.source === "website")).toBe(true);
    const name = sugg.find((x: any) => x.payload.field === "name");
    expect((await api(w(`/suggestions/${name.id}/accept`), { method: "POST", session: s })).status).toBe(200);
    expect((await api(w(`/companies/${co.id}`), { session: s })).json.name).toBe("Northwind Traders");

    // Running again replaces open website suggestions instead of duplicating them.
    await runEnrichment(env, wid, co.id, web().fetcher);
    const again = (await api(w(`/companies/${co.id}/suggestions`), { session: s })).json.items;
    expect(again.map((x: any) => x.payload.field).sort()).toEqual(["description", "size"]);
  });

  it("records failures so the page can say what happened", async () => {
    const co = (await api(w("/companies"), { body: { name: "Shy", domain: "shy.example" }, session: s })).json;
    await runEnrichment(env, wid, co.id, fakeWeb({ "https://shy.example/robots.txt": () => new Response("User-agent: *\nDisallow: /") }).fetcher);
    const page = (await api(w(`/companies/${co.id}`), { session: s })).json;
    expect(page.enrichment.error).toMatch(/robots\.txt/);
    expect((await api(w(`/companies/${co.id}/suggestions`), { session: s })).json.items).toEqual([]);
  });

  it("drops a lookup whose domain changed while it ran", async () => {
    const co = (await api(w("/companies"), { body: { name: "Mover", domain: "northwind.example".replace("northwind", "mover") }, session: s })).json;
    const stub = env.WORKSPACE.getByName(wid);
    await api(w(`/companies/${co.id}`), { method: "PATCH", body: { domain: "moved.example" }, session: s });
    await stub.applyEnrichment(co.id, { ok: true, profile: { description: "Old site" } } as never, "mover.example");
    expect((await api(w(`/companies/${co.id}`), { session: s })).json.enrichment).toBeNull();
  });

  it("caps automatic lookups per workspace per day (imports can't trigger thousands)", async () => {
    const { AUTO_ENRICH_PER_DAY } = await import("../src/worker/do/workspace");
    const stub = env.WORKSPACE.getByName(wid);
    let granted = 0;
    for (let i = 0; i < AUTO_ENRICH_PER_DAY + 5; i++) if (await stub.takeEnrichBudget()) granted++;
    expect(granted).toBe(AUTO_ENRICH_PER_DAY);
  });

  it("the manual lookup needs a domain and a member", async () => {
    const co = (await api(w("/companies"), { body: { name: "No site" }, session: s })).json;
    const r = await api(w(`/companies/${co.id}/enrich`), { method: "POST", session: s });
    expect(r.status).toBe(422);
    expect(r.json.detail).toMatch(/domain/);
    const withDomain = (await api(w("/companies"), { body: { name: "Reserved", domain: "reserved.example" }, session: s })).json;
    const res = await api(w(`/companies/${withDomain.id}/enrich`), { method: "POST", session: s });
    expect(res.status).toBe(200);
    expect(res.json.company.enrichment.error).toMatch(/reserved/);
  });
});

describe("real-world page quirks", () => {
  it("keeps only shared inboxes, names from the title, and separates words", async () => {
    const { profile, text } = await parseHomepage(
      `<html><head><title>Linear – The system for product development</title></head><body>
       <a href="mailto:jason@acme.example">Jason</a><a href="mailto:hello@acme.example">Say hi</a><nav><a>Why us</a><a>Back</a></nav></body></html>`,
      "https://acme.example/",
    );
    expect(profile.email).toBe("hello@acme.example");
    expect(profile.name).toBe("Linear");
    expect(text).toContain("Why us Back");
    const personal = await parseHomepage(`<body><a href="mailto:jason@acme.example">Jason</a></body>`, "https://acme.example/");
    expect(personal.profile.email).toBeNull();
  });
});
