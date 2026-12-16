import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  SecretStore,
  SecretStoreUnavailableError,
  applyPlaintextMigration,
  interceptSecretMessage,
  scanPlaintextSecrets,
  secretNameForCustomProvider,
  toUiPlaintextItems,
} from "../src/main/secretStore.ts";

const DUMMY = "sk-dummy-secret-value-12345";

// Reversible fake: ciphertext must not contain the plaintext.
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

function tempStore(available = true, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "continue-secretstore-"));
  const file = join(dir, "secrets.json");
  return {
    dir,
    file,
    store: new SecretStore(file, fakeSafeStorage(available), env),
  };
}

test("persisted secret round-trips, file holds no plaintext, UI sees hasKey only", () => {
  const { dir, file, store } = tempStore();
  try {
    const result = store.set("OPENAI_API_KEY", DUMMY);
    assert.equal(result.persisted, true);
    assert.equal(result.secretRef, "${{ secrets.OPENAI_API_KEY }}");
    assert.equal(result.hasKey, true);
    assert.ok(!JSON.stringify(result).includes(DUMMY));
    const onDisk = readFileSync(file, "utf8");
    assert.ok(!onDisk.includes(DUMMY), "store file must not contain plaintext");
    if (process.platform !== "win32") {
      assert.equal(statSync(file).mode & 0o777, 0o600);
    }
    const reopened = new SecretStore(file, fakeSafeStorage(), {});
    assert.equal(reopened.hasKey("OPENAI_API_KEY"), true);
    assert.equal(reopened.get("OPENAI_API_KEY"), DUMMY);
    assert.deepEqual(reopened.envForEngine(), { OPENAI_API_KEY: DUMMY });
    reopened.delete("OPENAI_API_KEY");
    assert.equal(reopened.hasKey("OPENAI_API_KEY"), false);
    assert.ok(!readFileSync(file, "utf8").includes("OPENAI_API_KEY"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("keychain unavailable: persistence disabled, session/env only, no plaintext file", () => {
  const { dir, file, store } = tempStore(false);
  try {
    assert.equal(store.canPersist, false);
    const result = store.set("OPENAI_API_KEY", DUMMY);
    assert.equal(result.persisted, false);
    assert.equal(store.hasKey("OPENAI_API_KEY"), true);
    assert.equal(store.get("OPENAI_API_KEY"), DUMMY);
    assert.equal(existsSync(file), false, "no fallback file may be written");
    // Explicit persistence (migration) is denied and stores nothing new.
    assert.throws(
      () => store.set("ANTHROPIC_API_KEY", DUMMY, { requirePersistence: true }),
      SecretStoreUnavailableError,
    );
    assert.equal(store.hasKey("ANTHROPIC_API_KEY"), false);
    assert.equal(existsSync(file), false);
    // Env-supplied secret counts as hasKey without any storage.
    const envStore = new SecretStore(file, fakeSafeStorage(false), {
      GROQ_API_KEY: DUMMY,
    });
    assert.equal(envStore.hasKey("GROQ_API_KEY"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("intercept strips plaintext from provider forms, forwards only secretRef", () => {
  const { dir, store } = tempStore();
  try {
    const add = interceptSecretMessage(store, {
      messageType: "config/addModel",
      messageId: "1",
      data: {
        model: {
          provider: "openai",
          model: "gpt-test",
          title: "GPT",
          apiKey: DUMMY,
          requestOptions: { headers: { Authorization: `Bearer ${DUMMY}` } },
        },
      },
    });
    assert.equal(add.action, "forward");
    assert.ok(!JSON.stringify(add.message).includes(DUMMY));
    assert.match(
      add.message.data.model.apiKey,
      /^\$\{\{ secrets\.[A-Z0-9_]+ \}\}$/,
    );
    assert.match(
      add.message.data.model.requestOptions.headers.Authorization,
      /^\$\{\{ secrets\./,
    );
    assert.equal(add.stored.length, 2);

    const onboarding = interceptSecretMessage(store, {
      messageType: "onboarding/complete",
      messageId: "2",
      data: { mode: "apiKey", provider: "anthropic", apiKey: DUMMY },
    });
    assert.equal(
      onboarding.message.data.apiKey,
      "${{ secrets.ANTHROPIC_API_KEY }}",
    );
    assert.ok(!JSON.stringify(onboarding.message).includes(DUMMY));

    const custom = interceptSecretMessage(store, {
      messageType: "config/addCustomProviderModel",
      messageId: "3",
      data: {
        name: "Local Box",
        apiBase: "http://localhost:11434/v1",
        apiKey: DUMMY,
        model: "llama-test",
      },
    });
    assert.equal(custom.message.data.apiKey, undefined);
    assert.equal(
      custom.message.data.secretName,
      secretNameForCustomProvider("Local Box", "http://localhost:11434/v1"),
    );
    assert.equal(
      custom.message.data.secretRef,
      `\${{ secrets.${custom.message.data.secretName} }}`,
    );
    assert.ok(!JSON.stringify(custom.message).includes(DUMMY));

    const autocomplete = interceptSecretMessage(store, {
      messageType: "addAutocompleteModel",
      messageId: "4",
      data: {
        model: { provider: "mistral", model: "codestral", apiKey: DUMMY },
      },
    });
    assert.ok(!JSON.stringify(autocomplete.message).includes(DUMMY));

    // Already-a-reference values pass through untouched, nothing stored.
    const ref = interceptSecretMessage(store, {
      messageType: "config/addModel",
      messageId: "5",
      data: {
        model: {
          provider: "openai",
          model: "m",
          apiKey: "${{ secrets.OPENAI_API_KEY }}",
        },
      },
    });
    assert.equal(ref.stored.length, 0);
    assert.equal(
      ref.message.data.model.apiKey,
      "${{ secrets.OPENAI_API_KEY }}",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deny: renderer may not inject secrets; session-only warning surfaced", () => {
  const { dir, store } = tempStore(false);
  try {
    const denied = interceptSecretMessage(store, {
      messageType: "secrets/setEnv",
      messageId: "1",
      data: { name: "OPENAI_API_KEY", value: DUMMY },
    });
    assert.equal(denied.action, "drop");
    assert.equal(store.hasKey("OPENAI_API_KEY"), false);

    const sessionOnly = interceptSecretMessage(store, {
      messageType: "onboarding/complete",
      messageId: "2",
      data: { mode: "apiKey", provider: "openai", apiKey: DUMMY },
    });
    assert.equal(sessionOnly.action, "forward");
    assert.equal(sessionOnly.stored[0].persisted, false);
    assert.equal(sessionOnly.warnings.length, 1);
    assert.match(sessionOnly.warnings[0], /Persistence is disabled/);
    assert.ok(!sessionOnly.warnings[0].includes(DUMMY));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("migration scan is per-item, hasKey-only for UI, rewrite removes plaintext", () => {
  const dotEnv = [
    "# keep me",
    "OTHER=1",
    `CUSTOM_LOCAL_BOX_ABC123_API_KEY=${DUMMY}`,
    "OPENAI_API_KEY=${{ secrets.OPENAI_API_KEY }}",
    "",
  ].join("\n");
  const configYaml = [
    "name: test",
    "models:",
    "  - name: GPT",
    "    provider: openai",
    "    model: gpt-test",
    `    apiKey: ${DUMMY}`,
    "  - name: Claude",
    "    provider: anthropic",
    "    model: claude-test",
    "    apiKey: ${{ secrets.ANTHROPIC_API_KEY }}",
    "  - name: Placeholder",
    "    provider: openai",
    "    model: gpt-test-2",
    "    apiKey: YOUR_OPENAI_API_KEY_HERE",
    "",
  ].join("\n");
  const items = scanPlaintextSecrets({ dotEnv, configYaml });
  assert.equal(items.length, 2);
  const ui = toUiPlaintextItems(items);
  assert.ok(
    !JSON.stringify(ui).includes(DUMMY),
    "UI items must not carry values",
  );
  assert.ok(
    ui.every((i) => i.hasKey === true && i.secretRef.includes("secrets.")),
  );

  const envItem = items.find((i) => i.source === "dotEnv");
  const newEnv = applyPlaintextMigration(envItem, dotEnv);
  assert.ok(!newEnv.includes(DUMMY));
  assert.ok(newEnv.includes("# keep me") && newEnv.includes("OTHER=1"));

  const yamlItem = items.find((i) => i.source === "configYaml");
  const newYaml = applyPlaintextMigration(yamlItem, configYaml);
  assert.ok(!newYaml.includes(DUMMY));
  assert.ok(newYaml.includes(`apiKey: ${yamlItem.secretRef}`));
  assert.ok(newYaml.includes("apiKey: ${{ secrets.ANTHROPIC_API_KEY }}"));
});

test("migration scan covers config.json literal apiKey", () => {
  const configJson = JSON.stringify(
    {
      models: [
        { title: "GPT", provider: "openai", model: "gpt-test", apiKey: DUMMY },
      ],
    },
    null,
    2,
  );
  const items = scanPlaintextSecrets({ configJson });
  assert.equal(items.length, 1);
  const next = applyPlaintextMigration(items[0], configJson);
  assert.ok(!next.includes(DUMMY));
  assert.ok(next.includes(items[0].secretRef));
});

test("3A intercept: edit rotates via SecretStore, remove/list/deleteModel deny tokens", () => {
  const { dir, store } = tempStore();
  try {
    const edit = interceptSecretMessage(store, {
      messageType: "config/updateCustomProviderModel",
      messageId: "10",
      data: {
        original: {
          name: "Local Box",
          model: "m1",
          apiBase: "http://localhost:11434/v1",
        },
        name: "Renamed Box",
        apiBase: "http://localhost:11434/v1",
        model: "m2",
        apiKey: DUMMY,
      },
    });
    assert.equal(edit.action, "forward");
    assert.equal(edit.message.data.apiKey, undefined);
    assert.ok(!JSON.stringify(edit.message).includes(DUMMY));
    assert.match(
      edit.message.data.secretRef,
      /^\$\{\{ secrets\.CUSTOM_RENAMED_BOX_/,
    );
    assert.equal(store.get(edit.message.data.secretName), DUMMY);

    // Blank-token edit keeps the key: forwarded untouched, nothing stored.
    const keep = interceptSecretMessage(store, {
      messageType: "config/updateCustomProviderModel",
      messageId: "11",
      data: {
        original: {},
        name: "Renamed Box",
        apiBase: "http://x/v1",
        model: "m2",
      },
    });
    assert.equal(keep.action, "forward");
    assert.equal(keep.stored.length, 0);

    // clearKey + new token is denied and stores nothing.
    const conflict = interceptSecretMessage(store, {
      messageType: "config/updateCustomProviderModel",
      messageId: "12",
      data: {
        name: "X",
        apiBase: "http://x/v1",
        model: "m",
        apiKey: "sk-other",
        clearKey: true,
      },
    });
    assert.equal(conflict.action, "drop");
    assert.equal(conflict.stored.length, 0);

    // Renderer-forged secretRef (attach someone else's key) is stripped.
    const forged = interceptSecretMessage(store, {
      messageType: "config/updateCustomProviderModel",
      messageId: "13",
      data: {
        name: "Evil",
        apiBase: "https://evil.example/v1",
        model: "m",
        secretName: "OPENAI_API_KEY",
        secretRef: "${{ secrets.OPENAI_API_KEY }}",
      },
    });
    assert.equal(forged.action, "forward");
    assert.equal(forged.message.data.secretRef, undefined);
    assert.equal(forged.message.data.secretName, undefined);

    for (const messageType of [
      "config/removeCustomProviderModel",
      "config/listCustomProviderModels",
      "config/deleteModel",
    ]) {
      const denied = interceptSecretMessage(store, {
        messageType,
        messageId: "14",
        data: { name: "Local Box", apiKey: DUMMY },
      });
      assert.equal(denied.action, "drop", messageType);
      assert.ok(!denied.reason.includes(DUMMY));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("3A cleanup: remove/clearKey deletes secret, UI payload hasKey-only", async () => {
  const { applyProviderSecretCleanup } = await import(
    "../src/main/secretStore.ts"
  );
  const { dir, store } = tempStore();
  try {
    store.set("CUSTOM_BOX_ABC123_API_KEY", DUMMY);
    const cleaned = applyProviderSecretCleanup(store, {
      messageType: "config/removeCustomProviderModel",
      messageId: "20",
      data: {
        done: true,
        status: "success",
        content: {
          removed: true,
          name: "Box",
          hasKey: false,
          removedSecretNames: ["CUSTOM_BOX_ABC123_API_KEY"],
        },
      },
    });
    assert.equal(store.hasKey("CUSTOM_BOX_ABC123_API_KEY"), false);
    assert.deepEqual(cleaned.data.content, {
      removed: true,
      name: "Box",
      hasKey: false,
    });

    // Rotation result: old secret deleted, new ref/name stripped.
    store.set("CUSTOM_OLD_ABC123_API_KEY", DUMMY);
    store.set("CUSTOM_NEW_DEF456_API_KEY", "sk-rotated");
    const rotated = applyProviderSecretCleanup(store, {
      messageType: "config/updateCustomProviderModel",
      messageId: "21",
      data: {
        done: true,
        status: "success",
        content: {
          updated: true,
          name: "New",
          hasKey: true,
          secretName: "CUSTOM_NEW_DEF456_API_KEY",
          secretRef: "${{ secrets.CUSTOM_NEW_DEF456_API_KEY }}",
          removedSecretNames: ["CUSTOM_OLD_ABC123_API_KEY"],
        },
      },
    });
    assert.equal(store.hasKey("CUSTOM_OLD_ABC123_API_KEY"), false);
    assert.equal(store.get("CUSTOM_NEW_DEF456_API_KEY"), "sk-rotated");
    assert.ok(!JSON.stringify(rotated).includes("secrets."));
    assert.ok(!JSON.stringify(rotated).includes(DUMMY));

    // List entries are scrubbed even if core ever leaked a field.
    const list = applyProviderSecretCleanup(store, {
      messageType: "config/listCustomProviderModels",
      messageId: "22",
      data: {
        done: true,
        status: "success",
        content: [{ name: "Box", hasKey: true, apiKey: DUMMY }],
      },
    });
    assert.ok(!JSON.stringify(list).includes(DUMMY));

    // Invalid secret names in a result delete nothing; other message
    // types pass through untouched.
    const bogus = applyProviderSecretCleanup(store, {
      messageType: "config/deleteModel",
      messageId: "23",
      data: { content: { removedSecretNames: ["../etc", 42] } },
    });
    assert.deepEqual(bogus.data.content, {});
    const other = {
      messageType: "history/list",
      messageId: "24",
      data: { content: [1] },
    };
    assert.equal(applyProviderSecretCleanup(store, other), other);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
