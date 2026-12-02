// Browser smoke test of the main user journeys. Run against `npm run preview`:
//   npm run preview & npm run e2e
// Exits non-zero on the first failing step and saves a screenshot to E2E_OUT.
const { chromium } = require("playwright");
const OUT = process.env.E2E_OUT || require("node:os").tmpdir();
// Must match APP_URL's origin (http://localhost:5173 in dev): passkeys are bound to it.
const BASE = process.env.E2E_BASE || "http://localhost:5173";
(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
  const problems = [];
  page.on("console", (m) => { if (m.type() === "error" && !/challenges\.cloudflare\.com|turnstile/i.test(m.text())) problems.push("console: " + m.text()); });
  page.on("pageerror", (e) => problems.push("pageerror: " + e.message));
  /** Settings is split into sections (tabs); open one. */
  const openSettings = async (section) => {
    await page.getByRole("link", { name: "Settings" }).click();
    await page.getByRole("tab", { name: section }).click();
    await page.getByRole("tab", { name: section, selected: true }).waitFor();
  };
  const step = async (name, fn) => { try { await fn(); console.log("✓", name); } catch (e) { console.log("✗", name, e.message.split("\n")[0]); await page.screenshot({ path: `${OUT}/fail-${name.replace(/\W+/g, "_")}.png` }); throw e; } };

  await step("login page", async () => {
    // "/" is the public landing page for signed-out visitors; sign in from /login.
    await page.goto(BASE + "/login");
    await page.getByLabel("Work email").fill(`e2e${Date.now()}@acme.test`);
    const [resp] = await Promise.all([
      page.waitForResponse((r) => r.url().includes("/api/auth/magic-link")),
      page.getByRole("button", { name: "Email me a sign-in link" }).click(),
    ]);
    const { dev_link } = await resp.json();
    await page.getByText("Check your email").waitFor();
    await page.goto(dev_link.replace("http://localhost:5173", BASE));
    await page.getByRole("button", { name: "Continue" }).click();
  });
  await step("onboarding", async () => {
    await page.waitForURL(/\/onboarding/);
    await page.getByLabel("Company or team name").fill("Acme Sales");
    await page.getByRole("button", { name: "Create workspace" }).click();
    await page.getByRole("heading", { name: "Today", exact: true }).waitFor();
    await page.screenshot({ path: `${OUT}/01-today-empty.png` });
  });
  await step("create company via shortcut + palette", async () => {
    await page.keyboard.press("Control+k");
    await page.getByPlaceholder(/Search people/).fill("");
    await page.getByRole("option", { name: "New company" }).click();
    await page.getByLabel("Name", { exact: true }).fill("Globex Corporation");
    await page.getByLabel("Domain").fill("globex.test");
    await page.getByRole("button", { name: "Create" }).click();
    await page.getByRole("heading", { name: "Globex Corporation" }).waitFor();
  });
  await step("add person from company page", async () => {
    await page.getByRole("region").filter({ hasText: "People (0)" }).getByRole("button", { name: "Add" }).click().catch(async () => {
      await page.locator("section", { hasText: "People (0)" }).getByRole("button", { name: "Add" }).click();
    });
    await page.getByLabel("First name").fill("Hank");
    await page.getByLabel("Last name").fill("Scorpio");
    await page.getByLabel("Email").fill("hank@globex.test");
    await page.getByRole("button", { name: "Create" }).click();
    await page.getByRole("heading", { name: "Hank Scorpio" }).waitFor();
  });
  await step("log a note + inline edit", async () => {
    await page.getByLabel("Log a note").fill("Met at the conference. Interested in the enterprise plan.");
    await page.getByRole("button", { name: "Log note" }).click();
    await page.getByText("Met at the conference").waitFor();
    await page.getByRole("button", { name: "Edit Title" }).click();
    await page.getByLabel("Title", { exact: true }).fill("CEO");
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Edit Title" }).filter({ hasText: "CEO" }).waitFor();
    await page.screenshot({ path: `${OUT}/02-person.png` });
  });
  await step("create deals", async () => {
    await page.getByRole("link", { name: "Deals" }).first().click();
    for (const [name, amt] of [["Globex enterprise", "48000"], ["Globex pilot", "6500"]]) {
      await page.getByRole("button", { name: "New deal" }).click();
      await page.getByLabel("Deal name").fill(name);
      await page.getByLabel("Amount").fill(amt);
      await page.getByRole("button", { name: "Create" }).click();
      await page.getByRole("heading", { name }).waitFor();
      await page.goBack();
    }
    await page.getByRole("region", { name: /Lead, 2 deals/ }).waitFor();
  });
  await step("drag deal to Proposal (keyboard)", async () => {
    const card = page.getByRole("button").filter({ hasText: "Globex enterprise" }).first();
    await card.focus();
    await page.keyboard.press("Space");
    await page.waitForTimeout(100);
    for (let i = 0; i < 2; i++) { await page.keyboard.press("ArrowRight"); await page.waitForTimeout(120); }
    await page.keyboard.press("Space");
    await page.getByRole("region", { name: /^Proposal,/ }).getByText("Globex enterprise").waitFor({ timeout: 5000 });
    await page.screenshot({ path: `${OUT}/03-board.png` });
  });
  await step("drag deal with mouse", async () => {
    const card = page.locator("li", { hasText: "Globex pilot" });
    await page.getByRole("region", { name: /^Lead/ }).evaluate((el) => el.parentElement.scrollTo({ left: 0 }));
    const target = page.getByRole("region", { name: /Qualified/ });
    const a = await card.boundingBox(); const b = await target.boundingBox();
    await page.mouse.move(a.x + 40, a.y + a.height - 12); await page.mouse.down();
    await page.mouse.move(a.x + 60, a.y + 60, { steps: 4 });
    await page.mouse.move(b.x + 100, b.y + 150, { steps: 12 }); await page.mouse.up();
    await page.getByRole("region", { name: /^Qualified,/ }).getByText("Globex pilot").waitFor({ timeout: 5000 });
  });
  await step("search via palette", async () => {
    await page.keyboard.press("Control+k");
    await page.getByPlaceholder(/Search people/).fill("confer");
    await page.getByRole("option", { name: /conference/ }).click();
    await page.getByRole("heading", { name: "Hank Scorpio" }).waitFor();
  });
  await step("tasks + today", async () => {
    await page.locator("section", { hasText: "Tasks" }).filter({ has: page.getByRole("heading", { name: "Tasks" }) }).getByRole("button", { name: "Add" }).click();
    await page.getByRole("textbox", { name: "Task" }).fill("Send proposal to Hank");
    const y = new Date(Date.now() - 86400000); const ds = `${y.getFullYear()}-${String(y.getMonth()+1).padStart(2,"0")}-${String(y.getDate()).padStart(2,"0")}`;
    await page.getByLabel("Due").fill(ds);
    await page.getByRole("button", { name: "Create" }).click();
    await page.getByText("Send proposal to Hank").first().waitFor();
    await page.getByRole("link", { name: "Today" }).click();
    await page.getByText("Send proposal to Hank").waitFor();
    await page.screenshot({ path: `${OUT}/04-today.png` });
  });
  await step("table views", async () => {
    await page.getByRole("link", { name: "People" }).click();
    await page.getByRole("cell", { name: "hank@globex.test" }).waitFor();
    await page.goto(page.url().replace("/people", "/deals?view=table"));
    await page.getByRole("cell", { name: /Proposal/ }).first().waitFor();
  });
  await step("settings: custom field + csv import", async () => {
    await openSettings("Customise");
    const fields = page.locator("section", { has: page.getByRole("heading", { name: "Custom fields" }) });
    await fields.getByLabel("Label").fill("Lead source");
    await fields.getByLabel("Type", { exact: true }).selectOption("select");
    await fields.getByLabel("Options (comma-separated)").fill("Inbound, Referral");
    await fields.getByRole("button", { name: "Add field" }).click();
    await page.getByText("Lead source").first().waitFor();
    await page.getByRole("tab", { name: "Data" }).click();
    const csv = "First Name,Last Name,Email,Company\nAda,Lovelace,ada@engine.test,Analytical Engines\nGrace,Hopper,grace@navy.test,US Navy\nDup,Person,ada@engine.test,X\n";
    await page.getByLabel("CSV file").setInputFiles({ name: "contacts.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
    await page.getByRole("button", { name: /Import 3 rows/ }).click();
    await page.getByText(/^Imported 2 new people/).waitFor();
    await page.screenshot({ path: `${OUT}/05-settings.png`, fullPage: true });
  });
  await step("phase 2: automation, API key, duplicates, send email", async () => {
    await openSettings("Customise");
    const autos = page.locator("section", { has: page.getByRole("heading", { name: "Automations" }) });
    await autos.getByLabel("Name").fill("Chase proposals");
    await autos.getByLabel("Stage").selectOption({ label: "Proposal" });
    await autos.getByLabel("Wait (days)").fill("3");
    await autos.getByRole("button", { name: "Create automation" }).click();
    await autos.getByText(/When a deal enters Proposal, wait 3 day/).waitFor();

    await page.getByRole("tab", { name: "Integrations" }).click();
    const keys = page.locator("section", { has: page.getByRole("heading", { name: "API keys" }) });
    await keys.getByLabel("Key name").fill("Zapier");
    await keys.getByRole("button", { name: "Create key" }).click();
    const key = await keys.getByLabel("New API key").inputValue();
    if (!key.startsWith("crm_")) throw new Error("no key shown");

    // Two Hanks at Globex -> a duplicate group.
    await page.getByRole("link", { name: "People" }).click();
    await page.getByRole("button", { name: "New person" }).click();
    await page.getByLabel("First name").fill("hank");
    await page.getByLabel("Last name").fill("scorpio");
    await page.getByRole("combobox", { name: "Select company" }).selectOption({ label: "Globex Corporation" });
    await page.getByRole("button", { name: "Create" }).click();
    await page.getByRole("heading", { name: "hank scorpio" }).waitFor();
    await page.getByRole("link", { name: "Globex Corporation" }).waitFor({ timeout: 5000 });
    await openSettings("Data");
    const dups = page.locator("section", { has: page.getByRole("heading", { name: "Duplicates" }) });
    await dups.getByRole("button", { name: "Merge into first" }).click();
    // Merging is irreversible, so it asks first.
    await page.getByRole("dialog", { name: "Merge these two records?" }).getByRole("button", { name: "Merge", exact: true }).click();
    await dups.getByText("No likely duplicates found.").waitFor();

    await page.getByRole("link", { name: "People" }).click();
    await page.getByRole("link", { name: "Hank Scorpio" }).click();
    await page.getByRole("button", { name: /Send email/ }).click();
    await page.getByLabel("Subject").fill("Following up");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.getByText("Email sent").first().waitFor();
    await page.getByRole("article").filter({ hasText: "Following up" }).waitFor();
    await page.getByText("Merged duplicate").waitFor();
    await page.screenshot({ path: `${OUT}/07-person-phase2.png` });
  });
  await step("phase 3: dashboard and deal health", async () => {
    await page.getByRole("link", { name: "Dashboard" }).click();
    await page.getByText("Open pipeline", { exact: true }).waitFor();
    const forecast = page.getByRole("figure", { name: "Forecast by expected close month" });
    await forecast.waitFor();
    // Hover a bar: tooltip appears. Then switch to the table view.
    await page.getByRole("figure", { name: "Open pipeline by stage" }).getByRole("listitem").first().hover();
    await page.getByRole("tooltip").waitFor();
    await forecast.getByRole("button", { name: "Table" }).click();
    await forecast.getByRole("columnheader", { name: "Weighted" }).waitFor();
    await page.getByText("Deals needing attention").waitFor();
    await page.screenshot({ path: `${OUT}/08-dashboard.png`, fullPage: true });
    await page.getByRole("link", { name: "Globex enterprise" }).first().click();
    await page.getByRole("heading", { name: "Deal health" }).waitFor();
    await page.getByText("No next step scheduled").waitFor();
  });
  await step("live update across tabs", async () => {
    const ctx2 = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    await ctx2.addCookies(await page.context().cookies());
    const page2 = await ctx2.newPage();
    const wid = new URL(page.url()).pathname.split("/")[2];
    await page2.goto(`${BASE}/w/${wid}/people`);
    await page2.getByRole("cell", { name: "ada@engine.test" }).waitFor();
    await page.getByRole("link", { name: "People" }).click();
    await page.getByRole("button", { name: "New person" }).click();
    await page.getByLabel("First name").fill("Livewire");
    await page.getByRole("button", { name: "Create" }).click();
    await page2.getByRole("link", { name: "Livewire" }).waitFor({ timeout: 5000 });
    await ctx2.close();
    // The second window pushed this page to the background, where Chromium pauses painting and throttles timers.
    await page.bringToFront();
  });
  await step("privacy: erase a person by typing their name", async () => {
    await page.getByRole("link", { name: "People" }).click();
    await page.getByRole("link", { name: "Livewire" }).click();
    await page.getByRole("button", { name: "Erase permanently…" }).click();
    const dialog = page.getByRole("dialog", { name: "Erase this person permanently" });
    await dialog.getByRole("button", { name: "Erase permanently" }).isDisabled();
    await dialog.getByLabel('Type "Livewire" to confirm').fill("Livewire");
    await dialog.getByRole("button", { name: "Erase permanently" }).click();
    await page.getByText(/Erased\./).waitFor();
    await page.getByRole("heading", { name: "People" }).waitFor();
    await page.getByRole("link", { name: "Livewire" }).waitFor({ state: "detached", timeout: 5000 });
  });
  await step("passkeys: add one, sign out, sign back in with it", async () => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    });
    await openSettings("Your account");
    await page.getByRole("button", { name: "Add a passkey" }).click();
    await page.getByText("Passkey added").waitFor();
    await page.locator("#app-nav").getByRole("button", { name: "Sign out", exact: true }).click();
    await page.waitForURL(/\/login/);
    await page.getByRole("button", { name: /Sign in with a passkey/ }).click();
    await page.getByRole("heading", { name: "Today", exact: true }).waitFor();
    // A leftover CDP session stops Playwright's offline emulation from reaching navigator.onLine.
    await cdp.send("WebAuthn.disable");
    await cdp.detach();
  });
  await step("switch from HubSpot via the import wizard", async () => {
    await openSettings("Data");
    const card = page.locator("section", { has: page.getByRole("heading", { name: "Switch from another CRM" }) });
    await card.getByLabel("Coming from").selectOption("hubspot");
    const file = (name, text) => ({ name, mimeType: "text/csv", buffer: Buffer.from(text) });
    await card.getByLabel(/^Companies/).setInputFiles(file("companies.csv", "Record ID,Company name,Company Domain Name\n9001,Hooli,hooli.example\n"));
    await card.getByLabel(/^Contacts/).setInputFiles(file("contacts.csv", "Record ID,First Name,Last Name,Email,Associated Company IDs\n9101,Gavin,Belson,gavin@hooli.example,9001\n"));
    await card.getByLabel(/^Deals/).setInputFiles(file("deals.csv", "Record ID,Deal Name,Amount,Deal Stage,Associated Company IDs,Associated Contact IDs\n9201,Hooli box,99000,Appointment Scheduled,9001,9101\n"));
    await card.getByText("Recognised: ext, name, domain").waitFor();
    await card.getByRole("button", { name: "Import" }).click();
    await card.getByText("1 added", { exact: false }).first().waitFor();
    await page.getByRole("link", { name: "Deals" }).first().click();
    await page.getByRole("region", { name: /Appointment Scheduled, 1 deals/ }).waitFor();
  });
  await step("custom object: define, add a record linked to a company, see it on the company", async () => {
    await openSettings("Customise");
    const card = page.locator("section", { has: page.getByRole("heading", { name: "Custom objects" }) });
    await card.getByLabel("Name (one)").fill("Project");
    await card.getByRole("button", { name: "Add object" }).click();
    await page.getByRole("heading", { name: "Projects" }).waitFor();
    // Add a select field for projects.
    await openSettings("Customise");
    const fields = page.locator("section", { has: page.getByRole("heading", { name: "Custom fields" }) });
    await fields.getByLabel("Label").fill("Phase");
    await fields.getByLabel("Applies to").selectOption({ label: "Projects" });
    await fields.getByLabel("Type").selectOption("select");
    await fields.getByLabel("Options (comma-separated)").fill("Scoping, Build, Live");
    await fields.getByRole("button", { name: "Add field" }).click();
    await fields.getByText("Phase").waitFor();
    await page.getByRole("link", { name: "Projects" }).click();
    await page.getByRole("button", { name: "New project" }).click();
    await page.getByLabel("Name", { exact: true }).fill("Globex rollout");
    await page.getByRole("dialog").getByPlaceholder("Search companies…").fill("Globex");
    await page.getByRole("dialog").getByLabel("Select company").selectOption({ label: "Globex Corporation" });
    await page.getByRole("button", { name: "Create" }).click();
    await page.getByRole("heading", { name: "Globex rollout" }).waitFor();
    await page.getByRole("button", { name: "Edit Phase" }).click();
    await page.getByLabel("Phase").selectOption("Build");
    await page.getByRole("button", { name: "Edit Phase" }).getByText("Build").waitFor();
    await page.getByLabel("Log a note").fill("Kickoff booked for Monday.");
    await page.getByRole("button", { name: "Log note" }).click();
    await page.getByRole("article").filter({ hasText: "Kickoff booked" }).waitFor();
    await page.screenshot({ path: `${OUT}/07-custom-record.png` });
    await page.getByRole("link", { name: "Globex Corporation" }).click();
    await page.getByRole("heading", { name: "Globex Corporation" }).waitFor();
    await page.getByRole("link", { name: "Globex rollout" }).waitFor();
    await page.screenshot({ path: `${OUT}/08-company-related-projects.png` });
    await page.getByRole("link", { name: "Projects" }).click();
    await page.getByRole("link", { name: /Globex rollout/ }).waitFor();
    await page.getByText("Build").first().waitFor();
    await page.screenshot({ path: `${OUT}/09-projects-list.png` });
  });
  await step("company website card: look up on demand", async () => {
    await page.getByRole("link", { name: "Companies", exact: true }).click();
    // Anywhere on the row opens the company, not just the name.
    await page.getByRole("row", { name: /Globex Corporation/ }).getByRole("cell").nth(1).click();
    await page.getByRole("heading", { name: "Globex Corporation" }).waitFor();
    const card = page.locator("section", { has: page.getByRole("heading", { name: "From their website" }) });
    await card.getByText("Not looked up yet").waitFor();
    await card.getByRole("button", { name: "Look up" }).click();
    // globex.test is a reserved name with no real website: the card says so instead of failing silently.
    await card.getByText(/reserved example domain/).waitFor();
    await card.getByRole("button", { name: "Check again" }).waitFor();
    await page.screenshot({ path: `${OUT}/11-company-website.png` });
  });
  await step("reports: build, filter, save and reopen", async () => {
    await page.getByRole("link", { name: "Reports" }).click();
    await page.getByText("Number of deals, by stage.").waitFor();
    // Default report: deals by stage, as horizontal bars.
    await page.getByRole("listitem", { name: /^Proposal: / }).waitFor();
    await page.getByLabel("Show").selectOption("sum");
    await page.getByLabel("Group by").selectOption({ label: "Owner" });
    await page.getByRole("button", { name: "+ Add filter" }).click();
    await page.getByLabel("Filter field").selectOption({ label: "Status" });
    await page.getByLabel("Value").selectOption("open");
    await page.getByText("Total amount of deals, by owner, where status is open.").waitFor();
    await page.getByText("USD only").waitFor();
    await page.screenshot({ path: `${OUT}/10-report.png` });
    await page.getByLabel("Report name").fill("Open pipeline by owner");
    await page.getByRole("button", { name: "Save report" }).click();
    await page.getByRole("complementary", { name: "Saved reports" }).getByRole("button", { name: "Open pipeline by owner" }).waitFor();
    // A new report resets; reopening the saved one restores its settings.
    await page.getByRole("button", { name: "New report" }).click();
    await page.getByText("Number of deals, by stage.").waitFor();
    await page.getByRole("button", { name: "Open pipeline by owner" }).click();
    await page.getByText("Total amount of deals, by owner, where status is open.").waitFor();
    // Time series uses the column chart with a table view.
    await page.getByLabel("Group by").selectOption({ label: "Created" });
    // The report re-runs a moment after the last change; wait for the time-series chart before using its toggle.
    const overTime = page.getByRole("figure", { name: "Over time" });
    await overTime.waitFor();
    await overTime.getByRole("button", { name: "Table" }).click();
    await page.getByRole("columnheader", { name: "Month" }).waitFor();
  });
  await step("quotes: price book, build a quote, preview, accept", async () => {
    await openSettings("Customise");
    const qs = page.locator("section", { has: page.getByRole("heading", { name: "Quotes", exact: true }) });
    await qs.getByLabel("Your company details").fill("Acme Sales Ltd.\n1 Market Street, Chicago");
    await qs.getByLabel("Default tax %").fill("10");
    await qs.getByRole("button", { name: "Save quote settings" }).click();
    await page.getByText("Quote settings saved").waitFor();
    const pb = page.locator("section", { has: page.getByRole("heading", { name: "Price book" }) });
    await pb.getByLabel("Product").fill("Seat licence");
    await pb.getByLabel("Unit price").fill("480");
    await pb.getByRole("button", { name: "Add product" }).click();
    await pb.getByText("$480.00").waitFor();
    // Edit in a dialog, then put the price back for the quote below.
    await pb.getByRole("button", { name: "Edit" }).first().click();
    await page.getByRole("dialog").getByLabel("Unit price").fill("500");
    await page.getByRole("dialog").getByLabel("Description").fill("Per user, per year");
    await page.getByRole("button", { name: "Save product" }).click();
    await pb.getByText("$500.00").waitFor();
    await pb.getByRole("button", { name: "Edit" }).first().click();
    await page.getByRole("dialog").getByLabel("Unit price").fill("480");
    await page.getByRole("button", { name: "Save product" }).click();
    await pb.getByText("$480.00").waitFor();

    await page.getByRole("link", { name: "Deals" }).first().click();
    await page.getByRole("link", { name: "Globex pilot" }).first().click();
    await page.getByRole("heading", { name: "Globex pilot" }).waitFor();
    const card = page.locator("section", { has: page.getByRole("heading", { name: /^Quotes \(/ }) });
    await card.getByRole("button", { name: "New quote" }).click();
    // Numbering continues after any sample quotes the new workspace starts with.
    await page.getByRole("heading", { name: /^Q-\d+/ }).waitFor();
    await page.getByLabel("Add from price book").selectOption({ label: "Seat licence · $480.00" });
    await page.getByLabel("Item 1 quantity").fill("10");
    await page.getByRole("button", { name: "+ Custom line" }).click();
    await page.getByLabel("Item 2 name").fill("Onboarding <workshop>");
    await page.getByLabel("Item 2 unit price").fill("1500");
    await page.getByLabel("Item 2 discount %").fill("10");
    // 10 × 480 + 1,500 − 10% = 6,150; + 10% tax = 6,765.
    await page.getByText("$6,765.00").first().waitFor();
    await page.getByRole("button", { name: "Save quote" }).click();
    await page.getByText("Quote saved").waitFor();
    await page.screenshot({ path: `${OUT}/12-quote.png` });

    const [preview] = await Promise.all([page.waitForEvent("popup"), page.getByRole("link", { name: "Preview" }).click()]);
    await preview.getByText("Onboarding <workshop>").waitFor();
    await preview.getByText("Acme Sales Ltd.").waitFor();
    await preview.getByText("$6,765.00").waitFor();
    await preview.screenshot({ path: `${OUT}/13-quote-preview.png`, fullPage: true });
    await preview.close();
    await page.bringToFront();

    await page.getByRole("button", { name: "Mark accepted" }).click();
    await page.getByText("Accepted. The deal's amount now matches this quote.").waitFor();
    await page.getByText("Sent quotes are locked").waitFor();
    await page.getByRole("link", { name: "Globex pilot" }).click();
    await page.getByText("$6,765.00").first().waitFor();
  });
  await step("find companies: search the directory and add one to the CRM", async () => {
    await page.getByRole("link", { name: "Find companies" }).click();
    await page.getByText(/Minnesota businesses from open data/).waitFor();
    await page.getByLabel("Search businesses").fill("dental rochester");
    await page.getByLabel("City").selectOption("rochester");
    const row = page.getByRole("row", { name: /Rochester Dental Clinic/ }).first();
    await row.waitFor();
    await page.screenshot({ path: `${OUT}/14-find-companies.png` });
    // Clicking a row that isn't in the CRM yet ticks it; clicking again unticks it.
    const tick = row.getByRole("checkbox");
    await row.getByRole("cell").nth(1).click();
    if (!(await tick.isChecked())) throw new Error("row click didn't select the listing");
    await row.getByRole("cell").nth(1).click();
    if (await tick.isChecked()) throw new Error("second row click didn't unselect the listing");
    await row.getByRole("button", { name: "Add" }).click();
    await page.getByText("1 added to your CRM").waitFor();
    // Once it's in the CRM, the whole row opens the company.
    await row.getByRole("cell").nth(1).click();
    await page.getByRole("heading", { name: "Rochester Dental Clinic" }).waitFor();
    await page.getByText("Dental clinic").first().waitFor();
    await page.getByText(/\(507\) \d{3}-\d{4}/).first().waitFor();
    await page.screenshot({ path: `${OUT}/15-company-from-directory.png` });
  });
  await step("lists: search and sort live in the URL, Back restores them; columns and header sort", async () => {
    await page.getByRole("link", { name: "People", exact: true }).click();
    await page.getByLabel("Search people").fill("Hank");
    await page.waitForURL(/[?&]q=Hank/);
    await page.getByRole("link", { name: "Hank Scorpio" }).first().click();
    await page.getByRole("heading", { name: "Hank Scorpio" }).waitFor();
    await page.goBack();
    await page.waitForURL(/[?&]q=Hank/);
    if ((await page.getByLabel("Search people").inputValue()) !== "Hank") throw new Error("search box lost its text after Back");
    // Header sort: first click A-Z, second Z-A; both in the URL.
    await page.getByRole("columnheader", { name: /Name/ }).getByRole("button").click();
    await page.waitForURL(/sort=name_asc/);
    await page.getByRole("columnheader", { name: /Name/ }).getByRole("button").click();
    await page.waitForURL(/sort=name_desc/);
    // Column picker: show Phone.
    if (await page.getByRole("columnheader", { name: "Phone" }).count()) throw new Error("Phone shown before it was chosen");
    await page.getByRole("button", { name: "Columns" }).click();
    await page.getByRole("group", { name: "Columns to show" }).getByLabel("Phone").check();
    await page.keyboard.press("Escape");
    await page.getByRole("columnheader", { name: "Phone" }).waitFor();
    await page.getByLabel("Search people").fill("");
    await page.waitForURL((u) => !/[?&]q=/.test(u.search));
  });
  await step("keyboard shortcuts and theme", async () => {
    await page.locator("body").click({ position: { x: 5, y: 5 } }).catch(() => {});
    await page.keyboard.press("Shift+?");
    await page.getByRole("dialog", { name: "Keyboard shortcuts" }).waitFor();
    await page.keyboard.press("Escape");
    await page.keyboard.press("g");
    await page.keyboard.press("d");
    await page.waitForURL(/\/deals/);
    await page.keyboard.press("g");
    await page.keyboard.press("p");
    await page.waitForURL(/\/people/);
    // j highlights the first row, Enter opens it.
    await page.getByRole("row").nth(1).waitFor();
    await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    await page.keyboard.press("j");
    await page.locator('[role=row][class*="outline-accent"]').waitFor();
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/people\/[0-9A-Z]{26}/);
    await openSettings("Your account");
    await page.getByLabel("Theme").selectOption("dark");
    if ((await page.evaluate(() => document.documentElement.dataset.theme)) !== "dark") throw new Error("dark theme not applied");
    await page.reload();
    if ((await page.evaluate(() => document.documentElement.dataset.theme)) !== "dark") throw new Error("theme not remembered");
    await page.getByLabel("Theme").selectOption("system");
  });
  await step("offline: the app and recently viewed data open without a connection", async () => {
    await page.getByRole("link", { name: "People" }).click();
    await page.getByRole("link", { name: "Hank Scorpio" }).first().waitFor();
    // Let the service worker take control and the saved data be written (throttled to 2s).
    await page.waitForFunction(() => navigator.serviceWorker && navigator.serviceWorker.controller !== null, null, { timeout: 15000 });
    await page.waitForTimeout(2500);
    await page.context().setOffline(true);
    await page.reload();
    await page.getByText(/^You're offline/).waitFor();
    await page.getByRole("link", { name: "Hank Scorpio" }).first().waitFor();
    await page.screenshot({ path: `${OUT}/16-offline.png` });
    await page.context().setOffline(false);
    await page.reload();
    await page.getByRole("link", { name: "Hank Scorpio" }).first().waitFor();
    if (await page.getByText(/^You're offline/).count()) throw new Error("offline banner still showing");
  });
  await step("offline: a note written offline survives a reload and is sent on reconnect", async () => {
    await page.getByRole("link", { name: "Hank Scorpio" }).first().click();
    await page.getByRole("heading", { name: "Hank Scorpio" }).waitFor();
    await page.waitForTimeout(2500);
    await page.context().setOffline(true);
    await page.getByLabel("Log a note").fill("Written on the train with no signal");
    await page.getByRole("button", { name: "Log note" }).click();
    await page.waitForTimeout(2500); // saved with the offline cache (throttled to 2s)
    await page.reload();
    await page.getByRole("heading", { name: "Hank Scorpio" }).waitFor();
    await page.context().setOffline(false);
    await page.reload();
    await page.getByText("Written on the train with no signal").waitFor({ timeout: 15000 });
  });
  await step("mobile layout", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Open navigation" }).click();
    await page.getByRole("link", { name: "Deals" }).click();
    await page.screenshot({ path: `${OUT}/06-mobile.png` });
  });
  // The only expected error is the 401 from /api/me before signing in.
  // Also ignore sandbox proxies refusing third-party hosts (the Turnstile script).
  const unexpected = problems.filter((p) => !/status of 401|ERR_TUNNEL_CONNECTION_FAILED|ERR_INTERNET_DISCONNECTED|WebSocket connection/.test(p));
  console.log(unexpected.length ? "PROBLEMS:\n" + unexpected.join("\n") : "no unexpected console errors");
  if (unexpected.length) process.exitCode = 1;
  await browser.close();
})().catch((e) => { console.error(e.message); process.exit(1); });
