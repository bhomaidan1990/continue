import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { IDE, ILLM } from "..";
import FileSystemIde from "../util/filesystem";
import { renameWorkspaceFile } from "./rename";
import {
  collisionFreeName,
  enumerateImages,
  ImageRenameService,
  latestByOldName,
  MANIFEST_RELATIVE_PATH,
  parseManifest,
  sanitizeProposedStem,
} from "./service";

// Minimal valid PNG header bytes; sniffing only needs magic bytes and
// the metadata stripper walks chunks, so include IHDR and IEND.
function pngBytes(): Uint8Array {
  const chunk = (type: string, data: number[]) => [
    (data.length >> 24) & 0xff,
    (data.length >> 16) & 0xff,
    (data.length >> 8) & 0xff,
    data.length & 0xff,
    ...type.split("").map((c) => c.charCodeAt(0)),
    ...data,
    0,
    0,
    0,
    0,
  ];
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...chunk("IHDR", [0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]),
    ...chunk("IEND", []),
  ]);
}

let dir: string;
let ide: IDE;

function writeImage(name: string) {
  fs.writeFileSync(path.join(dir, name), pngBytes());
}

function names(): string[] {
  return fs.readdirSync(dir).sort();
}

function mockModel(replies: string[]): ILLM {
  let index = 0;
  return {
    providerName: "ollama",
    model: "lfm3-vl:latest",
    title: "LFM Vision",
    capabilities: { uploadImage: true },
    chat: async (messages: unknown[]) => {
      // Fresh context per image: exactly one user message each call.
      expect(messages).toHaveLength(1);
      const reply = replies[Math.min(index, replies.length - 1)];
      index += 1;
      return { role: "assistant", content: reply };
    },
  } as unknown as ILLM;
}

function service(model: ILLM) {
  return new ImageRenameService(async () => ({
    ide,
    models: [model],
    selectedModel: model,
  }));
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "image-rename-"));
  const base = new FileSystemIde(pathToFileURL(dir).href);
  ide = Object.assign(base, {
    readFileBinary: async (uri: string) =>
      new Uint8Array(fs.readFileSync(new URL(uri))),
    renameFile: async (oldUri: string, newUri: string) => {
      const oldPath = new URL(oldUri).pathname;
      const newPath = new URL(newUri).pathname;
      // No-overwrite, like the desktop implementation.
      fs.linkSync(oldPath, newPath);
      fs.unlinkSync(oldPath);
    },
    writeFile: async (uri: string, contents: string) => {
      const filePath = new URL(uri).pathname;
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, contents);
    },
  }) as IDE;
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("renameWorkspaceFile", () => {
  it("renames inside the workspace and verifies", async () => {
    writeImage("photo_0130.jpg");
    const result = await renameWorkspaceFile(
      ide,
      "photo_0130.jpg",
      "die_jahreszeiten.jpg",
    );
    expect(result.newRelative).toBe("die_jahreszeiten.jpg");
    expect(names()).toEqual(["die_jahreszeiten.jpg"]);
  });

  it("refuses overwrite, tilde, and escape", async () => {
    writeImage("a.jpg");
    writeImage("b.jpg");
    await expect(renameWorkspaceFile(ide, "a.jpg", "b.jpg")).rejects.toThrow(
      /already exists/,
    );
    await expect(
      renameWorkspaceFile(ide, "~/photos/a.jpg", "x.jpg"),
    ).rejects.toThrow(/tilde/);
    await expect(renameWorkspaceFile(ide, "a.jpg", "../x.jpg")).rejects.toThrow(
      /escapes/,
    );
    await expect(
      renameWorkspaceFile(ide, "/etc/passwd", "x.jpg"),
    ).rejects.toThrow(/outside the workspace/);
    expect(names()).toEqual(["a.jpg", "b.jpg"]);
  });

  it("corrects an invented extension instead of failing", async () => {
    writeImage("100_adjektive_a1_b1.jpeg");
    const result = await renameWorkspaceFile(
      ide,
      "100_adjektive_a1_b1.jpeg",
      "german_language_training_adjectives.png",
    );
    expect(result.newRelative).toBe("german_language_training_adjectives.jpeg");
    expect(result.extensionCorrectedFrom).toBe(".png");
    expect(names()).toEqual(["german_language_training_adjectives.jpeg"]);
  });

  it("missing source gets copy-the-exact-name guidance", async () => {
    await expect(
      renameWorkspaceFile(ide, "photo_9999.jpg", "x.jpg"),
    ).rejects.toThrow(/copy the exact filename/);
  });
});

describe("name helpers", () => {
  it("sanitizes model output", () => {
    expect(sanitizeProposedStem("Die Jahreszeiten & die Monate.jpg")).toBe(
      "die_jahreszeiten_die_monate",
    );
    expect(sanitizeProposedStem('{"filename": "Vokabeln Küche"}')).toBe(
      "vokabeln_kueche",
    );
    expect(sanitizeProposedStem("  ")).toBeUndefined();
    expect(sanitizeProposedStem("a")).toBeUndefined();
  });

  it("collision suffixes", () => {
    const taken = new Set(["thema.jpg", "thema_2.jpg"]);
    expect(collisionFreeName("thema", ".jpg", taken)).toBe("thema_3.jpg");
    expect(collisionFreeName("neu", ".jpg", taken)).toBe("neu.jpg");
  });

  it("manifest parse tolerates a torn last line", () => {
    const entries = parseManifest(
      '{"oldName":"a.jpg","newName":"b.jpg","status":"renamed"}\n{"oldName":"c',
    );
    expect(entries).toHaveLength(1);
    expect(latestByOldName(entries).get("a.jpg")?.status).toBe("renamed");
  });
});

describe("batch workflow with mocked model", () => {
  it("enumerates only images, sorted, no truncation", async () => {
    writeImage("photo_0002.jpg");
    writeImage("photo_0001.jpeg");
    writeImage("photo_0010.png");
    fs.writeFileSync(path.join(dir, "notes.txt"), "x");
    expect(await enumerateImages(ide)).toEqual([
      "photo_0001.jpeg",
      "photo_0002.jpg",
      "photo_0010.png",
    ]);
  });

  it("propose writes manifest and renames nothing; apply reuses proposals; undo restores", async () => {
    writeImage("photo_0001.jpg");
    writeImage("photo_0002.jpg");
    const svc = service(
      mockModel(["goethe_lesen_email", "dtz_lesen_internet"]),
    );
    await svc.start({ mode: "propose" });
    await svc.whenIdle();
    let status = await svc.status();
    expect(status.state).toBe("done");
    expect(status.processed).toBe(2);
    expect(names()).toContain("photo_0001.jpg");
    const manifest = parseManifest(
      fs.readFileSync(path.join(dir, MANIFEST_RELATIVE_PATH), "utf8"),
    );
    expect(manifest.map((e) => e.status)).toEqual(["proposed", "proposed"]);
    expect(manifest[0].model).toBe("LFM Vision");

    // Apply with a model that would answer differently: proposals win.
    const svc2 = service(mockModel(["voellig_anderer_name"]));
    await svc2.start({ mode: "apply" });
    await svc2.whenIdle();
    status = await svc2.status();
    expect(status.state).toBe("done");
    expect(names()).toEqual([
      ".continue",
      "dtz_lesen_internet.jpg",
      "goethe_lesen_email.jpg",
    ]);

    // Resume: nothing left under old names, no double rename.
    const svc3 = service(mockModel(["noch_ein_name"]));
    await svc3.start({ mode: "apply" });
    await svc3.whenIdle();
    expect((await svc3.status()).processed).toBe(0);
    expect(names()).toContain("goethe_lesen_email.jpg");

    await svc3.undo();
    expect(names()).toEqual([".continue", "photo_0001.jpg", "photo_0002.jpg"]);
    const after = parseManifest(
      fs.readFileSync(path.join(dir, MANIFEST_RELATIVE_PATH), "utf8"),
    );
    expect(after.filter((e) => e.status === "undone")).toHaveLength(2);
  });

  it("collision gets _2 and error stops the run", async () => {
    writeImage("photo_0001.jpg");
    writeImage("photo_0002.jpg");
    writeImage("thema.jpg");
    const svc = service(mockModel(["thema", "thema"]));
    await svc.start({ mode: "apply" });
    await svc.whenIdle();
    expect((await svc.status()).state).toBe("done");
    expect(names()).toContain("thema_2.jpg");
    expect(names()).toContain("thema_3.jpg");

    writeImage("photo_0009.jpg");
    const failing = service(mockModel(["x"]) as ILLM);
    await failing.start({ mode: "apply", limit: 1 });
    await failing.whenIdle();
    const status = await failing.status();
    expect(status.state).toBe("error");
    expect(status.lastError).toMatch(/no usable filename/);
    expect(names()).toContain("photo_0009.jpg");
  });
});
