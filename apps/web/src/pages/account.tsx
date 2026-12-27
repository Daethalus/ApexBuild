// The account's pages outside any workspace: its home and the knowledge directory.
import { CurrentUserProvider } from "@/components/auth/current-user-provider";
import { DashboardKnowledgeScreen } from "@/components/knowledge/dashboard-knowledge-screen";
import { LandingShell } from "@/components/landing/landing-shell";
import type { AuthUser } from "@/lib/auth/types";
import { dashboardKnowledge, overview, requireUser } from "@/router/data";
import { useRouteData } from "@/router/route-data";
import type { PlatformOverview } from "@apex/protocol/director";
import type { DashboardKnowledgeResponse } from "@apex/protocol/knowledge";

type HomeData = { user: AuthUser; overview: PlatformOverview };

export async function homeLoader(): Promise<HomeData> {
  const [user, current] = await Promise.all([requireUser(), overview()]);
  return { user, overview: current };
}

export function HomePage() {
  const data = useRouteData<HomeData>();
  return (
    <CurrentUserProvider initialUser={data.user}>
      <LandingShell initialOverview={data.overview} />
    </CurrentUserProvider>
  );
}

type KnowledgeData = HomeData & { knowledge: DashboardKnowledgeResponse };

export async function knowledgeLoader(): Promise<KnowledgeData> {
  const [user, current, knowledge] = await Promise.all([
    requireUser(),
    overview(),
    dashboardKnowledge(),
  ]);
  return { user, overview: current, knowledge };
}

export function DashboardKnowledgePage() {
  const data = useRouteData<KnowledgeData>();
  return (
    <CurrentUserProvider initialUser={data.user}>
      <DashboardKnowledgeScreen initialOverview={data.overview} knowledge={data.knowledge} />
    </CurrentUserProvider>
  );
}
