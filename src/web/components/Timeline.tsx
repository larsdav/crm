import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { type Activity, api, type Page } from "../lib/api";
import { dateTime, initials, relative } from "../lib/format";
import { invalidateRecords, useMembers } from "../lib/hooks";
import { useWorkspace } from "./Shell";
import { Badge, Button, cx, QueryError, Skeleton, Textarea, useToast } from "./ui";

const ICON: Record<Activity["type"], string> = { note: "📝", email: "✉", call: "📞", meeting: "👥", system: "•" };

export function Timeline({ type, id }: { type: "people" | "companies" | "deals" | "records"; id: string }) {
  const { wid, canEdit } = useWorkspace();
  const members = useMembers(wid);
  const memberName = (uid: string | null) => {
    if (uid?.startsWith("automation:")) return "an automation";
    if (uid?.startsWith("apikey:")) return "the API";
    const m = members.data?.members.find((x) => x.id === uid);
    return m ? (m.name ?? m.email) : "Someone";
  };
  const q = useInfiniteQuery({
    queryKey: ["w", wid, "timeline", type, id],
    queryFn: ({ pageParam, signal }) => api<Page<Activity>>(`/w/${wid}/${type}/${id}/timeline${pageParam ? `?cursor=${encodeURIComponent(pageParam)}` : ""}`, { signal }),
    initialPageParam: "",
    getNextPageParam: (l) => l.next_cursor ?? undefined,
  });
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <section aria-label="Activity" className="space-y-4">
      {canEdit && <Composer type={type} id={id} />}
      {q.isLoading && (
        // Same rail and cards as real entries.
        <div aria-hidden data-skeleton className="space-y-4 border-l border-border pl-5">
          {[0, 1, 2].map((i) => (
            <div key={i} className="space-y-2 rounded-[var(--radius-card)] border border-border p-3">
              <Skeleton className="h-3 w-40" />
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-4 w-2/3" />
            </div>
          ))}
        </div>
      )}
      {q.error && <QueryError error={q.error} retry={() => q.refetch()} title="Couldn't load activity" />}
      {!q.isLoading && !q.error && items.length === 0 && (
        <p className="text-sm text-muted">No activity yet. Log a note, or forward an email to your workspace address.</p>
      )}
      {items.length > 0 && (
      <ol className="relative space-y-4 border-l border-border pl-5">
        {items.map((a) => (
          <li key={a.id} className="relative">
            <span aria-hidden className="absolute -left-[29px] flex size-5 items-center justify-center rounded-full border border-border bg-bg text-[10px]">
              {ICON[a.type]}
            </span>
            {a.type === "system" ? (
              <p className="text-xs text-muted">
                {a.subject} · {memberName(a.actor_id)} · <time dateTime={new Date(a.occurred_at).toISOString()}>{relative(a.occurred_at)}</time>
              </p>
            ) : (
              <ActivityItem a={a} who={memberName(a.actor_id)} />
            )}
          </li>
        ))}
      </ol>
      )}
      {q.hasNextPage && (
        <Button size="sm" onClick={() => q.fetchNextPage()} loading={q.isFetchingNextPage}>
          Show older
        </Button>
      )}
    </section>
  );
}

/** Safely split text into plain spans and highlighted @mention chips (never HTML). */
function renderWithMentions(text: string) {
  const parts = text.split(/(@[a-zA-Z0-9._%+-]+)/g);
  return parts.map((part, i) =>
    /^@[a-zA-Z0-9._%+-]{2,}$/.test(part) ? (
      <span key={i} className="rounded bg-accent-soft px-1 font-medium text-accent">
        {part}
      </span>
    ) : (
      part
    ),
  );
}

function ActivityItem({ a, who }: { a: Activity; who: string }) {
  const [expanded, setExpanded] = useState(false);
  const long = (a.body?.length ?? 0) > 400;
  const label = a.type === "email" ? (a.direction === "outbound" ? "Email sent" : "Email received") : a.type[0].toUpperCase() + a.type.slice(1);
  return (
    <article className="rounded-[var(--radius-card)] border border-border bg-bg p-3">
      <header className="mb-1 flex flex-wrap items-center gap-2 text-xs text-muted">
        <Badge tone={a.type === "email" ? "accent" : "neutral"}>{label}</Badge>
        {a.type === "email" && a.direction === "outbound" && a.tracking && (
          <>
            <span title={a.tracking.last_opened_at ? `Last opened ${dateTime(a.tracking.last_opened_at)}` : "Tracking enabled"}>
              <Badge tone={a.tracking.opens > 0 ? "success" : "neutral"}>
                {a.tracking.opens > 0 ? `Opened ${a.tracking.opens}×` : "Unopened"}
              </Badge>
            </span>
            {a.tracking.clicks > 0 && (
              <span title={a.tracking.last_clicked_at ? `Last clicked ${dateTime(a.tracking.last_clicked_at)}` : undefined}>
                <Badge tone="accent">Clicked {a.tracking.clicks}×</Badge>
              </span>
            )}
          </>
        )}
        {a.type === "email" && a.metadata.from && <span>from {a.metadata.from.name || a.metadata.from.email}</span>}
        <span>logged by {who}</span>
        <time className="ml-auto" dateTime={new Date(a.occurred_at).toISOString()} title={dateTime(a.occurred_at)}>
          {relative(a.occurred_at)}
        </time>
      </header>
      {a.subject && <p className="text-sm font-medium">{a.subject}</p>}
      {a.body && (
        <>
          {/* Rendered as text, never HTML: email content is untrusted. */}
          <p className={cx("whitespace-pre-wrap break-words text-sm", !expanded && long && "line-clamp-6")}>
            {a.type === "email" ? a.body : renderWithMentions(a.body)}
          </p>
          {long && (
            <button type="button" className="mt-1 text-xs text-accent hover:underline" onClick={() => setExpanded((e) => !e)}>
              {expanded ? "Show less" : "Show more"}
            </button>
          )}
        </>
      )}
    </article>
  );
}

function findMentionAtCaret(text: string, caret: number): { start: number; end: number; query: string } | null {
  const before = text.slice(0, caret);
  const match = /(?:^|[\s(])@([A-Za-z0-9._%+-]*)$/.exec(before);
  if (!match) return null;
  const query = match[1];
  return { start: caret - query.length - 1, end: caret, query };
}

function Composer({ type, id }: { type: "people" | "companies" | "deals" | "records"; id: string }) {
  const { wid, userId } = useWorkspace();
  const members = useMembers(wid);
  const qc = useQueryClient();
  const toast = useToast();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [kind, setKind] = useState<"note" | "call" | "meeting">("note");
  const [body, setBody] = useState("");
  const [mention, setMention] = useState<{ start: number; end: number; query: string } | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const add = useMutation({
    mutationFn: () => api(`/w/${wid}/notes`, { body: { target_type: type, target_id: id, body, type: kind } }),
    onSuccess: () => {
      setBody("");
      setMention(null);
      invalidateRecords(qc, wid);
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  const KINDS = ["note", "call", "meeting"] as const;
  const submit = () => {
    if (body.trim() && !add.isPending) add.mutate();
  };
  const allTeammates = useMemo(
    () => (members.data?.members ?? []).filter((m) => m.id !== userId),
    [members.data?.members, userId],
  );
  const quickTeammates = allTeammates.slice(0, 5);
  const mentionMatches = useMemo(() => {
    if (!mention) return [];
    const q = mention.query.toLowerCase();
    return allTeammates
      .filter((m) => {
        if (!q) return true;
        const emailLower = m.email.toLowerCase();
        const localPart = emailLower.split("@")[0];
        const nameLower = (m.name ?? "").toLowerCase();
        const compactName = nameLower.replace(/\s+/g, "");
        return nameLower.includes(q) || compactName.includes(q) || localPart.includes(q) || emailLower.includes(q);
      })
      .slice(0, 8);
  }, [allTeammates, mention]);

  useEffect(() => {
    setActiveIndex(0);
  }, [mention?.query, mentionMatches.length]);

  const syncMention = (nextBody: string, caret: number | null) => {
    if (caret === null) return setMention(null);
    setMention(findMentionAtCaret(nextBody, caret));
  };

  const applyMention = (handle: string) => {
    if (mention) {
      const prefix = body.slice(0, mention.start);
      const suffix = body.slice(mention.end);
      const insertion = `@${handle} `;
      const nextBody = `${prefix}${insertion}${suffix.startsWith(" ") ? suffix.slice(1) : suffix}`;
      const nextCaret = prefix.length + insertion.length;
      setBody(nextBody);
      setMention(null);
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(nextCaret, nextCaret);
      });
      return;
    }
    setBody((prev) => `${prev}${prev && !/\s$/.test(prev) ? " " : ""}@${handle} `);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const showMentionPopover = Boolean(mention && (mentionMatches.length > 0 || (allTeammates.length === 0 && !members.isLoading)));

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      className="rounded-[var(--radius-card)] border border-border bg-surface p-3"
    >
      <div role="radiogroup" aria-label="Activity type" className="mb-2 flex gap-1">
        {KINDS.map((k, i) => (
          <button
            key={k}
            type="button"
            role="radio"
            aria-checked={kind === k}
            // Radio group keyboard pattern: one tab stop, arrows move the selection.
            tabIndex={kind === k ? 0 : -1}
            onKeyDown={(e) => {
              const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
              if (!step) return;
              e.preventDefault();
              const next = KINDS[(i + step + KINDS.length) % KINDS.length];
              setKind(next);
              (e.currentTarget.parentElement?.children[KINDS.indexOf(next)] as HTMLElement | undefined)?.focus();
            }}
            onClick={() => setKind(k)}
            className={cx("h-8 rounded px-2.5 text-xs capitalize", kind === k ? "bg-accent-soft text-accent" : "text-muted hover:bg-surface-2")}
          >
            {ICON[k]} {k}
          </button>
        ))}
      </div>
      <div className="relative">
        <Textarea
          ref={textareaRef}
          aria-label={`Log a ${kind}`}
          aria-expanded={showMentionPopover}
          aria-autocomplete="list"
          placeholder={kind === "note" ? "Write a note… Type @ to tag a teammate" : `What happened on the ${kind}? Type @ to tag a teammate`}
          value={body}
          onChange={(e) => {
            const nextVal = e.target.value;
            setBody(nextVal);
            syncMention(nextVal, e.target.selectionStart);
          }}
          onClick={(e) => syncMention(e.currentTarget.value, e.currentTarget.selectionStart)}
          onKeyUp={(e) => {
            if (["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(e.key)) return;
            syncMention(e.currentTarget.value, e.currentTarget.selectionStart);
          }}
          onBlur={() => setMention(null)}
          onKeyDown={(e) => {
            if (showMentionPopover && mentionMatches.length > 0) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveIndex((i) => (i + 1) % mentionMatches.length);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveIndex((i) => (i - 1 + mentionMatches.length) % mentionMatches.length);
                return;
              }
              if ((e.key === "Enter" && !e.metaKey && !e.ctrlKey) || e.key === "Tab") {
                e.preventDefault();
                const picked = mentionMatches[activeIndex] ?? mentionMatches[0];
                if (picked) applyMention(picked.email.split("@")[0]);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setMention(null);
                return;
              }
            }
            if (e.key === "Escape" && mention) {
              e.preventDefault();
              setMention(null);
              return;
            }
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit();
          }}
        />
        {showMentionPopover && (
          <div
            role="listbox"
            aria-label="Teammates to mention"
            className="absolute left-0 right-0 z-30 mt-1 max-h-56 overflow-y-auto rounded-md border border-border bg-bg py-1 shadow-lg"
          >
            {mentionMatches.length > 0 ? (
              mentionMatches.map((m, idx) => {
                const handle = m.email.split("@")[0];
                const label = m.name ?? handle;
                return (
                  <button
                    key={m.id}
                    type="button"
                    role="option"
                    aria-selected={idx === activeIndex}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      applyMention(handle);
                    }}
                    onMouseEnter={() => setActiveIndex(idx)}
                    className={cx(
                      "flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm transition-colors",
                      idx === activeIndex ? "bg-accent-soft text-fg" : "hover:bg-surface",
                    )}
                  >
                    <span
                      aria-hidden
                      className="flex size-6 shrink-0 items-center justify-center rounded-full bg-surface-2 text-[11px] font-semibold text-muted"
                    >
                      {initials(label)}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{label}</span>
                      <span className="block truncate text-xs text-muted">
                        @{handle} · {m.email}
                      </span>
                    </span>
                  </button>
                );
              })
            ) : (
              <p className="px-3 py-2 text-xs text-muted">No other teammates in this workspace yet. Invite teammates in Settings to @mention them.</p>
            )}
          </div>
        )}
      </div>
      {quickTeammates.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs">
          <span className="text-muted">Mention:</span>
          {quickTeammates.map((m) => {
            const handle = m.email.split("@")[0];
            return (
              <button
                key={m.id}
                type="button"
                onClick={() => applyMention(handle)}
                className="rounded-full border border-border bg-bg px-2 py-0.5 text-xs text-muted hover:border-accent hover:text-accent"
              >
                @{m.name ? m.name.split(/\s+/)[0] : handle}
              </button>
            );
          })}
        </div>
      )}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-muted">⌘↵ to save · @mention notifies by email</span>
        <Button type="submit" size="sm" variant="primary" loading={add.isPending} disabled={!body.trim()}>
          Log {kind}
        </Button>
      </div>
    </form>
  );
}
