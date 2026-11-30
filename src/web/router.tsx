import { createRootRoute, createRoute, createRouter, lazyRouteComponent, Outlet } from "@tanstack/react-router";
import { Shell } from "./components/Shell";
import { Home, InvitePage, LoginPage, OnboardingPage, VerifyPage } from "./routes/Auth";

const root = createRootRoute({ component: Outlet });

const home = createRoute({ getParentRoute: () => root, path: "/", component: Home });
const login = createRoute({
  getParentRoute: () => root,
  path: "/login",
  validateSearch: (s: Record<string, unknown>): { next?: string; error?: string } => ({
    next: typeof s.next === "string" && s.next.startsWith("/") ? s.next : undefined,
    error: typeof s.error === "string" ? s.error.slice(0, 200) : undefined,
  }),
  component: LoginPage,
});
const verify = createRoute({ getParentRoute: () => root, path: "/auth/verify", component: VerifyPage });
const invite = createRoute({ getParentRoute: () => root, path: "/invite", component: InvitePage });
const onboarding = createRoute({ getParentRoute: () => root, path: "/onboarding", component: OnboardingPage });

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

export const router = createRouter({ routeTree, defaultPreload: "intent" });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
