// The bridge for the app's own two pages. A server's page, local or remote, is
// http(s) and gets nothing but a `window.focus()` that works from the tray; the
// main process checks every sender as well.
import { contextBridge, ipcRenderer } from "electron";

if (location.protocol === "file:") {
  contextBridge.exposeInMainWorld("apexDesktop", {
    status: () => ipcRenderer.invoke("status:get"),
    action: (name: string) => ipcRenderer.invoke("status:action", name),
    servers: () => ipcRenderer.invoke("connect:get"),
    connect: (url: string) => ipcRenderer.invoke("connect:submit", url),
    cancel: () => ipcRenderer.invoke("connect:cancel"),
  });
} else {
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
