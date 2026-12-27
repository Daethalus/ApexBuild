// The bridge for the app's own two pages. A server's page, local or remote, is
// http(s) and gets nothing; the main process checks every sender as well.
import { contextBridge, ipcRenderer } from "electron";

if (location.protocol === "file:") {
  contextBridge.exposeInMainWorld("apexDesktop", {
    status: () => ipcRenderer.invoke("status:get"),
    action: (name: string) => ipcRenderer.invoke("status:action", name),
    servers: () => ipcRenderer.invoke("connect:get"),
    connect: (url: string) => ipcRenderer.invoke("connect:submit", url),
    cancel: () => ipcRenderer.invoke("connect:cancel"),
  });
}
