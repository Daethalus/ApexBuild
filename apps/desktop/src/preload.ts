// The bridge between a page and the app. The bundled pages (file:) get the calls
// they are made of. The pages of the server the window shows, this computer's or
// an online one, get the way to another server and a `window.focus()` that works
// from the tray; every other page, such as a sign-in's, gets nothing. The main
// process checks the sender of each call as well.
import { contextBridge, ipcRenderer } from "electron";

if (location.protocol === "file:") {
  contextBridge.exposeInMainWorld("apexDesktop", {
    status: () => ipcRenderer.invoke("status:get"),
    action: (name: string) => ipcRenderer.invoke("status:action", name),
    choose: (name: string) => ipcRenderer.invoke("welcome:choose", name),
    servers: () => ipcRenderer.invoke("connect:get"),
    connect: (url: string) => ipcRenderer.invoke("connect:submit", url),
    cancel: () => ipcRenderer.invoke("connect:cancel"),
  });
} else {
  const shown = ipcRenderer.sendSync("server:shown", location.origin) as { local: boolean } | null;
  if (shown) {
    // `DesktopApp` in apps/web/src/lib/desktop.ts.
    contextBridge.exposeInMainWorld("apexDesktop", {
      local: shown.local,
      useLocal: () => ipcRenderer.invoke("server:use-local"),
      connect: () => ipcRenderer.invoke("server:connect"),
    });
    // The page focuses itself when its notification is clicked. Electron does nothing then
    // while the window is hidden, so the main process is asked to show it.
    contextBridge.executeInMainWorld({
      func: (show: () => void) => {
        const focus = window.focus.bind(window);
        window.focus = () => {
          show();
          focus();
        };
      },
      args: [() => ipcRenderer.send("window:focus")],
    });
  }
}
