import type { InboxKind } from "./inbox/types";

/**
 * What the mobile app gives the pages of the server it shows
 * (`apps/android/src/main/assets/bridge.js`): the calls below, `Notification`,
 * and an `apex-back` event on `window` for the phone's back button.
 */
export type MobileApp = {
  /** Opens the app's own screen, which asks for the address of a server. */
  connect: () => void;
  /** What to look for in the inbox while the app is closed. */
  followInbox: (wish: { enabled: boolean; muted: InboxKind[] }) => void;
};

/** Null in a browser and in the desktop app. */
export const mobileApp = (): MobileApp | null =>
  (window as { apexMobile?: MobileApp }).apexMobile ?? null;

/** What lies in front of a page until it is closed: dialogs, menus, the drawer. Not what only a pointer shows. */
const OPEN = ["dialog", "dropdown-menu", "popover", "select"]
  .map((name) => `[data-slot="${name}-content"][data-open]`)
  .concat('[data-slot="drawer"][data-open]')
  .join();

/**
 * The phone's back button closes what is open in front of the page, as Escape
 * does. Without any the event isn't answered, and the app goes to the page before.
 */
export function closeOnBack(): void {
  window.addEventListener("apex-back", (event) => {
    const open = document.querySelectorAll(OPEN);
    if (open.length === 0) return;
    event.preventDefault();
    const focused = document.activeElement;
    // From within the front one: a menu of a dialog closes before the dialog.
    const front = open[open.length - 1];
    const target = focused && front.contains(focused) ? focused : front;
    target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
  });
}
