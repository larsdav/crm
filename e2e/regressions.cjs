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
  // A minimal React DevTools hook: after each commit, note which deal-card bodies re-rendered
  // (their props object changed). Lets the board check prove a drag doesn't re-render every card.
  await ctx.addInitScript(() => {
    const seen = new WeakMap();
    window.__cards = { on: false, rerendered: new Set() };
    window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
      supportsFiber: true,
      isDisabled: false,
      renderers: new Map(),
      inject() {
        return 1;
      },
      checkDCE() {},
      onScheduleFiberRoot() {},
      onCommitFiberUnmount() {},
      onPostCommitFiberRoot() {},
      onCommitFiberRoot(_id, root) {
        const stack = [root.current];
        while (stack.length) {
          const f = stack.pop();
          const id = typeof f.type === "string" && f.memoizedProps ? f.memoizedProps["data-deal-body"] : undefined;
          if (id) {
            const prev = seen.get(f.stateNode);
            if (window.__cards.on && prev && prev !== f.memoizedProps) window.__cards.rerendered.add(id);
            seen.set(f.stateNode, f.memoizedProps);
          }
          if (f.sibling) stack.push(f.sibling);
          if (f.child) stack.push(f.child);
        }
      },
    };
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);

  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  let requests = [];
  page.on("request", (r) => {
    if (r.url().includes("/api/")) requests.push({ method: r.method(), url: r.url().replace(BASE, ""), body: r.postData() });
  });

  const results = [];
  /** The suite signs in as one user and is fast enough to hit the API's per-user rate limit (600/min). */
  const rateLimited = async () => /Too many requests|Slow down a little/.test(await page.locator("body").innerText().catch(() => ""));
  const check = async (name, fn) => {
    if (ONLY && !ONLY.test(name)) return;
    const errorsBefore = pageErrors.length;
    try {
      await page.setViewportSize(DESKTOP);
      try {
        await fn();
      } catch (e) {
        if (!(await rateLimited())) throw e;
        // Not this check's fault: wait for the rate-limit window to pass, then run it once more.
        console.log(`  (rate-limited during "${name}"; waiting 60s and retrying)`);
        await page.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
        for (let i = 0; i < 3 && (await page.locator("dialog[open]").count()); i++) await page.keyboard.press("Escape");
        await sleep(61_000);
        await fn();
      }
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
  /** Settings shows one section at a time (?section=…); open one. */
  const settings = (section) => go(`/settings?section=${section}`);

  // ---------------------------------------------------------------- sign up + seed
  // "/" is the public landing page for signed-out visitors; sign in from /login.
  await page.goto(BASE + "/login");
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
  await page.getByRole("heading", { name: "Today", exact: true }).waitFor();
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
    ids = { co: co.id, hank: hank.id, bill: bill.id, deal: deals[0].id, deals: deals.map((d) => d.id), report: report.id };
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
    await settings("workspace");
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
    ["Settings (Data section)", "/settings?section=data"],
    ["Settings (Customise section)", "/settings?section=customise"],
    ["Find companies", "/find"],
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
    ["Settings members", "/settings?section=people", "**/members", "Couldn't load members"],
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
    await page.getByRole("dialog", { name: /^Delete Globex Corporation/ }).getByRole("button", { name: "Delete company" }).click();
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
    ["Settings", "/settings?section=people", null],
  ]) {
    await check(`skeleton: ${name} shows a layout-shaped placeholder while the API is slow`, async () => {
      await go(typeof path === "function" ? path() : path); // warm the route chunk
      await delayApi(1500);
      await page.goto(W(typeof path === "function" ? path() : path));
      await page.locator("main [data-skeleton]").first().waitFor({ timeout: 1400 });
      // Placeholders are [data-skeleton] blocks made of [data-skeleton-bar] pieces.
      const count = await page.locator("main :is([data-skeleton], [data-skeleton-bar])").count();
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
    await settings("data");
    await delayApi(1500, "**/backups");
    await page.goto(W("/settings?section=data"));
    await card("Backups").waitFor();
    await sleep(500);
    assert(!/first backup runs tonight/.test(await card("Backups").innerText()), "empty message shown while loading");
    assert((await card("Backups").locator("[data-skeleton]").count()) > 0, "no placeholder while loading");
  });

  // ================================================================ 3. Forms

  await check("alignment: buttons sit on the same line as their input (within 2px)", async () => {
    await page.setViewportSize({ width: 1280, height: 6000 });
    const sections = {
      workspace: [["Workspace", () => card("Workspace").getByLabel("Name"), () => card("Workspace").getByRole("button", { name: "Save" })]],
      people: [
        ["Members invite", () => card("Members").getByLabel("Invite by email"), () => card("Members").getByRole("button", { name: "Invite" })],
        ["Members role", () => card("Members").getByLabel("Invite by email"), () => card("Members").getByLabel("Role", { exact: true })],
      ],
      customise: [
        ["Custom objects", () => card("Custom objects").getByLabel("Name (one)"), () => card("Custom objects").getByRole("button", { name: "Add object" })],
        ["Custom fields", () => card("Custom fields").getByLabel("Label"), () => card("Custom fields").getByRole("button", { name: "Add field" })],
        ["Price book", () => card("Price book").getByLabel("Product"), () => card("Price book").getByRole("button", { name: "Add product" })],
      ],
      data: [["Import from CSV", () => card("Import from CSV").getByLabel("Import", { exact: true }), () => card("Import from CSV").getByLabel("CSV file")]],
      integrations: [["API keys", () => card("API keys").getByLabel("Key name"), () => card("API keys").getByRole("button", { name: "Create key" })]],
      account: [["Your account", () => card("Your account").getByLabel("Display name"), () => card("Your account").getByRole("button", { name: "Save" }).first()]],
    };
    const off = [];
    for (const [section, pairs] of Object.entries(sections)) {
      await settings(section);
      for (const [name, a, b] of pairs) {
        const [x, y] = [await box(a()), await box(b())];
        if (Math.abs(x.y - y.y) > 2 || Math.abs(x.height - y.height) > 2) off.push(`${name}: y ${x.y} vs ${y.y}, height ${x.height} vs ${y.height}`);
      }
    }
    assert(!off.length, off.join("; "));
  });

  await check("alignment: a validation error under a field doesn't push its button out of line", async () => {
    await page.setViewportSize({ width: 1280, height: 6000 });
    await settings("people");
    const members = card("Members");
    await members.getByLabel("Invite by email").fill("not-an-email");
    await members.getByRole("button", { name: "Invite" }).click();
    await members.getByText(/Enter an email address/).waitFor();
    const [x, y] = [await box(members.getByLabel("Invite by email")), await box(members.getByRole("button", { name: "Invite" }))];
    assert(Math.abs(x.y - y.y) <= 2, `input y=${x.y}, button y=${y.y}`);
  });

  await check("control sizes: height overrides apply (compact select 32px, file inputs 36px)", async () => {
    await page.setViewportSize({ width: 1280, height: 6000 });
    await settings("data");
    const compact = await box(card("Duplicates").getByLabel("Record type"));
    assert(Math.abs(compact.height - 32) <= 1, `Duplicates select is ${compact.height}px tall`);
    const file = await box(card("Import from CSV").getByLabel("CSV file"));
    assert(Math.abs(file.height - 36) <= 1, `CSV file input is ${file.height}px tall`);
    const hubspot = await box(card("Switch from another CRM").locator("input[type=file]").first());
    assert(Math.abs(hubspot.height - 36) <= 1, `CRM file input is ${hubspot.height}px tall`);
  });

  await check("selects: the selected label fits (not clipped) on Settings, Tasks and Reports", async () => {
    const clipped = [];
    const sections = ["workspace", "people", "data", "customise", "integrations", "account"].map((x) => `/settings?section=${x}`);
    for (const path of [...sections, "/tasks", "/reports"]) {
      await page.setViewportSize({ width: 1280, height: path.startsWith("/settings") ? 6000 : 800 });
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
    await settings("account");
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
    const header = page.getByRole("region", { name: /^Lead, \d+ deals?/ }).locator("header");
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
    await settings("data");
    const c = card("Import from CSV");
    await c.getByLabel("CSV file").setInputFiles({ name: "t.csv", mimeType: "text/csv", buffer: Buffer.from("First Name,Email,Company\nRe,re@pick.test,Pick Co\n") });
    await c.getByText("1 rows found").waitFor();
    await c.getByLabel("Import", { exact: true }).selectOption("companies");
    await c.getByText("1 rows found").waitFor();
    assert((await c.locator("label select").nth(2).inputValue()) === "name", "columns weren't re-matched for companies");
    await c.getByLabel("Import", { exact: true }).selectOption("people");
    await c.getByRole("button", { name: /Import 1 rows/ }).click();
    await c.getByText(/^Imported 1 new people/).waitFor();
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
    await settings("data");
    const c = card("Import from CSV");
    await c.getByLabel("CSV file").setInputFiles({ name: "empty.csv", mimeType: "text/csv", buffer: Buffer.from("First Name,Email\n") });
    await c.getByText(/no rows to import/).waitFor();
    page.off("dialog", onDialog);
    assert(alerts === 0, "a native alert was used");
  });

  await check("secrets: a new API key can be copied and then dismissed from the page", async () => {
    await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(BASE).origin }).catch(() => {});
    await settings("integrations");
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
    await settings("customise");
    const fields = card("Custom fields");
    await fields.getByRole("listitem").filter({ hasText: "VIP" }).getByRole("button", { name: "Delete" }).click();
    const confirm = page.getByRole("dialog", { name: /Delete the "VIP" field/ });
    await confirm.waitFor();
    assert((await activeElement()).label === "Cancel", "the safe choice isn't focused by default");
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await confirm.waitFor({ state: "hidden" });
    await fields.getByRole("listitem").filter({ hasText: "VIP" }).waitFor();
    await page.getByRole("tab", { name: "Integrations" }).click();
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
    await settings("data");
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
    await settings("data");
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
    await settings("data");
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

  // ================================================================ Follow-up items

  // ---- 1. Record delete asks first, and still offers Undo
  await check("record delete: asks in-app first; Cancel keeps the record, Delete removes it with an Undo", async () => {
    let native = 0;
    const onDialog = (d) => {
      native++;
      d.dismiss().catch(() => {});
    };
    page.on("dialog", onDialog);
    try {
      const co = await apiCall("POST", "/companies", { name: "Delete Me Co" });
      await go(`/companies/${co.id}`);
      requests = [];
      await page.getByRole("button", { name: "Delete company" }).click();
      const dialog = page.getByRole("dialog", { name: "Delete Delete Me Co?" });
      await dialog.waitFor();
      assert((await activeElement()).label === "Cancel", "the safe choice isn't focused by default");
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await dialog.waitFor({ state: "hidden" });
      assert(!requests.some((r) => r.method === "DELETE"), "Cancel still deleted the record");
      await page.getByRole("button", { name: "Delete company" }).click();
      await dialog.getByRole("button", { name: "Delete company" }).click();
      await page.waitForURL(/\/companies$/);
      await page.getByRole("status").filter({ hasText: "Company deleted" }).getByRole("button", { name: "Undo" }).click();
      await page.getByRole("heading", { name: "Delete Me Co" }).waitFor();
      assert(native === 0, "a native confirm() was used");
    } finally {
      page.off("dialog", onDialog);
    }
  });

  // ---- 2. Virtualised board and tasks; memoised deal cards
  await check("board: a long stage renders only the cards in view, and scrolling reveals the rest", async () => {
    let leadTotal = 0;
    await page.route("**/deals?*limit=200*", async (r) => {
      const res = await r.fetch();
      const json = await res.json();
      const lead = json.items.find((d) => d.stage_name === "Lead");
      leadTotal = json.items.filter((d) => d.stage_name === "Lead").length + 150;
      const extra = Array.from({ length: 150 }, (_, i) => ({ ...lead, id: `01VIRTUAL${String(i).padStart(17, "0")}`, name: `Bulk deal ${i}`, version: 1 }));
      await r.fulfill({ response: res, json: { ...json, items: [...json.items, ...extra] } });
    });
    await page.goto(W("/deals"));
    const lead = page.getByRole("region", { name: /^Lead, \d+ deals/ });
    await lead.waitFor();
    const rendered = await lead.locator("li").count();
    assert(rendered > 0 && rendered < 40, `${rendered} of ${leadTotal} Lead cards are in the page`);
    const setsize = await lead.locator("li").first().getAttribute("aria-setsize");
    assert(setsize === String(leadTotal), `aria-setsize is ${setsize}, expected ${leadTotal}`);
    await lead.locator("ul").evaluate((ul) => (ul.parentElement.scrollTop = ul.parentElement.scrollHeight));
    await lead.getByText("Bulk deal 149").waitFor();
  });

  await check("board: keyboard drag still works and is announced; only the moved card re-renders", async () => {
    await go("/deals");
    const before = {};
    for (const name of ["Qualified", "Proposal"]) before[name] = Number((await page.getByRole("region", { name: new RegExp(`^${name}, `) }).getAttribute("aria-label")).match(/(\d+) deals/)[1]);
    const cards = await page.locator("[data-deal-body]").count();
    assert(cards >= 3, `only ${cards} cards on the board`);
    const moving = ids.deals[1];
    await page.evaluate(() => {
      window.__cards.rerendered = new Set();
      window.__cards.on = true;
    });
    // dnd-kit's live region: record every announcement (each one replaces the last).
    await page.evaluate(() => {
      const region = document.querySelector("[id^=DndLiveRegion]");
      window.__announced = [];
      new MutationObserver(() => window.__announced.push(region.textContent)).observe(region, { childList: true, characterData: true, subtree: true });
    });
    const announced = (re) => page.waitForFunction((src) => window.__announced.some((t) => new RegExp(src).test(t)), re.source);
    const card = page.getByRole("button").filter({ hasText: "Deal 1 with" }).first();
    await card.focus();
    await page.keyboard.press("Space");
    await announced(/^Picked up Deal 1 .*\. Over Qualified\. Use the left and right arrow keys/);
    await page.keyboard.press("ArrowRight");
    await announced(/^Over Proposal\.$/);
    await page.keyboard.press("Space");
    await announced(/^Moved Deal 1 .* to Proposal\.$/);
    await page.getByRole("region", { name: new RegExp(`^Proposal, ${before.Proposal + 1} deals`) }).waitFor();
    await page.getByRole("region", { name: new RegExp(`^Qualified, ${before.Qualified - 1} deals`) }).waitFor();
    await page.waitForLoadState("networkidle");
    await sleep(500);
    const rerendered = await page.evaluate(() => {
      window.__cards.on = false;
      return [...window.__cards.rerendered];
    });
    const others = rerendered.filter((id) => id !== moving);
    assert(!others.length, `${others.length} other card(s) re-rendered during the drag: ${others.join(", ")}`);
    // Put it back for later checks.
    await apiCall("PATCH", `/deals/${moving}`, { stage_id: (await apiCall("GET", "/pipelines")).items[0].stages[1].id }).catch(() => {});
  });

  await check("tasks: a long list renders only the rows in view, and scrolling reveals the rest", async () => {
    await page.route("**/api/w/*/tasks?*", async (r) => {
      if (r.request().method() !== "GET" || !/status=open/.test(r.request().url())) return r.continue();
      const now = Date.now();
      const items = Array.from({ length: 300 }, (_, i) => ({ id: `01TASKS${String(i).padStart(19, "0")}`, version: 1, title: `Bulk task ${i}`, due_at: now + i * 60000, done_at: null, created_at: now, updated_at: now }));
      await r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items, next_cursor: null }) });
    });
    await page.goto(W("/tasks"));
    await page.getByText("Bulk task 0", { exact: true }).waitFor();
    const rendered = await page.locator("main ul > li").count();
    assert(rendered > 0 && rendered < 60, `${rendered} of 300 task rows are in the page`);
    assert((await page.locator("main ul > li").first().getAttribute("aria-setsize")) === "300", "rows don't say how many there are");
    await page.locator("main").evaluate((m) => (m.scrollTop = m.scrollHeight));
    await page.getByText("Bulk task 299", { exact: true }).waitFor();
    // Rows sit in order, without overlapping.
    const boxes = await page.locator("main ul > li").evaluateAll((els) => els.map((e) => e.getBoundingClientRect()).map((b) => [b.top, b.bottom]));
    boxes.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < boxes.length; i++) assert(boxes[i][0] >= boxes[i - 1][1] - 1, "task rows overlap");
  });

  // ---- 3. CSV parsing in a worker
  await check("csv: files are parsed in a Web Worker (Settings import and the CRM switch wizard)", async () => {
    const workers = [];
    const onWorker = (w) => workers.push(w.url());
    page.on("worker", onWorker);
    try {
      await settings("data");
      await card("Import from CSV").getByLabel("CSV file").setInputFiles({ name: "w.csv", mimeType: "text/csv", buffer: Buffer.from("First Name,Email\nWorker,worker@pick.test\n") });
      await card("Import from CSV").getByText("1 rows found").waitFor();
      assert(workers.some((u) => /csv\.worker/.test(u)), `no CSV worker started (workers: ${JSON.stringify(workers)})`);
      const n = workers.length;
      const wizard = card("Switch from another CRM");
      await wizard.getByLabel(/^Companies/).setInputFiles({ name: "c.csv", mimeType: "text/csv", buffer: Buffer.from("Record ID,Company name\n1,Worker Co\n") });
      await wizard.getByText(/Recognised:/).waitFor();
      assert(workers.length > n && /csv\.worker/.test(workers[workers.length - 1]), "the wizard didn't parse in a worker");
    } finally {
      page.off("worker", onWorker);
    }
  });

  await check("csv: if the worker can't start, parsing falls back to the page (and errors stay inline)", async () => {
    await page.route("**/csv.worker*", (r) => r.abort());
    await settings("data");
    const c = card("Import from CSV");
    await c.getByLabel("CSV file").setInputFiles({ name: "f.csv", mimeType: "text/csv", buffer: Buffer.from("First Name,Email\nFallback,fb@pick.test\nAgain,again@pick.test\n") });
    await c.getByText("2 rows found").waitFor();
    await c.getByLabel("CSV file").setInputFiles({ name: "empty.csv", mimeType: "text/csv", buffer: Buffer.from("First Name,Email\n") });
    await c.getByText(/no rows to import/).waitFor();
    const wizard = card("Switch from another CRM");
    await wizard.getByLabel(/^Companies/).setInputFiles({ name: "c.csv", mimeType: "text/csv", buffer: Buffer.from("Record ID,Company name\n1,Fallback Co\n") });
    await wizard.getByText(/Recognised:/).waitFor();
  });

  // ---- 4. Settings sections
  await check("settings: opens one section (tabs), loads only its cards, and keeps the section in the URL", async () => {
    // Keep the pointer off the sidebar: hovering a link there preloads that page's data.
    await page.mouse.move(DESKTOP.width - 10, DESKTOP.height - 10);
    requests = [];
    await go("/settings");
    const tablist = page.getByRole("tablist", { name: "Settings sections" });
    await tablist.waitFor();
    const selected = tablist.getByRole("tab", { selected: true });
    assert((await selected.innerText()) === "Workspace", `default section is ${await selected.innerText()}`);
    const panel = page.getByRole("tabpanel");
    assert((await panel.getAttribute("aria-labelledby")) === (await selected.getAttribute("id")), "panel isn't labelled by its tab");
    assert((await selected.getAttribute("aria-controls")) === (await panel.getAttribute("id")), "tab doesn't control the panel");
    // (/members and /pipelines are warmed app-wide for the New record dialog, so they aren't listed.)
    const cardEndpoints = /\/(backups|exports|api-keys|webhooks|automations|products|quote-settings|email-settings|duplicates)(\?|$)|\/auth\/passkeys/;
    const early = requests.filter((r) => r.method === "GET" && cardEndpoints.test(r.url)).map((r) => r.url.replace(/^.*\/api/, ""));
    assert(!early.length, `the Workspace section fetched other sections' data: ${early.join(", ")}`);
    // Arrow keys move between tabs and open them; only the active tab is in the tab order.
    await selected.focus();
    requests = [];
    await page.keyboard.press("ArrowDown");
    await page.getByRole("tab", { name: "People & access", selected: true }).waitFor();
    assert((await activeElement()).label === "People & access", "focus didn't follow the arrow key");
    assert(/[?&]section=people/.test(page.url()), `URL is ${page.url()}`);
    await card("Members").waitFor();
    assert((await tablist.locator('[role=tab][tabindex="0"]').count()) === 1, "more than one tab is in the tab order");
    await page.keyboard.press("End");
    await page.getByRole("tab", { name: "Your account", selected: true }).waitFor();
    // A link or reload opens the same section.
    await page.goto(W("/settings?section=data"));
    await page.getByRole("tab", { name: "Data", selected: true }).waitFor();
    await card("Backups").waitFor();
    assert((await card("Members").count()) === 0, "another section's cards are mounted");
    await page.reload();
    await page.getByRole("tab", { name: "Data", selected: true }).waitFor();
    // Unknown sections fall back to the first one.
    await page.goto(W("/settings?section=nope"));
    await page.getByRole("tab", { name: "Workspace", selected: true }).waitFor();
  });

  // ---- 5. Preloading data on hover
  await check("preload: hovering a nav link fetches the list's data; navigation doesn't wait for it", async () => {
    await go("");
    requests = [];
    await page.locator("#app-nav").getByRole("link", { name: "People", exact: true }).hover();
    await sleep(700);
    assert(requests.some((r) => r.method === "GET" && /\/people\?limit=100&sort=updated_desc$/.test(r.url)), `hover didn't warm the people list: ${requests.map((r) => r.url).join(", ")}`);
    // With the API slow, clicking still changes page at once (showing the placeholder).
    await delayApi(3000, "**/companies?*");
    const t0 = Date.now();
    await page.locator("#app-nav").getByRole("link", { name: "Companies", exact: true }).click();
    await page.getByRole("heading", { name: "Companies", level: 1 }).waitFor({ timeout: 2000 });
    const took = Date.now() - t0;
    assert(took < 1500, `navigation waited ${took}ms for data`);
    await page.locator("main [data-skeleton]").first().waitFor({ timeout: 1000 });
  });

  await check("preload: hovering a record link fetches that record", async () => {
    await go("/people");
    requests = [];
    await page.getByRole("link", { name: "Hank Scorpio" }).hover();
    await sleep(700);
    assert(requests.some((r) => r.method === "GET" && r.url.endsWith(`/people/${ids.hank}`)), "hover didn't warm the record");
    requests = [];
    await page.getByRole("link", { name: "Hank Scorpio" }).click();
    await page.getByRole("heading", { name: "Hank Scorpio" }).waitFor();
    await sleep(300);
    const again = requests.filter((r) => r.method === "GET" && r.url.endsWith(`/people/${ids.hank}`)).length;
    assert(again === 0, `the record was fetched ${again} more time(s) after the hover`);
  });

  // ---- 6. Production CSP
  await check("csp: the policy is sent on the page and on API responses", async () => {
    const html = await page.request.get(W("/deals"));
    const doc = html.headers()["content-security-policy"] ?? "";
    for (const d of ["default-src 'self'", "script-src 'self'", "style-src 'self'", "connect-src 'self'", "frame-ancestors 'none'", "object-src 'none'"]) {
      assert(doc.includes(d), `HTML CSP lacks ${d}: ${JSON.stringify(doc)}`);
    }
    assert(!/unsafe-inline|unsafe-eval/.test(doc), `HTML CSP allows unsafe-*: ${doc}`);
    assert(/text\/html/.test(html.headers()["content-type"] ?? ""), "not the HTML document");
    const api = await page.request.get(BASE + "/api/health");
    assert(/default-src 'none'/.test(api.headers()["content-security-policy"] ?? ""), `API CSP: ${api.headers()["content-security-policy"]}`);
    const asset = await page.request.get(BASE + (await page.evaluate(() => document.querySelector("script[type=module][src]")?.getAttribute("src"))));
    assert(asset.ok(), "couldn't fetch the app script");
  });

  await check("csp: no policy violations across the main pages, charts, board, dialogs, sign-in and the CSV worker", async () => {
    const violations = [];
    const cspCtx = await browser.newContext({ viewport: DESKTOP });
    await cspCtx.exposeBinding("__cspViolation", (_src, v) => violations.push(v));
    await cspCtx.addInitScript(() => {
      document.addEventListener("securitypolicyviolation", (e) => window.__cspViolation(`${e.violatedDirective} blocked ${e.blockedURI || "inline"} at ${e.sourceFile || location.pathname}:${e.lineNumber}`), true);
    });
    const p = await cspCtx.newPage();
    p.setDefaultTimeout(10000);
    p.on("console", (m) => /Content.Security.Policy|Refused to/i.test(m.text()) && violations.push(`console: ${m.text()}`));
    p.on("pageerror", (e) => /Content.Security.Policy|Refused to/i.test(e.message) && violations.push(`pageerror: ${e.message}`));
    p.on("worker", (w) => w.on("console", (m) => /Content.Security.Policy|Refused to/i.test(m.text()) && violations.push(`worker console: ${m.text()}`)));
    try {
      // Signed out: the sign-in page (with Turnstile, where the sandbox allows it).
      await p.goto(BASE + "/login");
      await p.getByLabel("Work email").waitFor();
      await sleep(800);
      await cspCtx.addCookies(await ctx.cookies());
      const visit = async (path, ready) => {
        await p.goto(W(path));
        await ready();
        await p.waitForLoadState("networkidle");
      };
      await visit("", () => p.getByRole("heading", { name: "Today", exact: true }).waitFor());
      await visit("/deals", () => p.getByRole("region", { name: /^Lead,/ }).waitFor());
      await visit("/deals?view=table", () => p.getByRole("columnheader", { name: "Stage" }).waitFor());
      await visit("/dashboard", () => p.getByRole("figure", { name: "Open pipeline by stage" }).waitFor());
      await p.getByRole("figure", { name: "Open pipeline by stage" }).getByRole("listitem").first().hover();
      await p.getByRole("tooltip").waitFor();
      await visit("/reports", () => p.getByRole("listitem", { name: /^Lead: / }).waitFor());
      await p.getByLabel("Group by").selectOption({ label: "Created" });
      await p.getByRole("figure", { name: "Over time" }).waitFor();
      await visit(`/people/${ids.hank}`, () => p.getByRole("heading", { name: "Hank Scorpio" }).waitFor());
      await p.getByRole("button", { name: /Send email/ }).click();
      await p.getByRole("dialog", { name: /^Email / }).waitFor();
      await p.keyboard.press("Escape");
      await p.keyboard.press("Control+k");
      await p.getByPlaceholder(/Search people/).fill("hank");
      await p.getByRole("option", { name: /Hank Scorpio/ }).first().waitFor();
      await p.keyboard.press("Escape");
      const quote = await apiCall("POST", "/quotes", { deal_id: ids.deal });
      await visit(`/quotes/${quote.id}`, () => p.getByRole("heading", { name: /^Q-\d+/ }).waitFor());
      await visit("/tasks", () => p.getByRole("heading", { name: "Tasks" }).waitFor());
      await visit("/find", () => p.getByRole("heading", { name: "Find companies" }).waitFor());
      await visit("/settings?section=data", () => p.getByRole("tab", { name: "Data", selected: true }).waitFor());
      const workerStarted = p.waitForEvent("worker", { timeout: 5000 });
      await p.locator("section", { has: p.getByRole("heading", { name: "Import from CSV", exact: true }) }).getByLabel("CSV file").setInputFiles({ name: "csp.csv", mimeType: "text/csv", buffer: Buffer.from("First Name\nCsp\n") });
      await p.getByText("1 rows found").waitFor();
      assert(/csv\.worker/.test((await workerStarted).url()), "the CSV worker didn't start");
      await visit("/settings?section=customise", () => p.getByRole("heading", { name: "Price book" }).waitFor());
      await sleep(500);
    } finally {
      await cspCtx.close();
    }
    assert(!violations.length, `CSP violations: ${[...new Set(violations)].join(" | ")}`);
  });

  // ---- 7. Inline selects and the sidebar's custom objects
  await check("inline select: arrow keys don't save each option; Enter saves once; a mouse pick saves at once", async () => {
    const deal = ids.deals[3];
    await go(`/deals/${deal}`);
    const patches = [];
    const onRequest = (r) => r.method() === "PATCH" && r.url().includes(`/deals/${deal}`) && patches.push(JSON.parse(r.postData()));
    page.on("request", onRequest);
    try {
      await page.getByRole("button", { name: /^Edit Stage/ }).click();
      const stage = page.getByLabel("Stage", { exact: true });
      await stage.waitFor();
      const start = await stage.inputValue();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowDown");
      await sleep(600);
      assert(patches.length === 0, `arrow keys saved ${patches.length} time(s)`);
      const chosen = await stage.inputValue();
      assert(chosen !== start, "arrow keys didn't change the choice");
      await page.keyboard.press("Enter");
      await page.getByRole("button", { name: /^Edit Stage/ }).waitFor();
      await sleep(400);
      assert(patches.length === 1 && patches[0].stage_id === chosen, `saves: ${JSON.stringify(patches)}`);
      // Escape after arrowing abandons the change.
      await page.getByRole("button", { name: /^Edit Currency/ }).click();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Escape");
      await sleep(400);
      assert(patches.length === 1, "Escape saved the change");
      // A pick from the list (no keyboard) saves straight away.
      await page.getByRole("button", { name: /^Edit Currency/ }).click();
      await page.getByLabel("Currency", { exact: true }).selectOption("EUR");
      await page.getByRole("button", { name: /^Edit Currency: EUR/ }).waitFor();
      assert(patches.length === 2 && patches[1].currency === "EUR", `saves: ${JSON.stringify(patches)}`);
      await page.getByRole("button", { name: /^Edit Currency/ }).click();
      await page.getByLabel("Currency", { exact: true }).selectOption("USD");
      await page.getByRole("button", { name: /^Edit Currency: USD/ }).waitFor();
    } finally {
      page.off("request", onRequest);
    }
  });

  await check("sidebar: the Custom group fades in without moving the links above it", async () => {
    const objects = await apiCall("GET", "/objects");
    if (!objects.items.length) await apiCall("POST", "/objects", { singular: "Ticket", plural: "Tickets", icon: "🎫", links: { companies: true, people: false, deals: false } });
    await delayApi(1500, "**/api/w/*/objects");
    await page.goto(W("/tasks"));
    const settingsLink = page.locator("#app-nav").getByRole("link", { name: "Settings" });
    await settingsLink.waitFor();
    assert((await page.locator("[data-nav-custom]").count()) === 0, "custom group was there before objects loaded");
    const before = await box(settingsLink);
    await page.locator("[data-nav-custom]").waitFor({ timeout: 5000 });
    const animation = await page.locator("[data-nav-custom]").evaluate((el) => getComputedStyle(el).animationName);
    assert(animation === "fade-in", `custom group animation is ${animation}`);
    const after = await box(settingsLink);
    assert(Math.abs(after.y - before.y) < 1, `Settings link moved from y=${before.y} to y=${after.y}`);
  });

  // ---- 8. Find companies, quote settings and quotes: errors and confirmations
  for (const [name, pattern, title] of [
    ["Find companies search", "**/directory/search*", "Couldn't search the directory"],
    ["Find companies filters", "**/directory/facets*", "Couldn't load the city and category filters"],
  ]) {
    await check(`error state: ${name} says the load failed and offers a retry`, async () => {
      await fail(pattern);
      await page.goto(W("/find"));
      const panel = errorPanel(title).first();
      await panel.waitFor({ timeout: 15000 });
      assert(/Server exploded/.test(await panel.innerText()), "error text missing the server's message");
      if (name.endsWith("search")) assert((await page.locator("main [data-skeleton]").count()) === 0, "a skeleton is still showing next to the error");
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await panel.getByRole("button", { name: "Try again" }).click();
      await panel.waitFor({ state: "detached", timeout: 15000 });
    });
  }

  await check("find companies: shows a table-shaped placeholder while searching", async () => {
    await go("/find");
    await delayApi(1500, "**/directory/search*");
    await page.goto(W("/find"));
    await page.locator("main [data-skeleton]").first().waitFor({ timeout: 1400 });
    assert((await page.locator("main :is([data-skeleton], [data-skeleton-bar])").count()) >= 8, "placeholder isn't shaped like the results");
  });

  for (const [name, pattern, title] of [
    ["Quote settings", "**/quote-settings", "Couldn't load quote settings"],
    ["Price book", "**/products?all=1", "Couldn't load the price book"],
  ]) {
    await check(`error state: ${name} says the load failed and offers a retry`, async () => {
      await fail(pattern);
      await page.goto(W("/settings?section=customise"));
      const panel = errorPanel(title).first();
      await panel.waitFor({ timeout: 15000 });
      assert(/Server exploded/.test(await panel.innerText()), "error text missing the server's message");
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await panel.getByRole("button", { name: "Try again" }).click();
      await panel.waitFor({ state: "detached", timeout: 15000 });
    });
  }

  await check("price book: deleting a product asks in-app (no native confirm) and a failed delete says why", async () => {
    let native = 0;
    const onDialog = (d) => {
      native++;
      d.dismiss().catch(() => {});
    };
    page.on("dialog", onDialog);
    try {
      await apiCall("POST", "/products", { name: "Confirm widget", sku: null, unit_price_minor: 1000, currency: "USD" });
      await settings("customise");
      const pb = card("Price book");
      const row = pb.getByRole("listitem").filter({ hasText: "Confirm widget" });
      await row.getByRole("button", { name: "Delete" }).click();
      const dialog = page.getByRole("dialog", { name: "Delete Confirm widget?" });
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await row.waitFor();
      await page.route("**/api/w/*/products/*", (r) =>
        r.request().method() === "DELETE" ? r.fulfill({ status: 500, contentType: "application/json", body: '{"detail":"Product delete exploded"}' }) : r.continue(),
      );
      await row.getByRole("button", { name: "Delete" }).click();
      await dialog.getByRole("button", { name: "Delete product" }).click();
      await page.getByRole("alert").filter({ hasText: "Product delete exploded" }).first().waitFor();
      assert(native === 0, "a native confirm() was used");
    } finally {
      page.off("dialog", onDialog);
    }
  });

  await check("quotes: a failed quote load offers a retry (not 'not found'); a failed New quote says why", async () => {
    const quote = await apiCall("POST", "/quotes", { deal_id: ids.deal });
    await fail(`**/api/w/*/quotes/${quote.id}`);
    await page.goto(W(`/quotes/${quote.id}`));
    const panel = errorPanel("Couldn't load this quote").first();
    await panel.waitFor({ timeout: 15000 });
    assert(!/Quote not found/.test(await page.locator("main").innerText()), "a 500 is shown as not found");
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await panel.getByRole("button", { name: "Try again" }).click();
    await page.getByRole("heading", { name: /^Q-\d+/ }).waitFor();
    // Deleting the draft asks in-app.
    await page.getByRole("button", { name: "Delete draft" }).click();
    await page.getByRole("dialog", { name: /^Delete draft Q-/ }).getByRole("button", { name: "Cancel" }).click();
    // The deal page's New quote.
    await go(`/deals/${ids.deal}`);
    await page.route("**/api/w/*/quotes", (r) =>
      r.request().method() === "POST" ? r.fulfill({ status: 500, contentType: "application/json", body: '{"detail":"Quote exploded"}' }) : r.continue(),
    );
    await page.locator("section", { has: page.getByRole("heading", { name: /^Quotes \(/ }) }).getByRole("button", { name: "New quote" }).click();
    await page.getByRole("alert").filter({ hasText: "Quote exploded" }).first().waitFor();
    assert(page.url().includes(`/deals/${ids.deal}`), "left the deal page although no quote was made");
  });

  // ---- 10. Money inputs
  /** The currency prefix shown inside a money input. */
  const prefixOf = (input) => input.evaluate((el) => el.parentElement.querySelector("span[aria-hidden]")?.textContent);
  const describedText = (input) =>
    input.evaluate((el) => (el.getAttribute("aria-describedby") ?? "").split(" ").map((id) => document.getElementById(id)?.textContent ?? "").join(" "));

  await check("money: the New deal amount shows $ and formats on blur (12500 → $12,500.00, saved as 1250000)", async () => {
    await go("/deals");
    await page.getByRole("button", { name: "New deal" }).click();
    const dialog = page.getByRole("dialog", { name: "New deal" });
    await dialog.getByLabel("Deal name").fill("Money deal");
    const amount = dialog.getByLabel("Amount");
    assert((await amount.getAttribute("type")) === "text" && (await amount.getAttribute("inputmode")) === "decimal", "amount isn't a decimal text input");
    assert((await prefixOf(amount)) === "$", `prefix is ${await prefixOf(amount)}`);
    assert(/US dollar/i.test(await describedText(amount)), `screen readers aren't told the currency: ${await describedText(amount)}`);
    await amount.pressSequentially("12500");
    await amount.press("Tab");
    assert((await amount.inputValue()) === "12,500.00", `shows ${await amount.inputValue()}`);
    const height = (await box(amount)).height;
    assert(Math.abs(height - 36) <= 1, `amount input is ${height}px tall`);
    // A minus sign is refused (amounts can't be negative).
    await amount.fill("-50");
    assert((await amount.inputValue()) === "50", `negative typed as ${await amount.inputValue()}`);
    await amount.fill("12500");
    const [req] = await Promise.all([page.waitForRequest((r) => r.method() === "POST" && /\/api\/w\/[^/]+\/deals$/.test(r.url())), dialog.getByRole("button", { name: "Create" }).click()]);
    const body = JSON.parse(req.postData());
    assert(body.amount_minor === 1250000, `sent amount_minor ${body.amount_minor}`);
    await page.getByRole("heading", { name: "Money deal" }).waitFor();
    ids.moneyDeal = new URL(page.url()).pathname.split("/").pop();
  });

  await check("money: inline amount accepts a pasted '$1,234.5' (saves 123450), clearing saves null, EUR deals show €", async () => {
    await go(`/deals/${ids.moneyDeal}`);
    const patches = [];
    const onRequest = (r) => r.method() === "PATCH" && r.url().includes(`/deals/${ids.moneyDeal}`) && patches.push(JSON.parse(r.postData()));
    page.on("request", onRequest);
    try {
      await page.getByRole("button", { name: /^Edit Amount: \$12,500\.00/ }).click();
      const amount = page.getByLabel("Amount", { exact: true });
      assert((await prefixOf(amount)) === "$", "no $ prefix in the inline editor");
      await amount.fill("$1,234.5");
      await amount.press("Enter");
      await page.getByRole("button", { name: /^Edit Amount: \$1,234\.50/ }).waitFor();
      assert(patches.at(-1)?.amount_minor === 123450, `saves: ${JSON.stringify(patches)}`);
      await page.getByRole("button", { name: /^Edit Amount/ }).click();
      assert((await amount.inputValue()) === "1,234.50", `editor opened with ${await amount.inputValue()}`);
      await amount.fill("");
      await amount.press("Enter");
      await page.getByRole("button", { name: /^Edit Amount: Add/ }).waitFor();
      assert(patches.at(-1)?.amount_minor === null, `clearing sent ${JSON.stringify(patches.at(-1))}`);
      assert(patches.length === 2, `${patches.length} saves`);
    } finally {
      page.off("request", onRequest);
    }
    const eur = await apiCall("POST", "/deals", { name: "Euro deal", amount_minor: 990000, currency: "EUR" });
    await go(`/deals/${eur.id}`);
    await page.getByRole("button", { name: /^Edit Amount: €9,900\.00/ }).click();
    const amount = page.getByLabel("Amount", { exact: true });
    assert((await prefixOf(amount)) === "€", `EUR prefix is ${await prefixOf(amount)}`);
    assert(/euro/i.test(await describedText(amount)), "screen readers aren't told it's euros");
    assert((await amount.inputValue()) === "9,900.00", `shows ${await amount.inputValue()}`);
    await page.keyboard.press("Escape");
  });

  await check("money: product prices and quote line prices format the same way, in their currency", async () => {
    await settings("customise");
    const pb = card("Price book");
    const price = pb.getByLabel("Unit price");
    assert((await prefixOf(price)) === "$", "no $ on the product price");
    await price.pressSequentially("1999.5");
    await price.press("Tab");
    assert((await price.inputValue()) === "1,999.50", `product price shows ${await price.inputValue()}`);
    await pb.getByLabel("Currency").selectOption("GBP");
    assert((await prefixOf(price)) === "£", `GBP prefix is ${await prefixOf(price)}`);
    await pb.getByLabel("Product").fill("Formatted widget");
    const [req] = await Promise.all([page.waitForRequest((r) => r.method() === "POST" && /\/products$/.test(r.url())), pb.getByRole("button", { name: "Add product" }).click()]);
    assert(JSON.parse(req.postData()).unit_price_minor === 199950, `sent ${req.postData()}`);
    await pb.getByRole("listitem").filter({ hasText: "Formatted widget" }).getByRole("button", { name: "Edit" }).click();
    const edit = page.getByRole("dialog").getByLabel("Unit price");
    assert((await edit.inputValue()) === "1,999.50" && (await prefixOf(edit)) === "£", `edit dialog shows ${await prefixOf(edit)}${await edit.inputValue()}`);
    await page.keyboard.press("Escape");

    const quote = await apiCall("POST", "/quotes", { deal_id: ids.deal });
    await go(`/quotes/${quote.id}`);
    await page.getByRole("button", { name: "+ Custom line" }).click();
    const line = page.getByLabel(/^Item \d+ unit price$/).last();
    assert((await prefixOf(line)) === "$", "no $ on the quote line price");
    await line.fill("2500");
    await line.press("Tab");
    assert((await line.inputValue()) === "2,500.00", `line price shows ${await line.inputValue()}`);
  });

  await check("money: a report's money filter accepts '$10,000' and sends 10000 (whole currency units)", async () => {
    await go("/reports");
    await page.getByRole("button", { name: "+ Add filter" }).click();
    await page.getByLabel("Filter field").selectOption({ label: "Amount" });
    const value = page.getByLabel("Value");
    assert((await prefixOf(value)) === "$", "no $ on the money filter");
    const run = page.waitForRequest((r) => /reports\/run/.test(r.url()) && JSON.parse(r.postData()).spec.filters.some((f) => f.value === 10000), { timeout: 5000 });
    await value.fill("$10,000");
    await run;
    await value.press("Tab");
    assert((await value.inputValue()) === "10,000.00", `filter shows ${await value.inputValue()}`);
  });

  // ---- 11. Pre-launch audit, batch E: page states, 404, titles, error reports
  await check("404: an unknown address shows a real not-found page and names the tab", async () => {
    await page.goto(`${BASE}/no-such-page-${Date.now()}`);
    await page.getByRole("heading", { name: "We couldn't find that page" }).waitFor();
    assert((await page.title()) === "Page not found · Clearline", `title is "${await page.title()}"`);
    await page.getByRole("link", { name: "Go to Clearline" }).waitFor();
  });

  await check("no access: a workspace you're not in explains itself and links to yours", async () => {
    await page.goto(`${BASE}/w/01J00000000000000000000SG1/people`);
    const panel = page.getByTestId("no-access");
    await panel.waitFor();
    assert(/don't have access/.test(await panel.innerText()), "no explanation");
    await panel.getByRole("link", { name: /^Open / }).first().click();
    await page.waitForURL(new RegExp(`/w/${wid}`));
  });

  await check("titles: each page names the browser tab, records by their name", async () => {
    for (const [path, title] of [["/people", "People"], ["/deals", "Deals"], ["/tasks", "Tasks"], ["/settings?section=account", "Settings"]]) {
      await go(path);
      await page.waitForFunction((t) => document.title === t, `${title} · Clearline`, { timeout: 5000 }).catch(() => {});
      assert((await page.title()) === `${title} · Clearline`, `${path}: title is "${await page.title()}"`);
    }
    const person = await apiCall("POST", "/people", { first_name: "Tabby", last_name: "Titled" });
    await go(`/people/${person.id}`);
    await page.waitForFunction(() => document.title.startsWith("Tabby Titled"), null, { timeout: 5000 });
    // Leaving the record puts the list's title back.
    await go("/people");
    await page.waitForFunction(() => document.title === "People · Clearline", null, { timeout: 5000 });
  });

  await check("public links: a failed load offers a retry; only a dead link says unavailable", async () => {
    await page.route("**/api/public/quotes/**", (r) => r.fulfill({ status: 503, contentType: "application/json", body: '{"detail":"Down"}' }));
    await page.goto(`${BASE}/q/${wid}/not-a-real-token-1234567890`);
    const alert = page.locator('[data-reason="offline"]');
    await alert.waitFor({ timeout: 15000 });
    assert(!/unavailable/i.test(await alert.innerText()), "an outage is shown as a dead link");
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await alert.getByRole("button", { name: "Try again" }).click();
    await page.locator('[data-reason="gone"]').waitFor({ timeout: 10000 });
    await page.getByRole("heading", { name: "Quote unavailable" }).waitFor();
  });

  await check("errors: an uncaught error in the browser is reported to the server", async () => {
    await go("/");
    const sent = page.waitForRequest((r) => r.url().endsWith("/api/client-errors") && r.method() === "POST", { timeout: 5000 });
    await page.evaluate(() => setTimeout(() => { throw new Error("e2e-probe uncaught"); }, 0));
    const req = await sent;
    const body = JSON.parse(req.postData());
    assert(body.kind === "error" && /e2e-probe/.test(body.message) && body.url.startsWith(`/w/${wid}`), `report was ${req.postData()}`);
    const res = await req.response();
    assert(res && res.status() === 204, `server answered ${res && res.status()}`);
    // This check threw on purpose: don't count it as the page's own error.
    pageErrors.splice(pageErrors.findIndex((m) => /e2e-probe/.test(m)), 1);
  });

  await check("bell: a failed notifications load says so and can retry", async () => {
    await fail("**/api/w/*/notifications");
    await go("/");
    await page.getByRole("button", { name: /^Notifications/ }).first().click();
    const panel = page.getByRole("alert").filter({ hasText: /Couldn.t load notifications/ }).first();
    await panel.waitFor({ timeout: 15000 });
    assert(!/all caught up/.test(await page.locator("body").innerText()), "a failed load says 'all caught up'");
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await panel.getByRole("button", { name: "Try again" }).click();
    await page.getByText(/all caught up|Mark all read/).first().waitFor();
    await page.keyboard.press("Escape");
  });

  await check("settings: booking links show a loading state, not 'No booking links yet'", async () => {
    await delayApi(2500, "**/api/w/*/booking-links");
    await page.goto(W("/settings?section=account"));
    const c = card("Meeting booking links");
    await c.waitFor();
    assert(!/No booking links yet/.test(await c.innerText()), "says there are none while loading");
  });

  await check("forms: a rejected booking link shows the problem under the field", async () => {
    await page.route("**/api/w/*/booking-links", (r) =>
      r.request().method() === "POST"
        ? r.fulfill({ status: 422, contentType: "application/json", body: JSON.stringify({ detail: "Invalid", errors: [{ path: "title", message: "Title is too long" }, { path: "timezone", message: "Unknown time zone" }] }) })
        : r.continue(),
    );
    await settings("account");
    await card("Meeting booking links").getByRole("button", { name: "New booking link" }).click();
    const dialog = page.getByRole("dialog");
    const title = dialog.getByLabel("Meeting title");
    await title.fill("Intro call");
    await dialog.getByRole("button", { name: "Create link" }).click();
    await dialog.getByText("Title is too long").waitFor();
    assert(/Title is too long/.test(await describedText(title)), "the error isn't tied to the field");
    await dialog.getByRole("alert").filter({ hasText: "Unknown time zone" }).waitFor();
    await page.keyboard.press("Escape");
  });

  await check("playbooks: a failed load shows an error and no Save (that would wipe them)", async () => {
    await fail("**/api/w/*/stage-playbooks");
    await page.goto(W("/settings?section=customise"));
    await errorPanel("Couldn't load stage playbooks").first().waitFor({ timeout: 15000 });
    assert((await page.getByRole("button", { name: "Save playbook" }).count()) === 0, "Save is offered without the saved playbooks");
  });

  await check("reports: a failed run offers Try again", async () => {
    await fail("**/api/w/*/reports/run");
    await page.goto(W("/reports"));
    const panel = errorPanel("Couldn't run this report").first();
    await panel.waitFor({ timeout: 15000 });
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await panel.getByRole("button", { name: "Try again" }).click();
    await panel.waitFor({ state: "detached" });
  });

  await check("deals: a board with nothing to show says why", async () => {
    await go("/deals?view=board&q=zzz-nothing-matches-this");
    const empty = page.getByTestId("board-empty");
    await empty.waitFor({ timeout: 10000 });
    assert(/No deals match/.test(await empty.innerText()), `says "${await empty.innerText()}"`);
  });

  // ---- 12. Pre-launch audit, batch F: files crawlers, browsers and security researchers ask for
  await check("launch files: robots, sitemap, security.txt, favicon.ico, PNG share image and icons are real files", async () => {
    const files = [
      ["/robots.txt", "text/plain", (t) => /Sitemap: https:\/\/crm\.predigg\.com\/sitemap\.xml/.test(t) && /Disallow: \//.test(t)],
      ["/sitemap.xml", "xml", (t) => t.includes("<urlset") && t.includes("/legal/privacy")],
      ["/.well-known/security.txt", "text/plain", (t) => /^Contact: mailto:security@predigg\.com$/m.test(t) && /^Expires: /m.test(t)],
      ["/favicon.ico", "image/", null],
      ["/og-image.png", "image/png", null],
      ["/apple-touch-icon.png", "image/png", null],
      ["/icon-512.png", "image/png", null],
    ];
    for (const [path, type, ok] of files) {
      const res = await page.request.get(`${BASE}${path}`);
      assert(res.status() === 200, `${path}: HTTP ${res.status()}`);
      const ct = res.headers()["content-type"] ?? "";
      assert(ct.includes(type), `${path}: served as ${ct} (the app's HTML?)`);
      if (ok) assert(ok(await res.text()), `${path}: unexpected content`);
    }
    await page.goto(`${BASE}/`);
    const og = await page.locator('meta[property="og:image"]').getAttribute("content");
    assert(og === "https://crm.predigg.com/og-image.png", `og:image is ${og}`);
    const manifest = await (await page.request.get(`${BASE}/manifest.webmanifest`)).json();
    assert(manifest.icons.some((i) => i.type === "image/png" && i.sizes === "512x512"), "no PNG icon in the manifest");
    // The legal pages name addresses we actually own.
    await page.goto(`${BASE}/legal/security`);
    await page.getByRole("link", { name: "security@predigg.com" }).first().waitFor();
    assert(!/clearlinecrm\.com/.test(await page.locator("body").innerText()), "an address on a domain we don't own is still shown");
  });

  // ---- 13. Pre-launch audit, batch G: long emails arrive cut short and load in full on demand
  await check("timeline: a cut-short email loads its full text on Show more", async () => {
    const full = `Start of a long email. ${"Lorem ipsum dolor sit amet. ".repeat(40)}THE VERY END`;
    const item = {
      id: "e2e-long-email",
      type: "email",
      subject: "A long thread",
      body: full.slice(0, 500),
      body_truncated: true,
      direction: "inbound",
      occurred_at: Date.now(),
      actor_id: null,
      source: "email",
      metadata: {},
      created_at: Date.now(),
      pinned: 0,
    };
    let fetched = 0;
    await page.route("**/api/w/*/people/*/timeline*", async (r) => {
      const res = await r.fetch();
      const json = await res.json();
      await r.fulfill({ response: res, json: { ...json, items: [item, ...json.items] } });
    });
    await page.route(`**/api/w/*/activities/${item.id}`, (r) => {
      fetched++;
      return r.fulfill({ json: { ...item, body: full, body_truncated: false, links: [] } });
    });
    try {
      await go(`/people/${ids.hank}`);
      const article = page.locator("article", { hasText: "A long thread" });
      await article.waitFor();
      assert(!(await article.innerText()).includes("THE VERY END"), "the end of the email showed before expanding");
      await article.getByRole("button", { name: "Show more" }).click();
      await article.getByText(/THE VERY END/).waitFor();
      assert(fetched === 1, `full email fetched ${fetched} times`);
      await article.getByRole("button", { name: "Show less" }).click();
      await article.getByRole("button", { name: "Show more" }).click();
      assert(fetched === 1, "the full email was fetched again");
    } finally {
      await page.unroute("**/api/w/*/people/*/timeline*");
      await page.unroute(`**/api/w/*/activities/${item.id}`);
    }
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
