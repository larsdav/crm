import { Badge } from "./ui";

/** A deal stage as a coloured badge (won green, lost red, open accent). Its own module so record pages don't load the board. */
export function StageBadge({ kind, name }: { kind: string; name: string }) {
  return <Badge tone={kind === "won" ? "success" : kind === "lost" ? "danger" : "accent"}>{name}</Badge>;
}
