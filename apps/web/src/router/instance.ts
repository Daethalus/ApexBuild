// The app's one router. It lives outside React so that `@/lib/navigation` can
// hand out a stable router object, and so that importing a component never
// pulls in the route table.
import { type DataRouter, matchRoutes } from "react-router";

let current: DataRouter | null = null;

export function setAppRouter(router: DataRouter): void {
  current = router;
}

export function appRouter(): DataRouter {
  if (!current) throw new Error("The router isn't created yet.");
  return current;
}

/** What a route's `handle` holds: how to load its page's code. */
export type RouteHandle = { preload?: () => Promise<unknown> };

/** Load the code of the page at `href` ahead of a navigation. */
export function preloadRoute(href: string): void {
  if (!current) return;
  const { pathname } = new URL(href, window.location.href);
  for (const { route } of matchRoutes(current.routes, pathname) ?? []) {
    // A failure isn't one yet: the navigation loads the page again.
    (route.handle as RouteHandle | undefined)?.preload?.().catch(() => {});
  }
}
