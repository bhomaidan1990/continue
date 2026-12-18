import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { parse as parseYaml } from "yaml";

import { sshEndpoint, watchOllamaSsh } from "../src/main/ollamaSsh.ts";
import {
  managedConfigYaml,
  providerSecretName,
  removeProviderSettings,
  saveProviderSettings,
  toUiProviders,
} from "../src/main/providerSettings.ts";
import { SecretStore } from "../src/main/secretStore.ts";

const DUMMY = "sk-dummy-secret-value-12345";
const ROTATED = "sk-rotated-secret-value-67890";

function fakeSafeStorage(available = true) {
  return {
    encryptionAvailable: available,
    encryptString: (s) =>
      Buffer.from(
        [...s].map((c) => String.fromCharCode(c.charCodeAt(0) ^ 0x5a)).join(""),
      ),
    decryptString: (b) =>
      [...b.toString()]
        .map((c) => String.fromCharCode(c.charCodeAt(0) ^ 0x5a))
        .join(""),
  };
}

function tempStore(available = true) {
  const dir = mkdtempSync(join(tmpdir(), "continue-providers-"));
  return {
    dir,
    store: new SecretStore(
      join(dir, "secrets.json"),
      fakeSafeStorage(available),
      {},
    ),
  };
}

const gpu = {
  mode: "managed",
  host: "gpu-box",
  user: "alice",
  remotePort: 11434,
  sshPort: 2222,
  autoConnect: true,
};

test("Ollama keeps the default server and only publishes connected SSH routes", (t) => {
  const { dir, store } = tempStore(true);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = { provider: "ollama", title: "GPU", models: [], ssh: gpu };
  const save = (ssh) =>
    saveProviderSettings([], { ...input, ssh }, store, () => "ssh1");
  for (const invalid of [
    { host: "-oProxyCommand=x" },
    { user: "a b" },
    { remotePort: 0 },
    { remotePort: "11435; exit" },
    { localPort: 65536 },
    { sshPort: 22.5 },
  ]) {
    assert.throws(() => save({ ...gpu, ...invalid }));
  }
  const { provider } = save({
    ...gpu,
    password: "discard",
    localPort: 11435,
    startOllama: true,
  });
  assert.equal(provider.ssh.password, undefined);
  assert.equal(provider.ssh.startOllama, true);
  assert.equal(
    save({ ...gpu, startOllama: "true" }).provider.ssh.startOllama,
    false,
  );
  assert.equal(provider.apiBase, undefined);
  assert.throws(
    () =>
      saveProviderSettings(
        [provider],
        {
          ...input,
          title: "Second",
          ssh: { mode: "existing", localPort: 11435 },
        },
        store,
        () => "ssh2",
      ),
    /assigned/,
  );
  const yaml = (p) =>
    managedConfigYaml([p], store, "Continue Desktop", "http://localhost:11434");
  assert.doesNotMatch(yaml(provider), /GPU/);
  const active = yaml({ ...provider, apiBase: sshEndpoint(11435) });
  assert.equal(active.match(/AUTODETECT/g).length, 2);
  assert.match(active, /SSH: GPU/);
  assert.match(active, /127\.0\.0\.1:11435/);
  assert.doesNotMatch(active, /alice|gpu-box|2222/);
});

test(
  "automatic SSH binds only loopback and stops its child",
  { timeout: 5000 },
  async (t) => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    const server = createServer((socket) => socket.end());
    child.kill = t.mock.fn(() => {
      server.close();
      child.emit("close");
    });
    const ready = Promise.withResolvers();
    let args;
    const tunnel = watchOllamaSsh(
      gpu,
      new Set([11434]),
      async () => ["qwen"],
      (status) => {
        if (status.state !== "connecting") ready.resolve(status);
      },
      (command, argv) => {
        assert.equal(command, "ssh");
        args = argv;
        const local = Number(argv[argv.indexOf("-L") + 1].split(":")[1]);
        server.listen(local, "127.0.0.1");
        return child;
      },
    );
    t.after(() => tunnel.stop());
    const status = await ready.promise;
    assert.equal(status.state, "connected", status.detail);
    assert.notEqual(status.port, 11434);
    assert.ok(args.includes("-N"));
    assert.deepEqual(args.slice(-7), [
      "-L",
      `127.0.0.1:${status.port}:127.0.0.1:11434`,
      "-p",
      "2222",
      "-l",
      "alice",
      "gpu-box",
    ]);
    assert.ok(args.includes("StrictHostKeyChecking=yes"));
    tunnel.stop();
    assert.equal(child.kill.mock.callCount(), 1);
  },
);

test(
  "remote start serves on the forwarded loopback port and waits for Ollama",
  { timeout: 5000 },
  async (t) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const server = createServer((socket) => socket.end());
    t.after(() => server.close());
    const ready = Promise.withResolvers();
    const models = t.mock.fn(async () => ["qwen"]);
    models.mock.mockImplementationOnce(async () => null);
    const tunnel = watchOllamaSsh(
      { ...gpu, remotePort: 11435, startOllama: true },
      new Set([11434]),
      models,
      (status) => {
        if (status.state !== "connecting") ready.resolve(status);
      },
      (command, args) => {
        assert.equal(command, "ssh");
        assert.ok(!args.includes("-N"));
        assert.ok(args.includes("-tt"));
        assert.deepEqual(args.slice(-2), [
          "gpu-box",
          "exec env OLLAMA_HOST=127.0.0.1:11435 ollama serve",
        ]);
        const route = args[args.indexOf("-L") + 1];
        assert.match(route, /^127\.0\.0\.1:\d+:127\.0\.0\.1:11435$/);
        server.listen(Number(route.split(":")[1]), "127.0.0.1");
        return child;
      },
    );
    t.after(() => tunnel.stop());
    const status = await ready.promise;
    assert.equal(status.state, "connected", status.detail);
    child.stdout.emit("data", "Ollama stopped");
    child.emit("close", 1);
    assert.equal(tunnel.status.state, "failed");
    assert.match(tunnel.status.detail, /Ollama stopped/);
  },
);

test("manual conflicts never switch ports and existing tunnels never launch SSH", async (t) => {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const localPort = server.address().port;
  const launch = t.mock.fn();
  const check = async (ssh) => {
    const ready = Promise.withResolvers();
    const tunnel = watchOllamaSsh(
      ssh,
      new Set(),
      async (url) => (url === sshEndpoint(localPort) ? [] : null),
      (status) => {
        if (status.state !== "connecting") ready.resolve(status);
      },
      launch,
    );
    t.after(() => tunnel.stop());
    return ready.promise;
  };
  const busy = await check({ ...gpu, localPort });
  assert.equal(busy.state, "failed");
  assert.match(busy.detail, new RegExp(`port ${localPort} is busy`));
  const existing = await check({ mode: "existing", localPort });
  assert.equal(existing.state, "connected");
  assert.equal(existing.port, localPort);
  assert.equal(launch.mock.callCount(), 0);
});

test("add then edit: blank keeps key, new key rotates, settings/YAML/UI hold no plaintext", () => {
  const { dir, store } = tempStore();
  try {
    const added = saveProviderSettings(
      [],
      {
        provider: "openai",
        title: "OpenAI",
        models: ["gpt-test"],
        apiKey: DUMMY,
      },
      store,
      () => "abc12345",
    );
    assert.equal(added.hasKey, true);
    assert.equal(added.persisted, true);
    const name = providerSecretName(added.provider);
    assert.equal(store.get(name), DUMMY);
    assert.ok(!JSON.stringify(added.providers).includes(DUMMY));
    assert.match(added.provider.secretRef, /^\$\{\{ secrets\.DESKTOP_/);

    // Edit models/endpoint with a blank key: key kept, id stable.
    const edited = saveProviderSettings(
      added.providers,
      {
        id: "abc12345",
        provider: "openai",
        title: "OpenAI",
        models: ["gpt-test-2"],
        apiBase: "https://gateway.example/v1/",
        apiKey: "",
      },
      store,
      () => "should-not-be-used",
    );
    assert.equal(edited.provider.id, "abc12345");
    assert.deepEqual(edited.provider.models, ["gpt-test-2"]);
    assert.equal(edited.provider.apiBase, "https://gateway.example/v1");
    assert.equal(store.get(name), DUMMY);

    // Rotate: same secret name, new value.
    const rotated = saveProviderSettings(
      edited.providers,
      {
        id: "abc12345",
        provider: "openai",
        title: "OpenAI",
        models: ["gpt-test-2"],
        apiBase: "https://gateway.example/v1",
        apiKey: ROTATED,
      },
      store,
      () => "unused",
    );
    assert.equal(store.get(name), ROTATED);
    assert.equal(rotated.hasKey, true);

    const ui = toUiProviders(rotated.providers, store);
    assert.equal(ui[0].hasKey, true);
    assert.ok(!("secretRef" in ui[0]) && !("key" in ui[0]));
    assert.ok(!JSON.stringify(ui).includes(ROTATED));

    const yaml = managedConfigYaml(
      rotated.providers,
      store,
      "Continue Desktop",
    );
    assert.ok(yaml.includes(`apiKey: ${rotated.provider.secretRef}`));
    assert.ok(!yaml.includes(ROTATED) && !yaml.includes(DUMMY));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("clearKey and remove delete the secret; unknown id is denied/no-op", () => {
  const { dir, store } = tempStore();
  try {
    const added = saveProviderSettings(
      [],
      {
        provider: "anthropic",
        title: "Claude",
        models: ["claude-test"],
        apiKey: DUMMY,
      },
      store,
      () => "def67890",
    );
    const name = providerSecretName(added.provider);

    const cleared = saveProviderSettings(
      added.providers,
      {
        id: "def67890",
        provider: "anthropic",
        title: "Claude",
        models: ["claude-test"],
        clearKey: true,
      },
      store,
      () => "unused",
    );
    assert.equal(cleared.hasKey, false);
    assert.equal(cleared.provider.secretRef, undefined);
    assert.equal(store.hasKey(name), false);
    const yaml = managedConfigYaml(
      cleared.providers,
      store,
      "Continue Desktop",
    );
    assert.ok(!yaml.includes("apiKey:"));

    // Re-add a key, then remove the provider: secret deleted with it.
    const rekeyed = saveProviderSettings(
      cleared.providers,
      {
        id: "def67890",
        provider: "anthropic",
        title: "Claude",
        models: ["claude-test"],
        apiKey: ROTATED,
      },
      store,
      () => "unused",
    );
    assert.equal(store.get(name), ROTATED);
    const removed = removeProviderSettings(
      rekeyed.providers,
      "def67890",
      store,
    );
    assert.equal(removed.removed, true);
    assert.equal(removed.hasKey, false);
    assert.deepEqual(removed.providers, []);
    assert.equal(store.hasKey(name), false);

    const noop = removeProviderSettings([], "missing", store);
    assert.equal(noop.removed, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deny paths change nothing and never echo the key", () => {
  const { dir, store } = tempStore();
  try {
    const added = saveProviderSettings(
      [],
      { provider: "openai", title: "OpenAI", models: ["m"], apiKey: DUMMY },
      store,
      () => "abc12345",
    );
    const name = providerSecretName(added.provider);
    const attempts = [
      {
        id: "missing",
        provider: "openai",
        title: "X",
        models: ["m"],
        apiKey: ROTATED,
      },
      { id: "abc12345", provider: "nope", title: "X", models: ["m"] },
      { id: "abc12345", provider: "openai", title: "X", models: [" "] },
      {
        id: "abc12345",
        provider: "openai",
        title: "X",
        models: ["m"],
        apiKey: ROTATED,
        clearKey: true,
      },
      {
        id: "abc12345",
        provider: "openai",
        title: "X",
        models: ["m"],
        apiBase: "ftp://example.com/v1",
      },
    ];
    for (const attempt of attempts) {
      assert.throws(
        () => saveProviderSettings(added.providers, attempt, store, () => "x"),
        (error) => !String(error.message).includes(ROTATED),
      );
    }
    assert.equal(store.get(name), DUMMY, "denied edits must not rotate/clear");
    assert.equal(added.providers.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no keychain: edit rotation is session-only with warning, no plaintext anywhere", () => {
  const { dir, store } = tempStore(false);
  try {
    const added = saveProviderSettings(
      [],
      { provider: "groq", title: "Groq", models: ["m"], apiKey: DUMMY },
      store,
      () => "sess1234",
    );
    assert.equal(added.persisted, false);
    assert.match(added.warning, /session only/);
    assert.ok(!added.warning.includes(DUMMY));
    assert.ok(!JSON.stringify(added.providers).includes(DUMMY));
    const yaml = managedConfigYaml(added.providers, store, "Continue Desktop");
    assert.ok(!yaml.includes(DUMMY));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("duplicate default Ollama is not emitted twice; key is trimmed", () => {
  const { dir, store } = tempStore(true);
  try {
    const added = saveProviderSettings(
      [],
      {
        provider: "ollama",
        title: "Ollama",
        models: [],
        apiBase: "http://localhost:11434",
        apiKey: `  ${DUMMY}\n`,
      },
      store,
      () => "ollama01",
    );
    const yaml = managedConfigYaml(
      added.providers,
      store,
      "Continue Desktop",
      "http://localhost:11434",
    );
    assert.equal(yaml.match(/AUTODETECT/g).length, 1);
    assert.match(
      yaml,
      /context:\n  - provider: folder\n  - provider: tree\n  - provider: web\n  - provider: docs\n/,
    );
    assert.match(yaml, /apiKey: \$\{\{ secrets\./);
    assert.ok(!yaml.includes(DUMMY));
    const name = providerSecretName(added.provider);
    assert.equal(store.get(name), DUMMY);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("remote http endpoints and credential URLs are denied", () => {
  const { dir, store } = tempStore(true);
  try {
    assert.throws(
      () =>
        saveProviderSettings(
          [],
          {
            provider: "openai",
            title: "x",
            models: ["m"],
            apiBase: "http://api.example.com/v1",
          },
          store,
          () => "http0001",
        ),
      /https/,
    );
    assert.throws(
      () =>
        saveProviderSettings(
          [],
          {
            provider: "openai",
            title: "x",
            models: ["m"],
            apiBase: "https://user:pass@api.example.com/v1",
          },
          store,
          () => "cred0001",
        ),
      /credentials/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("managed config keeps docs added from the app", () => {
  const { dir, store } = tempStore();
  try {
    const docs = [
      {
        name: "Python tutorial",
        startUrl: "https://docs.python.org/3/tutorial/",
        faviconUrl: "",
      },
    ];
    const yaml = managedConfigYaml(
      [],
      store,
      "Continue Desktop",
      "http://localhost:11434",
      docs,
    );
    assert.deepEqual(parseYaml(yaml).docs, docs);
    assert.equal(
      parseYaml(
        managedConfigYaml(
          [],
          store,
          "Continue Desktop",
          "http://localhost:11434",
        ),
      ).docs,
      undefined,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
