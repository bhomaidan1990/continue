import { ChildProcess, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { existsSync, realpathSync, statSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { pathToFileURL } from "node:url";

import {
  BrowserWindow,
  WebContents,
  WebContentsView,
  app,
  clipboard,
  dialog,
  ipcMain,
  shell,
} from "electron";

import { guiTheme } from "./theme";

interface Message {
  messageType: string;
  messageId: string;
  data: any;
}

const outDir = __dirname;
const hiddenEntries = new Set([".git", "node_modules"]);

function insideWorkspace(workspace: string, target: string) {
  const root = realpathSync(workspace);
  const requested = resolve(root, target);
  const full = existsSync(requested)
    ? realpathSync(requested)
    : join(realpathSync(dirname(requested)), basename(requested));
  const rel = relative(root, full);
  if (
    rel === ".." ||
    rel.startsWith(".." + sep) ||
    isAbsolute(rel) ||
    rel.split(sep).some((part) => hiddenEntries.has(part))
  ) {
    throw new Error(`Path outside the workspace: ${target}`);
  }
  return full;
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

async function ollamaModels(): Promise<number | null> {
  try {
    const host = process.env.OLLAMA_HOST ?? "localhost:11434";
    const base = /^https?:\/\//.test(host) ? host : `http://${host}`;
    const response = await fetch(`${base.replace(/\/$/, "")}/api/tags`, {
      signal: AbortSignal.timeout(2000),
    });
    return (await response.json()).models.length;
  } catch {
    return null;
  }
}

async function pickWorkspace(): Promise<string | undefined> {
  const fromArgs = process.argv
    .slice(1)
    .filter(
      (arg) =>
        !arg.startsWith("-") &&
        statSync(arg, { throwIfNoEntry: false })?.isDirectory(),
    )
    .pop();
  if (fromArgs) {
    return resolve(fromArgs);
  }
  const result = await dialog.showOpenDialog({
    properties: ["openDirectory"],
  });
  return result.filePaths[0];
}

function startEngine(workspace: string, onMessage: (msg: Message) => void) {
  const engine = spawn(
    process.execPath,
    [join(outDir, "engine.cjs"), workspace],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  let buffer = "";
  engine.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    const lines = buffer.split("\r\n");
    buffer = lines.pop() ?? "";
    for (const line of lines.filter(Boolean)) {
      let message: Message;
      try {
        message = JSON.parse(line);
      } catch (error) {
        console.error("Skipping malformed engine message", error);
        continue;
      }
      onMessage(message);
    }
  });
  return engine;
}

function hostHandlers(
  window: BrowserWindow,
  gui: WebContents,
): Record<string, (data: any) => unknown> {
  return {
    openUrl: (url: string) => {
      if (["http:", "https:", "mailto:"].includes(new URL(url).protocol)) {
        return shell.openExternal(url);
      }
    },
    copyText: ({ text }: { text: string }) => clipboard.writeText(text),
    toggleDevTools: () => gui.toggleDevTools(),
    reloadWindow: () => window.reload(),
    toggleFullScreen: () => window.setFullScreen(!window.isFullScreen()),
    showFile: ({ filepath }: { filepath: string }) =>
      window.webContents.send("open-file", filepath.replace(/^file:\/\//, "")),
    focusEditor: () => undefined,
    showTutorial: () => undefined,
    insertAtCursor: () => undefined,
    "vscode/openMoveRightMarkdown": () => undefined,
  };
}

async function main() {
  await app.whenReady();
  const workspace = await pickWorkspace();
  if (!workspace) {
    app.quit();
    return;
  }

  const window = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 900,
    minHeight: 600,
    title: "Continue",
    backgroundColor: "#0f1115",
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(outDir, "workbench-preload.cjs"),
      contextIsolation: true,
      sandbox: true,
    },
  });
  const guiView = new WebContentsView({
    webPreferences: {
      preload: join(outDir, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
    },
  });
  guiView.setBackgroundColor("#0f1115");
  window.contentView.addChildView(guiView);
  const gui = guiView.webContents;

  const toGui = (msg: Message) => {
    if (!gui.isDestroyed()) {
      gui.send("to-gui", msg);
    }
  };
  const toWorkbench = (channel: string, data: unknown) => {
    if (!window.isDestroyed()) {
      window.webContents.send(channel, data);
    }
  };
  const engine: ChildProcess = startEngine(workspace, async (msg) => {
    const [type, message, ...buttons] =
      msg.messageType === "showToast" ? (msg.data as string[]) : [];
    if (buttons.length) {
      const { response } = await dialog.showMessageBox(window, {
        type: type === "warning" ? "warning" : "info",
        message,
        buttons,
        cancelId: buttons.length - 1,
      });
      toEngine({ ...msg, data: buttons[response] });
      return;
    }
    if (msg.messageType === "updateApplyState") {
      toWorkbench("apply-state", msg.data);
    }
    toGui(msg);
  });
  engine.on("exit", (code) => {
    if (code !== 0 && !window.isDestroyed()) {
      dialog.showErrorBox("Continue", `Engine exited with code ${code}`);
    }
  });
  const toEngine = (msg: Message) =>
    engine.stdin!.write(JSON.stringify(msg) + "\r\n");

  const handlers = hostHandlers(window, gui);
  ipcMain.on("host-info", (event) => {
    event.returnValue = {
      version: app.getVersion(),
      windowId: randomUUID(),
      machineId: createHash("sha256")
        .update(hostname() + userInfo().username)
        .digest("hex"),
      workspacePaths: [pathToFileURL(workspace).href],
    };
  });
  ipcMain.on("to-host", async (_event, msg: Message) => {
    const handler = handlers[msg.messageType];
    if (!handler) {
      toEngine(msg);
      return;
    }
    try {
      const content = await handler(msg.data);
      toGui({ ...msg, data: { done: true, status: "success", content } });
    } catch (error) {
      toGui({
        ...msg,
        data: { done: true, status: "error", error: String(error) },
      });
    }
  });

  ipcMain.on("layout", (_event, rect: Electron.Rectangle) =>
    guiView.setBounds(rect),
  );
  ipcMain.handle("workspace:info", async () => ({
    path: workspace,
    name: workspace.split("/").pop(),
    branch: await gitBranch(workspace),
    ollamaModels: await ollamaModels(),
  }));
  ipcMain.handle("fs:list", async (_event, dir: string) => {
    const entries = await readdir(insideWorkspace(workspace, dir), {
      withFileTypes: true,
    });
    return entries
      .filter((entry) => !hiddenEntries.has(entry.name))
      .map((entry) => ({ name: entry.name, isDir: entry.isDirectory() }))
      .sort((a, b) =>
        a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1,
      );
  });
  ipcMain.handle("fs:read", (_event, path: string) =>
    readFile(insideWorkspace(workspace, path), "utf8"),
  );
  ipcMain.handle("fs:write", (_event, path: string, content: string) =>
    writeFile(insideWorkspace(workspace, path), content),
  );
  ipcMain.on("diff:settle", (_event, accept: boolean, streamId: string) =>
    toEngine({
      messageType: accept ? "acceptDiff" : "rejectDiff",
      messageId: randomUUID(),
      data: { streamId },
    }),
  );

  gui.on("dom-ready", () => void gui.insertCSS(guiTheme));
  window.on("closed", () => engine.kill());
  app.on("window-all-closed", () => app.quit());
  await window.loadFile(join(outDir, "workbench", "index.html"));
  await gui.loadFile(join(outDir, "gui", "index.html"));
}

if (process.platform === "linux") {
  app.commandLine.appendSwitch("xdg-portal-required-version", "99");
}
void main();
