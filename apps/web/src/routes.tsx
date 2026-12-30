// Every page of the app and the code it loads. Which URLs there are, and which
// name a workspace: docs/architecture.md §11.1.
import type { ComponentType } from "react";
import {
  type LoaderFunction,
  type LoaderFunctionArgs,
  type RouteObject,
  type ShouldRevalidateFunction,
  useLoaderData,
} from "react-router";

import { TooltipProvider } from "@/components/ui/tooltip";
import { type AppMode, AppModeContext } from "@/lib/app-mode";
import { notFound, redirect } from "@/lib/navigation";
import { authOptions, requireUser, requireWorkspaceAdmin } from "@/router/data";
import { ErrorPage } from "@/router/error-page";
import type { RouteHandle } from "@/router/instance";
import { KeepAliveOutlet } from "@/router/keep-alive";

/** Pages that change who is signed in: nothing of the last account stays alive behind them. */
const AUTH_PAGES = new Set(["login", "register", "invite", "onboarding"]);

/** First segments outside the app's own layout, which all other pages share. */
const OUTSIDE = new Set([...AUTH_PAGES, "oauth"]);

async function rootLoader(): Promise<AppMode> {
  // Only what is shown depends on it, never what is allowed: a server that
  // can't say is treated like any other.
  return authOptions(null).then(
    ({ mode }) => mode,
    () => "server"
  );
}

function RootLayout() {
  const mode = useLoaderData<AppMode>();
  return (
    <AppModeContext value={mode}>
      <TooltipProvider>
        <KeepAliveOutlet
          depth={0}
          forget={(key) => AUTH_PAGES.has(key)}
          group={(segment) => (OUTSIDE.has(segment) ? segment : "")}
        />
      </TooltipProvider>
    </AppModeContext>
  );
}

/** A section with several pages. Each section keeps its own last pages, and its first one. */
const section = (path: string, depth: number, children: RouteObject[]): RouteObject => ({
  path,
  Component: function Section() {
    return <KeepAliveOutlet deep depth={depth} keep="" />;
  },
  children,
});

type Exports<M> = Extract<keyof M, string>;

/** A route whose code, component and loader are loaded when it is first opened. */
function lazy<M extends object>(
  load: () => Promise<M>,
  component: Exports<M>,
  loader?: Exports<M>
): Pick<RouteObject, "lazy" | "handle"> {
  const part = async <T,>(name: Exports<M>) => (await load())[name] as T;
  return {
    lazy: {
      Component: () => part<ComponentType>(component),
      ...(loader && { loader: () => part<LoaderFunction>(loader) }),
    },
    handle: { preload: load } satisfies RouteHandle,
  };
}

/**
 * Like Next.js, a layout loads its data once and keeps it while you move
 * between its pages. `router.refresh()` and another workspace load it again.
 */
const once: ShouldRevalidateFunction = ({
  currentParams,
  nextParams,
  currentUrl,
  nextUrl,
  defaultShouldRevalidate,
}) =>
  currentParams.workspace !== nextParams.workspace ||
  (currentUrl.href === nextUrl.href && defaultShouldRevalidate);

/** The same for what doesn't depend on the workspace. */
const onceForAll: ShouldRevalidateFunction = ({ currentUrl, nextUrl, defaultShouldRevalidate }) =>
  currentUrl.href === nextUrl.href && defaultShouldRevalidate;

const to = (path: string) => () => redirect(path);
const toWorkspace =
  (path: string) =>
  ({ params }: LoaderFunctionArgs) =>
    redirect(`/${encodeURIComponent(params.workspace!)}${path}`);

const authLayout = () => import("@/pages/auth-layout");
const auth = () => import("@/pages/auth");
const appLayout = () => import("@/pages/app-layout");
const account = () => import("@/pages/account");
const accountArticle = () => import("@/pages/account-article");
const settingsLayouts = () => import("@/pages/settings-layout");
const settings = () => import("@/pages/settings");
const workspaceLayout = () => import("@/pages/workspace-layout");
const workspace = () => import("@/pages/workspace");
const inbox = () => import("@/pages/inbox");
const sessions = () => import("@/pages/sessions");
const tasks = () => import("@/pages/tasks");
const workflows = () => import("@/pages/workflows");
const workflowEditor = () => import("@/pages/workflow-editor");
const knowledge = () => import("@/pages/knowledge");
const agents = () => import("@/pages/agents");

/**
 * Accounts and who is in what mean nothing with one automatic account, so
 * `local` mode has no such page: it opens `path` instead.
 */
const serverModeOnly =
  (path: string) =>
  async ({ params }: LoaderFunctionArgs): Promise<null> => {
    if ((await rootLoader()) === "local") {
      redirect(path.replace(":workspace", encodeURIComponent(params.workspace ?? "")));
    }
    return null;
  };

export const routes: RouteObject[] = [
  {
    id: "root",
    loader: rootLoader,
    shouldRevalidate: () => false,
    Component: RootLayout,
    ErrorBoundary: ErrorPage,
    // Nothing is painted until the first page can be: there is no spinner to
    // flash, as there was none while Next.js rendered on the server.
    HydrateFallback: () => null,
    children: [
      {
        ...lazy(authLayout, "default"),
        children: [
          { path: "login", ...lazy(auth, "LoginPage", "loginLoader") },
          { path: "register", ...lazy(auth, "RegisterPage", "registerLoader") },
          { path: "onboarding", ...lazy(auth, "OnboardingPage", "onboardingLoader") },
          { path: "invite/:token", ...lazy(auth, "InvitePage", "inviteLoader") },
          { path: "oauth/authorize", ...lazy(auth, "AuthorizeAppPage", "authorizeLoader") },
        ],
      },
      {
        id: "app",
        shouldRevalidate: onceForAll,
        ...lazy(appLayout, "AppLayout", "appLoader"),
        children: [
          {
            ...lazy(appLayout, "AccountLayout"),
            children: [
              { index: true, ...lazy(account, "HomePage", "homeLoader") },
              { path: "inbox", ...lazy(inbox, "InboxPage") },
              section("sessions", 1, [
                { index: true, ...lazy(sessions, "NewSessionPage") },
                { path: "all", ...lazy(sessions, "AllSessionsPage") },
                { path: ":id", ...lazy(sessions, "SessionPage") },
              ]),
              section("tasks", 1, [
                { index: true, ...lazy(tasks, "MyTasksPage") },
                { path: "new", ...lazy(tasks, "NewTaskPage") },
                { path: ":id", ...lazy(tasks, "TaskPage") },
              ]),
              section("knowledge", 1, [
                { index: true, ...lazy(account, "DashboardKnowledgePage", "knowledgeLoader") },
                { path: ":slug", ...lazy(accountArticle, "DashboardArticlePage", "articleLoader") },
              ]),
            ],
          },
          {
            path: "settings",
            children: [
              { index: true, loader: to("/settings/account") },
              {
                ...lazy(settingsLayouts, "PersonalSettingsLayout"),
                children: [
                  { path: "account", ...lazy(settings, "AccountSettings") },
                  {
                    path: "organizations",
                    loader: serverModeOnly("/settings/account"),
                    children: [
                      { index: true, ...lazy(settings, "OrganizationsSettings") },
                      { path: ":organization", ...lazy(settings, "OrganizationPage") },
                    ],
                  },
                  { path: "model-secrets", ...lazy(settings, "ModelSecretsSettings") },
                  { path: "git-access", ...lazy(settings, "GitAccessSettings") },
                  { path: "director", ...lazy(settings, "DirectorSettings") },
                  { path: "notifications", ...lazy(settings, "NotificationSettings") },
                  { path: "api-keys", ...lazy(settings, "ApiKeysSettings") },
                  { path: "archived-sessions", ...lazy(settings, "ArchivedSessionsSettings") },
                ],
              },
              {
                shouldRevalidate: onceForAll,
                ...lazy(settingsLayouts, "ServerSettingsLayout", "serverSettingsLoader"),
                children: [
                  {
                    path: "registration",
                    loader: serverModeOnly("/settings/github-app"),
                    ...lazy(settings, "RegistrationSettings"),
                  },
                  { path: "github-app", ...lazy(settings, "GitHubAppSettings") },
                  section("workers", 2, [
                    { index: true, ...lazy(settings, "WorkersPage") },
                    {
                      path: ":worker",
                      loader: serverModeOnly("/settings/workers"),
                      ...lazy(settings, "WorkerPage"),
                    },
                  ]),
                  {
                    path: "updates",
                    loader: serverModeOnly("/settings/github-app"),
                    ...lazy(settings, "UpdatesSettings"),
                  },
                ],
              },
            ],
          },
          {
            path: ":workspace",
            shouldRevalidate: once,
            ...lazy(workspaceLayout, "WorkspaceLayout", "workspaceLoader"),
            children: [
              { index: true, loader: toWorkspace("/tasks") },
              { path: "tasks", ...lazy(tasks, "TasksPage") },
              section("workflows", 2, [
                { index: true, ...lazy(workflows, "WorkflowsPage") },
                { path: ":id", ...lazy(workflowEditor, "WorkflowPage") },
                { path: ":id/runs", ...lazy(workflows, "WorkflowRunsPage") },
                { path: ":id/runs/:runId", ...lazy(workflowEditor, "WorkflowRunPage") },
              ]),
              section("knowledge", 2, [
                { index: true, ...lazy(knowledge, "KnowledgePage") },
                { path: "new", ...lazy(knowledge, "NewArticlePage") },
                { path: ":slug", ...lazy(knowledge, "ArticlePage") },
              ]),
              section("agents", 2, [
                { index: true, ...lazy(agents, "AgentsPage") },
                { path: "new", ...lazy(agents, "NewAgentPage") },
                { path: ":id", ...lazy(agents, "AgentPage") },
              ]),
              { path: "repositories", ...lazy(workspace, "RepositoriesSettings") },
              { path: "environment-variables", ...lazy(workspace, "EnvironmentVariablesSettings") },
              { path: "image", ...lazy(workspace, "WorkspaceImageSettings") },
              {
                // Members get the pages above; the rest are the admins'.
                loader: ({ params }) =>
                  requireWorkspaceAdmin(
                    params.workspace!,
                    `/${encodeURIComponent(params.workspace!)}/agents`
                  ),
                shouldRevalidate: once,
                children: [
                  { path: "general", ...lazy(workspace, "WorkspaceGeneralSettings") },
                  {
                    path: "members",
                    loader: serverModeOnly("/:workspace/general"),
                    ...lazy(workspace, "WorkspaceMembersSettings"),
                  },
                  { path: "connectors", ...lazy(workspace, "ConnectorsSettings") },
                ],
              },
              {
                // A workspace had a settings screen of its own: old links still work.
                path: "settings",
                children: [
                  { index: true, loader: toWorkspace("/general") },
                  { path: "general", loader: toWorkspace("/general") },
                  { path: "repositories", loader: toWorkspace("/repositories") },
                  { path: "connectors", loader: toWorkspace("/connectors") },
                  { path: "environment-variables", loader: toWorkspace("/environment-variables") },
                  { path: "image", loader: toWorkspace("/image") },
                  { path: "members", loader: toWorkspace("/members") },
                  { path: "account", loader: to("/settings/account") },
                  { path: "model-secrets", loader: to("/settings/model-secrets") },
                  { path: "registration", loader: to("/settings/registration") },
                  { path: "github-app", loader: to("/settings/github-app") },
                ],
              },
            ],
          },
          {
            path: "*",
            // Signed-out visitors go to sign in, whatever the address.
            loader: async () => {
              await requireUser();
              notFound();
            },
          },
        ],
      },
    ],
  },
];
