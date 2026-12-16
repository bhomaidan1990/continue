import type { Desktop } from "@continuedev/shared/editor";
import { contextBridge, ipcRenderer } from "electron";

const on = (channel: string) => (handler: (value: any) => void) =>
  ipcRenderer.on(channel, (_event, value) => handler(value));

contextBridge.exposeInMainWorld("desktop", {
  info: () => ipcRenderer.invoke("workspace:info"),
  list: (dir: string) => ipcRenderer.invoke("fs:list", dir),
  read: (path: string) => ipcRenderer.invoke("fs:read", path),
  write: (path: string, content: string) =>
    ipcRenderer.invoke("fs:write", path, content),
  layout: (rect) => ipcRenderer.send("layout", rect),
  setChatVisible: (visible: boolean) =>
    ipcRenderer.send("chat:visible", visible),
  sendToChat: (messageType: string, data: unknown) =>
    ipcRenderer.send("gui:send", messageType, data),
  settleDiff: (accept, settle) =>
    ipcRenderer.send("diff:settle", accept, settle),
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
  testProvider: (id: string) => ipcRenderer.invoke("settings:testProvider", id),
  setSshConnected: (id, connected) =>
    ipcRenderer.invoke("settings:ssh", id, connected),
  onSshStatus: on("ssh:status"),
  toggleTheme: () => ipcRenderer.invoke("theme:toggle"),
  openConfig: () => ipcRenderer.invoke("settings:openConfig"),
  showLogs: () => ipcRenderer.invoke("logs:show"),
  listPlaintextSecrets: () => ipcRenderer.invoke("secrets:listPlaintext"),
  migratePlaintextSecret: (id: string) =>
    ipcRenderer.invoke("secrets:migratePlaintext", id),
  // Shell panel + recipe launch (3E): requests only; grants, env and
  // spawning are decided in main (ShellRunManager/processExecution).
  shellRunArgv: (request: unknown) =>
    ipcRenderer.invoke("shell:runArgv", request),
  shellRunRawShell: (request: unknown) =>
    ipcRenderer.invoke("shell:runRawShell", request),
  shellLaunchRecipe: (request: unknown) =>
    ipcRenderer.invoke("shell:launchRecipe", request),
  shellCancel: (runId: string) => ipcRenderer.invoke("shell:cancel", runId),
  onShellStarted: on("shell:started"),
  onProjects: on("projects"),
  onCommand: on("command"),
  onOpenFile: on("open-file"),
  onApplyState: on("apply-state"),
  onModelState: on("model-state"),
  readConfig: () => ipcRenderer.invoke("config:read"),
  writeConfig: (text: string) => ipcRenderer.invoke("config:write", text),
  platform: process.platform,
  popupMenu: (label: string, x: number, y: number) =>
    ipcRenderer.send("menu:popup", label, x, y),
} satisfies Desktop);
