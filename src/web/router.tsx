import type { QueryClient } from "@tanstack/react-query";
import { createRootRouteWithContext, createRoute, createRouter, lazyRouteComponent, Outlet } from "@tanstack/react-router";
import { FullPageSpinner } from "./components/ui";
import { safeNext } from "./lib/nav";
import {
  boardQuery,
  cachedUserId,
  fieldsQuery,
  listQuery,
  membersQuery,
  objectsQuery,
  pipelinesQuery,
  RECORD_TYPES,
  recordQuery,
  tasksQuery,
  todayQuery,
  warm,
} from "./lib/queries";
import { RouteError } from "./components/RouteError";
import { validateListSearch } from "./lib/listState";
import { AppLauncher, Home } from "./routes/Home";
import { NotFound } from "./components/NotFound";
import { setRouteTitle } from "./lib/title";

const root = createRootRouteWithContext<{ queryClient: QueryClient }>()({ component: Outlet });

/*
 * Loaders below only *start* the page's queries (warm() never awaits), so navigation never
 * waits on the network. With defaultPreload: "intent", hovering or focusing a link runs them,
 * so the data is usually there, or on its way, by the time the page renders.
 */

const home = createRoute({
  getParentRoute: () => root,
  path: "/",
  validateSearch: (s: Record<string, unknown>): { landing?: "1" } => ({
    landing: s.landing === "1" || s.landing === 1 ? "1" : undefined,
  }),
  component: Home,
});
const appLauncher = createRoute({ getParentRoute: () => root, path: "/app", component: AppLauncher });
const publicQuote = createRoute({
  staticData: { title: "Quote" },
  getParentRoute: () => root,
  path: "/q/$wid/$token",
  component: lazyRouteComponent(() => import("./routes/PublicQuote"), "PublicQuotePage"),
});
const publicForm = createRoute({
  staticData: { title: "Form" },
  getParentRoute: () => root,
  path: "/f/$wid/$token",
  component: lazyRouteComponent(() => import("./routes/PublicForm"), "PublicFormPage"),
});
const publicBooking = createRoute({
  staticData: { title: "Book a time" },
  getParentRoute: () => root,
  path: "/book/$wid/$token",
  component: lazyRouteComponent(() => import("./routes/PublicBooking"), "PublicBookingPage"),
});
const legalDoc = createRoute({
  staticData: { title: "Legal" },
  getParentRoute: () => root,
  path: "/legal/$doc",
  component: lazyRouteComponent(() => import("./routes/Legal"), "LegalPage"),
});
const privacyAlias = createRoute({
  staticData: { title: "Privacy policy" },
  getParentRoute: () => root,
  path: "/privacy",
  component: () => <PrivacyAlias />,
});
const termsAlias = createRoute({
  staticData: { title: "Terms of service" },
  getParentRoute: () => root,
  path: "/terms",
  component: () => <TermsAlias />,
});
const LazyLegal = lazyRouteComponent(() => import("./routes/Legal"), "LegalPage");
function PrivacyAlias() {
  return <LazyLegal forcedSlug="privacy" />;
}
function TermsAlias() {
  return <LazyLegal forcedSlug="terms" />;
}
// Sign-in pages (and the passkey library they use) load on demand: signed-in users never need them.
const login = createRoute({
  staticData: { title: "Sign in" },
  getParentRoute: () => root,
  path: "/login",
  validateSearch: (s: Record<string, unknown>): { next?: string; error?: string } => ({
    next: safeNext(s.next),
    // An error *code* from the OAuth callback; the page maps known codes to fixed text.
    error: typeof s.error === "string" && /^[a-z_]{1,40}$/.test(s.error) ? s.error : undefined,
  }),
  component: lazyRouteComponent(() => import("./routes/Auth"), "LoginPage"),
});
const verify = createRoute({ staticData: { title: "Signing in" }, getParentRoute: () => root, path: "/auth/verify", component: lazyRouteComponent(() => import("./routes/Auth"), "VerifyPage") });
const invite = createRoute({ staticData: { title: "Join workspace" }, getParentRoute: () => root, path: "/invite", component: lazyRouteComponent(() => import("./routes/Auth"), "InvitePage") });
const onboarding = createRoute({ staticData: { title: "Create a workspace" }, getParentRoute: () => root, path: "/onboarding", component: lazyRouteComponent(() => import("./routes/Auth"), "OnboardingPage") });

export const wsRoute = createRoute({
  getParentRoute: () => root,
  path: "/w/$wid",
  component: lazyRouteComponent(() => import("./components/Shell"), "Shell"),
});

// Route-level code splitting keeps the initial bundle small.
const today = createRoute({
  staticData: { title: "Today" },
  getParentRoute: () => wsRoute,
  path: "/",
  loader: ({ context: { queryClient }, params: { wid } }) => warm(() => queryClient.ensureQueryData(todayQuery(wid))),
  component: lazyRouteComponent(() => import("./routes/Today"), "Today") });
const people = createRoute({
  staticData: { title: "People" },
  getParentRoute: () => wsRoute,
  path: "/people",
  validateSearch: validateListSearch,
  loader: ({ context: { queryClient }, params: { wid } }) => {
    // The list's default view: no search, recently updated first.
    warm(() => queryClient.ensureInfiniteQueryData(listQuery(wid, "people", { sort: "updated_desc" })));
    warm(() => queryClient.ensureQueryData(fieldsQuery(wid)));
  },
  component: lazyRouteComponent(() => import("./routes/ListPage"), "PeoplePage"),
});
const companies = createRoute({
  staticData: { title: "Companies" },
  getParentRoute: () => wsRoute,
  path: "/companies",
  validateSearch: validateListSearch,
  loader: ({ context: { queryClient }, params: { wid } }) => {
    warm(() => queryClient.ensureInfiniteQueryData(listQuery(wid, "companies", { sort: "updated_desc" })));
    warm(() => queryClient.ensureQueryData(fieldsQuery(wid)));
  },
  component: lazyRouteComponent(() => import("./routes/ListPage"), "CompaniesPage"),
});
const deals = createRoute({
  staticData: { title: "Deals" },
  getParentRoute: () => wsRoute,
  path: "/deals",
  validateSearch: (s: Record<string, unknown>) => ({
    ...validateListSearch(s),
    view: s.view === "table" ? ("table" as const) : ("board" as const),
    pipeline: typeof s.pipeline === "string" ? s.pipeline : undefined,
  }),
  loaderDeps: ({ search }) => ({ view: search.view, pipeline: search.pipeline }),
  loader: ({ context: { queryClient }, params: { wid }, deps }) =>
    warm(async () => {
      // The board needs the pipeline first; both requests run without holding up navigation.
      const pipelines = await queryClient.ensureQueryData(pipelinesQuery(wid));
      const pipeline = pipelines.find((p) => p.id === deps.pipeline) ?? pipelines[0];
      if (!pipeline) return;
      if (deps.view === "board") await queryClient.ensureQueryData(boardQuery(wid, pipeline.id, ""));
      else await queryClient.ensureInfiniteQueryData(listQuery(wid, "deals", { pipeline_id: pipeline.id, sort: "updated_desc" }));
    }),
  component: lazyRouteComponent(() => import("./routes/Deals"), "DealsPage"),
});
const tasks = createRoute({
  staticData: { title: "Tasks" },
  getParentRoute: () => wsRoute,
  path: "/tasks",
  validateSearch: (s: Record<string, unknown>): { status?: "open" | "done"; owner?: string; task?: string } => ({
    ...(s.status === "done" || s.status === "open" ? { status: s.status } : {}),
    ...(typeof s.owner === "string" ? { owner: s.owner } : {}),
    ...(typeof s.task === "string" ? { task: s.task } : {}),
  }),
  loader: ({ context: { queryClient }, params: { wid } }) => {
    // Opens on the signed-in user's open tasks.
    const userId = cachedUserId(queryClient);
    if (userId) warm(() => queryClient.ensureInfiniteQueryData(tasksQuery(wid, "open", userId)));
    warm(() => queryClient.ensureQueryData(membersQuery(wid)));
  },
  component: lazyRouteComponent(() => import("./routes/Tasks"), "TasksPage"),
});
const dashboard = createRoute({
  staticData: { title: "Dashboard" },
  getParentRoute: () => wsRoute,
  path: "/dashboard",
  component: lazyRouteComponent(() => import("./routes/Dashboard"), "DashboardPage"),
});
const reports = createRoute({
  staticData: { title: "Reports" },
  getParentRoute: () => wsRoute,
  path: "/reports",
  validateSearch: (s: Record<string, unknown>): { report?: string } => ({
    report: typeof s.report === "string" && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(s.report) ? s.report : undefined,
  }),
  component: lazyRouteComponent(() => import("./routes/Reports"), "ReportsPage"),
});
const settings = createRoute({
  staticData: { title: "Settings" },
  getParentRoute: () => wsRoute,
  path: "/settings",
  // Which section is open; the page falls back to the first one the user can see.
  validateSearch: (s: Record<string, unknown>): { section?: string } => ({
    section: typeof s.section === "string" && /^[a-z]{1,20}$/.test(s.section) ? s.section : undefined,
  }),
  component: lazyRouteComponent(() => import("./routes/Settings"), "SettingsPage"),
});
const objectList = createRoute({
  staticData: { title: "Records" },
  getParentRoute: () => wsRoute,
  path: "/o/$oid",
  loader: ({ context: { queryClient }, params: { wid, oid } }) => {
    warm(() => queryClient.ensureQueryData(objectsQuery(wid)));
    warm(() => queryClient.ensureQueryData(fieldsQuery(wid)));
    warm(() => queryClient.ensureInfiniteQueryData(listQuery(wid, "records", { object_id: oid, sort: "updated_desc" })));
  },
  component: lazyRouteComponent(() => import("./routes/ObjectPage"), "ObjectListPage"),
});
const findCompanies = createRoute({
  staticData: { title: "Find companies" },
  getParentRoute: () => wsRoute,
  path: "/find",
  component: lazyRouteComponent(() => import("./routes/FindCompanies"), "FindCompaniesPage"),
});
const quote = createRoute({
  staticData: { title: "Quote" },
  getParentRoute: () => wsRoute,
  path: "/quotes/$qid",
  component: lazyRouteComponent(() => import("./routes/Quote"), "QuotePage"),
});
const record = createRoute({
  staticData: { title: "Record" },
  getParentRoute: () => wsRoute,
  path: "/$type/$id",
  loader: ({ context: { queryClient }, params: { wid, type, id } }) => {
    if (!(RECORD_TYPES as readonly string[]).includes(type)) return;
    warm(() => queryClient.ensureQueryData(recordQuery(wid, type, id)));
    warm(() => queryClient.ensureQueryData(fieldsQuery(wid)));
    warm(() => queryClient.ensureQueryData(membersQuery(wid)));
    if (type === "deals") warm(() => queryClient.ensureQueryData(pipelinesQuery(wid)));
  },
  component: lazyRouteComponent(() => import("./routes/RecordPage"), "RecordPage"),
});

const routeTree = root.addChildren([
  home,
  appLauncher,
  publicQuote,
  publicForm,
  publicBooking,
  legalDoc,
  privacyAlias,
  termsAlias,
  login,
  verify,
  invite,
  onboarding,
  wsRoute.addChildren([today, people, companies, deals, tasks, dashboard, reports, settings, objectList, quote, findCompanies, record]),
]);

export const router = createRouter({
  routeTree,
  // Supplied by <RouterProvider context={{ queryClient }}> in main.tsx.
  context: { queryClient: undefined! },
  defaultPreload: "intent",
  defaultErrorComponent: RouteError,
  defaultNotFoundComponent: NotFound,
  defaultPendingComponent: FullPageSpinner,
  defaultPendingMs: 250,
  defaultPendingMinMs: 300,
});

// Each page names the tab after itself; pages with a record (a person, a quote) refine it once loaded.
router.subscribe("onResolved", () => {
  const matches = router.state.matches;
  setRouteTitle([...matches].reverse().find((m) => m.staticData?.title)?.staticData.title);
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
  interface StaticDataRouteOption {
    /** The browser tab's title on this page (before " · Clearline"). */
    title?: string;
  }
}
