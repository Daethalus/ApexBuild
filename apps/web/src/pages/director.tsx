import { CurrentUserProvider } from "@/components/auth/current-user-provider";
import { DirectorChat } from "@/components/director/director-chat";
import { DirectorSessionsScreen } from "@/components/director/director-sessions-screen";
import type { AuthUser } from "@/lib/auth/types";
import { useParams } from "@/lib/navigation";
import { overview, requireUser } from "@/router/data";
import { KeepAliveOutlet, LayoutDepth } from "@/router/keep-alive";
import { useRouteData } from "@/router/route-data";
import type { PlatformOverview } from "@apex/protocol/director";

type LayoutData = { user: AuthUser; overview: PlatformOverview };

export async function directorLoader(): Promise<LayoutData> {
  const [user, current] = await Promise.all([requireUser(), overview()]);
  return { user, overview: current };
}

export function DirectorLayout() {
  const data = useRouteData<LayoutData>();
  return (
    <CurrentUserProvider initialUser={data.user}>
      <LayoutDepth depth={1}>
        <DirectorSessionsScreen initialOverview={data.overview}>
          <KeepAliveOutlet deep depth={1} />
        </DirectorSessionsScreen>
      </LayoutDepth>
    </CurrentUserProvider>
  );
}

export function NewDirectorChatPage() {
  return <DirectorChat />;
}

export function DirectorChatPage() {
  const { id } = useParams<{ id: string }>();
  // Keyed so switching sessions resets the conversation state.
  return <DirectorChat key={id} sessionId={id} />;
}
