// Keeps the last pages of a layout alive. ApexAgent's Next.js did this (its
// `cacheComponents` option hides pages with <Activity> instead of unmounting
// them), so a half-written message, a filter or a scroll position is still
// there when you come back. Effects of a hidden page are cleaned up and run
// again when it is shown: that is where pages load their data.
import { Activity, type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { type Location, useOutlet } from "react-router";

import { PageLocationContext, usePageLocation } from "@/lib/navigation";

/** Pages kept at each level, the shown one included. The same as Next.js. */
const MAX_PAGES = 3;

/**
 * Whether the page is the one being shown. For what ends after the user may
 * have left: a hidden page must not navigate.
 */
export function useShown() {
  const shown = useRef(false);
  useLayoutEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  return shown;
}

type Page = { key: string; node: ReactNode; location: Location };

const segmentsOf = (location: Location) => location.pathname.split("/").filter(Boolean);

/**
 * A layout's outlet that keeps pages alive. Pages are told apart by the path
 * segment at `depth`, or by the whole path from there on with `deep`; the
 * query doesn't count. `group` puts segments that share a layout under one
 * name, and `forget` names those that drop every other page. The page `keep`
 * stays besides the last ones, however many are opened meanwhile: the one a
 * message is written on.
 */
export function KeepAliveOutlet({
  depth,
  deep = false,
  group,
  forget,
  keep,
}: {
  depth: number;
  deep?: boolean;
  group?: (segment: string) => string;
  forget?: (key: string) => boolean;
  keep?: string;
}) {
  const node = useOutlet();
  const location = usePageLocation();
  const rest = segmentsOf(location).slice(depth);
  const path = (deep ? rest : rest.slice(0, 1)).join("/");
  const key = group ? group(path) : path;

  // Most recently shown first; the first one is the page being shown.
  const [pages, setPages] = useState<Page[]>(() => [{ key, node, location }]);
  let shown = pages;
  if (pages[0].key !== key || pages[0].node !== node || pages[0].location !== location) {
    const others = forget?.(key) ? [] : pages.filter((page) => page.key !== key);
    shown = [{ key, node, location }, ...others].filter(
      (page, index) => index < MAX_PAGES || page.key === keep
    );
    setPages(shown);
  }

  // Rendered in a stable order: moving a DOM node would reset its scroll position.
  return [...shown]
    .sort((a, b) => (a.key < b.key ? -1 : 1))
    .map((page) => (
      <Activity key={page.key} mode={page === shown[0] ? "visible" : "hidden"}>
        <PageLocationContext value={page.location}>{page.node}</PageLocationContext>
      </Activity>
    ));
}
