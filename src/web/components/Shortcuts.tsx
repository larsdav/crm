import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { Dialog } from "./ui";

/** Where "g then <key>" goes. */
const GO: Record<string, { path: string; label: string }> = {
  t: { path: "", label: "Today" },
  p: { path: "/people", label: "People" },
  c: { path: "/companies", label: "Companies" },
  d: { path: "/deals", label: "Deals" },
  k: { path: "/tasks", label: "Tasks" },
  h: { path: "/dashboard", label: "Dashboard" },
  r: { path: "/reports", label: "Reports" },
  s: { path: "/settings", label: "Settings" },
};

export const SHORTCUTS: { keys: string[]; label: string }[] = [
  { keys: ["⌘K", "/"], label: "Search and jump to anything" },
  { keys: ["c"], label: "Create a record" },
  { keys: ["?"], label: "Show these shortcuts" },
  ...Object.entries(GO).map(([k, v]) => ({ keys: ["g", k], label: `Go to ${v.label}` })),
  { keys: ["j", "k"], label: "Lists: move down / up" },
  { keys: ["Enter"], label: "Lists: open the highlighted record" },
  { keys: ["x"], label: "Lists: select the highlighted row" },
  { keys: ["Esc"], label: "Close a dialog or menu" },
];

/**
 * Whether a key belongs to a "g" sequence (pressed within 1.2s of "g"), so other single-key
 * shortcuts stand aside for it. Window listeners run in mount order, which varies, so this
 * works whichever listener sees the key first.
 */
let gPendingUntil = 0;
let consumed: KeyboardEvent | null = null;
export const inGoSequence = (e: KeyboardEvent) => e === consumed || (Date.now() < gPendingUntil && e.key !== "g");

const typingIn = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  return !!el && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName));
};

/** "g" sequences, "/" and "?" for the workspace (single keys never fire while typing or behind a dialog). */
export function WorkspaceShortcuts({ wid, onSearch, onCreate }: { wid: string; onSearch: () => void; onCreate?: () => void }) {
  const navigate = useNavigate();
  const [help, setHelp] = useState(false);
  const pendingG = useRef(0);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || typingIn(e.target) || document.querySelector("dialog[open]")) return;
      if (Date.now() - pendingG.current < 1200) {
        pendingG.current = 0;
        gPendingUntil = 0;
        consumed = e;
        const dest = GO[e.key.toLowerCase()];
        if (dest) {
          e.preventDefault();
          navigate({ to: `/w/${wid}${dest.path}` } as never);
        }
        return;
      }
      if (e.key === "g") {
        pendingG.current = Date.now();
        gPendingUntil = Date.now() + 1200;
      } else if (e.key === "c" && onCreate) {
        e.preventDefault();
        onCreate();
      } else if (e.key === "/") {
        e.preventDefault();
        onSearch();
      } else if (e.key === "?") {
        e.preventDefault();
        setHelp(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [wid, navigate, onSearch, onCreate]);
  return (
    <Dialog open={help} onClose={() => setHelp(false)} title="Keyboard shortcuts">
      <table className="w-full text-sm">
        <tbody>
          {SHORTCUTS.map((s) => (
            <tr key={s.label} className="border-t border-border first:border-0">
              <td className="whitespace-nowrap py-1.5 pr-4">
                {s.keys.map((k, i) => (
                  <span key={k}>
                    {i > 0 && <span className="mx-1 text-xs text-muted">{s.keys[0] === "g" ? "then" : "or"}</span>}
                    <kbd className="rounded border border-border bg-surface px-1.5 py-0.5 font-mono text-xs">{k}</kbd>
                  </span>
                ))}
              </td>
              <td className="py-1.5 text-muted">{s.label}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Dialog>
  );
}
