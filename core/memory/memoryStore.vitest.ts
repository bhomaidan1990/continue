import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { detectSecret, MemoryStore } from "./memoryStore";

describe("MemoryStore", () => {
  let dir: string;
  let filepath: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "continue-memory-"));
    filepath = path.join(dir, "memory.json");
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("fact persists across store instances (restart) and is deletable", () => {
    const store = new MemoryStore(filepath);
    const fact = store.add("User prefers German explanations", "gui");

    // Simulate restart: a fresh instance reading the same file.
    const reopened = new MemoryStore(filepath);
    expect(reopened.list().map((f) => f.text)).toEqual([
      "User prefers German explanations",
    ]);

    expect(reopened.delete(fact.id)).toBe(true);
    expect(new MemoryStore(filepath).list()).toEqual([]);
    expect(reopened.delete(fact.id)).toBe(false);
  });

  test("update and query filtering", () => {
    const store = new MemoryStore(filepath);
    const fact = store.add("Alienware has 8 GB VRAM");
    store.add("ai-pc has an RTX 4000 Ada");
    store.update(fact.id, "Alienware GPU has 8 GB VRAM");
    expect(store.list("alienware vram")).toHaveLength(1);
    expect(store.list("rtx")).toHaveLength(1);
    expect(store.list("nonexistent")).toEqual([]);
  });

  test("duplicate facts are not stored twice", () => {
    const store = new MemoryStore(filepath);
    const first = store.add("Prefers tabs");
    const second = store.add("prefers tabs");
    expect(second.id).toBe(first.id);
    expect(store.list()).toHaveLength(1);
  });

  test("secrets are refused and never written", () => {
    const store = new MemoryStore(filepath);
    for (const secret of [
      "my api_key = abc123supersecret",
      "token is sk-1234567890abcdefghij",
      "password: hunter2hunter2",
      "-----BEGIN PRIVATE KEY-----",
      "Authorization: Bearer abcdefghijklmnop1234",
      "google key AIza" + "A".repeat(35),
      "gitlab glpat-" + "a".repeat(20),
      "db postgres://user:hunter2pass@host/db",
      "client_secret: abc123supersecret",
    ]) {
      expect(() => store.add(secret)).toThrow(/Refusing to store/);
    }
    expect(store.list()).toEqual([]);
    expect(fs.existsSync(filepath)).toBe(false);
    expect(detectSecret("User likes dark mode")).toBeNull();
  });

  test("corrupt file is moved aside, not silently destroyed", () => {
    fs.writeFileSync(filepath, "{not json");
    const store = new MemoryStore(filepath);
    expect(store.list()).toEqual([]);
    const backups = fs
      .readdirSync(dir)
      .filter((name) => name.includes(".corrupt-"));
    expect(backups).toHaveLength(1);
    // Store still works afterwards.
    store.add("Recovered fact");
    expect(store.list()).toHaveLength(1);
  });
});
