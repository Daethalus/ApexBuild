// Keeps the last pages of a layout alive. ApexAgent's Next.js did this (its
// `cacheComponents` option hides pages with <Activity> instead of unmounting
// them), so a half-written message, a filter or a scroll position is still
// there when you come back. Effects of a hidden page are cleaned up and run
// again when it is shown: that is where pages load their data.
import { Activity, type ReactNode, useState } from "react";
import { type Location, useOutlet } from "react-router";

import { LayoutDepthContext, PageLocationContext, usePageLocation } from "@/lib/navigation";

/** Pages kept at each level, the shown one included. The same as Next.js. */
const MAX_PAGES = 3;

type Page = { key: string; node: ReactNode; location: Location };

const segmentsOf = (location: Location) => location.pathname.split("/").filter(Boolean);

/**
 * A layout's outlet that keeps pages alive. Pages are told apart by the path
 * segment at `depth`, or by the whole path from there on with `deep`; the
 * query doesn't count. `forget` names segments that drop every other page.
 */
export function KeepAliveOutlet({
  depth,
  deep = false,
  forget,
}: {
  depth: number;
  deep?: boolean;
  forget?: (key: string) => boolean;
}) {
  const node = useOutlet();
  const location = usePageLocation();
  const rest = segmentsOf(location).slice(depth);
  const key = (deep ? rest : rest.slice(0, 1)).join("/");

  // Most recently shown first; the first one is the page being shown.
  const [pages, setPages] = useState<Page[]>(() => [{ key, node, location }]);
  let shown = pages;
  if (pages[0].key !== key || pages[0].node !== node || pages[0].location !== location) {
    const others = forget?.(key) ? [] : pages.filter((page) => page.key !== key);
    shown = [{ key, node, location }, ...others].slice(0, MAX_PAGES);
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

/** Tells `useSelectedLayoutSegment` where the layout's children start. */
export function LayoutDepth({ depth, children }: { depth: number; children: ReactNode }) {
  return <LayoutDepthContext value={depth}>{children}</LayoutDepthContext>;
}

