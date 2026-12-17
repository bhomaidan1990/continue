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

import { selectChatModel } from "./modelSelection.mjs";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const ollamaUrl = process.env.OLLAMA_HOST ?? "http://localhost:11434";
const port = 9400 + Math.floor(Math.random() * 500);

// Default: deterministic fake provider (core MockLLM, provider "mock"), so the
// shell suite needs no Ollama, no model download and no idle-model warm-up.
// Opt in to a real model with TEST_OLLAMA=1 or by pinning TEST_CHAT_MODEL.
// Selection never auto-picks muse-glimmer (or any first-listed model):
// pin wins, else lfm3-vl, else no Ollama chat model. See
// modelSelection.mjs.
const useOllama =
  process.env.TEST_OLLAMA === "1" || Boolean(process.env.TEST_CHAT_MODEL);
const FAKE_REPLY = "BANANA";

async function listOllamaModels() {
  try {
    const response = await fetch(`${ollamaUrl}/api/tags`, {
      signal: AbortSignal.timeout(5000),
    });
    return (await response.json()).models.map((m) => m.name);
  } catch {
    return [];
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

const chatSelection = useOllama
  ? selectChatModel({
      pin: process.env.TEST_CHAT_MODEL,
      models: await listOllamaModels(),
    })
  : { model: undefined, source: "mock" };
const chatModel = chatSelection.model;
console.error(
  `shell test chat model: ${chatModel ?? (chatSelection.source === "mock" ? "mock" : "none")} (${chatSelection.source})`,
);
const headless = !process.env.DISPLAY;
const skip =
  chatSelection.source === "pin-missing"
    ? chatSelection.reason
    : useOllama && !chatModel
      ? "TEST_OLLAMA=1 needs lfm3-vl on Ollama or a TEST_CHAT_MODEL pin " +
        "(never auto-picks muse-glimmer or another first-listed model)"
      : headless && !hasCommand("xvfb-run")
        ? "needs a display or xvfb-run"
        : false;

let root;
let shell;
let shellOutput = "";
let cdp;
let workbench;
let workspace;

function diagnostics(bodyText) {
  const tail = shellOutput.slice(-4000);
  return tail
    ? `${bodyText}\n--- shell stdout/stderr (tail) ---\n${tail}`
    : bodyText;
}

async function connect(urlPart) {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const pages = await (
        await fetch(`http://localhost:${port}/json`, {
          signal: AbortSignal.timeout(2000),
        })
      ).json();
      const page = pages.find(
        (p) => p.type === "page" && p.url.includes(urlPart),
      );
      if (page) {
        return page.webSocketDebuggerUrl;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Electron window did not open: ${diagnostics("")}`);
}

async function openCdp(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error("CDP websocket failed to open"));
  });
  let id = 0;
  const pending = new Map();
  const rejectAll = (error) => {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    pending.clear();
  };
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    const entry = pending.get(message.id);
    if (!entry) {
      return;
    }
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) {
      entry.reject(new Error(`CDP error: ${JSON.stringify(message.error)}`));
    } else {
      entry.resolve(message.result);
    }
  };
  // A closed/errored socket must fail fast instead of leaving every pending
  // call (and therefore the test) hanging until its outer timeout.
  ws.onclose = () => rejectAll(new Error("CDP websocket closed"));
  ws.onerror = () => rejectAll(new Error("CDP websocket error"));
  const call = (method, params = {}, timeoutMs = 30000) =>
    new Promise((resolve, reject) => {
      const callId = ++id;
      const timer = setTimeout(() => {
        pending.delete(callId);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      pending.set(callId, { resolve, reject, timer });
      ws.send(JSON.stringify({ id: callId, method, params }));
    });
  return {
    call,
    close: () => ws.close(),
    evaluate: async (expression) => {
      const result = await call("Runtime.evaluate", {
        expression,
        returnByValue: true,
      });
      if (result.exceptionDetails) {
        throw new Error(
          `Runtime.evaluate failed: ${JSON.stringify(result.exceptionDetails).slice(0, 1000)}`,
        );
      }
      return result.result.value;
    },
  };
}

async function waitFor(check, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await check()) {
        return true;
      }
    } catch {
      // Page may still be loading/navigating; keep polling until deadline.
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
  const second = join(root, "second");
  mkdirSync(second);
  mkdirSync(join(root, "user-data"));
  writeFileSync(
    join(root, "user-data", "settings.json"),
    JSON.stringify({ recent: [second] }),
  );
  writeFileSync(
    join(workspace, "calc.py"),
    "def add(a, b):\n    return a - b\n",
  );
  const modelLines = useOllama
    ? [
        "  - name: chat",
        "    provider: ollama",
        `    model: ${chatModel}`,
        "    roles: [chat, apply]",
      ]
    : [
        "  - name: chat",
        "    provider: mock",
        "    model: mock",
        "    roles: [chat, apply]",
        "    contextLength: 16384",
        "    requestOptions:",
        "      extraBodyProperties:",
        "        chatStream:",
        "          - - role: assistant",
        `              content: ${FAKE_REPLY}`,
        // Second entry for the send-retry above (mock indexes by
        // user-message count).
        "          - - role: assistant",
        `              content: ${FAKE_REPLY}`,
      ];
  writeFileSync(
    join(globalDir, "config.yaml"),
    [
      "name: shell-test",
      "version: 0.0.1",
      "schema: v1",
      "models:",
      ...modelLines,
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
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  for (const stream of [shell.stdout, shell.stderr]) {
    stream.on("data", (data) => {
      shellOutput = (shellOutput + data.toString()).slice(-16000);
    });
    // Diagnostics only; never keep the test process alive for the shell.
    stream.unref?.();
  }
  cdp = await openCdp(await connect("gui/index.html"));
  workbench = await openCdp(await connect("workbench/index.html"));
});

after(() => {
  cdp?.close();
  workbench?.close();
  if (shell) {
    try {
      process.kill(-shell.pid);
    } catch {
      // Already exited.
    }
  }
  if (root) {
    rmSync(root, { recursive: true, force: true });
  }
});

test("shell loads the GUI with the configured model", { skip }, async () => {
  const loaded = await waitFor(
    async () =>
      (await cdp.evaluate(`!!document.querySelector(".ProseMirror")`)) &&
      (await workbench.evaluate(
        `document.getElementById("model-rows").innerText.includes("chat")`,
      )),
    30000,
  );
  assert.ok(loaded, diagnostics(await cdp.evaluate("document.body.innerText")));
});

test("shell sends a chat message and shows the reply", { skip }, async () => {
  // A config reload (indexing/migration) can drop the first submit
  // before the engine is ready; retry the whole send once if neither
  // the prompt nor the reply ever appears in the transcript.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (await sendChatAndAwaitReply()) return;
    // Reply may land just after the wait window; don't resend then.
    const landed = await cdp.evaluate(
      `document.body.innerText.includes(${JSON.stringify(FAKE_REPLY)})`,
    );
    if (!useOllama && landed) return;
  }
  assert.fail(diagnostics(await cdp.evaluate("document.body.innerText")));
});

async function sendChatAndAwaitReply() {
  await cdp.evaluate(`document.querySelector(".ProseMirror").focus()`);
  await cdp.call("Input.insertText", {
    text: "Reply with only the word banana in uppercase letters.",
  });
  // Submit via the button, not a synthetic Enter key event: CDP Enter
  // dispatch intermittently never reaches TipTap's submit handler, leaving
  // the prompt in the composer (the original shell flake).
  const buttonReady = await waitFor(
    () =>
      cdp.evaluate(
        `(() => { const b = document.querySelector('[data-testid="submit-input-button"]'); return !!b && !b.disabled; })()`,
      ),
    15000,
  );
  assert.ok(
    buttonReady,
    diagnostics(await cdp.evaluate("document.body.innerText")),
  );
  await cdp.evaluate(
    `document.querySelector('[data-testid="submit-input-button"]').click()`,
  );
  // Distinguish "never submitted" (composer still holds the prompt) from
  // "submitted but no reply yet".
  const submitted = await waitFor(
    () =>
      cdp.evaluate(
        `document.querySelector(".ProseMirror")?.textContent.trim() === ""`,
      ),
    15000,
  );
  if (!submitted) return false;
  const replied = await waitFor(
    () =>
      cdp.evaluate(
        useOllama
          ? `/BAN+A+NA/.test(document.body.innerText)`
          : `document.body.innerText.includes(${JSON.stringify(FAKE_REPLY)})`,
      ),
    useOllama ? 300000 : 60000,
  );
  return replied;
}

test(
  "workbench explorer opens a file in the editor",
  { skip, timeout: 120000 },
  async () => {
    const explorerState = () =>
      workbench.evaluate(
        `JSON.stringify({
          title: document.title,
          workspace: document.getElementById("workspace-name")?.textContent,
          nodes: [...document.querySelectorAll(".node")].map(
            (n) => n.dataset.path,
          ),
          tree: document.getElementById("tree")?.innerText?.slice(0, 500),
          body: document.body.innerText.slice(0, 1000),
        })`,
      );
    // The tree renders on project switch; on a slow first load (engine
    // start + config + indexing) calc.py can miss a single 15s wait
    // (2026-12-15 verification). Retry via the explorer refresh button,
    // which re-renders the root directory, before giving up.
    let listed = false;
    for (let attempt = 0; attempt < 4 && !listed; attempt++) {
      listed = await waitFor(
        () =>
          workbench.evaluate(
            `!!document.querySelector('.node[data-path="calc.py"]')`,
          ),
        15000,
      );
      if (!listed) {
        await workbench
          .evaluate(`document.getElementById("refresh")?.click()`)
          .catch(() => {});
      }
    }
    assert.ok(
      listed,
      `calc.py is not listed in the explorer after refresh retries:\n` +
        `${await explorerState()}\n${diagnostics("")}`,
    );
    let opened = false;
    for (let attempt = 0; attempt < 2 && !opened; attempt++) {
      await workbench.evaluate(
        `document.querySelector('.node[data-path="calc.py"]')?.click()`,
      );
      opened = await waitFor(
        () =>
          workbench.evaluate(
            `document.querySelector(".tab.active")?.textContent.includes("calc.py") &&
             document.querySelector(".monaco-editor .view-lines")?.textContent.replace(/\\u00a0/g, " ").includes("return a - b")`,
          ),
        15000,
      );
    }
    assert.ok(
      opened,
      `calc.py did not open in the editor:\n${await explorerState()}\n` +
        diagnostics(""),
    );
  },
);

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
  const { targetInfo } = await workbench.call("Target.getTargetInfo");
  const { targetInfos } = await workbench.call("Target.getTargets");
  assert.ok(
    targetInfos.some(
      (target) => target.type === "worker" && target.parentId === targetInfo.targetId,
    ),
    "no Monaco worker attached to the workbench",
  );
});

test("sidebar lists chat models and marks the active one", { skip }, async () => {
  const listed = await waitFor(
    () =>
      workbench.evaluate(
        `[...document.querySelectorAll("#model-rows .model-row")].some(
          (row) => row.textContent.includes("chat") && row.getAttribute("aria-pressed") === "true",
        )`,
      ),
    30000,
  );
  assert.ok(
    listed,
    await workbench.evaluate(`document.getElementById("models")?.outerHTML`),
  );
  await workbench.evaluate(`document.getElementById("models-add").click()`);
  const settingsOpen = await waitFor(
    () =>
      workbench.evaluate(
        `!document.getElementById("settings-title").closest("[hidden]")`,
      ),
    5000,
  );
  assert.ok(settingsOpen, "+ did not open model server settings");
  await workbench.evaluate(`document.querySelector(".close-overlay")?.click()`);
});

test("Show Logs opens a logs window", { skip }, async () => {
  assert.equal(
    await workbench.evaluate(`document.getElementById("menubar").hidden`),
    process.platform === "darwin",
  );
  await workbench.evaluate(`window.desktop.showLogs()`);
  const opened = await waitFor(async () => {
    const pages = await (await fetch(`http://localhost:${port}/json`)).json();
    return pages.some((p) => p.url.startsWith("data:text/html"));
  }, 10000);
  assert.ok(opened, "logs window did not open");
});

test("settings page shows servers, task models, compact and YAML", { skip }, async () => {
  await workbench.evaluate(`document.getElementById("models-add").click()`);
  const ready = await waitFor(
    () =>
      workbench.evaluate(
        `!document.getElementById("settings").hidden &&
         !!document.querySelector("#ollama-row .server-badge") &&
         document.querySelector('.task-models select[data-role="chat"]').value === "chat"`,
      ),
    15000,
  );
  assert.ok(
    ready,
    await workbench.evaluate(`document.getElementById("settings-main").innerText`),
  );

  const before = await workbench.evaluate(
    `document.getElementById("auto-compact").getAttribute("aria-checked")`,
  );
  await workbench.evaluate(`document.getElementById("auto-compact").click()`);
  assert.notEqual(
    await workbench.evaluate(
      `document.getElementById("auto-compact").getAttribute("aria-checked")`,
    ),
    before,
  );
  await workbench.evaluate(`document.getElementById("auto-compact").click()`);

  await workbench.evaluate(`(() => {
    const input = document.getElementById("settings-search");
    input.value = "compact";
    input.dispatchEvent(new Event("input"));
  })()`);
  assert.ok(
    await workbench.evaluate(
      `document.getElementById("section-models").classList.contains("search-hidden") &&
       !document.getElementById("auto-compact").closest(".setting-block").classList.contains("search-hidden")`,
    ),
    "search did not filter settings",
  );
  await workbench.evaluate(`(() => {
    const input = document.getElementById("settings-search");
    input.value = "";
    input.dispatchEvent(new Event("input"));
  })()`);

  await workbench.evaluate(`document.getElementById("settings-yaml-toggle").click()`);
  const yamlShown = await waitFor(
    () =>
      workbench.evaluate(
        `document.getElementById("yaml-text").value.includes("name: shell-test")`,
      ),
    5000,
  );
  assert.ok(yamlShown, "YAML view did not load config.yaml");
  const original = await workbench.evaluate(
    `document.getElementById("yaml-text").value`,
  );
  await workbench.evaluate(`(async () => {
    document.getElementById("yaml-text").value = "models: [";
    document.getElementById("yaml-save").click();
  })()`);
  assert.ok(
    await waitFor(
      () =>
        workbench.evaluate(
          `document.getElementById("yaml-status").classList.contains("bad") && document.getElementById("yaml-status").textContent.length > 0`,
        ),
      5000,
    ),
    "invalid YAML was not flagged",
  );
  await workbench.evaluate(`(async () => {
    document.getElementById("yaml-text").value = ${JSON.stringify(original)};
    document.getElementById("yaml-save").click();
  })()`);
  assert.ok(
    await waitFor(
      () =>
        workbench.evaluate(
          `document.getElementById("yaml-status").textContent === "Valid"`,
        ),
      5000,
    ),
  );
  await workbench.evaluate(`document.querySelector("#settings .settings-back").click()`);
});

test(
  "Settings opens the Providers dashboard and returns to chat",
  { skip },
  async () => {
    await workbench.evaluate(
      `document.querySelector('[data-command="settings"]').click()`,
    );
    const providers = '#settings-nav button[data-config-tab="providers"]';
    assert.ok(
      await waitFor(
        () =>
          workbench.evaluate(`document.querySelector('${providers}')?.checkVisibility() &&
        !document.querySelector('${providers}').disabled`),
        5000,
      ),
      "Providers unavailable in Settings",
    );
    await workbench.evaluate(`document.querySelector('${providers}').click()`);
    assert.ok(
      await workbench.evaluate(`document.getElementById("settings").hidden`),
    );
    assert.ok(
      await waitFor(
        () =>
          cdp.evaluate(`document.querySelector('select[aria-label="Workspace feature"]')?.value === "providers" &&
        document.querySelector('[data-testid^="provider-card-"]')?.checkVisibility() &&
        document.body.innerText.includes("Recorded requests")`),
        10000,
      ),
      diagnostics(await cdp.evaluate("document.body.innerText")),
    );
    await cdp.evaluate(`document.querySelector(".task-header button").click()`);
    assert.ok(
      await waitFor(
        () => cdp.evaluate(`!!document.querySelector(".ProseMirror")`),
        5000,
      ),
    );
  },
);

test("switching workspaces isolates and restores editor tabs", { skip }, async () => {
  await workbench.evaluate(
    `void desktop.openRecent(${JSON.stringify(join(root, "second"))})`,
  );
  assert.ok(
    await waitFor(
      () =>
        workbench.evaluate(
          `document.getElementById("workspace-name").textContent === "second" &&
           !document.querySelector(".tab.active")`,
        ),
      15000,
    ),
  );
  await workbench.evaluate(
    `void desktop.projects().then(({ activeId }) => desktop.closeProject(activeId))`,
  );
  assert.ok(
    await waitFor(
      () =>
        workbench.evaluate(
          `document.getElementById("workspace-name").textContent === "workspace" &&
           document.querySelector(".tab.active")?.textContent.includes("calc.py")`,
        ),
      15000,
    ),
  );
});
