/**
 * What the desktop app gives the pages of the server its window shows, its own
 * or an online one: the way to another server (`apps/desktop/src/preload.ts`).
 */
export type DesktopApp = {
  /** The window shows this computer's own server. */
  local: boolean;
  useLocal: () => Promise<void>;
  /** Opens the app's own dialog, which asks for the address. */
  connect: () => Promise<void>;
};

/** Null in a browser. */
export const desktopApp = (): DesktopApp | null =>
  (window as { apexDesktop?: DesktopApp }).apexDesktop ?? null;
