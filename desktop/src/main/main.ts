import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ReviewState } from "@continuedev/shared/editor";
import { parse as parseYaml } from "yaml";

import {
  BrowserWindow,
  Menu,
  WebContentsView,
  app,
  clipboard,
  desktopCapturer,
  dialog,
  ipcMain,
  nativeTheme,
  safeStorage,
  screen,
  shell,
} from "electron";

import { getOrCreateInstallationId } from "../security/installationId";
import {
  listAuthorized,
  readAuthorizedText,
  writeAuthorizedText,
} from "../security/safeFs.ts";
import { createWorkspaceFsPolicy } from "../security/workspaceFsPolicy";
import {
  createContextApprovals,
  forgetContextApprovals,
} from "./contextApprovals";
import { loopbackPort, sshEndpoint, watchOllamaSsh } from "./ollamaSsh";
import {
  SecretStore,
  applyPlaintextMigration,
  applyProviderSecretCleanup,
  interceptSecretMessage,
  scanPlaintextSecrets,
  secretRef,
  toUiPlaintextItems,
  type InterceptedSecret,
  type PlaintextContents,
  type PlaintextSource,
} from "./secretStore";
import {
  managedConfigYaml,
  providerSecretName,
  removeProviderSettings,
  saveProviderSettings,
  toUiProviders,
  type ProviderSettingsEntry,
  type SaveProviderInput,
} from "./providerSettings";
import { stampEnvelope, validateEnvelope } from "../ipc/envelope";
import { workspaceIdForPath } from "../ipc/workspaceId";
import {
  EngineManager,
  EngineManagerRegistry,
  canonicalWorkspacePath,
  type EngineMessage,
} from "./engineManager";
import { guiTheme, palettes } from "./theme";
import {
  ShellRunManager,
  type ShellRunHandle,
  type ShellRunKind,
} from "./shellService";

interface Message {
  messageType: string;
  messageId: string;
  data: any;
}

type Provider = ProviderSettingsEntry;

interface Settings {
  ollamaUrl: string;
  recent: string[];
  providers: Provider[];
  contextApprovals?: Record<string, number>;
  theme?: "dark" | "light";
  /** Set when config.yaml was hand-edited in Settings > Edit as YAML:
   *  managed regeneration must never overwrite those edits. */
  configHandEdited?: boolean;
}

interface Project {
  id: string;
  consent: ReturnType<typeof createContextApprovals>;
  reviewState?: ReviewState;
  /** Canonical (realpath) workspace path; dedupe key for engines. */
  path: string;
  view: WebContentsView;
  /** Owns the engine process tree, generation, and pending IPC. */
  manager: EngineManager;
}

const outDir = __dirname;
const managedConfigName = "Continue Desktop";

const projects: Project[] = [];
/** One engine per canonical workspace path (PR-2.2). */
const engineRegistry = new EngineManagerRegistry();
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

/** Durable edit transactions DB (PR-2.1 / ADR-03): userData, never workspace. */
function editTxDbPath() {
  return join(app.getPath("userData"), "edit-transactions.sqlite");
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
let secretStore: SecretStore;
const tunnels = new Map<string, ReturnType<typeof watchOllamaSsh>>();

function currentProviders() {
  return settings.providers.map((provider) => {
    if (!provider.ssh) return provider;
    const sshStatus = tunnels.get(provider.id)?.status;
    const apiBase =
      sshStatus?.state === "connected" && sshStatus.port
        ? sshEndpoint(sshStatus.port)
        : undefined;
    return { ...provider, apiBase, sshStatus };
  });
}

function reservedPorts(exceptId?: string) {
  const ports = new Set([11434, loopbackPort(settings.ollamaUrl) ?? 11434]);
  for (const provider of settings.providers) {
    if (provider.id === exceptId) continue;
    const port =
      tunnels.get(provider.id)?.status.port ??
      provider.ssh?.localPort ??
      loopbackPort(provider.apiBase);
    if (port) ports.add(port);
  }
  return ports;
}

function checkSshPort(base: string, exceptId?: string) {
  const port = loopbackPort(base);
  if (
    port &&
    settings.providers.some(
      (p) =>
        p.id !== exceptId &&
        p.ssh &&
        (tunnels.get(p.id)?.status.port ?? p.ssh.localPort) === port,
    )
  ) {
    throw new Error(`Port ${port} is assigned to SSH.`);
  }
}

function saveSettings() {
  mkdirSync(dirname(settingsPath()), { recursive: true });
  // Defense in depth: never persist a legacy key field, only secretRefs.
  const safe: Settings = {
    ...settings,
    providers: settings.providers.map(({ key: _key, ...rest }) => rest),
  };
  writeFileSync(settingsPath(), JSON.stringify(safe, null, 2), { mode: 0o600 });
}

function globalDir() {
  return process.env.CONTINUE_GLOBAL_DIR ?? join(homedir(), ".continue");
}

function configPath() {
  return join(globalDir(), "config.yaml");
}

function plaintextContents(): PlaintextContents {
  const read = (name: string) => {
    const path = join(globalDir(), name);
    return existsSync(path) ? readFileSync(path, "utf8") : undefined;
  };
  return {
    dotEnv: read(".env"),
    configYaml: read("config.yaml"),
    configJson: read("config.json"),
  };
}

function plaintextFile(source: PlaintextSource) {
  return join(
    globalDir(),
    source === "dotEnv"
      ? ".env"
      : source === "configYaml"
        ? "config.yaml"
        : "config.json",
  );
}

function listPlaintextSecrets() {
  return toUiPlaintextItems(
    scanPlaintextSecrets(plaintextContents(), secretStore),
  );
}

function isUntouchedDefaultConfig(text: string) {
  try {
    const config = parseYaml(text);
    return (
      config?.name === "Main Config" &&
      Object.entries(config).every(
        ([key, value]) =>
          ["name", "version", "schema"].includes(key) ||
          (["models", "context"].includes(key) &&
            Array.isArray(value) &&
            !value.length),
      )
    );
  } catch {
    return false;
  }
}

function managesConfig() {
  if (settings?.configHandEdited) {
    return false;
  }
  const path = configPath();
  if (!existsSync(path)) {
    return true;
  }
  const text = readFileSync(path, "utf8");
  return (
    text.startsWith(`name: ${managedConfigName}\n`) ||
    isUntouchedDefaultConfig(text)
  );
}

function secretName(provider: Provider) {
  return providerSecretName(provider);
}

function managedConfigDocs(): unknown[] | undefined {
  try {
    const docs = parseYaml(readFileSync(configPath(), "utf8"))?.docs;
    return Array.isArray(docs) ? docs : undefined;
  } catch {
    return undefined;
  }
}

function writeManagedConfig() {
  if (!managesConfig()) {
    return;
  }
  mkdirSync(dirname(configPath()), { recursive: true });
  writeFileSync(
    configPath(),
    managedConfigYaml(
      currentProviders(),
      secretStore,
      managedConfigName,
      settings.ollamaUrl,
      managedConfigDocs(),
    ),
    { mode: 0o600 },
  );
}

function engineEnv() {
  // SecretStore values (keychain-decrypted or session-only) are injected
  // by name into the engine env; config only holds secret references.
  // Externally supplied env vars remain visible for names not in the store.
  return {
    ...process.env,
    ...secretStore.envForEngine(),
    ELECTRON_RUN_AS_NODE: "1",
    OLLAMA_HOST: settings.ollamaUrl,
  };
}

/**
 * Sole path allow/deny entry point for the workbench `fs:*` IPC handlers
 * (ADR-01 / PR-1.1), shared with NodeIde. Workspace-only (no `~/.continue`
 * read root for the explorer), and `node_modules` stays denied as before;
 * the policy additionally denies sensitive paths (`.env*`, key material,
 * `.git/`, …) that the previous local check let through.
 */
function workspaceFsPolicy(workspace: string) {
  return createWorkspaceFsPolicy({
    workspaceRoot: workspace,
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
    if (!response.ok) {
      return null;
    }
    const body = await response.json();
    if (!Array.isArray(body?.models)) {
      return null;
    }
    return body.models.map((m: { name: string }) => m.name);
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

/**
 * Send to the engine via its lifecycle manager (queued until ready,
 * envelope-stamped with the current generation). Returns false when
 * the engine is stopped/crashed instead of writing into a dead stdin.
 */
function sendEngine(project: Project, msg: Message): boolean {
  try {
    project.manager.send(msg);
    return true;
  } catch (error) {
    console.error(
      `Not sending ${msg.messageType} to engine for ${project.path}: ` +
        (error instanceof Error ? error.message : String(error)),
    );
    return false;
  }
}

/**
 * Ask the engine to re-emit pending edit transactions (PR-2.1):
 * restored reviews after restart and background-project edits on
 * activate. Queued by the manager until the engine is ready.
 */
function requestPendingEdits(project: Project) {
  sendEngine(project, {
    messageType: "editTx/listPending",
    messageId: randomUUID(),
    data: {},
  });
}

/**
 * Forward a GUI-originated request and track it as pending IPC: if the
 * engine generation ends (stop/crash/restart) before its terminal
 * frame, the GUI gets a terminal error frame for that messageId so its
 * request/stream thunks terminate instead of hanging (PR-2.2).
 */
function forwardToEngine(project: Project, msg: Message) {
  if (msg.messageType === "abort") {
    project.consent.cancel(msg.data ?? msg.messageId);
  } else if (msg.messageType === "subagent/cancel") {
    project.consent.cancelDelegates(msg.data);
  }
  if (!sendEngine(project, msg)) {
    sendGui(project, {
      ...msg,
      data: {
        done: true,
        status: "error",
        error: `Engine is ${project.manager.state}; request not sent`,
      },
    });
    return;
  }
  const pending = project.manager.trackRequest(msg);
  if (pending && project === active && chatVisible) {
    project.consent.track(msg, pending);
  }
  pending?.catch((error: Error) => {
    sendGui(project, {
      ...msg,
      data: { done: true, status: "error", error: error.message },
    });
  });
}

/** Inject just-stored secrets into a running engine's env (main-only). */
function injectSecrets(project: Project, stored: InterceptedSecret[]) {
  for (const secret of stored) {
    sendEngine(project, {
      messageType: "secrets/setEnv",
      messageId: randomUUID(),
      data: { name: secret.name, value: secret.value },
    });
  }
}

function sendGui(project: Project, msg: Message) {
  if (!project.view.webContents.isDestroyed()) {
    project.view.webContents.send(
      "to-gui",
      stampEnvelope(msg, {
        engineGeneration: project.manager.engineGeneration,
        workspaceId: project.id,
      }),
    );
  }
}

async function captureScreens(maxSide: number) {
  const displays = screen.getAllDisplays();
  const primaryId = String(screen.getPrimaryDisplay().id);
  const side = Math.min(
    maxSide,
    Math.max(...displays.map((d) => Math.max(d.size.width, d.size.height))),
  );
  const sources = await desktopCapturer.getSources({
    types: ["screen"],
    thumbnailSize: { width: side, height: side },
  });
  return sources
    .filter((source) => !source.thumbnail.isEmpty())
    .map((source) => {
      const { width, height } = source.thumbnail.getSize();
      const jpeg = source.thumbnail.toJPEG(80).toString("base64");
      return {
        label:
          source.display_id === primaryId
            ? `${source.name} (primary)`
            : source.name,
        dataUrl: `data:image/jpeg;base64,${jpeg}`,
        width,
        height,
      };
    });
}

function handleEngineMessage(
  window: BrowserWindow,
  project: Project,
  msg: EngineMessage,
) {
  if (msg.messageType === "desktop/cancelContextGrowth") {
    project.consent.cancel(msg.messageId);
    return;
  }
  if (msg.messageType === "desktop/requestContextGrowth") {
    const currentEngine = () =>
      msg.engineGeneration === project.manager.engineGeneration &&
      msg.workspaceId === project.id &&
      (project.manager.state === "busy" || project.manager.state === "ready");
    const interactive = () =>
      currentEngine() &&
      project === active &&
      projects.includes(project) &&
      chatVisible &&
      !window.isDestroyed() &&
      window.isVisible() &&
      !window.isMinimized() &&
      !window.webContents.isDestroyed() &&
      !window.webContents.isCrashed() &&
      !project.view.webContents.isDestroyed() &&
      !project.view.webContents.isCrashed();
    void project.consent
      .request(
        msg.messageId,
        msg.data,
        interactive,
        !window.isDestroyed() && window.isFocused(),
      )
      .then((approved) => {
        if (currentEngine())
          sendEngine(project, { ...msg, data: approved && interactive() });
      });
    return;
  }
  if (msg.messageType === "captureScreenshot") {
    const generation = project.manager.engineGeneration;
    void captureScreens(
      Number(process.env.CONTINUE_SCREENSHOT_MAX_WIDTH) || 1568,
    )
      .catch((error: Error) => {
        console.error(`Screen capture failed: ${error.message}`);
        return [];
      })
      .then((data) => {
        if (project.manager.engineGeneration === generation) {
          sendEngine(project, { ...msg, data });
        }
      });
    return;
  }
  const [type, message, ...buttons] =
    msg.messageType === "showToast" ? (msg.data as string[]) : [];
  if (buttons.length) {
    // Never await the dialog in the engine-output path: one modal must
    // not block apply states / stream chunks behind it. The reply goes
    // through the manager, so a restart in between drops it by
    // generation instead of answering a different engine instance.
    const generation = project.manager.engineGeneration;
    void dialog
      .showMessageBox(window, {
        type: type === "warning" ? "warning" : "info",
        message,
        buttons,
        cancelId: buttons.length - 1,
      })
      .then(({ response }) => {
        if (project.manager.engineGeneration === generation) {
          sendEngine(project, { ...msg, data: buttons[response] });
        }
      });
    return;
  }
  if (
    msg.messageType === "updateApplyState" &&
    project === active &&
    !window.isDestroyed()
  ) {
    // Workbench review queue is per active project; stamp the
    // workspace so it can drop states from a just-switched project.
    // Background projects' pending edits replay on activate via
    // editTx/listPending instead of surfacing here.
    window.webContents.send("apply-state", {
      ...msg.data,
      workspaceId: msg.data?.workspaceId ?? project.id,
    });
  }
  // Provider edit/remove results: delete orphaned secrets, strip
  // secret names/refs so the renderer only ever sees hasKey (3A).
  sendGui(project, applyProviderSecretCleanup(secretStore, msg));
}

function createEngineManager(
  window: BrowserWindow,
  project: () => Project,
  workspaceId: string,
  workspacePath: string,
): EngineManager {
  return new EngineManager({
    workspaceId,
    workspacePath,
    spawnSpec: () => ({
      command: process.execPath,
      args: [join(outDir, "engine.cjs"), workspacePath],
      env: {
        ...engineEnv(),
        CONTINUE_USER_DATA_DIR: app.getPath("userData"),
        CONTINUE_EDIT_TX_DB: editTxDbPath(),
      },
    }),
    onMessage: (msg) => handleEngineMessage(window, project(), msg),
    onCrash: (info) => {
      console.error(
        `Engine for ${workspacePath} crashed (code ${info.code}, ` +
          `signal ${info.signal}, generation ${info.generation})` +
          (info.willAutoRestart ? "; auto-restarting" : ""),
      );
      if (!info.willAutoRestart && !window.isDestroyed()) {
        dialog.showErrorBox(
          "Continue",
          `The engine for ${basename(workspacePath)} exited` +
            (info.code ? ` with code ${info.code}` : "") +
            ". Change a provider setting or reopen the folder to restart it.",
        );
      }
    },
    // Bounded: a config-error crash loop surfaces as `crashed` after
    // 3 attempts instead of spinning (counter resets on ready).
    autoRestart: { maxAttempts: 3, backoffMs: 1_000 },
  });
}

function projectState() {
  return {
    activeId: active?.id ?? null,
    reviewState: active?.reviewState,
    projects: projects.map((p) => ({
      id: p.id,
      path: p.path,
      name: basename(p.path),
      engineState: p.manager.state,
      engineGeneration: p.manager.engineGeneration,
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
    showFile: ({ filepath, txId }: { filepath: string; txId?: string }) => {
      if (project === active) {
        window.webContents.send("open-file", { filepath, txId });
      }
    },
    focusEditor: () => undefined,
    "desktop/reviewState": (state: ReviewState) => {
      if (
        typeof state?.sessionId !== "string" ||
        !Array.isArray(state.txIds) ||
        !state.txIds.every((id) => typeof id === "string")
      )
        return;
      const initial = !project.reviewState;
      project.reviewState = state;
      if (project === active) {
        window.webContents.send("projects", projectState());
      }
      if (initial) requestPendingEdits(project);
    },
    "desktop/modelState": (data: unknown) => {
      // Only the active project's models may drive the sidebar/Settings;
      // a background project's state would mislabel the active one.
      if (project === active) {
        window.webContents.send("model-state", data);
      }
    },
    showTutorial: () => undefined,
    insertAtCursor: () => undefined,
    "vscode/openMoveRightMarkdown": () => undefined,
  };
}

function currentPalette() {
  return palettes[nativeTheme.shouldUseDarkColors ? "dark" : "light"];
}

function createWindow() {
  const palette = currentPalette();
  const window = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 900,
    minHeight: 600,
    title: "Continue",
    icon: join(outDir, "icon.png"),
    backgroundColor: palette.background,
    autoHideMenuBar: false,
    ...(process.platform === "darwin"
      ? { titleBarStyle: "hiddenInset" as const }
      : {
          titleBarStyle: "hidden" as const,
          titleBarOverlay: {
            color: palette.chrome,
            symbolColor: palette.menuText,
            height: 40,
          },
        }),
    webPreferences: {
      preload: join(outDir, "workbench-preload.cjs"),
      contextIsolation: true,
      sandbox: true,
    },
  });
  if (process.platform !== "darwin") {
    window.setMenuBarVisibility(false);
  }

  const publish = () => {
    if (!window.isDestroyed()) {
      window.webContents.send("projects", projectState());
    }
  };

  const activate = (project: Project | undefined) => {
    if (active !== project) active?.consent.cancel();
    active = project;
    applyChatLayout();
    publish();
    if (project) {
      // Surface this project's pending edit reviews (restored or
      // proposed while it was in the background).
      requestPendingEdits(project);
    }
  };

  const openProject = (rawPath: string) => {
    // Canonical path is the dedupe key: symlink/trailing-slash/`..`
    // variants of an open workspace activate it instead of spawning a
    // duplicate engine (duplicate indexing, split pending edits).
    const path = canonicalWorkspacePath(rawPath);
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
    view.setBackgroundColor(currentPalette().background);
    view.setVisible(false);
    window.contentView.addChildView(view);
    let project: Project;
    // Rapid close+reopen may re-acquire a still-stopping manager; reuse
    // its workspaceId so envelope routing stays consistent, and its
    // start() waits for the old tree to exit (no duplicate engine).
    const { manager } = engineRegistry.acquire(path, (canonical) =>
      // Stable workspace id (PR-2.1): derived from the canonical path
      // so durable edit transactions restore across app restarts
      // instead of being orphaned under a per-launch random UUID.
      createEngineManager(
        window,
        () => project,
        workspaceIdForPath(canonical),
        canonical,
      ),
    );
    const id = manager.workspaceId;
    const consent = createContextApprovals(
      settings,
      currentProviders,
      (options) => dialog.showMessageBox(window, options),
      saveSettings,
    );
    project = { id, path, view, manager, consent };
    projects.push(project);
    void manager.start().catch((error: Error) => {
      // Crash dialog is onCrash's job (final crash only); a start
      // rejection here is ready-timeout/handshake, already logged.
      console.error(`Engine start failed for ${path}: ${error.message}`);
    });
    view.webContents.on(
      "dom-ready",
      () => void view.webContents.insertCSS(guiTheme),
    );
    // GUI (re)loaded: replay pending edit reviews it may have missed.
    view.webContents.on("did-start-navigation", (event) => {
      if (!event.isMainFrame || event.isSameDocument) return;
      project.consent.cancel();
      project.reviewState = undefined;
      if (project === active) publish();
    });
    void view.webContents.loadFile(join(outDir, "gui", "index.html"));
    activate(project);
  };

  const closeProject = async (id: string) => {
    const index = projects.findIndex((p) => p.id === id);
    if (index < 0) {
      return;
    }
    const [project] = projects.splice(index, 1);
    project.consent.cancel();
    window.contentView.removeChildView(project.view);
    project.view.webContents.close();
    if (active === project) {
      activate(projects[Math.min(index, projects.length - 1)]);
    } else {
      publish();
    }
    // Awaited process-tree cleanup: MCP servers and other engine
    // grandchildren are reaped, not orphaned (PR-2.2).
    await engineRegistry.release(project.path);
  };

  /**
   * Awaited, coalesced restart of every engine (settings changes).
   * Rapid provider edits collapse into one stop+start per workspace;
   * the view reloads only once its new engine generation is ready.
   */
  const restartEngines = async () => {
    writeManagedConfig();
    await Promise.all(
      projects.map(async (project) => {
        try {
          await project.manager.restart();
          if (!project.view.webContents.isDestroyed()) {
            project.view.webContents.reload();
          }
        } catch (error) {
          console.error(
            `Engine restart failed for ${project.path}: ` +
              (error instanceof Error ? error.message : String(error)),
          );
        }
      }),
    );
  };

  function refreshSshModels() {
    if (!managesConfig()) return;
    writeManagedConfig();
    for (const project of projects) {
      sendEngine(project, {
        messageType: "config/refreshProfiles",
        messageId: randomUUID(),
        data: { reason: "Ollama SSH connection changed" },
      });
    }
  }

  function stopSsh(id: string) {
    const tunnel = tunnels.get(id);
    if (!tunnel) return;
    const closed = tunnel.stop();
    tunnels.delete(id);
    if (tunnel.status.state === "connected") refreshSshModels();
    return closed;
  }

  function connectSsh(provider: Provider) {
    if (!provider.ssh) return;
    let online = false;
    const tunnel = watchOllamaSsh(
      provider.ssh,
      reservedPorts(provider.id),
      ollamaModels,
      (status) => {
        if (online || status.state === "connected") refreshSshModels();
        online = status.state === "connected";
        if (!window.isDestroyed()) window.webContents.send("ssh:status");
      },
    );
    tunnels.set(provider.id, tunnel);
  }

  ipcMain.handle(
    "settings:ssh",
    async (event, id: string, connected: boolean) => {
      if (event.sender !== window.webContents || typeof connected !== "boolean")
        throw new Error("Invalid SSH request");
      const provider = settings.providers.find((p) => p.id === id);
      if (provider?.ssh?.mode !== "managed")
        throw new Error("Managed SSH connection not found");
      await stopSsh(id);
      if (connected) connectSsh(provider);
    },
  );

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

  // Shell panel + recipe launch (3E): every spawn goes through
  // ShellRunManager -> processExecution (argv, caps, cancel, audit).
  // Raw shell is confirmed here, natively, per run, with the exact
  // command shown; the renderer cannot supply or remember a grant.
  const shellRuns = new ShellRunManager({
    confirmRawShell: async ({ command, cwd }) => {
      const { response } = await dialog.showMessageBox(window, {
        type: "warning",
        buttons: ["Cancel", "Run raw shell"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        message: "Run this exact shell command?",
        detail:
          `${command}\n\nWorking directory: ${cwd}\n\n` +
          "Raw shell runs with your full user privileges and full " +
          "shell syntax (pipes, redirection, substitution). It is " +
          "never auto-approved: you will be asked again for every run.",
      });
      return response === 1;
    },
    recipeCommand: {
      executable: process.execPath,
      argsPrefix: [join(outDir, "engine.cjs"), "run"],
    },
    // No provider secrets: the recipe child gets only these names on
    // top of the processExecution env allowlist.
    recipeEnv: () => ({
      ELECTRON_RUN_AS_NODE: "1",
      OLLAMA_HOST: settings.ollamaUrl,
    }),
    globalRecipesDir: join(
      process.env.CONTINUE_GLOBAL_DIR ?? join(homedir(), ".continue"),
      "recipes",
    ),
    onAudit: (event) => console.error(`[shell] ${JSON.stringify(event)}`),
  });
  const shellHandler =
    (
      kind: ShellRunKind,
      start: (workspace: string, request: any) => ShellRunHandle,
    ) =>
    (event: Electron.IpcMainInvokeEvent, request: any) => {
      const failure = (error: unknown) => ({
        kind,
        error: error instanceof Error ? error.message : String(error),
        errorCode: (error as { code?: string })?.code,
      });
      try {
        const handle = start(requireActive(), request);
        event.sender.send("shell:started", { runId: handle.runId, kind });
        return handle.done.catch(failure);
      } catch (error) {
        return failure(error);
      }
    };

  const menu = Menu.buildFromTemplate([
    {
      label: "File",
      submenu: [
        {
          label: "New chat",
          accelerator: "CmdOrCtrl+N",
          click: sendCommand("new-chat"),
        },
        {
          label: "Open folder...",
          accelerator: "CmdOrCtrl+O",
          click: sendCommand("open-folder"),
        },
        {
          label: "Settings and config...",
          accelerator: "CmdOrCtrl+,",
          click: sendCommand("settings"),
        },
        {
          label: "Forget context approvals",
          click: () => {
            try {
              forgetContextApprovals(settings, projects, saveSettings);
            } catch {
              dialog.showErrorBox(
                "Continue",
                "Could not save the change to context approvals.",
              );
            }
          },
        },
        { type: "separator" },
        { label: "Exit", accelerator: "CmdOrCtrl+Q", role: "quit" },
      ],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        {
          label: "Command Palette",
          accelerator: "CmdOrCtrl+Shift+P",
          click: sendCommand("palette"),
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
        {
          label: "Toggle Terminal",
          accelerator: "CmdOrCtrl+`",
          click: sendCommand("toggle-terminal"),
        },
        { type: "separator" },
        { role: "toggleDevTools" },
      ],
    },
    {
      label: "Help",
      submenu: [
        {
          label: "About Continue Desktop",
          click: () =>
            void dialog.showMessageBox(window, {
              type: "info",
              title: "About Continue Desktop",
              message: "Continue Desktop",
              detail: `Version ${app.getVersion()}\nElectron ${process.versions.electron}`,
              buttons: ["OK"],
            }),
        },
        { type: "separator" },
        { label: "Show Logs", click: showLogsWindow },
        {
          label: "Open Logs Folder",
          click: () => shell.openPath(dirname(logFilePath())),
        },
      ],
    },
  ]);
  Menu.setApplicationMenu(menu);
  ipcMain.on("menu:popup", (event, label: unknown, x: unknown, y: unknown) => {
    if (
      event.sender !== window.webContents ||
      typeof label !== "string" ||
      !["File", "Edit", "View", "Help"].includes(label) ||
      typeof x !== "number" ||
      typeof y !== "number" ||
      !Number.isFinite(x) ||
      !Number.isFinite(y)
    ) {
      return;
    }
    menu.items
      .find((item) => item.label.replace("&", "") === label)
      ?.submenu?.popup({ window, x: Math.round(x), y: Math.round(y) });
  });

  ipcMain.on("host-info", (event) => {
    const project = projectFor(event.sender);
    event.returnValue = {
      version: app.getVersion(),
      windowId: project?.id ?? randomUUID(),
      machineId: getOrCreateInstallationId(app.getPath("userData")),
      workspacePaths: project ? [pathToFileURL(project.path).href] : [],
      engineGeneration: project?.manager.engineGeneration ?? 0,
      schemaVersion: 1,
    };
  });
  ipcMain.on("to-host", async (event, raw: Message) => {
    const project = projectFor(event.sender);
    if (!project) {
      return;
    }
    const checked = validateEnvelope(raw, {
      engineGeneration: project.manager.engineGeneration,
      workspaceId: project.id,
    });
    if (!checked.ok) {
      console.error(
        `Dropping renderer message (${checked.reason}): ${checked.detail}`,
      );
      return;
    }
    let msg: Message = checked.message;
    if (
      msg.messageType === "desktop/requestContextGrowth" ||
      msg.messageType === "desktop/cancelContextGrowth"
    )
      return;
    // PR-1.3: strip plaintext provider secrets in main, before anything
    // reaches the engine or a config file. Config gets a secretRef only.
    let intercepted;
    try {
      intercepted = interceptSecretMessage(secretStore, msg);
    } catch (error) {
      // Never echo the payload: it may contain a secret.
      sendGui(project, {
        ...msg,
        data: {
          done: true,
          status: "error",
          error:
            error instanceof Error ? error.message : "Secret storage failed",
        },
      });
      return;
    }
    injectSecrets(project, intercepted.stored);
    for (const warning of intercepted.warnings) {
      void dialog.showMessageBox(window, {
        type: "warning",
        message: "API key cannot be persisted",
        detail: warning,
        buttons: ["OK"],
      });
    }
    if (intercepted.action === "drop") {
      sendGui(project, {
        ...msg,
        data: { done: true, status: "error", error: intercepted.reason },
      });
      return;
    }
    msg = intercepted.message;
    if (msg.messageType === "applyToFile" && !msg.data?.sessionId) {
      msg.data = { ...msg.data, sessionId: project.reviewState?.sessionId };
    }
    const handler = hostHandlers(window, project)[msg.messageType];
    if (!handler) {
      forwardToEngine(project, msg);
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
    if (!visible) active?.consent.cancel();
    chatVisible = visible;
    applyChatLayout();
  });
  ipcMain.on("gui:send", (event, messageType: string, data: unknown) => {
    if (messageType === "desktop/focusSettings") {
      if (event.sender !== window.webContents) return;
      if (data === "navigation") window.webContents.focus();
      if (data === "content" && chatVisible) active?.view.webContents.focus();
      return;
    }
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

  ipcMain.handle("theme:toggle", () => {
    settings.theme = nativeTheme.shouldUseDarkColors ? "light" : "dark";
    saveSettings();
    nativeTheme.themeSource = settings.theme;
    const palette = currentPalette();
    window.setBackgroundColor(palette.background);
    if (process.platform !== "darwin") {
      window.setTitleBarOverlay({
        color: palette.chrome,
        symbolColor: palette.menuText,
      });
    }
    for (const project of projects) {
      project.view.setBackgroundColor(palette.background);
    }
  });
  ipcMain.handle("settings:get", () => ({
    ollamaUrl: settings.ollamaUrl,
    managesConfig: managesConfig(),
    configPath: configPath(),
    canStoreKeys: secretStore.canPersist,
    // hasKey only in UI payloads: no value, no secretRef.
    providers: toUiProviders(currentProviders(), secretStore),
  }));
  ipcMain.handle("settings:setOllama", (_event, url: string) => {
    const base = normalizeUrl(new URL(normalizeUrl(url)).href);
    checkSshPort(base);
    settings.ollamaUrl = base;
    saveSettings();
    return restartEngines();
  });
  ipcMain.handle(
    "settings:saveProvider",
    async (event, input: SaveProviderInput) => {
      if (event.sender !== window.webContents)
        throw new Error("Invalid settings request");
      if (input.apiBase) checkSshPort(normalizeUrl(input.apiBase), input.id);
      const local = input.ssh?.localPort;
      if (local && reservedPorts(input.id).has(local)) {
        throw new Error(
          `Local port ${local} is reserved. Choose a different port.`,
        );
      }
      // Add or edit (3A): edit keeps the id/secret name, a new key
      // rotates, blank keeps, clearKey deletes. Deny paths throw and
      // change nothing; the result is hasKey-only.
      const result = saveProviderSettings(
        settings.providers,
        input,
        secretStore,
        () => randomUUID().slice(0, 8),
      );
      const closed = stopSsh(result.provider.id);
      settings.providers = result.providers;
      saveSettings();
      if (result.provider.ssh) {
        await closed;
        if (result.provider.ssh.mode === "existing" || input.connect !== false)
          connectSsh(result.provider);
      } else {
        void restartEngines();
      }
      return {
        hasKey: result.hasKey,
        persisted: result.persisted,
        ...(result.warning ? { warning: result.warning } : {}),
      };
    },
  );
  ipcMain.handle("settings:removeProvider", async (event, id: string) => {
    if (event.sender !== window.webContents)
      throw new Error("Invalid settings request");
    const ssh = settings.providers.find((p) => p.id === id)?.ssh;
    const closed = stopSsh(id);
    const result = removeProviderSettings(settings.providers, id, secretStore);
    settings.providers = result.providers;
    saveSettings();
    if (ssh) await closed;
    else await restartEngines();
    return { removed: result.removed, hasKey: result.hasKey };
  });
  // Explicit per-item migration of legacy plaintext (.env / preset
  // config apiKey). Listing never returns values; migrating one item
  // requires a keychain and leaves plaintext untouched on failure.
  ipcMain.handle("secrets:listPlaintext", () => listPlaintextSecrets());
  ipcMain.handle("secrets:migratePlaintext", (_event, id: string) => {
    const contents = plaintextContents();
    const item = scanPlaintextSecrets(contents, secretStore).find(
      (candidate) => candidate.id === id,
    );
    if (!item) {
      throw new Error(
        "That plaintext secret is no longer present; nothing changed",
      );
    }
    // Throws SecretStoreUnavailableError when no keychain: plaintext
    // stays exactly as it was, flagged in Settings.
    secretStore.set(item.secretName, item.value, { requirePersistence: true });
    const path = plaintextFile(item.source);
    const before =
      item.source === "dotEnv"
        ? contents.dotEnv
        : item.source === "configYaml"
          ? contents.configYaml
          : contents.configJson;
    writeFileSync(path, applyPlaintextMigration(item, before ?? ""), {
      mode: 0o600,
    });
    for (const project of projects) {
      injectSecrets(project, [
        { name: item.secretName, value: item.value, persisted: true },
      ]);
    }
    return { migrated: item.label, remaining: listPlaintextSecrets() };
  });
  ipcMain.handle("logs:show", () => showLogsWindow());
  ipcMain.handle("settings:openConfig", () => shell.openPath(configPath()));
  ipcMain.handle("config:read", () => ({
    path: configPath(),
    text: existsSync(configPath()) ? readFileSync(configPath(), "utf8") : "",
  }));
  ipcMain.handle("config:write", async (event, text: unknown) => {
    if (event.sender !== window.webContents) {
      return { ok: false, error: "Not allowed from this window" };
    }
    if (typeof text !== "string" || text.length > 1_000_000) {
      return { ok: false, error: "Config is too large" };
    }
    let parsed: unknown;
    try {
      parsed = parseYaml(text);
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      typeof (parsed as { name?: unknown }).name !== "string"
    ) {
      return {
        ok: false,
        error: "Config must be a YAML mapping with a name",
      };
    }
    try {
      mkdirSync(dirname(configPath()), { recursive: true });
      const tmp = `${configPath()}.tmp-${process.pid}`;
      writeFileSync(tmp, text, { mode: 0o600 });
      renameSync(tmp, configPath());
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }
    // Hand edits win: managed regeneration must not clobber them on the
    // next provider save or app start.
    settings.configHandEdited = true;
    saveSettings();
    await restartEngines();
    return { ok: true };
  });
  ipcMain.handle("settings:testProvider", async (event, id: unknown) => {
    if (event.sender !== window.webContents || typeof id !== "string") {
      return { ok: false, detail: "Not allowed from this window" };
    }
    const provider = settings.providers.find((p) => p.id === id);
    if (!provider) {
      return { ok: false, detail: "Server not found" };
    }
    if (provider.provider === "ollama") {
      if (provider.ssh) {
        return (
          tunnels.get(provider.id)?.test() ?? {
            ok: false,
            detail: "Disconnected",
          }
        );
      }
      const models = await ollamaModels(provider.apiBase ?? settings.ollamaUrl);
      return models
        ? { ok: true, detail: `Connected · ${models.length} models` }
        : { ok: false, detail: "Offline" };
    }
    const base = (
      provider.apiBase ??
      {
        openai: "https://api.openai.com/v1",
        anthropic: "https://api.anthropic.com/v1",
        gemini: "https://generativelanguage.googleapis.com/v1beta/openai",
        openrouter: "https://openrouter.ai/api/v1",
        mistral: "https://api.mistral.ai/v1",
        deepseek: "https://api.deepseek.com/v1",
        groq: "https://api.groq.com/openai/v1",
      }[provider.provider] ??
      ""
    ).replace(/\/+$/, "");
    if (!base) {
      return { ok: false, detail: "No endpoint configured" };
    }
    const key = secretStore.get(secretName(provider));
    try {
      const response = await fetch(`${base}/models`, {
        signal: AbortSignal.timeout(5000),
        headers: key
          ? provider.provider === "anthropic"
            ? { "x-api-key": key, "anthropic-version": "2023-06-01" }
            : { authorization: `Bearer ${key}` }
          : {},
      });
      return response.ok
        ? { ok: true, detail: "Connected" }
        : {
            ok: false,
            detail:
              response.status === 401 || response.status === 403
                ? "Key rejected"
                : `HTTP ${response.status}`,
          };
    } catch {
      return { ok: false, detail: "Unreachable" };
    }
  });

  // Shell panel + recipe launch (3E). Requests are validated and
  // confined in ShellRunManager; results/errors return as values so the
  // panel can render deny reasons (incl. raw-shell not granted).
  ipcMain.handle(
    "shell:runArgv",
    shellHandler("argv", (workspace, request) =>
      shellRuns.startArgv(workspace, request),
    ),
  );
  ipcMain.handle(
    "shell:runRawShell",
    shellHandler("raw-shell", (workspace, request) =>
      shellRuns.startRawShell(workspace, request),
    ),
  );
  ipcMain.handle(
    "shell:launchRecipe",
    shellHandler("recipe", (workspace, request) =>
      shellRuns.startRecipe(workspace, request),
    ),
  );
  ipcMain.handle("shell:cancel", (_event, runId: string) =>
    shellRuns.cancel(runId),
  );

  ipcMain.handle("fs:list", async (_event, dir: string) => {
    const policy = workspaceFsPolicy(requireActive());
    const entries = await listAuthorized(policy, dir || ".");
    return entries
      .filter((entry) => !policy.isHiddenEntryName(entry.name))
      .map((entry) => ({ name: entry.name, isDir: entry.isDirectory() }))
      .sort((a, b) =>
        a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1,
      );
  });
  // safeFs: O_NOFOLLOW/fd-pinned reads and atomic verified writes;
  // narrows the authorize-then-open TOCTOU window, does not close it.
  ipcMain.handle("fs:read", (_event, path: string) =>
    readAuthorizedText(workspaceFsPolicy(requireActive()), path),
  );
  ipcMain.handle("fs:write", (_event, path: string, content: string) =>
    writeAuthorizedText(workspaceFsPolicy(requireActive()), path, content),
  );
  ipcMain.on(
    "diff:settle",
    (
      _event,
      accept: boolean,
      settle: { sessionId: string; txId: string; workspaceId: string },
    ) => {
      // Route by the transaction's workspace (PR-2.1), not whichever
      // project happens to be active; the engine re-verifies
      // workspace + generation before writing anything.
      if (
        !active ||
        active.id !== settle?.workspaceId ||
        active.reviewState?.sessionId !== settle.sessionId ||
        !active.reviewState?.txIds.includes(settle.txId)
      ) {
        return;
      }
      sendGui(active, {
        messageType: "desktop/settleReview",
        messageId: randomUUID(),
        data: { ...settle, accept },
      });
    },
  );

  for (const provider of settings.providers) {
    if (provider.ssh?.mode === "existing" || provider.ssh?.autoConnect === true)
      connectSsh(provider);
  }
  window.on("closed", () => {
    if (tunnels.size) {
      for (const tunnel of tunnels.values()) tunnel.stop();
      tunnels.clear();
      writeManagedConfig();
    }
    // Tree cleanup for every engine; before-quit awaits the same
    // registry stop, so this is belt-and-braces for window-only close.
    shellRuns.cancelAll();
    void engineRegistry.stopAll();
  });
  return { window, openProject };
}

function logFilePath() {
  return join(app.getPath("userData"), "logs", "continue-desktop.log");
}

const LOG_MAX_BYTES = 5 * 1024 * 1024;

function teeOutputToLogFile() {
  try {
    mkdirSync(dirname(logFilePath()), { recursive: true });
    // Append across launches (crash logs survive), rotating one
    // generation once the file passes the cap.
    const size = statSync(logFilePath(), { throwIfNoEntry: false })?.size ?? 0;
    if (size > LOG_MAX_BYTES) {
      renameSync(logFilePath(), `${logFilePath()}.1`);
    }
  } catch {
    return; // logging must never block startup
  }
  const log = createWriteStream(logFilePath(), {
    flags: "a",
    mode: 0o600,
  });
  log.on("error", () => undefined);
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream);
    stream.write = ((chunk: any, ...rest: any[]) => {
      try {
        log.write(chunk);
      } catch {
        // ignore log failures
      }
      try {
        return write(chunk, ...rest);
      } catch {
        return true;
      }
    }) as typeof stream.write;
  }
}

let logsWindow: BrowserWindow | undefined;

function readLogTail(maxBytes = 500_000): string {
  try {
    const size = statSync(logFilePath()).size;
    const start = Math.max(0, size - maxBytes);
    const fd = openSync(logFilePath(), "r");
    try {
      const buffer = Buffer.alloc(size - start);
      readSync(fd, buffer, 0, buffer.length, start);
      const text = buffer.toString("utf8");
      // Drop a partial first line when we started mid-file.
      return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}

function showLogsWindow() {
  if (logsWindow) {
    if (logsWindow.isMinimized()) {
      logsWindow.restore();
    }
    logsWindow.show();
    logsWindow.focus();
    return;
  }
  logsWindow = new BrowserWindow({
    width: 1000,
    height: 640,
    title: "Continue Desktop Logs",
    icon: join(outDir, "icon.png"),
    autoHideMenuBar: true,
    backgroundColor: currentPalette().background,
    webPreferences: { sandbox: true, contextIsolation: true },
  });
  let lastText = "";
  const load = async () => {
    const text = readLogTail();
    if (text === lastText || !logsWindow) {
      return;
    }
    const first = lastText === "";
    lastText = text;
    const escaped = text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
    const html =
      `<!doctype html><meta charset="utf-8"><title>Continue Desktop Logs</title>` +
      `<body style="margin:0;background:${currentPalette().background};color:${currentPalette().text};` +
      `font:12px/1.5 ui-monospace,monospace"><pre style="margin:0;padding:12px;` +
      `white-space:pre-wrap;word-break:break-word">${escaped}</pre></body>`;
    // Preserve the reader's scroll position unless they are at the end.
    const atEnd = first
      ? true
      : await logsWindow.webContents
          .executeJavaScript(
            "window.scrollY + window.innerHeight >= document.body.scrollHeight - 40",
          )
          .catch(() => true);
    const scrollY = first
      ? 0
      : await logsWindow.webContents
          .executeJavaScript("window.scrollY")
          .catch(() => 0);
    await logsWindow
      .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
      .catch(() => undefined);
    void logsWindow.webContents
      .executeJavaScript(
        atEnd
          ? "window.scrollTo(0, document.body.scrollHeight)"
          : `window.scrollTo(0, ${Number(scrollY) || 0})`,
      )
      .catch(() => undefined);
  };
  const refresh = setInterval(() => void load(), 3000);
  logsWindow.on("closed", () => {
    clearInterval(refresh);
    logsWindow = undefined;
  });
  void load();
}

async function main() {
  // Match the freedesktop entry (StartupWMClass / icon lookup) so
  // the start menu and dock show the Continue icon, not a gear.
  app.setName("continue-desktop");
  if (process.platform === "linux") {
    app.setDesktopName("continue-desktop.desktop");
  }
  teeOutputToLogFile();
  await app.whenReady();
  settings = loadSettings();
  nativeTheme.themeSource = settings.theme ?? "dark";
  secretStore = new SecretStore(join(app.getPath("userData"), "secrets.json"), {
    encryptionAvailable: await safeStorage
      .isAsyncEncryptionAvailable()
      .catch(() => false),
    encryptString: (value) => safeStorage.encryptString(value),
    decryptString: (value) => safeStorage.decryptString(value),
  });
  // Import legacy provider ciphertext into SecretStore and strip it
  // from settings.json; settings then holds only a secretRef.
  let strippedLegacy = false;
  for (const provider of settings.providers) {
    if (provider.key) {
      secretStore.importCiphertext(secretName(provider), provider.key);
      delete provider.key;
      strippedLegacy = true;
    }
    if (secretStore.hasKey(secretName(provider))) {
      provider.secretRef = secretRef(secretName(provider));
    }
  }
  if (strippedLegacy) {
    saveSettings();
  }
  writeManagedConfig();
  const { window, openProject } = createWindow();
  app.on("window-all-closed", () => app.quit());
  // Awaited engine-tree cleanup on quit (PR-2.2): defer quit until
  // every engine (and its MCP/grandchild tree) has exited, with the
  // registry's overall ceiling so quit can never hang forever.
  let quitDeferred = false;
  app.on("before-quit", (event) => {
    if (quitDeferred || engineRegistry.size === 0) {
      return;
    }
    quitDeferred = true;
    event.preventDefault();
    void engineRegistry.stopAll(10_000).finally(() => app.quit());
  });
  await window.loadFile(join(outDir, "workbench", "index.html"));
  const folder = folderFromArgs();
  if (folder) {
    openProject(folder);
  }
}

app.disableHardwareAcceleration();
if (process.platform === "linux") {
  app.commandLine.appendSwitch("xdg-portal-required-version", "99");
}
void main();
