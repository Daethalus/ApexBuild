// The application menu.
import { app, BrowserWindow, Menu, type MenuItemConstructorOptions } from "electron";

export type MenuActions = {
  useLocal: () => void;
  connect: () => void;
  connectTo: (origin: string) => void;
  openLogs: () => void;
  openData: () => void;
  /** The focused server window's way back to the app, e.g. out of a sign-in page. */
  home: () => void;
};

export function buildMenu(actions: MenuActions, state: { remote: string | null; recent: string[] }): Menu {
  const mac = process.platform === "darwin";
  const history = (go: "goBack" | "goForward") => () => {
    BrowserWindow.getFocusedWindow()?.webContents.navigationHistory[go]();
  };
  const template: MenuItemConstructorOptions[] = [
    ...(mac ? [{ role: "appMenu" } as const] : []),
    {
      label: "File",
      submenu: [
        { id: "use-local", label: "Use this computer", type: "checkbox", checked: state.remote === null, click: actions.useLocal },
        { id: "connect", label: "Connect to a server…", click: actions.connect },
        {
          label: "Recent servers",
          enabled: state.recent.length > 0,
          submenu: state.recent.map((origin) => ({
            label: origin,
            type: "checkbox" as const,
            checked: origin === state.remote,
            click: () => actions.connectTo(origin),
          })),
        },
        { type: "separator" },
        { id: "open-logs", label: "Open logs folder", click: actions.openLogs },
        { id: "open-data", label: "Open data folder", click: actions.openData },
        { type: "separator" },
        mac ? { role: "close" } : { role: "quit" },
      ],
    },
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
    { role: "windowMenu" },
  ];
  return Menu.buildFromTemplate(template);
}
