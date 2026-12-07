import type { ChangeEvent, ObjectType } from "../../shared/schema";
import { DAY, ulid } from "../lib/util";

type Row = Record<string, SqlStorageValue>;
type Values = Record<string, unknown>;

export interface SampleDataDeps {
  sql: SqlStorage;
  transactionSync: (fn: () => void) => void;
  index: (type: ObjectType, id: string) => void;
  unindex: (type: string, id: string) => void;
  insertActivity: (
    a: {
      type: string;
      subject?: string | null;
      body?: string | null;
      direction?: string | null;
      occurred_at?: number;
      actor_id: string | null;
      source?: string;
      external_id?: string | null;
      metadata?: Values;
    },
    links: [string, string][],
  ) => string;
  writeQuoteLines: (
    quoteId: string,
    currency: string,
    lines: { product_id: string | null; name: string; description: string | null; quantity_milli: number; unit_price_minor: number; discount_bp: number }[],
  ) => void;
  refreshQuote: (quoteId: string) => void;
  clearDashboardCache: () => void;
  broadcast: (event: ChangeEvent) => void;
}

const rows = (sql: SqlStorage, q: string, ...args: SqlStorageValue[]): Row[] => sql.exec(q, ...args).toArray();

export function hasSampleData(sql: SqlStorage): boolean {
  const row = sql.exec(`SELECT value FROM meta WHERE key = 'sample_ids'`).toArray()[0];
  return !!row?.value;
}

export function seedSampleData(deps: SampleDataDeps, actor: { id: string }): { created: number } {
  const { sql } = deps;
  if (hasSampleData(sql)) return { created: 0 };
  const now = Date.now();
  const dayStr = (offsetDays: number) => new Date(now + offsetDays * DAY).toISOString().slice(0, 10);
  const ids: Record<string, string[]> = {
    companies: [],
    people: [],
    deals: [],
    tasks: [],
    activities: [],
    products: [],
    quotes: [],
    email_templates: [],
    saved_views: [],
  };

  deps.transactionSync(() => {
    const stages = rows(sql, `SELECT s.id, s.pipeline_id, s.name, s.position, s.kind FROM stages s JOIN pipelines p ON p.id = s.pipeline_id ORDER BY p.position, s.position`);
    const pipelineId = stages[0]?.pipeline_id as string | undefined;
    const openStages = stages.filter((s) => s.pipeline_id === pipelineId && s.kind === "open");
    const wonStage = stages.find((s) => s.pipeline_id === pipelineId && s.kind === "won") ?? openStages[openStages.length - 1];
    const stageAt = (idx: number) => (openStages[Math.min(idx, openStages.length - 1)]?.id ?? stages[0]?.id) as string;

    const mkCo = (name: string, domain: string, industry: string, size: string, city: string, state: string) => {
      const id = ulid();
      sql.exec(
        `INSERT INTO companies (id, name, domain, industry, size, city, state, owner_id, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        name,
        domain,
        industry,
        size,
        city,
        state,
        actor.id,
        actor.id,
        now,
        now,
      );
      deps.index("companies", id);
      ids.companies.push(id);
      return id;
    };
    const cNorth = mkCo("Northstar Logistics", "northstar-logistics.example", "Supply Chain", "51-200", "Minneapolis", "MN");
    const cHarbor = mkCo("Harbor Health", "harbor-health.example", "Healthcare", "201-500", "Boston", "MA");
    const cCinder = mkCo("Cinder Robotics", "cinder-robotics.example", "Manufacturing", "11-50", "Austin", "TX");
    const cLoom = mkCo("Redwood Studio", "redwood-studio.example", "Design Agency", "11-50", "Portland", "OR");

    const mkP = (first: string, last: string, email: string, title: string, companyId: string) => {
      const id = ulid();
      sql.exec(
        `INSERT INTO people (id, first_name, last_name, email, title, company_id, owner_id, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        first,
        last,
        email,
        title,
        companyId,
        actor.id,
        actor.id,
        now,
        now,
      );
      deps.index("people", id);
      ids.people.push(id);
      return id;
    };
    const pElena = mkP("Elena", "Vance", "elena@northstar-logistics.example", "VP of Operations", cNorth);
    const pMarcus = mkP("Marcus", "Chen", "marcus@northstar-logistics.example", "IT Director", cNorth);
    const pPriya = mkP("Priya", "Nair", "priya@harbor-health.example", "Chief Operating Officer", cHarbor);
    const pDevon = mkP("Devon", "Brooks", "devon@cinder-robotics.example", "Head of Procurement", cCinder);
    const pHannah = mkP("Hannah", "Lind", "hannah@redwood-studio.example", "Managing Partner", cLoom);

    if (pipelineId && openStages.length) {
      const mkD = (name: string, stageId: string, amount: number, closeDate: string, companyId: string, personId: string, closedAt: number | null = null) => {
        const id = ulid();
        sql.exec(
          `INSERT INTO deals (id, name, pipeline_id, stage_id, amount_minor, currency, close_date, company_id, person_id, owner_id, stage_changed_at, closed_at, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'USD', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id,
          name,
          pipelineId,
          stageId,
          amount,
          closeDate,
          companyId,
          personId,
          actor.id,
          now - 4 * DAY,
          closedAt,
          actor.id,
          now - 8 * DAY,
          now,
        );
        deps.index("deals", id);
        ids.deals.push(id);
        return id;
      };
      const dNorth = mkD("Northstar Annual Rollout", stageAt(2), 48_000_00, dayStr(12), cNorth, pElena);
      const dHarbor = mkD("Harbor Clinic Expansion", stageAt(1), 72_000_00, dayStr(25), cHarbor, pPriya);
      const dCinder = mkD("Cinder Pilot Program", stageAt(0), 18_500_00, dayStr(35), cCinder, pDevon);
      const dLoom = mkD("Redwood Team License", (wonStage?.id as string) ?? stageAt(2), 14_400_00, dayStr(-3), cLoom, pHannah, now - 3 * DAY);

      // Multi-contact buying committee on Northstar deal
      sql.exec(`INSERT OR IGNORE INTO deal_people (deal_id, person_id, role, created_at) VALUES (?, ?, 'Champion', ?), (?, ?, 'Technical', ?)`, dNorth, pElena, now, dNorth, pMarcus, now);

      // Sample tasks (one overdue, one today, two upcoming)
      const mkT = (title: string, dueOffsetDays: number, relType: string, relId: string) => {
        const id = ulid();
        sql.exec(
          `INSERT INTO tasks (id, title, due_at, assignee_id, related_type, related_id, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id,
          title,
          now + dueOffsetDays * DAY,
          actor.id,
          relType,
          relId,
          actor.id,
          now,
          now,
        );
        deps.index("tasks", id);
        ids.tasks.push(id);
      };
      mkT("Send revised security checklist to Marcus", -1, "deals", dNorth);
      mkT("Follow up with Elena on rollout quote", 0, "deals", dNorth);
      mkT("Prep discovery agenda for Harbor Health", 2, "deals", dHarbor);
      mkT("Schedule onboarding kickoff with Hannah", 4, "deals", dLoom);

      // Sample activities
      const a1 = deps.insertActivity(
        {
          type: "call",
          subject: "Discovery call with Elena & Marcus",
          body: "Team needs 45 seats across 3 regional hubs. Main priorities: fast search, automated email capture, and clean quotes.",
          actor_id: actor.id,
          occurred_at: now - 3 * DAY,
        },
        [
          ["deals", dNorth],
          ["companies", cNorth],
          ["people", pElena],
          ["people", pMarcus],
        ],
      );
      const a2 = deps.insertActivity(
        {
          type: "note",
          subject: "Harbor Health requirements",
          body: "Priya wants a live demo focused on custom objects and reporting next Tuesday.",
          actor_id: actor.id,
          occurred_at: now - 2 * DAY,
        },
        [
          ["deals", dHarbor],
          ["companies", cHarbor],
          ["people", pPriya],
        ],
      );
      const a3 = deps.insertActivity(
        {
          type: "meeting",
          subject: "Kickoff intro with Devon",
          body: "Evaluating a 90-day pilot before scaling to full operations team.",
          actor_id: actor.id,
          occurred_at: now - 1 * DAY,
        },
        [
          ["deals", dCinder],
          ["companies", cCinder],
          ["people", pDevon],
        ],
      );
      ids.activities.push(a1, a2, a3);

      // Sample products & quote
      const prod1 = ulid();
      const prod2 = ulid();
      sql.exec(
        `INSERT INTO products (id, name, sku, description, unit_price_minor, currency, active, created_at, updated_at) VALUES (?, 'Annual Team Plan', 'PLAN-YR', 'Unlimited records, automations, and API access', 3600000, 'USD', 1, ?, ?), (?, 'Guided Onboarding & Migration', 'ONB-01', 'Data import, pipeline setup, and team training', 1200000, 'USD', 1, ?, ?)`,
        prod1,
        now,
        now,
        prod2,
        now,
        now,
      );
      ids.products.push(prod1, prod2);

      const qId = ulid();
      const used = Number(sql.exec(`SELECT coalesce(max(number), 0) AS m FROM quotes`).one().m);
      const qNum = Math.max(used, 1000) + 1;
      sql.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('quote_seq', ?)`, String(qNum));
      sql.exec(
        `INSERT INTO quotes (id, number, deal_id, title, currency, valid_until, discount_bp, tax_bp, tax_label, notes, terms, created_by, created_at, updated_at)
         VALUES (?, ?, ?, 'Northstar Annual Rollout', 'USD', ?, 0, 0, 'Tax', 'Includes priority migration support.', 'Net 30 upon acceptance.', ?, ?, ?)`,
        qId,
        qNum,
        dNorth,
        dayStr(30),
        actor.id,
        now,
        now,
      );
      deps.writeQuoteLines(qId, "USD", [
        { product_id: prod1, name: "Annual Team Plan", description: "45 seats across 3 hubs", quantity_milli: 1000, unit_price_minor: 3600000, discount_bp: 0 },
        { product_id: prod2, name: "Guided Onboarding & Migration", description: "White-glove data import & training", quantity_milli: 1000, unit_price_minor: 1200000, discount_bp: 0 },
      ]);
      deps.refreshQuote(qId);
      ids.quotes.push(qId);
    }

    // Sample email templates
    const t1 = ulid();
    const t2 = ulid();
    sql.exec(
      `INSERT INTO email_templates (id, name, subject, body, created_by, created_at, updated_at) VALUES
       (?, 'Quick follow-up', 'Checking in, {{first_name}}', 'Hi {{first_name}},\n\nWanted to quickly follow up on our last conversation and see if you had any questions on next steps for {{company}}.\n\nHappy to jump on a 10-minute call this week if helpful.\n\nBest,\n{{sender_name}}', ?, ?, ?),
       (?, 'Post-demo recap', 'Recap & next steps for {{company}}', 'Hi {{first_name}},\n\nThanks for making time today! Here is a quick summary of what we covered and the next steps we discussed.\n\nLet me know if you want me to loop in anyone else on your team.\n\nBest,\n{{sender_name}}', ?, ?, ?)`,
      t1,
      actor.id,
      now,
      now,
      t2,
      actor.id,
      now,
      now,
    );
    ids.email_templates.push(t1, t2);

    // Sample saved view
    const v1 = ulid();
    sql.exec(
      `INSERT INTO saved_views (id, object_type, object_id, name, config, shared, created_by, created_at, updated_at) VALUES (?, 'people', NULL, 'VPs & Executives', ?, 1, ?, ?, ?)`,
      v1,
      JSON.stringify({ sort: "updated_desc", filters: [{ field: "title", op: "contains", value: "VP" }] }),
      actor.id,
      now,
      now,
    );
    ids.saved_views.push(v1);

    sql.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('sample_ids', ?)`, JSON.stringify(ids));
  });

  deps.clearDashboardCache();
  deps.broadcast({ type: "change", object_type: "deals", id: ids.deals[0] ?? "", op: "create", actor_id: actor.id });
  return { created: Object.values(ids).reduce((a, b) => a + b.length, 0) };
}

export function clearSampleData(deps: SampleDataDeps, actor: { id: string }): { removed: number } {
  const { sql } = deps;
  const row = sql.exec(`SELECT value FROM meta WHERE key = 'sample_ids'`).toArray()[0];
  if (!row?.value) return { removed: 0 };
  const ids = JSON.parse(row.value as string) as Record<string, string[]>;
  let removed = 0;
  deps.transactionSync(() => {
    for (const id of ids.quotes ?? []) {
      sql.exec(`DELETE FROM quote_lines WHERE quote_id = ?`, id);
      removed += sql.exec(`DELETE FROM quotes WHERE id = ?`, id).rowsWritten;
    }
    for (const id of ids.products ?? []) removed += sql.exec(`DELETE FROM products WHERE id = ?`, id).rowsWritten;
    for (const id of ids.activities ?? []) {
      sql.exec(`DELETE FROM activity_links WHERE activity_id = ?`, id);
      deps.unindex("activities", id);
      removed += sql.exec(`DELETE FROM activities WHERE id = ?`, id).rowsWritten;
    }
    for (const id of ids.tasks ?? []) {
      deps.unindex("tasks", id);
      removed += sql.exec(`DELETE FROM tasks WHERE id = ?`, id).rowsWritten;
    }
    for (const id of ids.deals ?? []) {
      sql.exec(`DELETE FROM deal_people WHERE deal_id = ?`, id);
      sql.exec(`DELETE FROM activity_links WHERE object_type = 'deals' AND object_id = ?`, id);
      deps.unindex("deals", id);
      removed += sql.exec(`DELETE FROM deals WHERE id = ?`, id).rowsWritten;
    }
    for (const id of ids.people ?? []) {
      sql.exec(`DELETE FROM deal_people WHERE person_id = ?`, id);
      sql.exec(`DELETE FROM activity_links WHERE object_type = 'people' AND object_id = ?`, id);
      deps.unindex("people", id);
      removed += sql.exec(`DELETE FROM people WHERE id = ?`, id).rowsWritten;
    }
    for (const id of ids.companies ?? []) {
      sql.exec(`DELETE FROM activity_links WHERE object_type = 'companies' AND object_id = ?`, id);
      deps.unindex("companies", id);
      removed += sql.exec(`DELETE FROM companies WHERE id = ?`, id).rowsWritten;
    }
    for (const id of ids.email_templates ?? []) removed += sql.exec(`DELETE FROM email_templates WHERE id = ?`, id).rowsWritten;
    for (const id of ids.saved_views ?? []) removed += sql.exec(`DELETE FROM saved_views WHERE id = ?`, id).rowsWritten;
    sql.exec(`DELETE FROM meta WHERE key = 'sample_ids'`);
  });
  deps.clearDashboardCache();
  deps.broadcast({ type: "change", object_type: "deals", id: "", op: "delete", actor_id: actor.id });
  return { removed };
}
