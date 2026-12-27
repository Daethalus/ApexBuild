import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useState,
} from "react";

import { useRouter } from "@/lib/navigation";

import { request } from "@/lib/api-client";
import type { AuthMeResponse, AuthUser } from "@/lib/auth/types";

type CurrentUserContextValue = {
  user: AuthUser;
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
};

const CurrentUserContext = createContext<CurrentUserContextValue | null>(null);

export function useCurrentUser() {
  const context = useContext(CurrentUserContext);
  if (!context) throw new Error("useCurrentUser must be used inside <CurrentUserProvider>");
  return context;
}

export function CurrentUserProvider({
  initialUser,
  children,
}: {
  initialUser: AuthUser;
  children: ReactNode;
}) {
  const router = useRouter();
  const [user, setUser] = useState(initialUser);

  const refresh = useCallback(async () => {
    const { user: current } = await request<AuthMeResponse>("/api/auth/me");
    setUser(current);
  }, []);

  const logout = useCallback(async () => {
    await request("/api/auth/logout", { method: "POST" });
    router.replace("/login");
    router.refresh();
  }, [router]);

  return (
    <CurrentUserContext.Provider value={{ user, refresh, logout }}>
      {children}
    </CurrentUserContext.Provider>
  );
}
