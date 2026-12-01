import { Link } from "@tanstack/react-router";
import { cx } from "./ui";

export const LEGAL_LINKS = [
  { doc: "privacy", label: "Privacy Policy" },
  { doc: "terms", label: "Terms of Service" },
  { doc: "security", label: "Security" },
  { doc: "cookies", label: "Cookies" },
  { doc: "dpa", label: "DPA" },
  { doc: "subprocessors", label: "Sub-processors" },
] as const;

export function LegalLinks({ compact = false, className }: { compact?: boolean; className?: string }) {
  return (
    <nav
      aria-label="Legal"
      className={cx(
        "flex flex-wrap items-center",
        compact ? "gap-x-3 gap-y-1" : "gap-x-4 gap-y-1.5",
        className,
      )}
    >
      {LEGAL_LINKS.map((item) => (
        <Link
          key={item.doc}
          to="/legal/$doc"
          params={{ doc: item.doc }}
          className="hover:text-fg hover:underline"
        >
          {item.label}
        </Link>
      ))}
    </nav>
  );
}

export function PoweredByLegalFooter({ className }: { className?: string }) {
  return (
    <footer
      className={cx(
        "flex flex-wrap items-center justify-center gap-x-3 gap-y-1.5 text-center text-xs text-muted",
        className,
      )}
    >
      <span>Powered by Clearline</span>
      <span aria-hidden>·</span>
      <LegalLinks compact className="justify-center" />
    </footer>
  );
}
