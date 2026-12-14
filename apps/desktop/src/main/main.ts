import { ChildProcess, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  BrowserWindow,
  app,
  clipboard,
  dialog,
  ipcMain,
  shell,
} from "electron";

interface Message {
  messageType: string;
  messageId: string;
  data: any;
}

const outDir = __dirname;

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
      onMessage(JSON.parse(line));
    }
  });
  return engine;
}

function hostHandlers(
  window: BrowserWindow,
): Record<string, (data: any) => unknown> {
  return {
    openUrl: (url: string) => shell.openExternal(url),
    copyText: ({ text }: { text: string }) => clipboard.writeText(text),
    toggleDevTools: () => window.webContents.toggleDevTools(),
    reloadWindow: () => window.reload(),
    toggleFullScreen: () => window.setFullScreen(!window.isFullScreen()),
    showFile: ({ filepath }: { filepath: string }) =>
      shell.openPath(filepath.replace(/^file:\/\//, "")),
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
    width: 1200,
    height: 900,
    title: "Continue",
    backgroundColor: "#1e1e1e",
    webPreferences: {
      preload: join(outDir, "preload.cjs"),
      contextIsolation: true,
      sandbox: false,
    },
  });

  const toGui = (msg: Message) => {
    if (!window.isDestroyed()) {
      window.webContents.send("to-gui", msg);
    }
  };
  const engine: ChildProcess = startEngine(workspace, toGui);
  engine.on("exit", (code) => {
    if (code !== 0 && !window.isDestroyed()) {
      dialog.showErrorBox("Continue", `Engine exited with code ${code}`);
    }
  });

  const handlers = hostHandlers(window);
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
      engine.stdin!.write(JSON.stringify(msg) + "\r\n");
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

  window.on("closed", () => engine.kill());
  app.on("window-all-closed", () => app.quit());
  await window.loadFile(join(outDir, "gui", "index.html"));
}

void main();
