import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("desktop", {
  info: () => ipcRenderer.invoke("workspace:info"),
  list: (dir: string) => ipcRenderer.invoke("fs:list", dir),
  read: (path: string) => ipcRenderer.invoke("fs:read", path),
  write: (path: string, content: string) =>
    ipcRenderer.invoke("fs:write", path, content),
  layout: (rect: { x: number; y: number; width: number; height: number }) =>
    ipcRenderer.send("layout", rect),
  settleDiff: (accept: boolean, streamId: string) =>
    ipcRenderer.send("diff:settle", accept, streamId),
  onOpenFile: (handler: (path: string) => void) =>
    ipcRenderer.on("open-file", (_event, path) => handler(path)),
  onApplyState: (handler: (state: any) => void) =>
    ipcRenderer.on("apply-state", (_event, state) => handler(state)),
});
