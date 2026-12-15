import { contextBridge, ipcRenderer } from "electron";

const on = (channel: string) => (handler: (value: any) => void) =>
  ipcRenderer.on(channel, (_event, value) => handler(value));

contextBridge.exposeInMainWorld("desktop", {
  info: () => ipcRenderer.invoke("workspace:info"),
  list: (dir: string) => ipcRenderer.invoke("fs:list", dir),
  read: (path: string) => ipcRenderer.invoke("fs:read", path),
  write: (path: string, content: string) =>
    ipcRenderer.invoke("fs:write", path, content),
  layout: (rect: { x: number; y: number; width: number; height: number }) =>
    ipcRenderer.send("layout", rect),
  setChatVisible: (visible: boolean) =>
    ipcRenderer.send("chat:visible", visible),
  sendToChat: (messageType: string, data: unknown) =>
    ipcRenderer.send("gui:send", messageType, data),
  settleDiff: (accept: boolean, streamId: string) =>
    ipcRenderer.send("diff:settle", accept, streamId),
  projects: () => ipcRenderer.invoke("projects:state"),
  activate: (id: string | null) => ipcRenderer.invoke("projects:activate", id),
  closeProject: (id: string) => ipcRenderer.invoke("projects:close", id),
  openFolder: () => ipcRenderer.invoke("projects:openDialog"),
  openRecent: (path: string) => ipcRenderer.invoke("projects:openRecent", path),
  recent: () => ipcRenderer.invoke("recent:list"),
  forgetRecent: (path: string) => ipcRenderer.invoke("recent:forget", path),
  ollamaStatus: (url?: string) => ipcRenderer.invoke("ollama:status", url),
  settings: () => ipcRenderer.invoke("settings:get"),
  setOllama: (url: string) => ipcRenderer.invoke("settings:setOllama", url),
  saveProvider: (provider: unknown) =>
    ipcRenderer.invoke("settings:saveProvider", provider),
  removeProvider: (id: string) =>
    ipcRenderer.invoke("settings:removeProvider", id),
  openConfig: () => ipcRenderer.invoke("settings:openConfig"),
  listPlaintextSecrets: () => ipcRenderer.invoke("secrets:listPlaintext"),
  migratePlaintextSecret: (id: string) =>
    ipcRenderer.invoke("secrets:migratePlaintext", id),
  onProjects: on("projects"),
  onCommand: on("command"),
  onOpenFile: on("open-file"),
  onApplyState: on("apply-state"),
});
