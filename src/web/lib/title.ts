import { useEffect } from "react";

export const APP_NAME = "Clearline";
/** What the tab says on the landing page (and before any route has resolved). */
export const HOME_TITLE = "Clearline — The fast CRM built for closing, not data entry";

export const pageTitle = (title?: string | null) => (title ? `${title} · ${APP_NAME}` : HOME_TITLE);

/*
 * The tab title is the newest page-supplied title (a person's name, a quote number) if a
 * mounted page set one, else the current route's fixed title. Keeping both here means the
 * order in which the router resolves and the page's data loads doesn't matter.
 */
let routeTitle: string | undefined;
const overrides: { title: string }[] = [];

function apply() {
  document.title = pageTitle(overrides.at(-1)?.title ?? routeTitle);
}

export function setRouteTitle(title: string | undefined) {
  routeTitle = title;
  apply();
}

export function useDocumentTitle(title: string | null | undefined) {
  useEffect(() => {
    if (!title) return;
    const entry = { title };
    overrides.push(entry);
    apply();
    return () => {
      overrides.splice(overrides.indexOf(entry), 1);
      apply();
    };
  }, [title]);
}
