// A built-in article outside any workspace. Apart from the home page, which
// would otherwise load the Markdown renderer with it.
import type { LoaderFunctionArgs } from "react-router";

import { CurrentUserProvider } from "@/components/auth/current-user-provider";
import { DashboardArticleScreen } from "@/components/knowledge/dashboard-article-screen";
import type { AuthUser } from "@/lib/auth/types";
import { builtinArticle, overview, requireUser } from "@/router/data";
import { useRouteData } from "@/router/route-data";
import type { PlatformOverview } from "@apex/protocol/director";
import type { KnowledgeArticle } from "@apex/protocol/knowledge";

type ArticleData = { user: AuthUser; overview: PlatformOverview; article: KnowledgeArticle };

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
