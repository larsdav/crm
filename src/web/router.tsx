import { createRootRoute, createRoute, createRouter, lazyRouteComponent, Outlet } from "@tanstack/react-router";
import { Shell } from "./components/Shell";
import { FullPageSpinner } from "./components/ui";
import { safeNext } from "./lib/nav";
import { Home } from "./routes/Home";

const root = createRootRoute({ component: Outlet });

const home = createRoute({ getParentRoute: () => root, path: "/", component: Home });
// Sign-in pages (and the passkey library they use) load on demand: signed-in users never need them.
const login = createRoute({
  getParentRoute: () => root,
  path: "/login",
  validateSearch: (s: Record<string, unknown>): { next?: string; error?: string } => ({
    next: safeNext(s.next),
    // An error *code* from the OAuth callback; the page maps known codes to fixed text.
    error: typeof s.error === "string" && /^[a-z_]{1,40}$/.test(s.error) ? s.error : undefined,
  }),
  component: lazyRouteComponent(() => import("./routes/Auth"), "LoginPage"),
});
const verify = createRoute({ getParentRoute: () => root, path: "/auth/verify", component: lazyRouteComponent(() => import("./routes/Auth"), "VerifyPage") });
const invite = createRoute({ getParentRoute: () => root, path: "/invite", component: lazyRouteComponent(() => import("./routes/Auth"), "InvitePage") });
const onboarding = createRoute({ getParentRoute: () => root, path: "/onboarding", component: lazyRouteComponent(() => import("./routes/Auth"), "OnboardingPage") });

export const wsRoute = createRoute({ getParentRoute: () => root, path: "/w/$wid", component: Shell });

// Route-level code splitting keeps the initial bundle small.
const today = createRoute({ getParentRoute: () => wsRoute, path: "/", component: lazyRouteComponent(() => import("./routes/Today"), "Today") });
const people = createRoute({
  getParentRoute: () => wsRoute,
  path: "/people",
  component: lazyRouteComponent(() => import("./routes/ListPage"), "PeoplePage"),
});
const companies = createRoute({
  getParentRoute: () => wsRoute,
  path: "/companies",
  component: lazyRouteComponent(() => import("./routes/ListPage"), "CompaniesPage"),
});
const deals = createRoute({
  getParentRoute: () => wsRoute,
  path: "/deals",
  validateSearch: (s: Record<string, unknown>) => ({
    view: s.view === "table" ? ("table" as const) : ("board" as const),
    pipeline: typeof s.pipeline === "string" ? s.pipeline : undefined,
  }),
  component: lazyRouteComponent(() => import("./routes/Deals"), "DealsPage"),
});
const tasks = createRoute({
  getParentRoute: () => wsRoute,
  path: "/tasks",
  component: lazyRouteComponent(() => import("./routes/Tasks"), "TasksPage"),
});
const dashboard = createRoute({
  getParentRoute: () => wsRoute,
  path: "/dashboard",
  component: lazyRouteComponent(() => import("./routes/Dashboard"), "DashboardPage"),
});
const reports = createRoute({
  getParentRoute: () => wsRoute,
  path: "/reports",
  validateSearch: (s: Record<string, unknown>): { report?: string } => ({
    report: typeof s.report === "string" && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(s.report) ? s.report : undefined,
  }),
  component: lazyRouteComponent(() => import("./routes/Reports"), "ReportsPage"),
});
const settings = createRoute({
  getParentRoute: () => wsRoute,
  path: "/settings",
  component: lazyRouteComponent(() => import("./routes/Settings"), "SettingsPage"),
});
const objectList = createRoute({
  getParentRoute: () => wsRoute,
  path: "/o/$oid",
  component: lazyRouteComponent(() => import("./routes/ObjectPage"), "ObjectListPage"),
});
const findCompanies = createRoute({
  getParentRoute: () => wsRoute,
  path: "/find",
  component: lazyRouteComponent(() => import("./routes/FindCompanies"), "FindCompaniesPage"),
});
const quote = createRoute({
  getParentRoute: () => wsRoute,
  path: "/quotes/$qid",
  component: lazyRouteComponent(() => import("./routes/Quote"), "QuotePage"),
});
const record = createRoute({
  getParentRoute: () => wsRoute,
  path: "/$type/$id",
  component: lazyRouteComponent(() => import("./routes/RecordPage"), "RecordPage"),
});

const routeTree = root.addChildren([
  home,
  login,
  verify,
  invite,
  onboarding,
  wsRoute.addChildren([today, people, companies, deals, tasks, dashboard, reports, settings, objectList, quote, findCompanies, record]),
]);

export const router = createRouter({ routeTree, defaultPreload: "intent", defaultPendingComponent: FullPageSpinner });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
