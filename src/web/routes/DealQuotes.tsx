import { useMutation } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import type { QuoteStatus } from "../../shared/quotes";
import { useWorkspace } from "../components/Shell";
import { Badge, Button, Card, cx, openRowLink, ROW_LINK, useToast } from "../components/ui";
import { api, type Rec } from "../lib/api";
import { money } from "../lib/format";

// Kept apart from the quote page (Quote.tsx): every record page shows this card, and the quote
// page's code (with the shared quote schemas and zod) only needs to load when a quote is opened.

export const STATUS_TONE: Record<QuoteStatus, "neutral" | "accent" | "success" | "danger"> = { draft: "neutral", sent: "accent", accepted: "success", declined: "danger" };
export const STATUS_LABEL: Record<QuoteStatus, string> = { draft: "Draft", sent: "Sent", accepted: "Accepted", declined: "Declined" };

/** Quotes card on a deal page. */
export function DealQuotes({ wid, deal, items }: { wid: string; deal: Rec; items: Rec[] }) {
  const { canEdit } = useWorkspace();
  const navigate = useNavigate();
  const toast = useToast();
  const create = useMutation({
    mutationFn: () => api<{ id: string }>(`/w/${wid}/quotes`, { body: { deal_id: deal.id } }),
    onSuccess: (q) => navigate({ to: "/w/$wid/quotes/$qid", params: { wid, qid: q.id } }),
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  return (
    <Card
      title={`Quotes (${items.length})`}
      actions={
        canEdit && (
          <Button size="sm" onClick={() => create.mutate()} loading={create.isPending}>
            New quote
          </Button>
        )
      }
    >
      {items.length === 0 ? (
        <p className="text-sm text-muted">No quotes yet.</p>
      ) : (
        <ul className="space-y-2">
          {items.map((x) => (
            <li key={x.id} onClick={openRowLink} className={cx("flex items-center gap-2 rounded text-sm hover:bg-surface-2/50", ROW_LINK)}>
              <Link to="/w/$wid/quotes/$qid" params={{ wid, qid: x.id }} className="font-medium hover:underline">
                Q-{String(x.number)}
              </Link>
              <Badge tone={STATUS_TONE[x.status as QuoteStatus]}>{STATUS_LABEL[x.status as QuoteStatus]}</Badge>
              <span className="ml-auto tabular-nums">{money(x.total_minor as number, x.currency as string)}</span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
