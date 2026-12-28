// The application menu. Which server the window shows is chosen in the app, in the
// menu under the user's name.
import { app, BrowserWindow, Menu, type MenuItemConstructorOptions } from "electron";

export type MenuActions = {
  openLogs: () => void;
  openData: () => void;
  /** The way back to the app, e.g. out of a sign-in page or a page that failed. */
  home: () => void;
};

export function buildMenu(actions: MenuActions): Menu {
  const mac = process.platform === "darwin";
  const history = (go: "goBack" | "goForward") => () => {
    BrowserWindow.getFocusedWindow()?.webContents.navigationHistory[go]();
  };
  const template: MenuItemConstructorOptions[] = [
    ...(mac ? [{ role: "appMenu" } as const] : []),
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        { id: "home", label: `Back to ${app.name}`, accelerator: "CmdOrCtrl+Shift+H", click: actions.home },
        { label: "Back", accelerator: mac ? "Cmd+[" : "Alt+Left", click: history("goBack") },
        { label: "Forward", accelerator: mac ? "Cmd+]" : "Alt+Right", click: history("goForward") },
        { type: "separator" },
        { role: "reload" },
        { role: "forceReload" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
        { role: "toggleDevTools" },
      ],
    },
    {
      // Not `windowMenu`: on macOS that has no "Close", and elsewhere no "Quit".
      role: "window",
      label: "Window",
      submenu: [
        { role: "minimize" },
        { role: "zoom" },
        { role: "close" },
        { type: "separator" },
        mac ? { role: "front" } : { role: "quit" },
      ],
    },
    {
      role: "help",
      label: "Help",
      submenu: [
        { id: "open-logs", label: "Open logs folder", click: actions.openLogs },
        { id: "open-data", label: "Open data folder", click: actions.openData },
      ],
    },
  ];
  return Menu.buildFromTemplate(template);
}
