import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const ollamaUrl = process.env.OLLAMA_HOST ?? "http://localhost:11434";

async function listOllamaModels() {
  try {
    const response = await fetch(`${ollamaUrl}/api/tags`);
    return (await response.json()).models.map((m) => m.name);
  } catch {
    return [];
  }
}

const models = await listOllamaModels();
const embedModel =
  process.env.TEST_EMBED_MODEL ?? models.find((name) => name.includes("embed"));
const chatModel =
  process.env.TEST_CHAT_MODEL ?? models.find((name) => !name.includes("embed"));
const skip =
  !chatModel || !embedModel
    ? "needs a running Ollama with a chat and an embedding model"
    : false;

class EngineClient {
  constructor(workspace, globalDir) {
    this.pending = new Map();
    this.events = [];
    this.eventWaiters = [];
    this.buffer = "";
    this.stderr = "";
    this.child = spawn(
      process.execPath,
      [join(appDir, "out", "engine.cjs"), workspace],
      {
        env: { ...process.env, CONTINUE_GLOBAL_DIR: globalDir },
      },
    );
    this.child.stderr.on("data", (data) => (this.stderr += data.toString()));
    this.child.stdout.on("data", (data) => this.onData(data.toString()));
  }

  onData(chunk) {
    this.buffer += chunk;
    const lines = this.buffer.split("\r\n");
    this.buffer = lines.pop();
    for (const line of lines.filter(Boolean)) {
      const message = JSON.parse(line);
      const handler = this.pending.get(message.messageId);
      if (handler) {
        handler(message.data);
        continue;
      }
      this.events.push(message);
      this.eventWaiters = this.eventWaiters.filter(
        (waiter) => !waiter(message),
      );
    }
  }

  send(messageType, data, messageId = randomUUID()) {
    this.child.stdin.write(
      JSON.stringify({ messageType, data, messageId }) + "\r\n",
    );
    return messageId;
  }

  request(messageType, data) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      const messageId = randomUUID();
      this.pending.set(messageId, (response) => {
        if (response.status === "error") {
          this.pending.delete(messageId);
          reject(new Error(response.error));
          return;
        }
        chunks.push(response.content);
        if (response.done) {
          this.pending.delete(messageId);
          resolve(chunks);
        }
      });
      this.send(messageType, data, messageId);
    });
  }

  waitForEvent(predicate) {
    const seen = this.events.find(predicate);
    if (seen) {
      return Promise.resolve(seen);
    }
    return new Promise((resolve) =>
      this.eventWaiters.push((message) => {
        if (!predicate(message)) {
          return false;
        }
        resolve(message);
        return true;
      }),
    );
  }

  close() {
    this.child.stdin.end();
    this.child.kill();
  }
}

let root;
let workspace;
let client;

function toolCall(name, args) {
  return {
    toolCall: {
      id: randomUUID(),
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
  };
}

before(async () => {
  if (skip) {
    return;
  }
  root = mkdtempSync(join(tmpdir(), "continue-engine-"));
  workspace = join(root, "workspace");
  const globalDir = join(root, "global");
  execFileSync("mkdir", ["-p", workspace, globalDir]);
  writeFileSync(
    join(workspace, "calc.py"),
    "def add(a, b):\n    return a - b\n",
  );
  writeFileSync(
    join(workspace, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        echo: {
          command: process.execPath,
          args: [join(appDir, "test", "fixtures", "mcp-echo.mjs")],
        },
      },
    }),
  );
  const blockDir = join(workspace, ".continue", "mcpServers");
  execFileSync("mkdir", ["-p", blockDir]);
  writeFileSync(
    join(blockDir, "echo-yaml.yaml"),
    [
      "name: Echo block",
      "version: 0.0.1",
      "schema: v1",
      "mcpServers:",
      "  - name: echo-yaml",
      `    command: ${JSON.stringify(process.execPath)}`,
      `    args: [${JSON.stringify(join(appDir, "test", "fixtures", "mcp-echo.mjs"))}]`,
      "",
    ].join("\n"),
  );
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: workspace });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-qam",
      "init",
      "--allow-empty",
    ],
    { cwd: workspace },
  );
  execFileSync("git", ["add", "."], { cwd: workspace });
  writeFileSync(
    join(globalDir, "config.yaml"),
    [
      "name: engine-test",
      "version: 0.0.1",
      "schema: v1",
      "models:",
      "  - name: chat",
      "    provider: ollama",
      `    model: ${chatModel}`,
      "    roles: [chat]",
      "  - name: embed",
      "    provider: ollama",
      `    model: ${embedModel}`,
      "    roles: [embed]",
      "",
    ].join("\n"),
  );
  client = new EngineClient(workspace, globalDir);
});

after(() => {
  client?.close();
  if (root) {
    rmSync(root, { recursive: true, force: true });
  }
});

test("engine answers ping", { skip }, async () => {
  assert.deepEqual(await client.request("ping", "ping"), ["pong"]);
});

test("engine loads config.yaml with both models", { skip }, async () => {
  const update = await client.waitForEvent(
    (m) => m.messageType === "configUpdate",
  );
  const config = update.data.result.config;
  assert.ok(
    config,
    `config failed: ${JSON.stringify(update.data.result.errors)}`,
  );
  assert.deepEqual(
    config.modelsByRole.chat.map((m) => m.title),
    ["chat"],
  );
});

test(
  "engine indexes the workspace with sqlite, lancedb and ollama embeddings",
  { skip, timeout: 300_000 },
  async () => {
    const done = client.waitForEvent(
      (m) =>
        m.messageType === "indexProgress" &&
        ["done", "failed"].includes(m.data.status),
    );
    await client.request("index/forceReIndex", undefined);
    const progress = await done;
    assert.equal(progress.data.status, "done", JSON.stringify(progress.data));

    const [retrieved] = await client.request(
      "tools/call",
      toolCall("codebase", { query: "function that adds two numbers" }),
    );
    assert.match(
      retrieved.contextItems.map((c) => c.name + c.content).join("\n"),
      /calc\.py/,
    );
  },
);

test(
  "engine streams a chat reply from ollama",
  { skip, timeout: 300_000 },
  async () => {
    const chunks = await client.request("llm/streamChat", {
      title: "chat",
      completionOptions: { maxTokens: 2000 },
      messages: [{ role: "user", content: "Reply with the single word PONG." }],
    });
    const text = chunks
      .filter(Boolean)
      .flatMap((c) => (Array.isArray(c) ? c : [c]))
      .map((m) => (typeof m.content === "string" ? m.content : ""))
      .join("");
    assert.match(text, /PONG/i);
  },
);

test(
  "engine tools read, search and write files and run git and commands",
  { skip, timeout: 60_000 },
  async () => {
    const [read] = await client.request(
      "tools/call",
      toolCall("read_file", { filepath: "calc.py" }),
    );
    assert.match(read.contextItems[0].content, /return a - b/);

    const [grep] = await client.request(
      "tools/call",
      toolCall("grep_search", { query: "def add" }),
    );
    assert.match(
      grep.contextItems.map((c) => c.content).join("\n"),
      /calc\.py/,
    );

    const [glob] = await client.request(
      "tools/call",
      toolCall("file_glob_search", { pattern: "*.py" }),
    );
    assert.match(
      glob.contextItems.map((c) => c.content).join("\n"),
      /calc\.py/,
    );

    const [created] = await client.request(
      "tools/call",
      toolCall("create_new_file", {
        filepath: "fixed.py",
        contents: "def add(a, b):\n    return a + b\n",
      }),
    );
    assert.equal(created.errorMessage, undefined);
    assert.equal(
      readFileSync(join(workspace, "fixed.py"), "utf8"),
      "def add(a, b):\n    return a + b\n",
    );

    const [diff] = await client.request(
      "tools/call",
      toolCall("view_diff", {}),
    );
    assert.match(
      diff.contextItems.map((c) => c.content).join("\n"),
      /calc\.py/,
    );

    const [command] = await client.request(
      "tools/call",
      toolCall("run_terminal_command", {
        command: "python3 -c 'import fixed; print(fixed.add(2, 3))'",
        waitForCompletion: true,
      }),
    );
    assert.match(
      command.contextItems.map((c) => c.content).join("\n"),
      /\b5\b/,
    );
    assert.ok(existsSync(join(workspace, "fixed.py")));
  },
);

test("engine answers IDE requests from the GUI", { skip }, async () => {
  const [content] = await client.request("readFile", {
    filepath: pathToFileURL(join(workspace, "calc.py")).href,
  });
  assert.match(content, /def add/);
});

test("engine applies, accepts and rejects edits", { skip }, async () => {
  const file = join(workspace, "calc.py");
  const original = readFileSync(file, "utf8");
  const fixed = original.replace("a - b", "a + b");
  const states = (streamId, status) =>
    client.waitForEvent(
      (m) =>
        m.messageType === "updateApplyState" &&
        m.data.streamId === streamId &&
        m.data.status === status,
    );

  await client.request("applyToFile", {
    streamId: "accept",
    filepath: "calc.py",
    text: fixed,
    isSearchAndReplace: true,
  });
  const done = await states("accept", "done");
  assert.equal(done.data.fileContent, fixed);
  assert.equal(readFileSync(file, "utf8"), original);
  await client.request("acceptDiff", { streamId: "accept" });
  await states("accept", "closed");
  assert.equal(readFileSync(file, "utf8"), fixed);

  await client.request("applyToFile", {
    streamId: "reject",
    filepath: "calc.py",
    text: "broken\n",
    isSearchAndReplace: true,
  });
  await states("reject", "done");
  await client.request("rejectDiff", { streamId: "reject" });
  await states("reject", "closed");
  assert.equal(readFileSync(file, "utf8"), fixed);
});

test(
  "engine asks before connecting MCP servers from workspace files",
  { skip },
  async () => {
    const isServer = (name) => (server) => server.name === name;
    for (const name of ["echo", "echo-yaml"]) {
      const prompt = await client.waitForEvent(
        (m) => m.messageType === "showToast" && m.data[1].includes(`"${name}"`),
      );
      assert.deepEqual(prompt.data.slice(2), ["Allow", "Don't allow"]);
      assert.ok(prompt.data[1].includes("mcp-echo.mjs"));
      assert.ok(
        !client.events.some((m) =>
          m.data?.result?.config?.mcpServerStatuses?.some(isServer(name)),
        ),
      );
      client.send("showToast", "Allow", prompt.messageId);
    }
    const update = await client.waitForEvent((m) =>
      ["echo", "echo-yaml"].every((name) =>
        m.data?.result?.config?.mcpServerStatuses?.some(
          (server) => server.name === name && server.status === "connected",
        ),
      ),
    );
    for (const name of ["echo", "echo-yaml"]) {
      const server = update.data.result.config.mcpServerStatuses.find(
        isServer(name),
      );
      assert.deepEqual(
        server.tools.map((tool) => tool.name),
        ["echo"],
      );
    }
  },
);
