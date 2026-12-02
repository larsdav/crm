import { useNavigate, useSearch } from "@tanstack/react-router";
import { type ComponentType, type KeyboardEvent, lazy, Suspense, useEffect, useRef } from "react";
import { useWorkspace } from "../components/Shell";
import { cx, SkeletonCard } from "../components/ui";

const WorkspaceTab = lazy(() => import("./settings/WorkspaceTab").then((m) => ({ default: m.WorkspaceTab })));
const PeopleTab = lazy(() => import("./settings/PeopleTab").then((m) => ({ default: m.PeopleTab })));
const DataTab = lazy(() => import("./settings/DataTab").then((m) => ({ default: m.DataTab })));
const CustomiseTab = lazy(() => import("./settings/CustomiseTab").then((m) => ({ default: m.CustomiseTab })));
const IntegrationsTab = lazy(() => import("./settings/IntegrationsTab").then((m) => ({ default: m.IntegrationsTab })));
const AccountTab = lazy(() => import("./settings/AccountTab").then((m) => ({ default: m.AccountTab })));

interface Section {
  id: string;
  label: string;
  show: boolean;
  Component: ComponentType;
}

/**
 * Settings is split into lazy-loaded sections, one open at a time (kept in the URL as ?section=…),
 * so opening Settings only downloads and fetches what that section's cards need.
 */
export function SettingsPage() {
  const { isAdmin, canEdit, role } = useWorkspace();
  const { section: requested } = useSearch({ from: "/w/$wid/settings" });
  const navigate = useNavigate({ from: "/w/$wid/settings" });
  const owner = role === "owner";

  const sections: Section[] = [
    { id: "workspace", label: "Workspace", show: isAdmin, Component: WorkspaceTab },
    { id: "people", label: "People & access", show: true, Component: PeopleTab },
    { id: "data", label: "Data", show: canEdit || isAdmin || owner, Component: DataTab },
    { id: "customise", label: "Customise", show: true, Component: CustomiseTab },
    { id: "integrations", label: "Integrations", show: true, Component: IntegrationsTab },
    { id: "account", label: "Your account", show: true, Component: AccountTab },
  ].filter((x) => x.show);

  const active = sections.find((x) => x.id === requested) ?? sections[0];
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const activeIndex = sections.indexOf(active);

  // On phones the tabs are a sideways-scrolling row: keep the open one in view (e.g. after following a link).
  useEffect(() => {
    tabs.current[activeIndex]?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [activeIndex]);

  const open = (id: string, focus?: number) => {
    navigate({ search: { section: id }, replace: true });
    if (focus !== undefined) tabs.current[focus]?.focus();
  };

  // Arrow keys move between tabs (and open them), as screen-reader users expect of a tab list.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = activeIndex;
    const next =
      e.key === "ArrowDown" || e.key === "ArrowRight" ? (i + 1) % sections.length
      : e.key === "ArrowUp" || e.key === "ArrowLeft" ? (i - 1 + sections.length) % sections.length
      : e.key === "Home" ? 0
      : e.key === "End" ? sections.length - 1
      : -1;
    if (next < 0) return;
    e.preventDefault();
    open(sections[next].id, next);
  };

  const ActiveTab = active.Component;

  return (
    <div className="mx-auto max-w-5xl p-4 md:p-8">
      <h1 className="mb-4 text-xl font-semibold">Settings</h1>
      <div className="grid grid-cols-1 gap-6 md:grid-cols-[180px_minmax(0,1fr)]">
        <div
          role="tablist"
          aria-label="Settings sections"
          aria-orientation="vertical"
          onKeyDown={onKeyDown}
          // A row that scrolls sideways on phones, a column beside the content from md up.
          className="-mx-4 flex min-w-0 gap-1 overflow-x-auto border-b border-border px-4 pb-2 md:mx-0 md:flex-col md:self-start md:overflow-visible md:border-0 md:p-0"
        >
          {sections.map((x, i) => (
            <button
              key={x.id}
              ref={(el) => {
                tabs.current[i] = el;
              }}
              type="button"
              role="tab"
              id={`settings-tab-${x.id}`}
              aria-selected={x === active}
              aria-controls="settings-panel"
              tabIndex={x === active ? 0 : -1}
              onClick={() => open(x.id)}
              className={cx(
                "h-9 shrink-0 whitespace-nowrap rounded-md px-3 text-left text-sm",
                x === active ? "bg-accent-soft font-medium text-accent" : "text-muted hover:bg-surface-2 hover:text-fg",
              )}
            >
              {x.label}
            </button>
          ))}
        </div>
        {/* Only the open section's chunk is loaded and mounted. */}
        <div key={active.id} role="tabpanel" id="settings-panel" aria-labelledby={`settings-tab-${active.id}`} tabIndex={-1} className="min-w-0 space-y-6 focus:outline-none">
          <Suspense fallback={<SkeletonCard lines={4} />}>
            <ActiveTab />
          </Suspense>
        </div>
      </div>
    </div>
  );
}
