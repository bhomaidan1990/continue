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
const screenshotTest = process.env.TEST_SCREENSHOT === "1";
if (screenshotTest) {
  assert.ok(
    !process.env.DISPLAY && process.platform === "linux",
    "requires isolated Xvfb",
  );
  assert.equal(ollamaUrl, "http://localhost:11434");
}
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
if (screenshotTest && useOllama) assert.equal(chatModel, "lfm3-vl:latest");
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
  if (screenshotTest) {
    if (useOllama) {
      modelLines.push(
        "    apiBase: http://localhost:11434/",
        "    defaultCompletionOptions: {maxTokens: 128, temperature: 0}",
      );
    } else {
      modelLines.push(
        "          - - role: assistant",
        '              content: ""',
        "              toolCalls:",
        "                - id: repeat",
        "                  type: function",
        '                  function: {name: take_screenshot, arguments: "{}"}',
        "          - []",
        "          - - role: assistant",
        "              content: Captured",
      );
    }
    modelLines.push("    capabilities: [image_input, tool_use]");
  }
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
    ...(screenshotTest ? ["--ozone-platform=x11"] : []),
    "--no-sandbox",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${join(root, "user-data")}`,
    workspace,
  ];
  const [command, ...args] = headless
    ? ["xvfb-run", "-a", ...electronArgs]
    : electronArgs;
  shell = spawn(command, args, {
    env: {
      ...process.env,
      CONTINUE_GLOBAL_DIR: globalDir,
      ...(!useOllama || screenshotTest ? { HOME: root } : {}),
      ...(screenshotTest
        ? {
            WAYLAND_DISPLAY: "",
            XDG_SESSION_TYPE: "x11",
            DBUS_SESSION_BUS_ADDRESS: `unix:path=${root}/bus`,
          }
        : {}),
    },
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

test(
  "isolated screenshot approval, inline preview and reload",
  { skip: skip || !screenshotTest, timeout: 90000 },
  async (t) => {
    const check = async (expression, timeout = 10000) => {
      if (!(await waitFor(() => cdp.evaluate(expression), timeout))) {
        assert.fail(
          `${expression}\n${diagnostics((await cdp.evaluate("document.body.innerText")).slice(-1200))}`,
        );
      }
    };
    await check(
      `!!document.querySelector(".ProseMirror") && document.body.textContent.includes("Last Session")`,
      20000,
    );
    const sessions = join(root, "global", "sessions");
    mkdirSync(sessions, { recursive: true });
    const previews = `[...document.querySelectorAll(".tool-call-card img")]`;
    t.after(async () => {
      await workbench.evaluate(`document.getElementById("test-marker")?.remove();
        desktop.sendToChat("newSession", {})`);
      await check(`!document.querySelector('[data-testid="user-bubble"], .tool-call-card') &&
        document.querySelector(".ProseMirror")?.textContent.trim() === ""`);
    });
    const prompt =
      "What large word is displayed on the left of this screenshot? Reply with that word only.";
    const open = async (id) => {
      const toolCall = {
        id,
        type: "function",
        function: { name: "take_screenshot", arguments: "{}" },
      };
      const pending = {
        toolCall,
        toolCallId: id,
        status: "generated",
        parsedArgs: {},
      };
      writeFileSync(
        join(sessions, `${id}.json`),
        JSON.stringify({
          sessionId: id,
          title: id,
          workspaceDirectory: workspace,
          history: [
            {
              message: { role: "user", id: "question", content: prompt },
              contextItems: [],
            },
            {
              message: {
                role: "assistant",
                id: "capture",
                content: "",
                toolCalls: [toolCall],
              },
              contextItems: [],
              toolCallStates: [pending],
            },
          ],
        }),
      );
      await workbench.evaluate(
        `desktop.sendToChat("focusContinueSessionId", {sessionId: "${id}"})`,
      );
      await check(
        `!!document.querySelector('[data-testid="tool-approval-${id}"]')`,
      );
    };
    await cdp.evaluate(`window.toolResults = [];
      window.addEventListener("message", ({data: {messageType, messageId, data}}) => {
        if (messageType === "tools/call") window.toolResults.push(data.content?.contextItems.map(item => item.imageUrl));
        if (messageType === "llm/compileChat") window.compiled = data.content?.compiledChatMessages;
        if (messageId === "oversized") window.oversized = data;
      })`);
    await workbench.evaluate(`(() => {
      const marker = document.createElement("div");
      marker.id = "test-marker";
      marker.style.cssText = "position:fixed;inset:0;z-index:99999;background:yellow;color:black;font:bold 12vw sans-serif;display:flex;align-items:center;padding-left:3vw";
      marker.textContent = "TIGER";
      document.body.append(marker);
    })()`);
    await open("deny");
    await cdp.evaluate(
      `document.querySelector('[data-testid="reject-tool-call-button-deny"]').click()`,
    );
    await check(
      `document.body.innerText.includes("Canceled:") && !${previews}.length && !window.toolResults.length`,
    );
    await open("allow");
    await cdp.evaluate(
      `document.querySelector('[data-testid="accept-tool-call-button-allow"]').click()`,
    );
    if (!useOllama) {
      const repeat = `document.querySelector('[data-testid="accept-tool-call-button-repeat"]')`;
      await check(`!!${repeat} || window.toolResults.length === 2`);
      await cdp.evaluate(`${repeat}?.click()`);
    }
    await check(
      useOllama
        ? `/TIGER/i.test(document.body.innerText)`
        : `document.body.innerText.includes("Captured")`,
      45000,
    );
    const captures = await cdp.evaluate("window.toolResults");
    assert.equal(captures.length, useOllama ? 1 : 2);
    const images = captures.flat();
    assert.equal(images.length, captures.length);
    assert.equal(new Set(images).size, images.length);
    for (const image of images)
      assert.match(image, /^data:image\/jpeg;base64,/);
    const assertOrdered = (actual, location) => {
      assert.equal(actual.length, images.length, location);
      assert.ok(
        images.every((src, i) => src === actual[i]),
        location,
      );
    };
    assertOrdered(
      await cdp.evaluate(`window.compiled.flatMap(m => Array.isArray(m.content) ?
        m.content.filter(p => p.type === "imageUrl").map(p => p.imageUrl.url) : [])`),
      "compiled image order",
    );
    const visible = `(img => {
      if (!img?.naturalWidth || !img.checkVisibility({opacityProperty: true, visibilityProperty: true})) return false;
      const {x, y, width, height} = img.getBoundingClientRect();
      return width > 100 && height > 50 && document.elementFromPoint(x + width / 2, y + height / 2) === img;
    })`;
    const latestVisible = `${visible}(${previews}.at(-1))`;
    const checkPreviews = async () => {
      await check(
        `!window.beforeReload && ${previews}.length === ${images.length} && ${latestVisible}`,
        15000,
      );
      assertOrdered(
        await cdp.evaluate(`${previews}.map(img => img.src)`),
        "preview order",
      );
      await check(`${previews}.every(img => {
        img.scrollIntoView({block: "center", behavior: "instant"});
        if (!${visible}(img)) return false;
        const ctx = document.createElement("canvas").getContext("2d");
        ctx.drawImage(img, 0, 0, 100, 100);
        const [r, g, b] = ctx.getImageData(25, 30, 1, 1).data;
        return r > 240 && g > 240 && b < 20;
      })`);
    };
    await checkPreviews();
    const toggle = `[...document.querySelectorAll('[data-testid="context-items-peek"]')].at(-1).click()`;
    await cdp.evaluate(toggle);
    await check(`!${latestVisible}`);
    await cdp.evaluate(toggle);
    await check(latestVisible);
    assert.ok(
      await waitFor(() => {
        const { history } = JSON.parse(
          readFileSync(join(sessions, "allow.json"), "utf8"),
        );
        const saved = history
          .flatMap((item) => item.toolCallStates ?? [])
          .flatMap((call) => call.output?.map((item) => item.imageUrl) ?? []);
        return (
          saved.length === images.length &&
          images.every((src, i) => src === saved[i])
        );
      }, 5000),
      "screenshots not saved in order in the same session",
    );
    await cdp.evaluate(`(() => {
      const url = "data:image/jpeg;base64," + "A".repeat(8 * 1024 * 1024);
      const content = [{ type: "imageUrl", imageUrl: { url } }];
      vscode.postMessage({
        messageId: "oversized", messageType: "llm/compileChat",
        data: { messages: [{ role: "user", content }] },
      });
    })()`);
    await check(
      `window.oversized?.done && window.oversized.status === "error" && window.oversized.error.includes("IPC limit")`,
    );
    await cdp.evaluate("window.beforeReload = true");
    await cdp.call("Page.reload");
    await checkPreviews();
  },
);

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
  async (t) => {
    const composer = `document.querySelector('[data-testid="continue-input-box-main-editor-input"] .ProseMirror')`;
    assert.ok(
      await waitFor(
        async () =>
          (await cdp.evaluate(`${composer}?.checkVisibility()`)) &&
          (await workbench.evaluate(`document.getElementById("model-rows").innerText.includes("chat") &&
            !!document.querySelector('.node[data-path="calc.py"]')`)),
        15000,
      ),
    );
    await workbench.evaluate(
      `document.querySelector('.node[data-path="calc.py"]').click()`,
    );
    assert.ok(
      await waitFor(
        () =>
          workbench.evaluate(
            `document.querySelector(".tab.active")?.textContent.includes("calc.py")`,
          ),
        5000,
      ),
    );
    await cdp.evaluate(
      `window.originalComposer = ${composer}; window.originalComposer.focus()`,
    );
    await cdp.call("Input.insertText", { text: "Unsent settings draft" });
    const draft = await cdp.evaluate(`${composer}.textContent`);
    assert.match(draft, /Unsent settings draft/);
    const state = `["#workspace-name", ".tab.active"].map(selector => document.querySelector(selector)?.textContent)`;
    const editor = await workbench.evaluate(state);
    const bounds = `(() => {
      const rect = document.getElementById("settings-main").getBoundingClientRect();
      return [rect.x, rect.y, rect.width, rect.height].map(Math.round);
    })()`;
    const press = async (page, key, modifiers = 0) => {
      for (const type of ["rawKeyDown", "keyUp"]) {
        await page.call("Input.dispatchKeyEvent", {
          type,
          key,
          code: key,
          modifiers,
          windowsVirtualKeyCode: key === "Tab" ? 9 : undefined,
        });
      }
    };
    const focused = async (page, selector) =>
      waitFor(
        () =>
          page.evaluate(
            `document.hasFocus() && document.activeElement.matches('${selector}')`,
          ),
        5000,
      );
    const originalWidth = await cdp.evaluate("innerWidth");
    await workbench.evaluate(`document.querySelector('[data-command="settings"]').click();
      document.querySelector('#settings-nav [data-config-tab="providers"]').click()`);
    assert.ok(
      await waitFor(
        () =>
          cdp.evaluate(
            `innerWidth > ${originalWidth} && document.querySelector('main[data-config-tab="providers"]')?.checkVisibility()`,
          ),
        5000,
      ),
    );
    assert.deepEqual(
      await cdp.evaluate(
        `[window.originalComposer === ${composer}, ${composer}?.textContent]`,
      ),
      [true, draft],
    );
    await workbench.evaluate(
      `void desktop.openRecent(${JSON.stringify(join(root, "second"))})`,
    );
    assert.ok(
      await waitFor(
        () =>
          workbench.evaluate(`document.getElementById("workspace-name").textContent === "second" &&
          document.getElementById("settings").hidden && !document.getElementById("settings-main").dataset.tab`),
        15000,
      ),
      "Settings remained open in the second workspace",
    );
    const { targetInfo } = await cdp.call("Target.getTargetInfo");
    let second;
    try {
      assert.ok(
        await waitFor(async () => {
          if (!second) {
            const pages = await (
              await fetch(`http://localhost:${port}/json`)
            ).json();
            const page = pages.find(
              (p) =>
                p.type === "page" &&
                p.url.includes("gui/index.html") &&
                p.id !== targetInfo.targetId,
            );
            if (!page) return false;
            second = await openCdp(page.webSocketDebuggerUrl);
          }
          return second.evaluate(
            `innerWidth === ${originalWidth} && ${composer}?.checkVisibility()`,
          );
        }, 15000),
        `Expected second workspace with chat width ${originalWidth}; got ${await second?.evaluate(`[innerWidth, ${composer}?.checkVisibility()]`)}`,
      );
    } finally {
      second?.close();
      await workbench.evaluate(
        `void desktop.projects().then(({ activeId }) => desktop.closeProject(activeId))`,
      );
    }
    assert.ok(
      await waitFor(
        async () =>
          (await workbench.evaluate(
            `document.getElementById("workspace-name").textContent === "workspace"`,
          )) &&
          (await cdp.evaluate(`innerWidth === ${originalWidth} &&
            ${composer}?.checkVisibility() && ${composer}.textContent === ${JSON.stringify(draft)}`)),
        15000,
      ),
      "Returning to the first workspace did not restore its draft and bounds",
    );
    assert.deepEqual(await workbench.evaluate(state), editor);
    for (const narrow of [false, true]) {
      if (narrow) {
        await workbench.call("Emulation.setDeviceMetricsOverride", {
          width: 900,
          height: 600,
          deviceScaleFactor: 1,
          mobile: false,
        });
      }
      try {
        const chatWidth = await workbench.evaluate(
          `document.getElementById("chat-slot").offsetWidth`,
        );
        await workbench.call("Page.bringToFront");
        await workbench.evaluate(`(() => {
          const opener = document.querySelector('[data-command="settings"]');
          opener.focus();
          opener.click();
        })()`);
        const frame = await workbench.evaluate(bounds);
        const [, , width, height] = frame;
        assert.ok(width > chatWidth && height > 0, `Settings: ${frame}`);
        assert.ok(
          await focused(workbench, '#settings-nav [data-section="models"]'),
        );
        const tabs = await workbench.evaluate(
          `Array.from(document.querySelectorAll("#settings-nav button"), b => ({...b.dataset}))`,
        );
        for (const id of ["providers", "models", "tools", "mcp", "configs"]) {
          assert.ok(
            tabs.some((tab) => tab.configTab === id),
            id,
          );
        }
        assert.ok(tabs.some((tab) => tab.section === "advanced"));
        await press(workbench, "ArrowDown");
        const providers = tabs.find((tab) => tab.configTab === "providers");
        for (const tab of [
          providers,
          ...tabs.filter((item) => item !== providers),
        ]) {
          const { section, configTab } = tab;
          const selector = section
            ? `[data-section="${section}"]`
            : `[data-config-tab="${configTab}"]`;
          if (tab !== providers) {
            await workbench.evaluate(
              `document.querySelector('#settings-nav ${selector}').click()`,
            );
          }
          assert.ok(
            await workbench.evaluate(`(() => {
              const current = document.querySelector('#settings-nav ${selector}[aria-current="true"]');
              const main = document.getElementById("settings-main");
              return current?.checkVisibility() && !current.disabled &&
                main.scrollWidth <= main.clientWidth &&
                document.getElementById("settings").scrollWidth <= innerWidth;
            })()`),
            selector,
          );
          assert.deepEqual(await workbench.evaluate(bounds), frame, selector);
          if (section) {
            assert.ok(
              await workbench.evaluate(
                `document.querySelector('#settings-form ${selector}').checkVisibility()`,
              ),
              selector,
            );
            continue;
          }
          assert.ok(
            await waitFor(
              () =>
                cdp.evaluate(`(() => {
                  const main = document.querySelector('main${selector}');
                  return main?.checkVisibility() && main.scrollWidth <= main.clientWidth &&
                    main.offsetWidth === innerWidth &&
                    innerWidth === ${width} && innerHeight === ${height};
                })()`),
              10000,
            ),
            `${selector}: ${await cdp.evaluate("[innerWidth, innerHeight]")} vs ${frame}`,
          );
          if (tab === providers) {
            assert.ok(
              await waitFor(
                () =>
                  cdp.evaluate(`document.querySelector('[data-testid^="provider-card-"]')?.checkVisibility() &&
                    document.body.innerText.includes("Recorded requests")`),
                10000,
              ),
              diagnostics(await cdp.evaluate("document.body.innerText")),
            );
            await press(workbench, "Tab");
            const focusState = `[document.hasFocus(), document.activeElement.tagName, document.activeElement.dataset.configTab]`;
            assert.ok(
              await focused(cdp, `main${selector}`),
              `Tab did not focus Providers. Workbench: ${await workbench.evaluate(focusState)}, GUI: ${await cdp.evaluate(focusState)}`,
            );
            await press(cdp, "Tab", 8);
            assert.ok(
              await focused(workbench, `#settings-nav ${selector}`),
              "Shift+Tab did not return to the settings navigation",
            );
          }
        }
        if (narrow) {
          await press(workbench, "Tab");
          assert.ok(await focused(cdp, "main[data-config-tab]"));
          await press(cdp, "Escape");
        } else {
          await workbench.evaluate(
            `document.querySelector("#settings .settings-back").click()`,
          );
        }
        assert.ok(
          await waitFor(
            async () =>
              (await workbench.evaluate(`document.hasFocus() && document.getElementById("settings").hidden &&
                document.activeElement.matches('[data-command="settings"]')`)) &&
              (await cdp.evaluate(`innerWidth === ${chatWidth} &&
                ${composer}?.checkVisibility() && ${composer}.textContent === ${JSON.stringify(draft)}`)),
            5000,
          ),
          "Settings did not restore chat width, draft and opener focus",
        );
        assert.deepEqual(await workbench.evaluate(state), editor);
        t.diagnostic(
          `${tabs.length} sections, stable ${width}x${height} content, restored ${chatWidth}px chat`,
        );
      } finally {
        if (narrow)
          await workbench.call("Emulation.clearDeviceMetricsOverride");
      }
    }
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

test(
  "New chat isolates pending reviews and History restores the draft and edits",
  { skip: skip || useOllama, timeout: 60000 },
  async () => {
    const composer = `document.querySelector('[data-testid="continue-input-box-main-editor-input"] .ProseMirror')`;
    const check = async (expression, page = cdp) => {
      if (!(await waitFor(() => page.evaluate(expression), 10000))) {
        assert.fail(
          `${expression}\n${await page.evaluate("document.body.innerText")}`,
        );
      }
    };
    const click = async (selector) => {
      const element = `document.querySelector(${JSON.stringify(selector)})`;
      await check(`${element}?.checkVisibility() && !${element}.disabled`);
      await cdp.evaluate(`${element}.click()`);
    };
    const first = "review-first.py";
    const second = "review-second.py";
    const read = (name) => readFileSync(join(workspace, name), "utf8");
    const draft = "Keep this unsent review draft";
    const sessions = join(root, "global", "sessions");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(
      join(sessions, "review-session.json"),
      JSON.stringify({
        sessionId: "review-session",
        title: "Review session",
        workspaceDirectory: workspace,
        history: [
          {
            message: {
              id: "request",
              role: "user",
              content: "Review both files",
            },
            contextItems: [],
          },
          {
            message: { id: "reply", role: "assistant", content: FAKE_REPLY },
            contextItems: [],
          },
        ],
      }),
    );
    await check(`${composer}?.checkVisibility() && (
      document.body.textContent.includes("Last Session") || !!document.querySelector('[data-testid="user-bubble"]')
    )`);
    await workbench.evaluate(
      `desktop.sendToChat("focusContinueSessionId", { sessionId: "review-session" })`,
    );
    await check(`document.body.innerText.includes("Review both files")`);
    await cdp.call("Page.bringToFront");
    await cdp.evaluate(`${composer}.focus()`);
    await cdp.call("Input.insertText", { text: draft });
    await check(`${composer}.textContent === ${JSON.stringify(draft)}`);
    for (const [index, filepath] of [first, second].entries()) {
      writeFileSync(join(workspace, filepath), "answer = 0\n");
      const data = {
        streamId: filepath,
        filepath,
        text: `answer = ${index + 1}\n`,
        isSearchAndReplace: true,
      };
      await cdp.evaluate(
        `vscode.postMessage(${JSON.stringify({
          messageType: "applyToFile",
          messageId: filepath,
          data,
        })})`,
      );
      await check(
        `!!document.querySelector('[aria-label="Review ${index + 1}"]')`,
      );
    }
    await click('[aria-label="Review 2"]');
    const openFirst = async () => {
      await click(`[role="tab"][title$="/${first}"]`);
      await cdp.evaluate(
        `[...document.querySelectorAll("aside button")].find(b => b.textContent.trim() === "Open in editor").click()`,
      );
      await check(
        `document.getElementById("accept").checkVisibility() && document.getElementById("review-file").title === "${first}"`,
        workbench,
      );
    };
    await openFirst();
    const projects = async () => {
      const { result } = await workbench.call("Runtime.evaluate", {
        expression: "desktop.projects()",
        awaitPromise: true,
        returnByValue: true,
      });
      return result.value;
    };
    const { activeId: workspaceId, reviewState } = await projects();
    const { sessionId, txIds } = reviewState;
    assert.equal(sessionId, "review-session");
    assert.equal(txIds.length, 2);
    await click('[data-testid="chat-header-new"]');
    await check(
      `${composer}?.textContent === "" && !document.querySelector('[data-testid="user-bubble"], [aria-label^="Review "]')`,
    );
    await check(`document.getElementById("review-bar").hidden`, workbench);
    for (const txId of txIds) {
      const stale = { workspaceId, sessionId, txId };
      await workbench.evaluate(
        `desktop.settleDiff(true, ${JSON.stringify(stale)})`,
      );
    }
    const current = await projects();
    assert.equal(current.activeId, workspaceId);
    assert.notEqual(current.reviewState.sessionId, sessionId);
    assert.deepEqual(current.reviewState.txIds, []);
    assert.equal(read(first), "answer = 0\n");
    assert.equal(read(second), "answer = 0\n");
    await click('[data-testid="chat-header-history"]');
    const row = `[...document.querySelectorAll('[data-testid^="history-row-"]')].find(row => row.innerText.includes("Review session"))`;
    await check(`!!${row}`);
    await cdp.evaluate(`${row}.click()`);
    await check(
      `document.body.innerText.includes("Review both files") && ${composer}?.textContent === ${JSON.stringify(draft)}`,
    );
    await click('[aria-label="Review 2"]');
    assert.deepEqual((await projects()).reviewState, reviewState);
    await click(`[role="tab"][title$="/${second}"]`);
    await click(`aside [data-testid$="/${second}-reject-button"]`);
    await check(`!!document.querySelector('[aria-label="Review 1"]')`);
    await openFirst();
    await workbench.evaluate(`document.getElementById("accept").click()`);
    await check(`!document.querySelector('[aria-label="Review 1"]')`);
    assert.equal(read(first), "answer = 1\n");
    assert.equal(read(second), "answer = 0\n");
  },
);
