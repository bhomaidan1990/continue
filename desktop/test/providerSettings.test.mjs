import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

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
    isEncryptionAvailable: () => available,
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
