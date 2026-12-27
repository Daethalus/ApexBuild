// The account's pages outside any workspace: its home and the knowledge directory.
import type { LoaderFunctionArgs } from "react-router";

import { CurrentUserProvider } from "@/components/auth/current-user-provider";
import { DashboardArticleScreen } from "@/components/knowledge/dashboard-article-screen";
import { DashboardKnowledgeScreen } from "@/components/knowledge/dashboard-knowledge-screen";
import { LandingShell } from "@/components/landing/landing-shell";
import type { AuthUser } from "@/lib/auth/types";
import { builtinArticle, dashboardKnowledge, overview, requireUser } from "@/router/data";
import { useRouteData } from "@/router/route-data";
import type { PlatformOverview } from "@apex/protocol/director";
import type { DashboardKnowledgeResponse, KnowledgeArticle } from "@apex/protocol/knowledge";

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

type ArticleData = HomeData & { article: KnowledgeArticle };

export async function articleLoader({ params }: LoaderFunctionArgs): Promise<ArticleData> {
  const [user, current, article] = await Promise.all([
    requireUser(),
    overview(),
    builtinArticle(params.slug!),
  ]);
  return { user, overview: current, article };
}

export function DashboardArticlePage() {
  const data = useRouteData<ArticleData>();
  return (
    <CurrentUserProvider initialUser={data.user}>
      <DashboardArticleScreen article={data.article} overview={data.overview} />
    </CurrentUserProvider>
  );
}
