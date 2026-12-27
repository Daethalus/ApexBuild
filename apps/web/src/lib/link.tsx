// `next/link` on React Router: an `<a>` whose plain clicks navigate in the app.
import type { ComponentProps, MouseEvent } from "react";

import { isPageHref, navigateTo } from "@/lib/navigation";
import { preloadRoute } from "@/router/instance";

export type LinkProps = Omit<ComponentProps<"a">, "href"> & {
  href: string;
  /** Replace the history entry instead of adding one. */
  replace?: boolean;
  /** Kept with the history entry, not in the URL. A new tab or window doesn't get it. */
  state?: unknown;
  /** False keeps the scroll position. */
  scroll?: boolean;
  /** False doesn't load the page's code ahead of the click. */
  prefetch?: boolean | null;
};

export default function Link({
  href,
  replace,
  state,
  scroll,
  prefetch,
  onClick,
  onMouseEnter,
  onFocus,
  ...props
}: LinkProps) {
  const preload = () => {
    if (prefetch !== false && isPageHref(href)) preloadRoute(href);
  };

  const navigate = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event);
    if (event.defaultPrevented) return;
    const { target } = event.currentTarget;
    // Everything but a plain click is the browser's: new tab, new window, download.
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      (target && target !== "_self") ||
      event.currentTarget.hasAttribute("download") ||
      !isPageHref(href)
    ) {
      return;
    }
    event.preventDefault();
    // Like the browser and next/link: following a link to the page you are on
    // doesn't add a history entry.
    const same = new URL(href, window.location.href).href === window.location.href;
    navigateTo(href, { replace: replace ?? same, state, preventScrollReset: scroll === false });
  };

  return (
    <a
      {...props}
      href={href}
      onClick={navigate}
      onFocus={(event) => {
        onFocus?.(event);
        preload();
      }}
      onMouseEnter={(event) => {
        onMouseEnter?.(event);
        preload();
      }}
    />
  );
}
