// Every page of the app and the code it loads. URLs, nesting, redirects and
// guards are ApexAgent's (its `app/` folder, `next.config.ts` and `proxy.ts`).
import type { ComponentType } from "react";
import {
  type LoaderFunction,
  type LoaderFunctionArgs,
  type RouteObject,
  type ShouldRevalidateFunctionArgs,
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
        <KeepAliveOutlet depth={0} forget={(key) => AUTH_PAGES.has(key)} />
      </TooltipProvider>
    </AppModeContext>
  );
}

/** A section with several pages. Each section keeps its own last pages. */
const section = (path: string, depth: number, children: RouteObject[]): RouteObject => ({
  path,
  Component: function Section() {
    return <KeepAliveOutlet deep depth={depth} />;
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
const once = ({
  currentParams,
  nextParams,
  currentUrl,
  nextUrl,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) =>
  currentParams.workspace !== nextParams.workspace ||
  (currentUrl.href === nextUrl.href && defaultShouldRevalidate);

const to = (path: string) => () => redirect(path);
const toWorkspace =
  (path: string) =>
  ({ params }: LoaderFunctionArgs) =>
    redirect(`/${encodeURIComponent(params.workspace!)}${path}`);

const authLayout = () => import("@/pages/auth-layout");
const auth = () => import("@/pages/auth");
const account = () => import("@/pages/account");
const accountArticle = () => import("@/pages/account-article");
const director = () => import("@/pages/director");
const settingsLayouts = () => import("@/pages/settings-layout");
const settings = () => import("@/pages/settings");
const workspaceLayout = () => import("@/pages/workspace-layout");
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
      { index: true, ...lazy(account, "HomePage", "homeLoader") },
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
      section("knowledge", 1, [
        { index: true, ...lazy(account, "DashboardKnowledgePage", "knowledgeLoader") },
        { path: ":slug", ...lazy(accountArticle, "DashboardArticlePage", "articleLoader") },
      ]),
      {
        path: "director",
        shouldRevalidate: once,
        ...lazy(director, "DirectorLayout", "directorLoader"),
        children: [
          { index: true, ...lazy(director, "NewDirectorChatPage") },
          // The layout itself shows the list of every session here.
          { path: "all", Component: () => null },
          { path: ":id", ...lazy(director, "DirectorChatPage") },
        ],
      },
      {
        path: "settings",
        shouldRevalidate: once,
        ...lazy(settingsLayouts, "SettingsLayout", "settingsLoader"),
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
            ],
          },
          {
            shouldRevalidate: once,
            ...lazy(settingsLayouts, "ServerSettingsLayout", "serverSettingsLoader"),
            children: [
              {
                path: "registration",
                loader: serverModeOnly("/settings/github-app"),
                ...lazy(settings, "RegistrationSettings"),
              },
              { path: "github-app", ...lazy(settings, "GitHubAppSettings") },
              { path: "workers", loader: serverModeOnly("/settings/github-app"), ...lazy(settings, "WorkersScreen") },
            ],
          },
        ],
      },
      {
        path: ":workspace",
        shouldRevalidate: once,
        ...lazy(workspaceLayout, "WorkspaceLayout", "workspaceLoader"),
        children: [
          { index: true, loader: toWorkspace("/sessions") },
          { path: "inbox", ...lazy(inbox, "InboxPage") },
          section("sessions", 2, [
            { index: true, ...lazy(sessions, "NewSessionPage") },
            { path: "all", ...lazy(sessions, "AllSessionsPage") },
            { path: ":id", ...lazy(sessions, "SessionPage") },
          ]),
          section("tasks", 2, [
            { index: true, ...lazy(tasks, "TasksPage") },
            { path: "new", ...lazy(tasks, "NewTaskPage") },
            { path: ":id", ...lazy(tasks, "TaskPage") },
          ]),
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
          {
            path: "settings",
            ...lazy(settingsLayouts, "WorkspaceSettingsLayout"),
            children: [
              { index: true, loader: toWorkspace("/settings/general") },
              // Settings that once lived in a workspace: old links still work.
              { path: "account", loader: to("/settings/account") },
              { path: "model-secrets", loader: to("/settings/model-secrets") },
              { path: "registration", loader: to("/settings/registration") },
              { path: "github-app", loader: to("/settings/github-app") },
              { path: "repositories", ...lazy(settings, "RepositoriesSettings") },
              { path: "environment-variables", ...lazy(settings, "EnvironmentVariablesSettings") },
              { path: "archived-sessions", ...lazy(settings, "ArchivedSessionsSettings") },
              {
                // Members get the pages above; the rest are the admins'.
                loader: ({ params }) =>
                  requireWorkspaceAdmin(
                    params.workspace!,
                    `/${encodeURIComponent(params.workspace!)}/agents`
                  ),
                shouldRevalidate: once,
                children: [
                  { path: "general", ...lazy(settings, "WorkspaceGeneralSettings") },
                  {
                    path: "members",
                    loader: serverModeOnly("/:workspace/settings/general"),
                    ...lazy(settings, "WorkspaceMembersSettings"),
                  },
                  { path: "connectors", ...lazy(settings, "ConnectorsSettings") },
                ],
              },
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
];
