import { ArticleScreen } from "@/components/knowledge/article-screen";
import { useParams } from "@/lib/navigation";

export { KnowledgeScreen as KnowledgePage } from "@/components/knowledge/knowledge-screen";
export { NewArticleScreen as NewArticlePage } from "@/components/knowledge/new-article-screen";

export function ArticlePage() {
  const { slug } = useParams<{ slug: string }>();
  // Keyed so moving between articles resets the page.
  return <ArticleScreen key={slug} slug={slug} />;
}
