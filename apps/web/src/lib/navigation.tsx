// The parts of `next/navigation` the app uses, on React Router. Components
// import these instead of React Router's own hooks, so a page the router keeps
// hidden (`@/router/keep-alive`) goes on seeing the URL it was shown at.
import { createContext, useContext, useMemo } from "react";
import {
  data,
  type Location,
  type NavigateOptions as RouterNavigateOptions,
  redirect as redirectResponse,
  useLocation,
  useParams as useRouteParams,
} from "react-router";

import { appRouter } from "@/router/instance";

/** The URL a kept-alive page was last shown at; null outside of one. */
export const PageLocationContext = createContext<Location | null>(null);

/** How many path segments a layout's own URL has (see `useSelectedLayoutSegment`). */
export const LayoutDepthContext = createContext(0);

export function usePageLocation(): Location {
  const current = useLocation();
  return useContext(PageLocationContext) ?? current;
}

type NavigateOptions = { scroll?: boolean };

/** Whether the app's router can open `href`: a page of ours, not an API route or another site. */
export function isPageHref(href: string): boolean {
  const url = new URL(href, window.location.href);
  return url.origin === window.location.origin && !/^\/(api|mcp)(\/|$)/.test(url.pathname);
}

/** Go to `href`, with a full page load when it isn't one of the app's pages. */
export function navigateTo(href: string, options: RouterNavigateOptions = {}): void {
  if (isPageHref(href)) {
    void appRouter().navigate(href, options);
  } else if (options.replace) {
    window.location.replace(href);
  } else {
    window.location.assign(href);
  }
}

const router = {
  push: (href: string, options?: NavigateOptions) =>
    navigateTo(href, { preventScrollReset: options?.scroll === false }),
  replace: (href: string, options?: NavigateOptions) =>
    navigateTo(href, { replace: true, preventScrollReset: options?.scroll === false }),
  back: () => void appRouter().navigate(-1),
  forward: () => void appRouter().navigate(1),
  /**
   * Load the current page's data again. In Next.js this re-ran the server
   * components, which read the session and redirected; the route loaders do
   * both here.
   */
  refresh: () => void appRouter().revalidate(),
};

/** Navigation methods. The object is stable, so it is safe in dependency lists. */
export const useRouter = () => router;

export const usePathname = (): string => usePageLocation().pathname;

export function useSearchParams(): URLSearchParams {
  const { search } = usePageLocation();
  return useMemo(() => new URLSearchParams(search), [search]);
}

export const useParams = <T extends Record<string, string | undefined>>(): T =>
  useRouteParams() as unknown as T;

/** The path segment below the layout this is called from, or null on the layout's own page. */
export function useSelectedLayoutSegment(): string | null {
  const depth = useContext(LayoutDepthContext);
  return usePathname().split("/").filter(Boolean)[depth] ?? null;
}

/** Leave for another page. Only for route loaders: it throws a response the router handles. */
export function redirect(href: string): never {
  throw redirectResponse(href);
}

/** Show the app's not-found page. For route loaders and rendering. */
export function notFound(): never {
  throw data(null, { status: 404 });
}
