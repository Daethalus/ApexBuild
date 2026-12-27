import { useParams } from "@/lib/navigation";

/**
 * The workspace slug of the page's URL (`/{workspace}/...`) — the only "current
 * workspace" there is. Client components use it to build their links and API
 * paths; nothing is read from a cookie or storage.
 */
export function useWorkspaceSlug(): string {
  const params = useParams<{ workspace?: string }>();
  return params?.workspace ?? "";
}
