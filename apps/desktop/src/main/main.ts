import { ChildProcess, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  BrowserWindow,
  Menu,
  WebContentsView,
  app,
  clipboard,
  dialog,
  ipcMain,
  safeStorage,
  shell,
} from "electron";

import { createWorkspaceFsPolicy } from "../security/workspaceFsPolicy";
import { guiTheme, palette } from "./theme";

interface Message {
  messageType: string;
  messageId: string;
  data: any;
}

interface Provider {
  id: string;
  provider: string;
  title: string;
  models: string[];
  apiBase?: string;
  key?: string;
}

interface Settings {
  ollamaUrl: string;
  recent: string[];
  providers: Provider[];
}

interface Project {
  id: string;
  path: string;
  view: WebContentsView;
  engine?: ChildProcess;
}

const outDir = __dirname;
const managedConfigName = "Continue Desktop";
const providerKinds = new Set([
  "openai",
  "anthropic",
  "gemini",
  "openrouter",
  "mistral",
  "deepseek",
  "groq",
]);

const projects: Project[] = [];
let active: Project | undefined;
let chatBounds: Electron.Rectangle = { x: 0, y: 0, width: 0, height: 0 };
let chatVisible = true;

function normalizeUrl(url: string) {
  const trimmed = url.trim().replace(/\/+$/, "");
  return /^https?:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
}

function settingsPath() {
  return join(app.getPath("userData"), "settings.json");
}

function loadSettings(): Settings {
  const defaults: Settings = {
    ollamaUrl: normalizeUrl(process.env.OLLAMA_HOST ?? "localhost:11434"),
    recent: [],
    providers: [],
  };
  try {
    return { ...defaults, ...JSON.parse(readFileSync(settingsPath(), "utf8")) };
  } catch {
    return defaults;
  }
}

let settings: Settings;

function saveSettings() {
  mkdirSync(dirname(settingsPath()), { recursive: true });
  writeFileSync(settingsPath(), JSON.stringify(settings, null, 2));
}

function configPath() {
  return join(
    process.env.CONTINUE_GLOBAL_DIR ?? join(homedir(), ".continue"),
    "config.yaml",
  );
}

function managesConfig() {
  const path = configPath();
  return (
    !existsSync(path) ||
    readFileSync(path, "utf8").startsWith(`name: ${managedConfigName}\n`)
  );
}

function secretName(provider: Provider) {
  return `DESKTOP_${provider.id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;
}

function writeManagedConfig() {
  if (!managesConfig()) {
    return;
  }
  const lines = [
    `name: ${managedConfigName}`,
    "version: 1.0.0",
    "schema: v1",
    "models:",
    "  - name: Ollama",
    "    provider: ollama",
    "    model: AUTODETECT",
  ];
  for (const provider of settings.providers) {
    for (const model of provider.models) {
      lines.push(
        `  - name: ${JSON.stringify(`${model} (${provider.title})`)}`,
        `    provider: ${provider.provider}`,
        `    model: ${JSON.stringify(model)}`,
      );
      if (provider.apiBase) {
        lines.push(`    apiBase: ${JSON.stringify(provider.apiBase)}`);
      }
      if (provider.key) {
        lines.push(`    apiKey: \${{ secrets.${secretName(provider)} }}`);
      }
    }
  }
  mkdirSync(dirname(configPath()), { recursive: true });
  writeFileSync(configPath(), lines.join("\n") + "\n");
}

function engineEnv() {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
    OLLAMA_HOST: settings.ollamaUrl,
  };
  for (const provider of settings.providers) {
    if (provider.key) {
      env[secretName(provider)] = safeStorage.decryptString(
        Buffer.from(provider.key, "base64"),
      );
    }
  }
  return env;
}

/**
 * Sole path allow/deny entry point for the workbench `fs:*` IPC handlers
 * (ADR-01 / PR-1.1), shared with NodeIde. Workspace-only (no `~/.continue`
 * read root for the explorer), and `node_modules` stays denied as before.
 * Actor is `user` (PR-1.6): these handlers only run on explicit human
 * explorer/editor actions, so sensitive entries (`.env*`, key material,
 * …) are shown marked and may be opened/edited by their owner, while
 * containment and the never-accessible tier (app trust state, git-hook
 * writes) still deny. Model-initiated access goes through NodeIde/tools
 * with the `model` actor and hard-denies the same paths.
 */
function workspaceFsPolicy(workspace: string) {
  return createWorkspaceFsPolicy({
    workspaceRoot: workspace,
    actor: "user",
    denySegments: ["node_modules"],
  });
}

function gitBranch(workspace: string): Promise<string> {
  return new Promise((done) => {
    const git = spawn("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: workspace,
    });
    let out = "";
    git.stdout.on("data", (chunk) => (out += chunk));
    git.on("error", () => done(""));
    git.on("close", (code) => done(code === 0 ? out.trim() : ""));
  });
}

async function ollamaModels(url: string): Promise<string[] | null> {
  try {
    const response = await fetch(`${normalizeUrl(url)}/api/tags`, {
      signal: AbortSignal.timeout(2000),
    });
    return (await response.json()).models.map((m: { name: string }) => m.name);
  } catch {
    return null;
  }
}

function isDirectory(path: string) {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

function folderFromArgs() {
  const arg = process.argv
    .slice(app.isPackaged ? 1 : 2)
    .filter((value) => !value.startsWith("-") && isDirectory(value))
    .pop();
  return arg ? resolve(arg) : undefined;
}

function sendEngine(project: Project, msg: Message) {
  project.engine?.stdin?.write(JSON.stringify(msg) + "\r\n");
}

function sendGui(project: Project, msg: Message) {
  if (!project.view.webContents.isDestroyed()) {
    project.view.webContents.send("to-gui", msg);
  }
}

function startEngine(window: BrowserWindow, project: Project) {
  const engine = spawn(
    process.execPath,
    [join(outDir, "engine.cjs"), project.path],
    { env: engineEnv(), stdio: ["pipe", "pipe", "inherit"] },
  );
  project.engine = engine;
  let buffer = "";
  engine.stdout.on("data", async (chunk: Buffer) => {
    buffer += chunk.toString();
    const lines = buffer.split("\r\n");
    buffer = lines.pop() ?? "";
    for (const line of lines.filter(Boolean)) {
      let msg: Message;
      try {
        msg = JSON.parse(line);
      } catch (error) {
        console.error("Skipping malformed engine message", error);
        continue;
      }
      const [type, message, ...buttons] =
        msg.messageType === "showToast" ? (msg.data as string[]) : [];
      if (buttons.length) {
        const { response } = await dialog.showMessageBox(window, {
          type: type === "warning" ? "warning" : "info",
          message,
          buttons,
          cancelId: buttons.length - 1,
        });
        sendEngine(project, { ...msg, data: buttons[response] });
        continue;
      }
      if (
        msg.messageType === "updateApplyState" &&
        project === active &&
        !window.isDestroyed()
      ) {
        window.webContents.send("apply-state", msg.data);
      }
      sendGui(project, msg);
    }
  });
  engine.on("exit", (code) => {
    if (code && project.engine === engine && !window.isDestroyed()) {
      dialog.showErrorBox(
        "Continue",
        `The engine for ${basename(project.path)} exited with code ${code}`,
      );
    }
  });
}

function projectState() {
  return {
    activeId: active?.id ?? null,
    projects: projects.map((p) => ({
      id: p.id,
      path: p.path,
      name: basename(p.path),
    })),
  };
}

function applyChatLayout() {
  for (const project of projects) {
    const shown = project === active && chatVisible;
    project.view.setVisible(shown);
    if (shown) {
      project.view.setBounds(chatBounds);
    }
  }
}

function hostHandlers(
  window: BrowserWindow,
  project: Project,
): Record<string, (data: any) => unknown> {
  return {
    openUrl: (url: string) => {
      if (["http:", "https:", "mailto:"].includes(new URL(url).protocol)) {
        return shell.openExternal(url);
      }
    },
    copyText: ({ text }: { text: string }) => clipboard.writeText(text),
    toggleDevTools: () => project.view.webContents.toggleDevTools(),
    reloadWindow: () => project.view.webContents.reload(),
    toggleFullScreen: () => window.setFullScreen(!window.isFullScreen()),
    showFile: ({ filepath }: { filepath: string }) =>
      window.webContents.send("open-file", filepath.replace(/^file:\/\//, "")),
    focusEditor: () => undefined,
    showTutorial: () => undefined,
    insertAtCursor: () => undefined,
    "vscode/openMoveRightMarkdown": () => undefined,
  };
}

function createWindow() {
  const window = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 900,
    minHeight: 600,
    title: "Continue",
    icon: join(outDir, "icon.png"),
    backgroundColor: palette.background,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(outDir, "workbench-preload.cjs"),
      contextIsolation: true,
      sandbox: true,
    },
  });

  const publish = () => {
    if (!window.isDestroyed()) {
      window.webContents.send("projects", projectState());
    }
  };

  const activate = (project: Project | undefined) => {
    active = project;
    applyChatLayout();
    publish();
  };

  const openProject = (path: string) => {
    const existing = projects.find((p) => p.path === path);
    settings.recent = [path, ...settings.recent.filter((r) => r !== path)];
    settings.recent = settings.recent.slice(0, 12);
    saveSettings();
    if (existing) {
      activate(existing);
      return;
    }
    const view = new WebContentsView({
      webPreferences: {
        preload: join(outDir, "preload.cjs"),
        contextIsolation: true,
        sandbox: true,
      },
    });
    view.setBackgroundColor(palette.background);
    view.setVisible(false);
    window.contentView.addChildView(view);
    const project: Project = { id: randomUUID(), path, view };
    projects.push(project);
    startEngine(window, project);
    view.webContents.on(
      "dom-ready",
      () => void view.webContents.insertCSS(guiTheme),
    );
    void view.webContents.loadFile(join(outDir, "gui", "index.html"));
    activate(project);
  };

  const closeProject = (id: string) => {
    const index = projects.findIndex((p) => p.id === id);
    if (index < 0) {
      return;
    }
    const [project] = projects.splice(index, 1);
    const engine = project.engine;
    project.engine = undefined;
    engine?.kill();
    window.contentView.removeChildView(project.view);
    project.view.webContents.close();
    if (active === project) {
      activate(projects[Math.min(index, projects.length - 1)]);
    } else {
      publish();
    }
  };

  const restartEngines = () => {
    writeManagedConfig();
    for (const project of projects) {
      const engine = project.engine;
      project.engine = undefined;
      engine?.kill();
      startEngine(window, project);
      project.view.webContents.reload();
    }
  };

  const projectFor = (sender: Electron.WebContents) =>
    projects.find((p) => p.view.webContents === sender);

  const requireActive = () => {
    if (!active) {
      throw new Error("No folder is open");
    }
    return active.path;
  };

  const sendCommand = (command: string) => () =>
    window.webContents.send("command", command);

  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: "File",
        submenu: [
          {
            label: "Open Folder...",
            accelerator: "CmdOrCtrl+O",
            click: sendCommand("open-folder"),
          },
          {
            label: "Command Palette",
            accelerator: "CmdOrCtrl+Shift+P",
            click: sendCommand("palette"),
          },
          {
            label: "Settings",
            accelerator: "CmdOrCtrl+,",
            click: sendCommand("settings"),
          },
          { type: "separator" },
          { role: "quit" },
        ],
      },
      { role: "editMenu" },
      {
        label: "View",
        submenu: [
          {
            label: "New Chat",
            accelerator: "CmdOrCtrl+L",
            click: sendCommand("new-chat"),
          },
          {
            label: "Chat History",
            accelerator: "CmdOrCtrl+H",
            click: sendCommand("history"),
          },
          {
            label: "Toggle Explorer",
            accelerator: "CmdOrCtrl+B",
            click: sendCommand("toggle-explorer"),
          },
          {
            label: "Toggle Editor",
            accelerator: "CmdOrCtrl+E",
            click: sendCommand("toggle-editor"),
          },
          { type: "separator" },
          { role: "toggleDevTools" },
        ],
      },
    ]),
  );

  ipcMain.on("host-info", (event) => {
    const project = projectFor(event.sender);
    event.returnValue = {
      version: app.getVersion(),
      windowId: project?.id ?? randomUUID(),
      machineId: createHash("sha256")
        .update(hostname() + userInfo().username)
        .digest("hex"),
      workspacePaths: project ? [pathToFileURL(project.path).href] : [],
    };
  });
  ipcMain.on("to-host", async (event, msg: Message) => {
    const project = projectFor(event.sender);
    if (!project) {
      return;
    }
    const handler = hostHandlers(window, project)[msg.messageType];
    if (!handler) {
      sendEngine(project, msg);
      return;
    }
    try {
      const content = await handler(msg.data);
      sendGui(project, {
        ...msg,
        data: { done: true, status: "success", content },
      });
    } catch (error) {
      sendGui(project, {
        ...msg,
        data: { done: true, status: "error", error: String(error) },
      });
    }
  });

  ipcMain.on("layout", (_event, rect: Electron.Rectangle) => {
    chatBounds = rect;
    applyChatLayout();
  });
  ipcMain.on("chat:visible", (_event, visible: boolean) => {
    chatVisible = visible;
    applyChatLayout();
  });
  ipcMain.on("gui:send", (_event, messageType: string, data: unknown) => {
    if (active) {
      sendGui(active, { messageType, messageId: randomUUID(), data });
    }
  });
  ipcMain.handle("projects:state", () => projectState());
  ipcMain.handle("projects:activate", (_event, id: string | null) =>
    activate(projects.find((p) => p.id === id)),
  );
  ipcMain.handle("projects:close", (_event, id: string) => closeProject(id));
  ipcMain.handle("projects:openDialog", async () => {
    const result = await dialog.showOpenDialog(window, {
      properties: ["openDirectory"],
    });
    if (result.filePaths[0]) {
      openProject(result.filePaths[0]);
    }
  });
  ipcMain.handle("projects:openRecent", (_event, path: string) => {
    if (!settings.recent.includes(path) || !isDirectory(path)) {
      throw new Error(`Folder not found: ${path}`);
    }
    openProject(path);
  });
  ipcMain.handle("recent:list", () =>
    settings.recent.map((path) => ({
      path,
      name: basename(path),
      exists: isDirectory(path),
    })),
  );
  ipcMain.handle("recent:forget", (_event, path: string) => {
    settings.recent = settings.recent.filter((r) => r !== path);
    saveSettings();
  });

  ipcMain.handle("workspace:info", async () => {
    const path = requireActive();
    return { path, name: basename(path), branch: await gitBranch(path) };
  });
  ipcMain.handle("ollama:status", async (_event, url?: string) => ({
    url: url ? normalizeUrl(url) : settings.ollamaUrl,
    models: await ollamaModels(url ?? settings.ollamaUrl),
  }));

  ipcMain.handle("settings:get", () => ({
    ollamaUrl: settings.ollamaUrl,
    managesConfig: managesConfig(),
    configPath: configPath(),
    canStoreKeys: safeStorage.isEncryptionAvailable(),
    providers: settings.providers.map(({ key, ...rest }) => ({
      ...rest,
      hasKey: !!key,
    })),
  }));
  ipcMain.handle("settings:setOllama", (_event, url: string) => {
    settings.ollamaUrl = normalizeUrl(new URL(normalizeUrl(url)).href);
    saveSettings();
    restartEngines();
  });
  ipcMain.handle(
    "settings:saveProvider",
    (
      _event,
      input: {
        id?: string;
        provider: string;
        title: string;
        models: string[];
        apiBase?: string;
        apiKey?: string;
      },
    ) => {
      if (!providerKinds.has(input.provider)) {
        throw new Error(`Unknown provider: ${input.provider}`);
      }
      const models = input.models.map((m) => m.trim()).filter(Boolean);
      if (!models.length) {
        throw new Error("Add at least one model");
      }
      const apiBase = input.apiBase?.trim()
        ? normalizeUrl(new URL(input.apiBase.trim()).href)
        : undefined;
      const existing = settings.providers.find((p) => p.id === input.id);
      let key = existing?.key;
      if (input.apiKey?.trim()) {
        if (!safeStorage.isEncryptionAvailable()) {
          throw new Error("No system keychain is available to store the key");
        }
        key = safeStorage.encryptString(input.apiKey.trim()).toString("base64");
      }
      const provider: Provider = {
        id: existing?.id ?? randomUUID().slice(0, 8),
        provider: input.provider,
        title: input.title.trim() || input.provider,
        models,
        apiBase,
        key,
      };
      settings.providers = existing
        ? settings.providers.map((p) => (p === existing ? provider : p))
        : [...settings.providers, provider];
      saveSettings();
      restartEngines();
    },
  );
  ipcMain.handle("settings:removeProvider", (_event, id: string) => {
    settings.providers = settings.providers.filter((p) => p.id !== id);
    saveSettings();
    restartEngines();
  });
  ipcMain.handle("settings:openConfig", () => shell.openPath(configPath()));

  ipcMain.handle("fs:list", async (_event, dir: string) => {
    const policy = workspaceFsPolicy(requireActive());
    const entries = await readdir(policy.authorize(dir, "list"), {
      withFileTypes: true,
    });
    return entries
      .filter((entry) => !policy.isHiddenEntryName(entry.name))
      .map((entry) => {
        const sensitiveReason = policy.sensitiveEntryExplanation(entry.name);
        return {
          name: entry.name,
          isDir: entry.isDirectory(),
          // Explorer visibility semantics (PR-1.6): sensitive entries are
          // visible to the user, marked with the same explanation the
          // model gets when a tool/search/ls access is denied/omitted.
          ...(sensitiveReason
            ? { sensitive: true, sensitiveReason }
            : {}),
        };
      })
      .sort((a, b) =>
        a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1,
      );
  });
  ipcMain.handle("fs:read", (_event, path: string) =>
    readFile(workspaceFsPolicy(requireActive()).authorize(path, "read"), "utf8"),
  );
  ipcMain.handle("fs:write", (_event, path: string, content: string) =>
    writeFile(
      workspaceFsPolicy(requireActive()).authorize(path, "write"),
      content,
    ),
  );
  ipcMain.on("diff:settle", (_event, accept: boolean, streamId: string) => {
    if (active) {
      sendEngine(active, {
        messageType: accept ? "acceptDiff" : "rejectDiff",
        messageId: randomUUID(),
        data: { streamId },
      });
    }
  });

  window.on("closed", () => {
    for (const project of projects) {
      project.engine?.kill();
    }
  });
  return { window, openProject };
}

async function main() {
  await app.whenReady();
  settings = loadSettings();
  writeManagedConfig();
  const { window, openProject } = createWindow();
  app.on("window-all-closed", () => app.quit());
  await window.loadFile(join(outDir, "workbench", "index.html"));
  const folder = folderFromArgs();
  if (folder) {
    openProject(folder);
  }
}

if (process.platform === "linux") {
  app.commandLine.appendSwitch("xdg-portal-required-version", "99");
}
void main();
