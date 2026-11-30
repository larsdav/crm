// Browser regression checks for the frontend review fixes: one named check per fix.
// Run against a local server (dev or `vite preview`), like the smoke test:
//   CRM_LOCAL_ONLY=1 npx vite preview --port 5173 --strictPort &   node e2e/regressions.cjs
// Every check runs even if an earlier one fails; the exit code is non-zero if any failed.
// Failure screenshots go to E2E_OUT. Run a subset with E2E_ONLY="palette|overflow".
const { chromium } = require("playwright");
const OUT = process.env.E2E_OUT || require("node:os").tmpdir();
const BASE = process.env.E2E_BASE || "http://localhost:5173";
const ONLY = process.env.E2E_ONLY ? new RegExp(process.env.E2E_ONLY, "i") : null;

const DESKTOP = { width: 1280, height: 800 };
const MOBILE = { width: 390, height: 844 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function assert(cond, message) {
  if (!cond) throw new Error(message);
}

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: DESKTOP, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);

  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  let requests = [];
  page.on("request", (r) => {
    if (r.url().includes("/api/")) requests.push({ method: r.method(), url: r.url().replace(BASE, ""), body: r.postData() });
  });

  const results = [];
  const check = async (name, fn) => {
    if (ONLY && !ONLY.test(name)) return;
    const errorsBefore = pageErrors.length;
    try {
      await page.setViewportSize(DESKTOP);
      await fn();
      // An uncaught exception or unhandled promise rejection fails whichever check caused it.
      assert(pageErrors.length === errorsBefore, `uncaught page error: ${pageErrors.slice(errorsBefore).join(" | ")}`);
      results.push({ name, ok: true });
      console.log("✓", name);
    } catch (e) {
      results.push({ name, ok: false });
      console.log("✗", name, "\n   ", String(e.message).split("\n")[0]);
      await page.screenshot({ path: `${OUT}/regression-${name.replace(/\W+/g, "_").slice(0, 60)}.png` }).catch(() => {});
    } finally {
      await page.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
      // Close anything a failed check left open so the next one starts clean.
      for (let i = 0; i < 3 && (await page.locator("dialog[open]").count()); i++) await page.keyboard.press("Escape");
    }
  };

  // ---------------------------------------------------------------- helpers
  let wid = "";
  let ids = {};
  const W = (path = "") => `${BASE}/w/${wid}${path}`;
  const go = async (path) => {
    await page.goto(W(path));
    await page.waitForLoadState("networkidle");
  };
  const apiCall = (method, path, body) =>
    page.evaluate(
      async ([method, url, body]) => {
        const r = await fetch(url, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
        const json = await r.json().catch(() => null);
        if (!r.ok) throw new Error(`${method} ${url} -> ${r.status} ${JSON.stringify(json)}`);
        return json;
      },
      [method, `/api/w/${wid}${path}`, body],
    );
  /** Fail every matching API request with a 500 problem response. */
  const fail = (pattern, detail = "Server exploded") =>
    page.route(pattern, (r) => (r.request().resourceType() === "document" ? r.continue() : r.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ detail }) })));
  /** Hold workspace API responses back so loading states stay on screen. */
  const delayApi = (ms, pattern = "**/api/w/**") =>
    page.route(pattern, async (r) => {
      await sleep(ms);
      await r.continue().catch(() => {});
    });
  const activeElement = () =>
    page.evaluate(() => {
      const a = document.activeElement;
      return { tag: a.tagName, label: a.getAttribute("aria-label") || a.getAttribute("placeholder") || (a.id && document.querySelector(`label[for="${CSS.escape(a.id)}"]`)?.textContent) || a.textContent?.trim().slice(0, 30) || "" };
    });
  const overflow = () =>
    page.evaluate(() => {
      const main = document.querySelector("main");
      return { doc: document.documentElement.scrollWidth - document.documentElement.clientWidth, main: main ? main.scrollWidth - main.clientWidth : 0 };
    });
  const box = async (locator) => {
    const b = await locator.boundingBox();
    assert(b, "element has no box (not visible?)");
    return b;
  };
  const card = (title) => page.locator("section", { has: page.getByRole("heading", { name: title, exact: true }) });
  const errorPanel = (title) => page.getByRole("alert").filter({ hasText: title });

  // ---------------------------------------------------------------- sign up + seed
  await page.goto(BASE + "/");
  await page.waitForURL(/\/login/);
  await page.getByLabel("Work email").fill(`reg${Date.now()}@acme.test`);
  const [linkResponse] = await Promise.all([
    page.waitForResponse((r) => r.url().includes("/api/auth/magic-link")),
    page.getByRole("button", { name: "Email me a sign-in link" }).click(),
  ]);
  const { dev_link } = await linkResponse.json();
  await page.goto(dev_link.replace("http://localhost:5173", BASE));
  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL(/\/onboarding/);
  await page.getByLabel("Company or team name").fill("Regression Co");
  await page.getByRole("button", { name: "Create workspace" }).click();
  await page.getByRole("heading", { name: "Today" }).waitFor();
  wid = new URL(page.url()).pathname.split("/")[2];

  {
    const pipelines = await apiCall("GET", "/pipelines");
    const stages = pipelines.items[0].stages;
    const co = await apiCall("POST", "/companies", { name: "Globex Corporation", domain: "globex.test" });
    const co2 = await apiCall("POST", "/companies", { name: "Umbrella Pharmaceuticals International Holdings Ltd", domain: "umbrella.test" });
    const hank = await apiCall("POST", "/people", { first_name: "Hank", last_name: "Scorpio", email: "hank@globex.test", title: "Chief Executive Officer and Supervillain", company_id: co.id });
    const bill = await apiCall("POST", "/people", { first_name: "Bill", last_name: "Lumbergh", email: "bill@initech.test", company_id: co2.id });
    const deals = [];
    for (let i = 0; i < 4; i++) {
      deals.push(await apiCall("POST", "/deals", { name: `Deal ${i} with a deliberately long name that has to wrap or truncate on a phone`, amount_minor: (i + 1) * 123400, stage_id: stages[i % 3].id, company_id: co.id, person_id: hank.id, close_date: "2020-01-15" }));
    }
    const now = Date.now();
    for (let i = 0; i < 3; i++) {
      await apiCall("POST", "/tasks", { title: `Task ${i}: follow up on the proposal and send over the revised quote before the end of the week`, due_at: now - (i + 1) * 86400000, related_type: "deals", related_id: deals[0].id });
    }
    await apiCall("POST", "/notes", { target_type: "people", target_id: hank.id, body: "Met at the conference.", type: "note" });
    await apiCall("POST", "/fields", { object_type: "people", label: "VIP", type: "checkbox" });
    const report = await apiCall("POST", "/reports", { name: "People by company", spec: { object: "people", measure: { fn: "count" }, group_by: { field: "company" }, filters: [], limit: 25, chart: "bar" } });
    ids = { co: co.id, hank: hank.id, bill: bill.id, deal: deals[0].id, report: report.id };
  }
  console.log("seeded workspace", wid);

  // ================================================================ 1. Bugs

  await check("palette: Ctrl+K puts the cursor in the search box, so typing searches", async () => {
    await go("");
    await page.keyboard.press("Control+k");
    const input = page.getByPlaceholder(/Search people/);
    await input.waitFor();
    await page.keyboard.type("hank");
    assert((await input.inputValue()) === "hank", `typed text went elsewhere; focus is on ${JSON.stringify(await activeElement())}`);
    await page.getByRole("option", { name: /Hank Scorpio/ }).first().waitFor();
  });

  await check("palette: shows a searching state, not 'No results', while the request is in flight", async () => {
    await go("");
    await page.route("**/search?*", async (r) => {
      await sleep(1500);
      await r.continue().catch(() => {});
    });
    await page.keyboard.press("Control+k");
    await page.getByPlaceholder(/Search people/).fill("Hank");
    await sleep(600);
    const text = await page.locator("[cmdk-list]").innerText();
    assert(/Searching/.test(text), `expected "Searching…", saw ${JSON.stringify(text.slice(0, 60))}`);
    assert(!/No results/.test(text), "showed 'No results' before the search answered");
  });

  await check("dialog focus: New person opens with the cursor in First name (twice in a row)", async () => {
    await go("/people");
    for (let i = 0; i < 2; i++) {
      await page.getByRole("button", { name: "New person" }).click();
      await page.getByRole("dialog", { name: "New person" }).waitFor();
      const a = await activeElement();
      assert(a.tag === "INPUT" && /First name/.test(a.label), `open #${i + 1}: focus is on ${JSON.stringify(a)}`);
      await page.keyboard.press("Escape");
      await page.getByRole("dialog", { name: "New person" }).waitFor({ state: "hidden" });
    }
  });

  await check("dialog focus: type-to-confirm opens with the cursor in its text box", async () => {
    await go("/settings");
    await page.getByRole("button", { name: "Delete workspace…" }).click();
    await page.getByRole("dialog", { name: "Delete workspace" }).waitFor();
    const a = await activeElement();
    assert(a.tag === "INPUT", `focus is on ${JSON.stringify(a)}`);
  });

  await check("hotkey: 'c' does nothing while a dialog is open", async () => {
    await go(`/people/${ids.hank}`);
    await page.getByRole("button", { name: /Send email/ }).click();
    const dialog = page.getByRole("dialog", { name: /^Email / });
    await dialog.waitFor();
    await dialog.getByRole("button", { name: "Cancel" }).focus();
    await page.keyboard.press("c");
    await sleep(300);
    const open = await page.locator("dialog[open] h2").allInnerTexts();
    assert(open.length === 1, `dialogs open after pressing c: ${JSON.stringify(open)}`);
  });

  for (const [name, path] of [
    ["Today", ""],
    ["a deal page", () => `/deals/${ids.deal}`],
    ["a person page", () => `/people/${ids.hank}`],
    ["Tasks", "/tasks"],
    ["Dashboard", "/dashboard"],
    ["Reports", "/reports"],
    ["Settings", "/settings"],
  ]) {
    await check(`mobile overflow: no sideways scroll at 390px on ${name}`, async () => {
      await page.setViewportSize(MOBILE);
      await go(typeof path === "function" ? path() : path);
      await sleep(300);
      const o = await overflow();
      assert(o.doc <= 1 && o.main <= 1, `content is wider than the screen by ${Math.max(o.doc, o.main)}px`);
    });
  }

  await check("mobile drawer: out of the tab order when closed, Escape closes it and returns focus", async () => {
    await page.setViewportSize(MOBILE);
    await go("");
    assert(await page.locator("#app-nav").evaluate((el) => el.inert), "closed drawer is not inert");
    const stops = [];
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press("Tab");
      stops.push(await page.evaluate(() => !!document.activeElement.closest("#app-nav")));
    }
    assert(!stops.includes(true), "Tab reached a control inside the closed drawer");
    await page.getByRole("button", { name: "Open navigation" }).click();
    await sleep(350);
    assert(!(await page.locator("#app-nav").evaluate((el) => el.inert)), "open drawer is still inert");
    assert(await page.evaluate(() => !!document.activeElement.closest("#app-nav")), "focus didn't move into the open drawer");
    await page.keyboard.press("Escape");
    await sleep(350);
    assert(await page.locator("#app-nav").evaluate((el) => el.inert && el.getBoundingClientRect().right <= 0), "Escape didn't close the drawer");
    assert((await activeElement()).label === "Open navigation", "focus didn't return to the menu button");
    // On desktop the sidebar is always usable.
    await page.setViewportSize(DESKTOP);
    await sleep(100);
    assert(!(await page.locator("#app-nav").evaluate((el) => el.inert)), "sidebar is inert on desktop");
  });

  for (const [name, path, pattern, title] of [
    ["Today", "", "**/today*", "Couldn't load today's list"],
    ["Tasks", "/tasks", "**/tasks?*", "Couldn't load tasks"],
    ["Dashboard", "/dashboard", "**/dashboard*", "Couldn't load the dashboard"],
    ["Deals board", "/deals", "**/deals?*", "Couldn't load deals"],
    ["People list", "/people", "**/people?*", "Couldn't load this"],
    ["record timeline", () => `/people/${ids.hank}`, "**/timeline*", "Couldn't load activity"],
    ["record page", () => `/people/${ids.hank}`, () => `**/people/${ids.hank}`, "Couldn't load this record"],
    ["Reports settings", "/reports", "**/reports/catalog", "Couldn't load report settings"],
    ["Settings members", "/settings", "**/members", "Couldn't load members"],
  ]) {
    await check(`error state: ${name} says the load failed and offers a retry`, async () => {
      await fail(typeof pattern === "function" ? pattern() : pattern);
      await page.goto(W(typeof path === "function" ? path() : path));
      const panel = errorPanel(title);
      await panel.first().waitFor({ timeout: 15000 });
      const text = await panel.first().innerText();
      assert(/Server exploded/.test(text), `error text missing the server's message: ${JSON.stringify(text)}`);
      await panel.first().getByRole("button", { name: "Try again" }).waitFor();
      assert((await page.locator("main [data-skeleton]").count()) === 0 || name === "Reports settings" || name === "Settings members", "a skeleton is still showing next to the error");
      assert(!/No open tasks|No activity yet|You're all caught up/.test(await page.locator("main").innerText()), "an empty state is shown for a failed load");
      // Retry recovers once the endpoint works again.
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await panel.first().getByRole("button", { name: "Try again" }).click();
      await panel.first().waitFor({ state: "detached", timeout: 15000 });
    });
  }

  await check("error state: a failed record load is not reported as 'Record not found'", async () => {
    await fail(`**/people/${ids.hank}`);
    await page.goto(W(`/people/${ids.hank}`));
    await errorPanel("Couldn't load this record").waitFor({ timeout: 15000 });
    assert(!/Record not found/.test(await page.locator("main").innerText()), "500 shown as not found");
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await page.goto(W("/people/01ARZ3NDEKTSV4RRFFQ69G5FAV"));
    await page.getByText("Record not found").waitFor();
  });

  await check("picker: Enter in the company search box does not submit the form", async () => {
    await go("/people");
    await page.getByRole("button", { name: "New person" }).click();
    const dialog = page.getByRole("dialog", { name: "New person" });
    await dialog.getByLabel("First name").fill("Enterkey");
    requests = [];
    await dialog.getByPlaceholder("Search companies…").fill("Glo");
    await page.keyboard.press("Enter");
    await sleep(900);
    assert(!requests.some((r) => r.method === "POST"), "pressing Enter in the picker created the record");
    assert(await dialog.isVisible(), "the dialog closed");
    assert(/\/people$/.test(page.url()), "navigated away");
  });

  await check("inline edits: two quick edits on one record both save (no 409)", async () => {
    await go(`/people/${ids.bill}`);
    const statuses = [];
    const onResponse = (r) => r.request().method() === "PATCH" && statuses.push(r.status());
    page.on("response", onResponse);
    await page.route("**/api/w/*/people/*", async (r) => {
      if (r.request().method() === "PATCH") await sleep(500);
      await r.continue().catch(() => {});
    });
    await page.getByRole("button", { name: "Edit Phone" }).click();
    await page.getByLabel("Phone", { exact: true }).fill("555-0101");
    await page.keyboard.press("Enter");
    await page.getByLabel("VIP").click();
    await page.waitForFunction(() => true, null, { timeout: 100 });
    await sleep(2500);
    page.off("response", onResponse);
    assert(statuses.length === 2 && statuses.every((s) => s === 200), `PATCH statuses: ${JSON.stringify(statuses)}`);
    assert((await page.getByRole("alert").count()) === 0, `an error toast appeared: ${await page.getByRole("alert").allInnerTexts()}`);
    assert(await page.getByLabel("VIP").isChecked(), "the second edit was lost");
  });

  await check("inline edits: a failed save shows a message and throws nothing (checkbox and linked record)", async () => {
    await go(`/people/${ids.hank}`);
    await page.route("**/api/w/*/people/*", (r) =>
      r.request().method() === "PATCH" ? r.fulfill({ status: 500, contentType: "application/json", body: '{"detail":"Save exploded"}' }) : r.continue(),
    );
    const before = await page.getByLabel("VIP").isChecked();
    await page.getByLabel("VIP").click();
    await page.getByRole("alert").filter({ hasText: "Save exploded" }).first().waitFor();
    assert((await page.getByLabel("VIP").isChecked()) === before, "checkbox kept a value that wasn't saved");
    await page.getByRole("button", { name: "Change company" }).click();
    await page.getByLabel("Select company").selectOption({ index: 0 });
    await sleep(700);
    assert(await page.getByLabel("Select company").isVisible(), "picker closed although the save failed");
  });

  await check("record delete: a failed delete shows a message instead of failing silently", async () => {
    await go(`/companies/${ids.co}`);
    await page.route(`**/api/w/*/companies/${ids.co}`, (r) =>
      r.request().method() === "DELETE" ? r.fulfill({ status: 500, contentType: "application/json", body: '{"detail":"Delete exploded"}' }) : r.continue(),
    );
    await page.getByRole("button", { name: "Delete company" }).click();
    await page.getByRole("alert").filter({ hasText: "Delete exploded" }).first().waitFor();
    assert(page.url().includes(ids.co), "left the page although nothing was deleted");
  });

  await check("today: completing a task that fails un-ticks the box and says why", async () => {
    await go("");
    await page.route("**/api/w/*/tasks/*", (r) =>
      r.request().method() === "PATCH" ? r.fulfill({ status: 500, contentType: "application/json", body: '{"detail":"Task exploded"}' }) : r.continue(),
    );
    const box0 = page.getByRole("checkbox", { name: /^Complete Task/ }).first();
    await box0.click();
    await page.getByRole("alert").filter({ hasText: "Task exploded" }).first().waitFor();
    assert(!(await box0.isChecked()), "checkbox stayed ticked after the save failed");
  });

  await check("today: asks the server for the user's local day (tz_offset)", async () => {
    requests = [];
    await go("");
    const today = requests.find((r) => /\/today\?/.test(r.url));
    const expected = await page.evaluate(() => new Date().getTimezoneOffset());
    assert(today && new URL(BASE + today.url).searchParams.get("tz_offset") === String(expected), `today request was ${today?.url}`);
  });

  // ---- sign-in page (separate, signed-out context)
  const anon = await browser.newContext({ viewport: DESKTOP });
  const login = await anon.newPage();
  login.setDefaultTimeout(8000);
  const loginCheck = (name, fn) =>
    check(name, async () => {
      try {
        await fn();
      } catch (e) {
        await login.screenshot({ path: `${OUT}/regression-${name.replace(/\W+/g, "_").slice(0, 60)}.png` }).catch(() => {});
        throw e;
      } finally {
        await login.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
      }
    });

  await loginCheck("login: a network failure is shown to the user", async () => {
    await login.goto(BASE + "/login");
    await login.route("**/api/auth/magic-link", (r) => r.abort());
    await login.getByLabel("Work email").fill("someone@acme.test");
    await login.getByRole("button", { name: /Email me/ }).click();
    await login.getByText(/Couldn't reach the server/).waitFor();
    assert(await login.getByLabel("Work email").evaluate((el) => el.getAttribute("aria-invalid") === "true"), "field not marked invalid");
  });

  await loginCheck("login: an invalid email is caught in the browser with a plain message", async () => {
    await login.goto(BASE + "/login");
    let sent = 0;
    await login.route("**/api/auth/magic-link", (r) => {
      sent++;
      return r.continue();
    });
    await login.getByLabel("Work email").fill("not-an-email");
    await login.getByRole("button", { name: /Email me/ }).click();
    await login.getByText(/Enter your email address/).waitFor();
    assert(sent === 0, "an invalid address was sent to the server");
  });

  await loginCheck("login: OAuth error codes map to fixed text; the raw value is never rendered", async () => {
    await login.goto(BASE + "/login?error=cancelled");
    await login.getByRole("alert").filter({ hasText: "Sign-in was cancelled" }).waitFor();
    await login.goto(BASE + "/login?error=email_unverified");
    await login.getByRole("alert").filter({ hasText: /isn't verified/ }).waitFor();
    await login.goto(BASE + "/login?error=totally_new_code");
    await login.getByRole("alert").filter({ hasText: "Sign-in didn't work" }).waitFor();
    assert(!(await login.locator("body").innerText()).includes("totally_new_code"), "unknown code was rendered");
    await login.goto(BASE + "/login?error=" + encodeURIComponent("Your account is locked, call 555-0199 <b>now</b>"));
    await login.getByLabel("Work email").waitFor();
    const text = await login.locator("body").innerText();
    assert(!/555-0199|locked/.test(text), "attacker-supplied error text was rendered");
  });

  await loginCheck("login: next= only accepts same-origin paths", async () => {
    for (const bad of ["//evil.example/x", "/\\evil.example/x", "/ok\\evil", "https://evil.example/", "javascript:alert(1)"]) {
      await login.goto(BASE + "/login?next=" + encodeURIComponent(bad));
      await login.getByLabel("Work email").waitFor();
      await sleep(150);
      const stored = await login.evaluate(() => sessionStorage.getItem("after-login"));
      assert(stored === null, `next=${bad} was accepted (stored ${stored})`);
    }
    await login.goto(BASE + "/login?next=" + encodeURIComponent("/w/abc/deals?view=table"));
    await login.getByLabel("Work email").waitFor();
    await sleep(150);
    assert((await login.evaluate(() => sessionStorage.getItem("after-login"))) === "/w/abc/deals?view=table", "a valid next path was rejected");
    // A poisoned stored value is ignored too.
    await login.evaluate(() => sessionStorage.setItem("after-login", "//evil.example/x"));
    await login.getByLabel("Work email").fill(`next${Date.now()}@acme.test`);
    const [r] = await Promise.all([login.waitForResponse((x) => x.url().includes("/api/auth/magic-link")), login.getByRole("button", { name: /Email me/ }).click()]);
    const link = (await r.json()).dev_link.replace("http://localhost:5173", BASE);
    await login.evaluate(() => sessionStorage.setItem("after-login", "//evil.example/x"));
    await login.goto(link);
    await login.getByRole("button", { name: "Continue" }).click();
    await login.waitForURL(/\/onboarding/);
    assert(new URL(login.url()).origin === new URL(BASE).origin, "left the origin");
  });

  await loginCheck("login: the Turnstile script is added once", async () => {
    await login.goto(BASE + "/login");
    await login.getByLabel("Work email").waitFor();
    await sleep(500);
    const n = await login.locator('script[src*="turnstile"]').count();
    assert(n <= 1, `${n} Turnstile script tags`);
  });
  await anon.close();

  // ================================================================ 2. Loading states

  for (const [name, path, shape] of [
    ["Today", "", null],
    ["People", "/people", "table-header"],
    ["Deals board", "/deals", "board-columns"],
    ["Tasks", "/tasks", null],
    ["Dashboard", "/dashboard", "stat-tiles"],
    ["Reports", "/reports", null],
    ["a record page", () => `/people/${ids.hank}`, "two-columns"],
    ["Settings", "/settings", null],
  ]) {
    await check(`skeleton: ${name} shows a layout-shaped placeholder while the API is slow`, async () => {
      await go(typeof path === "function" ? path() : path); // warm the route chunk
      await delayApi(1500);
      await page.goto(W(typeof path === "function" ? path() : path));
      await page.locator("main [data-skeleton]").first().waitFor({ timeout: 1400 });
      const count = await page.locator("main [data-skeleton]").count();
      if (shape === "table-header") assert((await page.getByRole("columnheader").count()) >= 4, "table skeleton has no header row");
      if (shape === "board-columns") {
        const cols = await page.locator("main [data-skeleton].flex > div").count();
        assert(cols >= 3, `board skeleton has ${cols} columns`);
      }
      if (shape === "stat-tiles") assert(count >= 8, `dashboard skeleton is a single block (${count} pieces)`);
      if (shape === "two-columns") {
        const cols = await page.locator("main [aria-busy] > div").count();
        assert(cols === 2, `record skeleton has ${cols} columns`);
      }
      assert(count >= 2, `only ${count} skeleton piece(s): not shaped like the page`);
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await page.waitForLoadState("networkidle");
      await page.locator("main [data-skeleton]").first().waitFor({ state: "detached" });
    });
  }

  await check("skeleton: People rows keep their position when data arrives", async () => {
    await go("/people");
    const loaded = await box(page.getByRole("row").nth(1));
    await delayApi(1500, "**/people?*");
    await page.goto(W("/people"));
    await page.locator("main [data-skeleton] > div").first().waitFor({ timeout: 1400 });
    const skeletonRow = await box(page.locator("main [data-skeleton] > div").first());
    assert(Math.abs(skeletonRow.y - loaded.y) <= 2 && Math.abs(skeletonRow.height - loaded.height) <= 2, `skeleton row at y=${skeletonRow.y} h=${skeletonRow.height}, real row at y=${loaded.y} h=${loaded.height}`);
  });

  await check("loading: changing a Dashboard or Tasks filter keeps the content on screen (no skeleton flash)", async () => {
    await go("/dashboard");
    await delayApi(1200, "**/dashboard*");
    await page.getByLabel("Owner").selectOption({ label: "Just me" });
    await sleep(400);
    assert((await page.locator("main [data-skeleton]").count()) === 0, "dashboard fell back to a skeleton");
    assert(await page.getByText("Open pipeline", { exact: true }).isVisible(), "dashboard content disappeared");
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await go("/tasks");
    await page.getByLabel("Assignee").selectOption({ label: "Everyone" });
    await page.getByText(/^Task 0:/).first().waitFor();
    await delayApi(1200, "**/tasks?*");
    await page.getByLabel("Status").selectOption("done");
    await sleep(400);
    assert((await page.locator("main [data-skeleton]").count()) === 0, "tasks fell back to a skeleton");
  });

  await check("loading: Backups doesn't claim 'first backup runs tonight' before it has loaded", async () => {
    await go("/settings");
    await delayApi(1500, "**/backups");
    await page.goto(W("/settings"));
    await card("Backups").waitFor();
    await sleep(500);
    assert(!/first backup runs tonight/.test(await card("Backups").innerText()), "empty message shown while loading");
    assert((await card("Backups").locator("[data-skeleton]").count()) > 0, "no placeholder while loading");
  });

  // ================================================================ 3. Forms

  await check("alignment: buttons sit on the same line as their input (within 2px)", async () => {
    await page.setViewportSize({ width: 1280, height: 6000 });
    await go("/settings");
    const pairs = [
      ["Workspace", card("Workspace").getByLabel("Name"), card("Workspace").getByRole("button", { name: "Save" })],
      ["Members invite", card("Members").getByLabel("Invite by email"), card("Members").getByRole("button", { name: "Invite" })],
      ["Members role", card("Members").getByLabel("Invite by email"), card("Members").getByLabel("Role", { exact: true })],
      ["Custom objects", card("Custom objects").getByLabel("Name (one)"), card("Custom objects").getByRole("button", { name: "Add object" })],
      ["Custom fields", card("Custom fields").getByLabel("Label"), card("Custom fields").getByRole("button", { name: "Add field" })],
      ["Import from CSV", card("Import from CSV").getByLabel("Import", { exact: true }), card("Import from CSV").getByLabel("CSV file")],
      ["API keys", card("API keys").getByLabel("Key name"), card("API keys").getByRole("button", { name: "Create key" })],
      ["Your account", card("Your account").getByLabel("Display name"), card("Your account").getByRole("button", { name: "Save" })],
    ];
    const off = [];
    for (const [name, a, b] of pairs) {
      const [x, y] = [await box(a), await box(b)];
      if (Math.abs(x.y - y.y) > 2 || Math.abs(x.height - y.height) > 2) off.push(`${name}: y ${x.y} vs ${y.y}, height ${x.height} vs ${y.height}`);
    }
    assert(!off.length, off.join("; "));
  });

  await check("alignment: a validation error under a field doesn't push its button out of line", async () => {
    await page.setViewportSize({ width: 1280, height: 6000 });
    await go("/settings");
    const members = card("Members");
    await members.getByLabel("Invite by email").fill("not-an-email");
    await members.getByRole("button", { name: "Invite" }).click();
    await members.getByText(/Enter an email address/).waitFor();
    const [x, y] = [await box(members.getByLabel("Invite by email")), await box(members.getByRole("button", { name: "Invite" }))];
    assert(Math.abs(x.y - y.y) <= 2, `input y=${x.y}, button y=${y.y}`);
  });

  await check("control sizes: height overrides apply (compact select 32px, file inputs 36px)", async () => {
    await page.setViewportSize({ width: 1280, height: 6000 });
    await go("/settings");
    const compact = await box(card("Duplicates").getByLabel("Record type"));
    assert(Math.abs(compact.height - 32) <= 1, `Duplicates select is ${compact.height}px tall`);
    const file = await box(card("Import from CSV").getByLabel("CSV file"));
    assert(Math.abs(file.height - 36) <= 1, `CSV file input is ${file.height}px tall`);
    const hubspot = await box(card("Switch from another CRM").locator("input[type=file]").first());
    assert(Math.abs(hubspot.height - 36) <= 1, `CRM file input is ${hubspot.height}px tall`);
  });

  await check("selects: the selected label fits (not clipped) on Settings, Tasks and Reports", async () => {
    const clipped = [];
    for (const path of ["/settings", "/tasks", "/reports"]) {
      await page.setViewportSize({ width: 1280, height: path === "/settings" ? 6000 : 800 });
      await go(path);
      clipped.push(
        ...(await page.evaluate(() => {
          const out = [];
          const canvas = document.createElement("canvas").getContext("2d");
          for (const s of document.querySelectorAll("main select")) {
            if (!s.offsetParent) continue;
            const cs = getComputedStyle(s);
            canvas.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
            const text = s.selectedOptions[0]?.textContent ?? "";
            // Room for text = inner width minus padding minus the native arrow (about 20px).
            const room = s.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - 20;
            if (canvas.measureText(text).width > room + 0.5) out.push(`"${text}" needs ${Math.ceil(canvas.measureText(text).width)}px, has ${Math.floor(room)}px (${s.getAttribute("aria-label") ?? s.id})`);
          }
          return out;
        })),
      );
    }
    assert(!clipped.length, clipped.join("; "));
  });

  await check("create form: empty submit is caught in the browser with a plain message", async () => {
    await go("/people");
    await page.getByRole("button", { name: "New person" }).click();
    const dialog = page.getByRole("dialog", { name: "New person" });
    requests = [];
    await dialog.getByRole("button", { name: "Create" }).click();
    await dialog.getByText("Enter a first name.").waitFor();
    assert(!requests.some((r) => r.method === "POST"), "an empty form was sent to the server");
    assert(!/expected string|received undefined/.test(await dialog.innerText()), "raw validator text shown");
    await dialog.getByLabel("First name").fill("Val");
    await dialog.getByLabel("Email").fill("nope");
    await dialog.getByRole("button", { name: "Create" }).click();
    await dialog.getByText(/Enter an email address like/).waitFor();
    // Focus lands on the first field that needs fixing.
    await page.waitForFunction(() => document.activeElement?.getAttribute("type") === "email" && document.activeElement.getAttribute("aria-invalid") === "true");
  });

  await check("create form: contact fields opt out of browser autofill and use the right keyboards", async () => {
    await go("/people");
    await page.getByRole("button", { name: "New person" }).click();
    const dialog = page.getByRole("dialog", { name: "New person" });
    for (const label of ["First name", "Last name", "Email", "Job title"]) {
      assert((await dialog.getByLabel(label).getAttribute("autocomplete")) === "off", `${label} has no autocomplete="off"`);
    }
    assert((await dialog.getByLabel("Email").getAttribute("inputmode")) === "email", "Email has no inputmode");
    await page.keyboard.press("Escape");
    await go(`/people/${ids.hank}`);
    await page.getByRole("button", { name: "Edit Phone" }).click();
    const phone = page.getByLabel("Phone", { exact: true });
    assert((await phone.getAttribute("type")) === "tel" && (await phone.getAttribute("inputmode")) === "tel", "phone editor isn't a tel input");
    await page.keyboard.press("Escape");
    await go("/settings");
    assert((await card("Your account").getByLabel("Display name").getAttribute("autocomplete")) === "name", "display name lacks autocomplete=name");
  });

  await check("tap targets: no button under 24px tall; mobile header buttons at least 36px", async () => {
    const small = [];
    for (const path of ["/dashboard", "/reports", `/people/${ids.hank}`, "/deals"]) {
      await go(path);
      small.push(
        ...(await page.evaluate(
          (path) =>
            [...document.querySelectorAll("main button, main a[class*='h-']")]
              .filter((b) => b.offsetParent && b.getBoundingClientRect().height < 24)
              .map((b) => `${path}: "${(b.getAttribute("aria-label") || b.textContent).trim().slice(0, 20)}" ${Math.round(b.getBoundingClientRect().height)}px`),
          path,
        )),
      );
    }
    assert(!small.length, small.join("; "));
    await page.setViewportSize(MOBILE);
    await go("");
    for (const name of ["Open navigation", "Search"]) {
      const b = await box(page.getByRole("button", { name, exact: true }));
      assert(b.height >= 36 && b.width >= 36, `${name} is ${b.width}x${b.height}`);
    }
  });

  await check("inline edit: the edit button's accessible name includes the current value; email link isn't nested in it", async () => {
    await go(`/people/${ids.hank}`);
    await page.getByRole("button", { name: /Edit Title: Chief Executive Officer/ }).waitFor();
    assert((await page.locator("main button a, main a button").count()) === 0, "interactive elements are nested");
    await page.getByRole("link", { name: /Open your mail app to email hank@globex.test/ }).waitFor();
  });

  // ================================================================ 4. Performance

  await check("picker: typing fires one search once you pause, not one per keystroke", async () => {
    await go("/people");
    await page.getByRole("button", { name: "New person" }).click();
    await sleep(500);
    requests = [];
    await page.getByPlaceholder("Search companies…").pressSequentially("umbrella", { delay: 40 });
    await sleep(900);
    const n = requests.filter((r) => /companies\?limit=20/.test(r.url)).length;
    assert(n <= 2, `${n} picker requests for 8 keystrokes`);
  });

  await check("record page: linked-record pickers load nothing until opened", async () => {
    requests = [];
    await go(`/deals/${ids.deal}`);
    const eager = requests.filter((r) => /limit=20&sort=name_asc/.test(r.url));
    assert(!eager.length, `picker queries on page load: ${eager.map((r) => r.url).join(", ")}`);
    await page.getByRole("button", { name: "Change company" }).click();
    await page.getByLabel("Select company").waitFor();
    await sleep(400);
    assert(requests.some((r) => /companies\?limit=20/.test(r.url)), "picker didn't load when opened");
  });

  await check("refetching: one edit refreshes the record once and leaves workspace settings alone", async () => {
    await go(`/people/${ids.bill}`);
    await sleep(500);
    requests = [];
    await page.getByRole("button", { name: "Edit Title" }).click();
    await page.getByLabel("Title", { exact: true }).fill(`Manager ${Date.now() % 1000}`);
    await page.keyboard.press("Enter");
    await sleep(2000);
    const gets = requests.filter((r) => r.method === "GET").map((r) => r.url.replace(/^.*\/api\/w\/[^/]+/, ""));
    const config = gets.filter((u) => /^\/(members|pipelines|fields|objects|features)$/.test(u));
    assert(!config.length, `settings queries refetched after a field edit: ${config.join(", ")}`);
    const record = gets.filter((u) => u === `/people/${ids.bill}`).length;
    assert(record <= 1, `record refetched ${record} times (mutation + live-feed echo)`);
    const timeline = gets.filter((u) => /\/timeline/.test(u)).length;
    assert(timeline <= 1, `timeline refetched ${timeline} times`);
  });

  await check("reports: typing a filter value runs the report once, not per keystroke", async () => {
    await go("/reports");
    await page.getByRole("button", { name: "+ Add filter" }).click();
    await page.getByLabel("Filter field").selectOption({ label: "Name" });
    await sleep(800);
    requests = [];
    await page.getByLabel("Value").pressSequentially("globex d", { delay: 50 });
    await sleep(1200);
    const n = requests.filter((r) => /reports\/run/.test(r.url)).length;
    assert(n >= 1 && n <= 2, `${n} report runs for 8 keystrokes`);
  });

  await check("reports: a numeric filter can be cleared (empty is not zero)", async () => {
    await go("/reports");
    await page.getByRole("button", { name: "+ Add filter" }).click();
    await page.getByLabel("Filter field").selectOption({ label: "Amount" });
    const value = page.getByLabel("Value");
    await value.fill("500");
    await value.fill("");
    await sleep(200);
    assert((await value.inputValue()) === "", `cleared input shows ${JSON.stringify(await value.inputValue())}`);
  });

  await check("reports: opening a saved report by link doesn't run or show the default report first", async () => {
    requests = [];
    await page.goto(W(`/reports?report=${ids.report}`));
    await page.getByText("Number of people, by company.").waitFor();
    await sleep(600);
    const runs = requests.filter((r) => /reports\/run/.test(r.url)).map((r) => JSON.parse(r.body).spec.object);
    assert(runs.length >= 1 && runs.every((o) => o === "people"), `report runs: ${JSON.stringify(runs)}`);
  });

  await check("bundle: the Reports page doesn't load zod, and workspace pages don't load the passkey library", async () => {
    const scripts = [];
    const onResponse = async (r) => {
      if (r.request().resourceType() !== "script") return;
      scripts.push({ url: r.url(), text: await r.text().catch(() => "") });
    };
    page.on("response", onResponse);
    await page.goto(W("/reports"));
    await page.getByText("Report settings").first().waitFor();
    await page.waitForLoadState("networkidle");
    page.off("response", onResponse);
    const app = scripts.filter((s) => !/@vite|@react-refresh|vite\/dist\/client/.test(s.url));
    assert(app.length > 0, "no scripts captured");
    const zod = app.filter((s) => /[/_.-]zod[/_.-]/i.test(s.url) || /ZodError|z\.object\(|\$ZodCheck/.test(s.text));
    assert(!zod.length, `zod was loaded: ${zod.map((s) => s.url.split("/").pop()).join(", ")}`);
    const passkeys = app.filter((s) => /simplewebauthn/i.test(s.url) || /navigator\.credentials\.(get|create)/.test(s.text));
    assert(!passkeys.length, `passkey library was loaded: ${passkeys.map((s) => s.url.split("/").pop()).join(", ")}`);
  });

  // ================================================================ Board contract

  await check("board: with more than 200 deals it says so and marks counts and totals as partial", async () => {
    await page.route("**/deals?*limit=200*", async (r) => {
      const res = await r.fetch();
      const json = await res.json();
      await r.fulfill({ response: res, json: { ...json, next_cursor: "more" } });
    });
    await page.goto(W("/deals"));
    await page.getByText(/200\+/).first().waitFor();
    await page.getByRole("region", { name: /^Lead, \d+\+ deals/ }).waitFor();
    const header = await page.getByRole("region", { name: /^Lead,/ }).locator("header").innerText();
    assert(/\d\+/.test(header.split("\n")[1] ?? header) && /\+ ·/.test(header.replace(/\n/g, " ")), `column header doesn't mark totals as partial: ${JSON.stringify(header)}`);
  });

  await check("board: stage totals are shown per currency, never summed across currencies", async () => {
    await page.route("**/deals?*limit=200*", async (r) => {
      const res = await r.fetch();
      const json = await res.json();
      let flipped = false;
      const items = json.items.map((d) => {
        if (!flipped && d.stage_name === "Lead") {
          flipped = true;
          return { ...d, currency: "EUR" };
        }
        return d;
      });
      await r.fulfill({ response: res, json: { ...json, items } });
    });
    await page.goto(W("/deals"));
    const header = page.getByRole("region", { name: /^Lead, 2 deals/ }).locator("header");
    await header.waitFor();
    const text = await header.innerText();
    assert(/€/.test(text) && /\$/.test(text) && / \+ /.test(text), `Lead totals: ${JSON.stringify(text)}`);
  });

  await check("board: deal cards are list items containing the draggable, not list items with role=button", async () => {
    await go("/deals");
    const roles = await page.evaluate(() => [...document.querySelectorAll("main ul > li")].map((li) => li.getAttribute("role")));
    assert(roles.length > 0 && roles.every((r) => r === null), `li roles: ${JSON.stringify([...new Set(roles)])}`);
  });

  // ================================================================ Settings behaviour

  await check("csv import: switching People/Companies keeps the chosen file and re-matches its columns", async () => {
    await go("/settings");
    const c = card("Import from CSV");
    await c.getByLabel("CSV file").setInputFiles({ name: "t.csv", mimeType: "text/csv", buffer: Buffer.from("First Name,Email,Company\nRe,re@pick.test,Pick Co\n") });
    await c.getByText("1 rows found").waitFor();
    await c.getByLabel("Import", { exact: true }).selectOption("companies");
    await c.getByText("1 rows found").waitFor();
    assert((await c.locator("label select").nth(2).inputValue()) === "name", "columns weren't re-matched for companies");
    await c.getByLabel("Import", { exact: true }).selectOption("people");
    await c.getByRole("button", { name: /Import 1 rows/ }).click();
    await c.getByText("Imported 1 people.").waitFor();
    // The same file can be chosen again straight away.
    await c.getByLabel("CSV file").setInputFiles({ name: "t.csv", mimeType: "text/csv", buffer: Buffer.from("First Name,Email,Company\nRe,re@pick.test,Pick Co\n") });
    await c.getByText("1 rows found").waitFor();
  });

  await check("csv import: an unusable file gets an inline message, not a browser alert", async () => {
    let alerts = 0;
    const onDialog = (d) => {
      alerts++;
      d.dismiss().catch(() => {});
    };
    page.on("dialog", onDialog);
    await go("/settings");
    const c = card("Import from CSV");
    await c.getByLabel("CSV file").setInputFiles({ name: "empty.csv", mimeType: "text/csv", buffer: Buffer.from("First Name,Email\n") });
    await c.getByText(/no rows to import/).waitFor();
    page.off("dialog", onDialog);
    assert(alerts === 0, "a native alert was used");
  });

  await check("secrets: a new API key can be copied and then dismissed from the page", async () => {
    await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(BASE).origin }).catch(() => {});
    await go("/settings");
    const c = card("API keys");
    await c.getByLabel("Key name").fill("Regression key");
    await c.getByRole("button", { name: "Create key" }).click();
    const key = await c.getByLabel("New API key").inputValue();
    assert(key.startsWith("crm_"), "no key shown");
    await c.getByRole("button", { name: "Copy" }).click();
    await page.getByRole("status").filter({ hasText: /Key copied|Couldn't copy/ }).first().waitFor();
    await c.getByRole("button", { name: "Done" }).click();
    await c.getByLabel("New API key").waitFor({ state: "detached" });
    assert(!(await page.content()).includes(key), "the key is still in the page");
  });

  await check("confirmations: deleting a custom field and revoking a key ask first, in-app (no native confirm)", async () => {
    let native = 0;
    const onDialog = (d) => {
      native++;
      d.dismiss().catch(() => {});
    };
    page.on("dialog", onDialog);
    await go("/settings");
    const fields = card("Custom fields");
    await fields.getByRole("listitem").filter({ hasText: "VIP" }).getByRole("button", { name: "Delete" }).click();
    const confirm = page.getByRole("dialog", { name: /Delete the "VIP" field/ });
    await confirm.waitFor();
    assert((await activeElement()).label === "Cancel", "the safe choice isn't focused by default");
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await confirm.waitFor({ state: "hidden" });
    await fields.getByRole("listitem").filter({ hasText: "VIP" }).waitFor();
    const keys = card("API keys");
    await keys.getByRole("button", { name: "Revoke" }).first().click();
    const revoke = page.getByRole("dialog", { name: /^Revoke / });
    await revoke.waitFor();
    await revoke.getByRole("button", { name: "Revoke key" }).click();
    await keys.getByText("No API keys yet.").waitFor();
    page.off("dialog", onDialog);
    assert(native === 0, "window.confirm was used");
  });

  await check("confirmations: merging duplicates asks first and only the clicked row shows progress", async () => {
    await apiCall("POST", "/people", { first_name: "hank", last_name: "scorpio", company_id: ids.co });
    await go("/settings");
    const dups = card("Duplicates");
    await dups.getByRole("button", { name: "Merge into first" }).first().click();
    const confirm = page.getByRole("dialog", { name: "Merge these two records?" });
    await confirm.waitFor();
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await dups.getByRole("button", { name: "Merge into first" }).first().waitFor();
    await dups.getByRole("button", { name: "Merge into first" }).first().click();
    await confirm.getByRole("button", { name: "Merge", exact: true }).click();
    await dups.getByText("No likely duplicates found.").waitFor();
  });

  await check("dashboard: the pipeline filter (when there are several) starts on a real 'All pipelines' option", async () => {
    await page.route("**/api/w/*/pipelines", async (r) => {
      const res = await r.fetch();
      const json = await res.json();
      await r.fulfill({ response: res, json: { items: [...json.items, { ...json.items[0], id: "01ARZ3NDEKTSV4RRFFQ69G5FAV", name: "Renewals" }] } });
    });
    await page.goto(W("/dashboard"));
    const select = page.getByLabel("Pipeline", { exact: true });
    await select.waitFor();
    assert((await select.inputValue()) === "", "a pipeline looks selected although none is applied");
    assert((await select.locator("option").first().innerText()) === "All pipelines", "no 'All pipelines' option");
    requests = [];
    await select.selectOption({ label: "Sales" });
    await sleep(500);
    assert(requests.some((r) => /dashboard\?.*pipeline_id=/.test(r.url)), "choosing the first pipeline didn't filter");
  });

  await check("rewind: owner sees the card, a future time is refused in the browser, and the server's reason is shown", async () => {
    await go("/settings");
    const c = card("Rewind workspace");
    await c.waitFor();
    assert(/live/.test(await c.innerText()) && /not\s+removed/.test(await c.innerText()), "the card doesn't explain what a rewind does");
    const input = c.getByLabel("Go back to");
    assert((await input.getAttribute("type")) === "datetime-local" && (await input.getAttribute("min")) && (await input.getAttribute("max")), "not a bounded datetime-local input");
    const local = (ms) =>
      page.evaluate((ms) => {
        const d = new Date(Date.now() + ms);
        const p = (n) => String(n).padStart(2, "0");
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
      }, ms);
    requests = [];
    await c.getByRole("button", { name: "Rewind…" }).click();
    await c.getByText("Choose the date and time to go back to.").waitFor();
    await input.fill(await local(86400000));
    await c.getByRole("button", { name: "Rewind…" }).click();
    await c.getByText("Choose a time in the past.").waitFor();
    await input.fill(await local(-40 * 86400000));
    await c.getByRole("button", { name: "Rewind…" }).click();
    await c.getByText(/30 days at most/).waitFor();
    assert(!requests.some((r) => /\/rewind/.test(r.url)), "an invalid time was sent to the server");
    // A valid time needs the workspace name typed; then whatever the server answers is shown.
    await input.fill(await local(-3600000));
    await c.getByRole("button", { name: "Rewind…" }).click();
    const dialog = page.getByRole("dialog", { name: "Rewind workspace" });
    await dialog.waitFor();
    assert(await dialog.getByRole("button", { name: "Rewind workspace" }).isDisabled(), "confirm is enabled before the name is typed");
    await dialog.getByRole("textbox").fill("Regression Co");
    const [response] = await Promise.all([page.waitForResponse((r) => /\/rewind$/.test(r.url())), dialog.getByRole("button", { name: "Rewind workspace" }).click()]);
    const sent = JSON.parse(response.request().postData());
    assert(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/.test(sent.to) && sent.confirm_name === "Regression Co", `request body: ${JSON.stringify(sent)}`);
    if (response.ok()) {
      // Where the platform can rewind: the undo bookmark is offered, with Copy and Undo.
      await c.getByLabel("Undo bookmark").waitFor();
      await c.getByRole("button", { name: "Undo rewind" }).waitFor();
    } else {
      const detail = (await response.json()).detail;
      assert(detail, "error response has no detail");
      await dialog.getByText(detail).waitFor();
    }
  });

  await check("rewind: a successful rewind shows the undo bookmark with Copy, and Undo asks for confirmation", async () => {
    await page.route("**/api/w/*/rewind", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, undo_bookmark: "bookmark-abc123" }) }));
    await go("/settings");
    const c = card("Rewind workspace");
    await c.getByLabel("Go back to").fill(
      await page.evaluate(() => {
        const d = new Date(Date.now() - 7200000);
        const p = (n) => String(n).padStart(2, "0");
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
      }),
    );
    await c.getByRole("button", { name: "Rewind…" }).click();
    const dialog = page.getByRole("dialog", { name: "Rewind workspace" });
    await dialog.getByRole("textbox").fill("Regression Co");
    await dialog.getByRole("button", { name: "Rewind workspace" }).click();
    assert((await c.getByLabel("Undo bookmark").inputValue()) === "bookmark-abc123", "bookmark not shown");
    await c.getByRole("button", { name: "Copy" }).waitFor();
    await c.getByRole("button", { name: "Undo rewind" }).click();
    const undo = page.getByRole("dialog", { name: "Undo the rewind" });
    await undo.getByRole("textbox").fill("Regression Co");
    const [request] = await Promise.all([page.waitForRequest((r) => /\/rewind$/.test(r.url())), undo.getByRole("button", { name: "Undo rewind" }).click()]);
    const body = JSON.parse(request.postData());
    assert(body.bookmark === "bookmark-abc123" && body.confirm_name === "Regression Co" && !("to" in body), `undo body: ${JSON.stringify(body)}`);
  });

  // ---------------------------------------------------------------- summary
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} regression checks passed`);
  if (failed.length) {
    console.log("FAILED:\n" + failed.map((f) => "  - " + f.name).join("\n"));
    process.exitCode = 1;
  }
  await browser.close();
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
