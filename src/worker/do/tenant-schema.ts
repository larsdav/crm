/**
 * Versioned schema migrations for the per-workspace SQLite database.
 * Applied lazily when a WorkspaceDO instance starts. Append-only: never edit
 * a migration that has shipped; add a new one.
 */
export const TENANT_MIGRATIONS: string[] = [
  /* 1 */ `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE companies (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    domain TEXT,
    industry TEXT,
    size TEXT,
    description TEXT,
    owner_id TEXT,
    custom TEXT NOT NULL DEFAULT '{}',
    last_activity_at INTEGER,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    deleted_at INTEGER
  );
  CREATE UNIQUE INDEX companies_domain ON companies(domain) WHERE domain IS NOT NULL AND deleted_at IS NULL;
  CREATE INDEX companies_updated ON companies(updated_at DESC, id DESC);
  CREATE INDEX companies_name ON companies(lower(name), id);

  CREATE TABLE people (
    id TEXT PRIMARY KEY,
    first_name TEXT NOT NULL,
    last_name TEXT,
    email TEXT,
    phone TEXT,
    title TEXT,
    company_id TEXT REFERENCES companies(id),
    owner_id TEXT,
    linkedin_url TEXT,
    custom TEXT NOT NULL DEFAULT '{}',
    last_activity_at INTEGER,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    deleted_at INTEGER
  );
  CREATE UNIQUE INDEX people_email ON people(email) WHERE email IS NOT NULL AND deleted_at IS NULL;
  CREATE INDEX people_company ON people(company_id);
  CREATE INDEX people_updated ON people(updated_at DESC, id DESC);

  CREATE TABLE pipelines (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    position INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE stages (
    id TEXT PRIMARY KEY,
    pipeline_id TEXT NOT NULL REFERENCES pipelines(id),
    name TEXT NOT NULL,
    position INTEGER NOT NULL,
    probability INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL DEFAULT 'open' CHECK (kind IN ('open', 'won', 'lost'))
  );
  CREATE INDEX stages_pipeline ON stages(pipeline_id, position);

  CREATE TABLE deals (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    pipeline_id TEXT NOT NULL REFERENCES pipelines(id),
    stage_id TEXT NOT NULL REFERENCES stages(id),
    amount_minor INTEGER,
    currency TEXT NOT NULL DEFAULT 'USD',
    close_date TEXT,
    company_id TEXT REFERENCES companies(id),
    person_id TEXT REFERENCES people(id),
    owner_id TEXT,
    stage_changed_at INTEGER,
    closed_at INTEGER,
    custom TEXT NOT NULL DEFAULT '{}',
    last_activity_at INTEGER,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    deleted_at INTEGER
  );
  CREATE INDEX deals_stage ON deals(pipeline_id, stage_id);
  CREATE INDEX deals_company ON deals(company_id);
  CREATE INDEX deals_person ON deals(person_id);
  CREATE INDEX deals_updated ON deals(updated_at DESC, id DESC);

  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    notes TEXT,
    due_at INTEGER,
    done_at INTEGER,
    assignee_id TEXT,
    related_type TEXT CHECK (related_type IN ('people', 'companies', 'deals')),
    related_id TEXT,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    deleted_at INTEGER
  );
  CREATE INDEX tasks_open ON tasks(assignee_id, done_at, due_at);
  CREATE INDEX tasks_related ON tasks(related_type, related_id);

  CREATE TABLE activities (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL CHECK (type IN ('note', 'email', 'call', 'meeting', 'system')),
    subject TEXT,
    body TEXT,
    direction TEXT CHECK (direction IN ('inbound', 'outbound')),
    occurred_at INTEGER NOT NULL,
    actor_id TEXT,
    source TEXT NOT NULL DEFAULT 'app',
    external_id TEXT,
    metadata TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    deleted_at INTEGER
  );
  CREATE UNIQUE INDEX activities_external ON activities(source, external_id) WHERE external_id IS NOT NULL;

  CREATE TABLE activity_links (
    activity_id TEXT NOT NULL REFERENCES activities(id),
    object_type TEXT NOT NULL,
    object_id TEXT NOT NULL,
    occurred_at INTEGER NOT NULL,
    PRIMARY KEY (object_type, object_id, activity_id)
  ) WITHOUT ROWID;
  CREATE INDEX activity_links_timeline ON activity_links(object_type, object_id, occurred_at DESC, activity_id DESC);

  CREATE TABLE field_defs (
    id TEXT PRIMARY KEY,
    object_type TEXT NOT NULL,
    key TEXT NOT NULL,
    label TEXT NOT NULL,
    type TEXT NOT NULL,
    options TEXT NOT NULL DEFAULT '[]',
    position INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (object_type, key)
  );

  -- Append-only domain events: audit log + future outbox for webhooks/indexing.
  CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    object_type TEXT NOT NULL,
    object_id TEXT,
    actor_id TEXT,
    data TEXT NOT NULL DEFAULT '{}',
    at INTEGER NOT NULL
  );
  CREATE INDEX events_object ON events(object_type, object_id, seq);

  -- Full-text search. search_keys gives each object a stable integer rowid so
  -- updates and deletes touch a single FTS row instead of scanning.
  CREATE TABLE search_keys (
    rowid INTEGER PRIMARY KEY,
    object_type TEXT NOT NULL,
    object_id TEXT NOT NULL,
    UNIQUE (object_type, object_id)
  );
  CREATE VIRTUAL TABLE search USING fts5(
    title, body,
    tokenize = 'unicode61 remove_diacritics 2',
    prefix = '2 3'
  );
  `,
  /* 2: outbox dispatch, webhooks, automations */ `
  ALTER TABLE events ADD COLUMN dispatched INTEGER NOT NULL DEFAULT 0;
  UPDATE events SET dispatched = 1;
  CREATE INDEX events_pending ON events(seq) WHERE dispatched = 0;

  CREATE TABLE webhooks (
    id TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    events TEXT NOT NULL,
    secret TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    last_status INTEGER,
    last_error TEXT,
    last_attempt_at INTEGER,
    consecutive_failures INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE automations (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    trigger TEXT NOT NULL,
    delay_minutes INTEGER NOT NULL DEFAULT 0,
    actions TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    run_count INTEGER NOT NULL DEFAULT 0,
    last_run_at INTEGER,
    last_error TEXT
  );

  -- One row per (automation, triggering event): makes runs idempotent across retries.
  CREATE TABLE automation_runs (
    automation_id TEXT NOT NULL,
    event_seq INTEGER NOT NULL,
    status TEXT NOT NULL,
    detail TEXT,
    at INTEGER NOT NULL,
    PRIMARY KEY (automation_id, event_seq)
  ) WITHOUT ROWID;
  `,
  /* 3: AI suggestions and cache */ `
  CREATE TABLE suggestions (
    id TEXT PRIMARY KEY,
    activity_id TEXT,
    object_type TEXT NOT NULL,
    object_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('update_field', 'create_task')),
    payload TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'dismissed')),
    created_at INTEGER NOT NULL,
    resolved_by TEXT,
    resolved_at INTEGER
  );
  CREATE INDEX suggestions_open ON suggestions(object_type, object_id, status);

  CREATE TABLE ai_cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, created_at INTEGER NOT NULL);
  `,
  /* 4: export jobs */ `
  CREATE TABLE exports (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('export', 'backup', 'restore')),
    status TEXT NOT NULL CHECK (status IN ('running', 'done', 'failed')),
    r2_prefix TEXT NOT NULL,
    rows INTEGER NOT NULL DEFAULT 0,
    bytes INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    finished_at INTEGER
  );
  `,
  /* 5: import id map (re-imports update instead of duplicating) */ `
  CREATE TABLE import_map (
    source TEXT NOT NULL,
    object_type TEXT NOT NULL,
    external_id TEXT NOT NULL,
    object_id TEXT NOT NULL,
    PRIMARY KEY (source, object_type, external_id)
  ) WITHOUT ROWID;
  `,
  /* 6: custom objects */ `
  CREATE TABLE object_defs (
    id TEXT PRIMARY KEY,
    singular TEXT NOT NULL,
    plural TEXT NOT NULL,
    icon TEXT NOT NULL DEFAULT '▣',
    link_companies INTEGER NOT NULL DEFAULT 1,
    link_people INTEGER NOT NULL DEFAULT 0,
    link_deals INTEGER NOT NULL DEFAULT 0,
    position INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    deleted_at INTEGER
  );
  CREATE TABLE records (
    id TEXT PRIMARY KEY,
    object_id TEXT NOT NULL REFERENCES object_defs(id),
    name TEXT NOT NULL,
    company_id TEXT REFERENCES companies(id),
    person_id TEXT REFERENCES people(id),
    deal_id TEXT REFERENCES deals(id),
    owner_id TEXT,
    custom TEXT NOT NULL DEFAULT '{}',
    last_activity_at INTEGER,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    deleted_at INTEGER
  );
  CREATE INDEX records_object ON records(object_id, updated_at DESC, id DESC);
  CREATE INDEX records_company ON records(company_id);
  CREATE INDEX records_person ON records(person_id);
  CREATE INDEX records_deal ON records(deal_id);

  -- Tasks may now belong to custom-object records: widen the CHECK by rebuilding the table.
  CREATE TABLE tasks_new (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    notes TEXT,
    due_at INTEGER,
    done_at INTEGER,
    assignee_id TEXT,
    related_type TEXT CHECK (related_type IN ('people', 'companies', 'deals', 'records')),
    related_id TEXT,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    deleted_at INTEGER
  );
  INSERT INTO tasks_new (id, title, notes, due_at, done_at, assignee_id, related_type, related_id, created_by, created_at, updated_at, version, deleted_at)
    SELECT id, title, notes, due_at, done_at, assignee_id, related_type, related_id, created_by, created_at, updated_at, version, deleted_at FROM tasks;
  DROP TABLE tasks;
  ALTER TABLE tasks_new RENAME TO tasks;
  CREATE INDEX tasks_open ON tasks(assignee_id, done_at, due_at);
  CREATE INDEX tasks_related ON tasks(related_type, related_id);
  `,
  /* 7: saved reports */ `
  CREATE TABLE reports (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    spec TEXT NOT NULL,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  `,
  /* 8: website enrichment */ `
  ALTER TABLE companies ADD COLUMN enrichment TEXT;
  ALTER TABLE companies ADD COLUMN enriched_at INTEGER;
  `,
  /* 9: price book and quotes */ `
  CREATE TABLE products (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    sku TEXT,
    description TEXT,
    unit_price_minor INTEGER NOT NULL,
    currency TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE quotes (
    id TEXT PRIMARY KEY,
    number INTEGER NOT NULL UNIQUE,
    deal_id TEXT NOT NULL REFERENCES deals(id),
    title TEXT,
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sent', 'accepted', 'declined')),
    currency TEXT NOT NULL,
    valid_until TEXT,
    discount_bp INTEGER NOT NULL DEFAULT 0,
    tax_bp INTEGER NOT NULL DEFAULT 0,
    tax_label TEXT,
    notes TEXT,
    terms TEXT,
    bill_to TEXT NOT NULL DEFAULT '{}',
    subtotal_minor INTEGER NOT NULL DEFAULT 0,
    discount_minor INTEGER NOT NULL DEFAULT 0,
    tax_minor INTEGER NOT NULL DEFAULT 0,
    total_minor INTEGER NOT NULL DEFAULT 0,
    pdf_key TEXT,
    pdf_version INTEGER,
    sent_at INTEGER,
    sent_to TEXT,
    decided_at INTEGER,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    deleted_at INTEGER
  );
  CREATE INDEX quotes_deal ON quotes(deal_id, created_at DESC);
  CREATE TABLE quote_lines (
    id TEXT PRIMARY KEY,
    quote_id TEXT NOT NULL REFERENCES quotes(id),
    position INTEGER NOT NULL,
    product_id TEXT,
    name TEXT NOT NULL,
    description TEXT,
    quantity_milli INTEGER NOT NULL,
    unit_price_minor INTEGER NOT NULL,
    discount_bp INTEGER NOT NULL DEFAULT 0,
    total_minor INTEGER NOT NULL
  );
  CREATE INDEX quote_lines_quote ON quote_lines(quote_id, position);
  `,
  /* 10: company phone and address (filled from the directory or by hand) */ `
  ALTER TABLE companies ADD COLUMN phone TEXT;
  ALTER TABLE companies ADD COLUMN street TEXT;
  ALTER TABLE companies ADD COLUMN city TEXT;
  ALTER TABLE companies ADD COLUMN state TEXT;
  ALTER TABLE companies ADD COLUMN postal_code TEXT;
  `,
  /* 11: reply capture for email sent from the CRM */ `
  CREATE TABLE reply_tokens (
    token TEXT PRIMARY KEY,
    person_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX reply_tokens_age ON reply_tokens(created_at);
  `,
  /* 12: indexes for lookups by activity and by time */ `
  -- "Which records does this activity belong to?" (deal contact counts, search targets, erasure, webhooks).
  -- The primary key leads with (object_type, object_id), so without this every such lookup scanned.
  CREATE INDEX activity_links_activity ON activity_links(activity_id, object_type);
  -- Dashboard activity chart and reports filter activities by time.
  CREATE INDEX activities_occurred ON activities(occurred_at);
  -- Retention clean-up.
  CREATE INDEX automation_runs_at ON automation_runs(at);
  `,
  /* 13: public records linked to a company (SEC, IRS nonprofit, SAM.gov), keyed by source */ `
  ALTER TABLE companies ADD COLUMN public_records TEXT;
  `,
  /* 14: saved views, email templates, public quote links, web-to-lead forms, deal contacts, attachments, calendar tokens */ `
  CREATE TABLE saved_views (
    id TEXT PRIMARY KEY,
    object_type TEXT NOT NULL CHECK (object_type IN ('people', 'companies', 'deals', 'tasks', 'records')),
    object_id TEXT,
    name TEXT NOT NULL,
    config TEXT NOT NULL DEFAULT '{}',
    shared INTEGER NOT NULL DEFAULT 1,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX saved_views_object ON saved_views(object_type, object_id);

  CREATE TABLE email_templates (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE lead_forms (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    token_preview TEXT NOT NULL,
    heading TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    submit_label TEXT NOT NULL DEFAULT 'Send message',
    success_message TEXT NOT NULL DEFAULT 'Thanks! We''ll be in touch shortly.',
    fields TEXT NOT NULL DEFAULT '[]',
    create_deal INTEGER NOT NULL DEFAULT 1,
    pipeline_id TEXT,
    stage_id TEXT,
    owner_id TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    submissions INTEGER NOT NULL DEFAULT 0,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE deal_people (
    deal_id TEXT NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
    person_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
    role TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    PRIMARY KEY (deal_id, person_id)
  ) WITHOUT ROWID;
  CREATE INDEX deal_people_person ON deal_people(person_id);

  CREATE TABLE attachments (
    id TEXT PRIMARY KEY,
    object_type TEXT NOT NULL CHECK (object_type IN ('people', 'companies', 'deals', 'records')),
    object_id TEXT NOT NULL,
    filename TEXT NOT NULL,
    content_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    r2_key TEXT NOT NULL,
    uploaded_by TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX attachments_object ON attachments(object_type, object_id, created_at DESC);

  CREATE TABLE calendar_tokens (
    user_id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL
  );

  ALTER TABLE quotes ADD COLUMN share_token_hash TEXT;
  ALTER TABLE quotes ADD COLUMN share_enabled INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE quotes ADD COLUMN accepted_by_name TEXT;
  ALTER TABLE quotes ADD COLUMN accepted_by_email TEXT;
  ALTER TABLE quotes ADD COLUMN accepted_note TEXT;
  ALTER TABLE quotes ADD COLUMN accepted_ip TEXT;
  CREATE UNIQUE INDEX quotes_share_token ON quotes(share_token_hash) WHERE share_token_hash IS NOT NULL;
  `,
  /* 15: stage rotting threshold, deal lost reason, recurring tasks, follow-up sequences */ `
  ALTER TABLE stages ADD COLUMN rotting_days INTEGER NOT NULL DEFAULT 14;
  ALTER TABLE deals ADD COLUMN lost_reason TEXT;
  ALTER TABLE tasks ADD COLUMN recurrence TEXT CHECK (recurrence IS NULL OR recurrence IN ('daily', 'weekly', 'biweekly', 'monthly'));

  CREATE TABLE sequences (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    steps TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE sequence_enrollments (
    id TEXT PRIMARY KEY,
    sequence_id TEXT NOT NULL REFERENCES sequences(id) ON DELETE CASCADE,
    person_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
    current_step INTEGER NOT NULL DEFAULT 0,
    next_run_at INTEGER,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'replied', 'completed')),
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX seq_enroll_person ON sequence_enrollments(person_id, status);
  CREATE INDEX seq_enroll_due ON sequence_enrollments(status, next_run_at);
  `,
  /* 16: auto-sequence schedule, revenue goals, global tags, notifications, booking links, Slack/Teams chat alerts */ `
  ALTER TABLE sequences ADD COLUMN auto_send INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sequences ADD COLUMN weekdays_only INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE sequences ADD COLUMN send_start_hour INTEGER NOT NULL DEFAULT 8;
  ALTER TABLE sequences ADD COLUMN send_end_hour INTEGER NOT NULL DEFAULT 18;
  ALTER TABLE sequences ADD COLUMN timezone TEXT NOT NULL DEFAULT 'UTC';

  CREATE TABLE revenue_goals (
    id TEXT PRIMARY KEY,
    period TEXT NOT NULL,
    owner_id TEXT,
    currency TEXT NOT NULL DEFAULT 'USD',
    target_minor INTEGER NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX revenue_goals_scope ON revenue_goals(period, coalesce(owner_id, ''), currency);

  CREATE TABLE tags (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT 'indigo',
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX tags_name_ci ON tags(lower(name));

  CREATE TABLE record_tags (
    object_type TEXT NOT NULL CHECK (object_type IN ('people', 'companies', 'deals')),
    object_id TEXT NOT NULL,
    tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (object_type, object_id, tag_id)
  ) WITHOUT ROWID;
  CREATE INDEX record_tags_tag ON record_tags(tag_id, object_type);

  CREATE TABLE notifications (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    type TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    link TEXT,
    read_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX notifications_user ON notifications(user_id, read_at, created_at DESC);

  CREATE TABLE booking_links (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    token_preview TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    duration_min INTEGER NOT NULL DEFAULT 30,
    days_of_week TEXT NOT NULL DEFAULT '[1,2,3,4,5]',
    start_hour INTEGER NOT NULL DEFAULT 9,
    end_hour INTEGER NOT NULL DEFAULT 17,
    timezone TEXT NOT NULL DEFAULT 'UTC',
    location TEXT NOT NULL DEFAULT 'Video call',
    create_deal INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    bookings_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE bookings (
    id TEXT PRIMARY KEY,
    link_id TEXT NOT NULL REFERENCES booking_links(id) ON DELETE CASCADE,
    host_user_id TEXT NOT NULL,
    person_id TEXT,
    deal_id TEXT,
    guest_name TEXT NOT NULL,
    guest_email TEXT NOT NULL,
    start_at INTEGER NOT NULL,
    end_at INTEGER NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX bookings_link_time ON bookings(link_id, start_at);

  CREATE TABLE chat_alerts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    provider TEXT NOT NULL CHECK (provider IN ('slack', 'teams')),
    url TEXT NOT NULL,
    events TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1,
    last_status INTEGER,
    last_at INTEGER,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  `,
  /* 17: lead routing, stage playbooks & checklists, quote revisions/e-sign/nudges, scheduled reports, email open/click tracking */ `
  CREATE TABLE lead_routing_rules (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    position INTEGER NOT NULL DEFAULT 0,
    mode TEXT NOT NULL DEFAULT 'round_robin' CHECK (mode IN ('round_robin', 'direct')),
    apply_to TEXT NOT NULL DEFAULT 'all' CHECK (apply_to IN ('all', 'forms', 'deals', 'people')),
    match_field TEXT NOT NULL DEFAULT 'any',
    match_op TEXT NOT NULL DEFAULT 'contains',
    match_value TEXT NOT NULL DEFAULT '',
    assignee_ids TEXT NOT NULL DEFAULT '[]',
    cursor_index INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX lead_routing_pos ON lead_routing_rules(enabled, position);

  CREATE TABLE stage_playbooks (
    stage_id TEXT PRIMARY KEY REFERENCES stages(id) ON DELETE CASCADE,
    guidance TEXT NOT NULL DEFAULT '',
    items TEXT NOT NULL DEFAULT '[]',
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE deal_checklist_progress (
    deal_id TEXT NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
    stage_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    checked_by TEXT,
    checked_at INTEGER NOT NULL,
    PRIMARY KEY (deal_id, stage_id, item_id)
  ) WITHOUT ROWID;

  ALTER TABLE quotes ADD COLUMN revision_group_id TEXT;
  ALTER TABLE quotes ADD COLUMN revision_number INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE quotes ADD COLUMN signature_type TEXT;
  ALTER TABLE quotes ADD COLUMN signature_data TEXT;
  ALTER TABLE quotes ADD COLUMN signature_hash TEXT;
  ALTER TABLE quotes ADD COLUMN expiry_nudged_at INTEGER;
  CREATE INDEX quotes_revision_group ON quotes(revision_group_id, revision_number);

  CREATE TABLE report_schedules (
    id TEXT PRIMARY KEY,
    report_id TEXT NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    recipients TEXT NOT NULL DEFAULT '[]',
    cadence TEXT NOT NULL DEFAULT 'weekly' CHECK (cadence IN ('daily', 'weekly', 'monthly')),
    day_of_week INTEGER NOT NULL DEFAULT 1,
    hour_utc INTEGER NOT NULL DEFAULT 8,
    enabled INTEGER NOT NULL DEFAULT 1,
    last_sent_at INTEGER,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX report_schedules_enabled ON report_schedules(enabled, cadence, hour_utc);

  CREATE TABLE email_tracking (
    id TEXT PRIMARY KEY,
    token TEXT NOT NULL UNIQUE,
    activity_id TEXT NOT NULL REFERENCES activities(id) ON DELETE CASCADE,
    person_id TEXT NOT NULL,
    sender_id TEXT NOT NULL,
    subject TEXT NOT NULL DEFAULT '',
    opens INTEGER NOT NULL DEFAULT 0,
    first_opened_at INTEGER,
    last_opened_at INTEGER,
    clicks INTEGER NOT NULL DEFAULT 0,
    first_clicked_at INTEGER,
    last_clicked_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX email_tracking_activity ON email_tracking(activity_id);

  CREATE TABLE email_tracking_links (
    id TEXT PRIMARY KEY,
    tracking_id TEXT NOT NULL REFERENCES email_tracking(id) ON DELETE CASCADE,
    token TEXT NOT NULL UNIQUE,
    target_url TEXT NOT NULL,
    clicks INTEGER NOT NULL DEFAULT 0,
    last_clicked_at INTEGER
  );
  CREATE INDEX email_tracking_links_parent ON email_tracking_links(tracking_id);
  `,
  /* 18: editable and pinnable timeline activities */ `
  ALTER TABLE activities ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE activities ADD COLUMN updated_at INTEGER;
  CREATE INDEX activities_pinned ON activities(pinned) WHERE pinned = 1 AND deleted_at IS NULL;
  `,
  /* 19: indexes for list sorts, owner filters, trash, notifications, bookings and retention (each checked with EXPLAIN QUERY PLAN) */ `
  -- "Name A-Z" and "Newest" sorts, and the default task order, without sorting the whole table.
  CREATE INDEX people_name ON people(lower(first_name || ' ' || coalesce(last_name, '')), id) WHERE deleted_at IS NULL;
  CREATE INDEX deals_name ON deals(lower(name), id) WHERE deleted_at IS NULL;
  CREATE INDEX tasks_name ON tasks(lower(title), id) WHERE deleted_at IS NULL;
  CREATE INDEX tasks_due_open ON tasks(coalesce(due_at, 9007199254740991), id) WHERE deleted_at IS NULL AND done_at IS NULL;
  CREATE INDEX people_created ON people(created_at DESC, id DESC);
  CREATE INDEX companies_created ON companies(created_at DESC, id DESC);
  CREATE INDEX deals_created ON deals(created_at DESC, id DESC);
  -- Owner filters (and every list in owner-only mode), plus "closing soon" on Today and in digests.
  CREATE INDEX people_owner ON people(owner_id, updated_at DESC, id DESC);
  CREATE INDEX companies_owner ON companies(owner_id, updated_at DESC, id DESC);
  CREATE INDEX deals_owner ON deals(owner_id, updated_at DESC, id DESC);
  CREATE INDEX deals_owner_close ON deals(owner_id, close_date) WHERE deleted_at IS NULL AND close_date IS NOT NULL;
  -- Trash list and the nightly purge.
  CREATE INDEX people_trash ON people(deleted_at) WHERE deleted_at IS NOT NULL;
  CREATE INDEX companies_trash ON companies(deleted_at) WHERE deleted_at IS NOT NULL;
  CREATE INDEX deals_trash ON deals(deleted_at) WHERE deleted_at IS NOT NULL;
  CREATE INDEX tasks_trash ON tasks(deleted_at) WHERE deleted_at IS NOT NULL;
  CREATE INDEX records_trash ON records(deleted_at) WHERE deleted_at IS NOT NULL;
  CREATE INDEX activities_trash ON activities(deleted_at) WHERE deleted_at IS NOT NULL;
  -- Newest notifications first (the old index put read_at between user and time).
  CREATE INDEX notifications_user_recent ON notifications(user_id, created_at DESC);
  -- Audit-log retention, booking availability and conflicts, erasure.
  CREATE INDEX events_at ON events(at);
  CREATE INDEX bookings_host ON bookings(host_user_id, start_at);
  CREATE INDEX reply_tokens_person ON reply_tokens(person_id);
  `,
  /* 20: unsubscribe for sequence emails. Suppressions hold a hash of the address, so an opt-out is still honoured after the person is erased. */ `
  CREATE TABLE email_suppressions (
    email_hash TEXT PRIMARY KEY,
    reason TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE unsubscribe_tokens (
    token TEXT PRIMARY KEY,
    person_id TEXT NOT NULL,
    email_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX unsubscribe_tokens_person ON unsubscribe_tokens(person_id);
  `,
  /* 21: sort lists by a column header (last activity, amount, close date; Z-A reuses the name indexes) */ `
  CREATE INDEX people_activity ON people(coalesce(last_activity_at, 0), id) WHERE deleted_at IS NULL;
  CREATE INDEX companies_activity ON companies(coalesce(last_activity_at, 0), id) WHERE deleted_at IS NULL;
  CREATE INDEX deals_activity ON deals(coalesce(last_activity_at, 0), id) WHERE deleted_at IS NULL;
  CREATE INDEX deals_amount ON deals(coalesce(amount_minor, 0), id) WHERE deleted_at IS NULL;
  CREATE INDEX deals_close_asc ON deals(coalesce(close_date, '9999-12-31'), id) WHERE deleted_at IS NULL;
  CREATE INDEX deals_close_desc ON deals(coalesce(close_date, '0000-01-01'), id) WHERE deleted_at IS NULL;
  CREATE INDEX companies_name_live ON companies(lower(name), id) WHERE deleted_at IS NULL;
  `,
  /* 22: erasure clean-up that ran out of queue retries is kept here and re-queued nightly until it succeeds */ `
  CREATE TABLE pending_purges (
    id TEXT PRIMARY KEY,
    r2_keys TEXT NOT NULL,
    vector_ids TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    requeued INTEGER NOT NULL DEFAULT 0
  );
  -- How many of a run's actions finished, so a retry resumes after them instead of redoing them.
  ALTER TABLE automation_runs ADD COLUMN done_actions INTEGER NOT NULL DEFAULT 0;
  -- A scheduled report's hour, weekday and month day are in this time zone (DST-aware). Existing ones stay UTC.
  ALTER TABLE report_schedules ADD COLUMN timezone TEXT NOT NULL DEFAULT 'UTC';
  `,
  /* 23: audit log filters (security events by type, anyone's actions by person) */ `
  CREATE INDEX events_type ON events(type, seq);
  CREATE INDEX events_actor ON events(actor_id, seq);
  `,
  /* 24: large workspaces. Indexes for the pipeline board, the task tabs, the dashboard, goals and
     leaderboard, quote reminders, nightly clean-up, and merge/erase; and every email in lowercase,
     so a lookup by address can use the people_email index. */ `
  CREATE INDEX deals_pipeline_updated ON deals(pipeline_id, updated_at DESC, id DESC) WHERE deleted_at IS NULL;
  CREATE INDEX deals_pipeline_amount ON deals(pipeline_id, amount_minor DESC) WHERE deleted_at IS NULL;
  CREATE INDEX deals_pipeline_closed ON deals(pipeline_id, closed_at) WHERE deleted_at IS NULL AND closed_at IS NOT NULL;
  CREATE INDEX deals_closed_time ON deals(coalesce(closed_at, stage_changed_at, updated_at)) WHERE deleted_at IS NULL;
  CREATE INDEX deals_currency_close ON deals(currency, close_date) WHERE deleted_at IS NULL;
  CREATE INDEX deals_company_updated ON deals(company_id, updated_at DESC, id DESC) WHERE deleted_at IS NULL;
  CREATE INDEX people_company_updated ON people(company_id, updated_at DESC, id DESC) WHERE deleted_at IS NULL;
  CREATE INDEX tasks_open_assignee_due ON tasks(assignee_id, coalesce(due_at, 9007199254740991), id) WHERE deleted_at IS NULL AND done_at IS NULL;
  CREATE INDEX tasks_done_updated ON tasks(updated_at DESC, id DESC) WHERE deleted_at IS NULL AND done_at IS NOT NULL;
  CREATE INDEX tasks_done_assignee ON tasks(assignee_id, updated_at DESC, id DESC) WHERE deleted_at IS NULL AND done_at IS NOT NULL;
  CREATE INDEX tasks_done_at ON tasks(done_at) WHERE deleted_at IS NULL AND done_at IS NOT NULL;
  CREATE INDEX activities_recent ON activities(occurred_at, type, actor_id) WHERE deleted_at IS NULL;
  CREATE INDEX quotes_expiry ON quotes(valid_until) WHERE deleted_at IS NULL AND status = 'sent' AND expiry_nudged_at IS NULL;
  CREATE INDEX seq_enroll_sequence ON sequence_enrollments(sequence_id, status);
  CREATE INDEX suggestions_activity ON suggestions(activity_id);
  CREATE INDEX suggestions_resolved ON suggestions(resolved_at) WHERE status <> 'open';
  CREATE INDEX notifications_created ON notifications(created_at);
  CREATE INDEX notifications_read ON notifications(read_at) WHERE read_at IS NOT NULL;
  CREATE INDEX ai_cache_created ON ai_cache(created_at);
  CREATE INDEX email_tracking_person ON email_tracking(person_id);
  CREATE INDEX bookings_person ON bookings(person_id) WHERE person_id IS NOT NULL;
  -- Older versions could store an address with capitals. Two live people can't share an address,
  -- so a row is left as it is when its lowercase form is already taken.
  UPDATE people SET email = lower(trim(email))
  WHERE email IS NOT NULL AND email <> lower(trim(email))
    AND (deleted_at IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM people o WHERE o.email = lower(trim(people.email)) AND o.deleted_at IS NULL AND o.id <> people.id));
  `,
];
