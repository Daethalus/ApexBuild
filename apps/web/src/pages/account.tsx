// The account's own pages: its overview and the knowledge directory.
import { DashboardKnowledgeScreen } from "@/components/knowledge/dashboard-knowledge-screen";
import { OverviewScreen } from "@/components/landing/overview-screen";
import { dashboardKnowledge, overview } from "@/router/data";
import { useRouteData } from "@/router/route-data";
import type { PlatformOverview } from "@apex/protocol/director";
import type { DashboardKnowledgeResponse } from "@apex/protocol/knowledge";

export const homeLoader = () => overview();

export function HomePage() {
  return <OverviewScreen loaded={useRouteData<PlatformOverview>()} />;
}

export const knowledgeLoader = () => dashboardKnowledge();

export function DashboardKnowledgePage() {
  return <DashboardKnowledgeScreen knowledge={useRouteData<DashboardKnowledgeResponse>()} />;
}
