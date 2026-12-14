import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const ollamaUrl = process.env.OLLAMA_HOST ?? "http://localhost:11434";
const port = 9400 + Math.floor(Math.random() * 500);

async function findChatModel() {
  try {
    const response = await fetch(`${ollamaUrl}/api/tags`);
    return (await response.json()).models
      .map((m) => m.name)
      .find((name) => !name.includes("embed"));
  } catch {
    return undefined;
  }
}

function hasCommand(command) {
  try {
    execFileSync("which", [command], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const chatModel = process.env.TEST_CHAT_MODEL ?? (await findChatModel());
const headless = !process.env.DISPLAY;
const skip = !chatModel
  ? "needs a running Ollama with a chat model"
  : headless && !hasCommand("xvfb-run")
    ? "needs a display or xvfb-run"
    : false;

let root;
let shell;
let cdp;
let workbench;
let workspace;

async function connect(urlPart) {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const pages = await (await fetch(`http://localhost:${port}/json`)).json();
      const page = pages.find(
        (p) => p.type === "page" && p.url.includes(urlPart),
      );
      if (page) {
        return page.webSocketDebuggerUrl;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("Electron window did not open");
}

async function openCdp(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    pending.get(message.id)?.(message.result);
  };
  const call = (method, params = {}) =>
    new Promise((resolve) => {
      pending.set(++id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });
  return {
    call,
    close: () => ws.close(),
    evaluate: async (expression) =>
      (await call("Runtime.evaluate", { expression, returnByValue: true }))
        .result.value,
  };
}

async function waitFor(check, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

before(async () => {
  if (skip) {
    return;
  }
  root = mkdtempSync(join(tmpdir(), "continue-shell-"));
  workspace = join(root, "workspace");
  const globalDir = join(root, "global");
  mkdirSync(workspace);
  mkdirSync(globalDir);
  writeFileSync(
    join(workspace, "calc.py"),
    "def add(a, b):\n    return a - b\n",
  );
  writeFileSync(
    join(globalDir, "config.yaml"),
    [
      "name: shell-test",
      "version: 0.0.1",
      "schema: v1",
      "models:",
      "  - name: chat",
      "    provider: ollama",
      `    model: ${chatModel}`,
      "    roles: [chat, apply]",
      "",
    ].join("\n"),
  );
  const launcher = process.env.DESKTOP_EXECUTABLE
    ? [process.env.DESKTOP_EXECUTABLE]
    : [
        join(appDir, "node_modules", ".bin", "electron"),
        join(appDir, "out", "main.cjs"),
      ];
  const electronArgs = [
    ...launcher,
    "--no-sandbox",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${join(root, "user-data")}`,
    workspace,
  ];
  const [command, ...args] = headless
    ? ["xvfb-run", "-a", ...electronArgs]
    : electronArgs;
  shell = spawn(command, args, {
    env: { ...process.env, CONTINUE_GLOBAL_DIR: globalDir },
    stdio: "ignore",
    detached: true,
  });
  cdp = await openCdp(await connect("gui/index.html"));
  workbench = await openCdp(await connect("workbench/index.html"));
});

after(() => {
  cdp?.close();
  workbench?.close();
  if (shell) {
    process.kill(-shell.pid);
  }
  if (root) {
    rmSync(root, { recursive: true, force: true });
  }
});

test("shell loads the GUI with the configured model", { skip }, async () => {
  const loaded = await waitFor(
    () =>
      cdp.evaluate(
        `!!document.querySelector(".ProseMirror") && document.body.innerText.includes("chat")`,
      ),
    30000,
  );
  assert.ok(loaded, await cdp.evaluate("document.body.innerText"));
});

test("shell sends a chat message and shows the reply", { skip }, async () => {
  await cdp.evaluate(`document.querySelector(".ProseMirror").focus()`);
  await cdp.call("Input.insertText", {
    text: "Reply with only the word banana in uppercase letters.",
  });
  await cdp.call("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
  });
  await cdp.call("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
  });
  const replied = await waitFor(
    () => cdp.evaluate(`/BAN+A+NA/.test(document.body.innerText)`),
    300000,
  );
  assert.ok(replied, await cdp.evaluate("document.body.innerText"));
});

test("workbench explorer opens a file in the editor", { skip }, async () => {
  const listed = await waitFor(
    () =>
      workbench.evaluate(
        `!!document.querySelector('.node[data-path="calc.py"]')`,
      ),
    15000,
  );
  assert.ok(listed, "calc.py is not listed in the explorer");
  await workbench.evaluate(
    `document.querySelector('.node[data-path="calc.py"]').click()`,
  );
  const opened = await waitFor(
    () =>
      workbench.evaluate(
        `document.querySelector(".tab.active")?.textContent.includes("calc.py") &&
         document.querySelector(".monaco-editor .view-lines")?.textContent.replace(/\\u00a0/g, " ").includes("return a - b")`,
      ),
    15000,
  );
  assert.ok(opened, "calc.py did not open in the editor");
});

test("workbench reviews an applied edit and accepts it", { skip }, async () => {
  const fixed = "def add(a, b):\n    return a + b\n";
  await cdp.evaluate(
    `vscode.postMessage({
      messageType: "applyToFile",
      messageId: "apply-1",
      data: { streamId: "review-1", filepath: "calc.py", text: ${JSON.stringify(
        "def add(a, b):\n    return a + b\n",
      )}, isSearchAndReplace: true },
    })`,
  );
  const reviewing = await waitFor(
    () =>
      workbench.evaluate(
        `!document.getElementById("review-bar").hidden &&
         document.getElementById("review-stats").textContent === "+1-1"`,
      ),
    15000,
  );
  assert.ok(
    reviewing,
    await workbench.evaluate(`document.getElementById("review-bar").outerHTML`),
  );
  await workbench.evaluate(`document.getElementById("accept").click()`);
  const closed = await waitFor(
    () => workbench.evaluate(`document.getElementById("review-bar").hidden`),
    15000,
  );
  assert.ok(closed, "review bar did not close after accepting");
  assert.equal(readFileSync(join(workspace, "calc.py"), "utf8"), fixed);
});
