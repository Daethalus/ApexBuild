// A built-in article outside any workspace. Apart from the other account
// pages, which would otherwise load the Markdown renderer with them.
import type { LoaderFunctionArgs } from "react-router";

import { DashboardArticleScreen } from "@/components/knowledge/dashboard-article-screen";
import { builtinArticle } from "@/router/data";
import { useRouteData } from "@/router/route-data";
import type { KnowledgeArticle } from "@apex/protocol/knowledge";

export const articleLoader = ({ params }: LoaderFunctionArgs) => builtinArticle(params.slug!);

export function DashboardArticlePage() {
  return <DashboardArticleScreen article={useRouteData<KnowledgeArticle>()} />;
}
