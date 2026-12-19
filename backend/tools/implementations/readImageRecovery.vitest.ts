import { beforeEach, describe, expect, test, vi } from "vitest";

import { readImageTool } from "@continuedev/shared/tools/definitions/readImage";

import { ToolExtras } from "../..";
import { resetMissingPathRecordsForTests } from "./missingFileRecovery";
import { readImageImpl } from "./readImage";

const visionModel = {
  providerName: "ollama",
  model: "lfm3-vl:latest",
  title: "LFM3 VL",
  capabilities: { uploadImage: true },
};

// FileType: File = 1, Directory = 2.
const ROOT_ENTRIES: [string, number][] = [
  ["photo_0005.jpeg", 1],
  ["photo_0006.jpeg", 1],
  ["notes.txt", 1],
  [".env", 1],
  ["pics", 2],
];

function makeJpeg(): Uint8Array {
  const segment = (marker: number, payload: number[]) => [
    0xff,
    marker,
    (payload.length + 2) >> 8,
    (payload.length + 2) & 0xff,
    ...payload,
  ];
  return new Uint8Array([
    0xff,
    0xd8,
    ...segment(0xc0, [8, 0, 16, 0, 16, 1, 1, 0x11, 0]),
    ...segment(0xda, [1, 1, 0, 0, 0x3f, 0]),
    0x11,
    0xff,
    0xd9,
  ]);
}

function makeExtras(
  sessionId = "session-1",
  readFileBinary: (uri: string) => Promise<Uint8Array> = async () => {
    throw new Error("readFileBinary should not be called");
  },
) {
  const existing = new Set([
    "file:///workspace",
    "file:///workspace/photo_0005.jpeg",
    "file:///workspace/photo_0006.jpeg",
    "file:///workspace/pics",
    "file:///workspace/pics/cat.png",
  ]);
  const listDir = vi.fn(async (uri: string) => {
    if (uri === "file:///workspace") {
      return ROOT_ENTRIES;
    }
    if (uri === "file:///workspace/pics") {
      return [["cat.png", 1]] as [string, number][];
    }
    // Anything outside the workspace root would expose a similarly
    // named sibling. Recovery must never list it.
    return [["photo_0005-sibling.jpeg", 1]] as [string, number][];
  });
  const ide = {
    readFileBinary: vi.fn(readFileBinary),
    getWorkspaceDirs: async () => ["file:///workspace"],
    fileExists: async (uri: string) => existing.has(uri.replace(/\/+$/, "")),
    listDir,
  };
  const extras = {
    config: { selectedModelByRole: { chat: visionModel } },
    ide,
    sessionId,
  } as unknown as ToolExtras;
  return { extras, ide, listDir, existing };
}

async function imageError(
  filepath: string,
  extras: ToolExtras,
): Promise<string> {
  try {
    await readImageImpl({ filepath }, extras);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("expected read_image to throw");
}

beforeEach(() => {
  resetMissingPathRecordsForTests();
});

describe("read_image missing-file recovery (issue #143)", () => {
  test("typo relative name gets did-you-mean image files only", async () => {
    const { extras, listDir } = makeExtras();
    const message = await imageError("photo_00055.jpeg", extras);
    expect(message).toContain('Image file "photo_00055.jpeg" does not exist');
    expect(message).toContain("never invent image paths");
    expect(message).toContain(
      "Did you mean one of these existing image files?",
    );
    expect(message).toContain("- photo_0005.jpeg");
    expect(message).not.toContain("notes.txt");
    expect(message).not.toContain(".env");
    expect(message).toContain("copy the exact relative filename");
    expect(message).not.toContain("photo_0005-sibling");
    for (const [uri] of listDir.mock.calls) {
      expect(uri.startsWith("file:///workspace")).toBe(true);
    }
  });

  test("invented folder prefix suggests the real root image", async () => {
    const { extras } = makeExtras();
    const message = await imageError("photos/photo_0005.jpeg", extras);
    expect(message).toContain("- photo_0005.jpeg");
    expect(message).toContain("do not add a folder or tilde prefix");
    expect(message).toContain("~/photos");
  });

  test("nested missing image suggests sibling images", async () => {
    const { extras } = makeExtras();
    const message = await imageError("pics/catt.png", extras);
    expect(message).toContain("- pics/cat.png");
  });

  test("tilde path outside workspace gets guidance, no suggestions, no raw ENOENT", async () => {
    // NodeIde now checks existence before external read approval and
    // throws a plain does-not-exist error; read_image converts it.
    const { extras, ide, listDir } = makeExtras("session-1", async () => {
      throw new Error(
        'Path "/home/belal/photos/photo_0005.jpeg" does not exist.',
      );
    });
    const message = await imageError("~/photos/photo_0005.jpeg", extras);
    expect(ide.readFileBinary).toHaveBeenCalledTimes(1);
    expect(message).toContain(
      'Image file "~/photos/photo_0005.jpeg" does not exist',
    );
    expect(message).not.toContain("ENOENT");
    expect(message).not.toContain("Did you mean");
    expect(message).not.toContain("- photo_0005.jpeg");
    expect(message).not.toContain("photo_0005-sibling");
    expect(message).toContain("copy the exact relative filename");
    expect(listDir).not.toHaveBeenCalled();
  });

  test("identical repeat is blocked without a second read attempt", async () => {
    const { extras, ide } = makeExtras("session-1", async () => {
      throw new Error(
        'Path "/home/belal/photos/photo_0005.jpeg" does not exist.',
      );
    });
    await imageError("~/photos/photo_0005.jpeg", extras);
    const message = await imageError("~/photos/photo_0005.jpeg", extras);
    expect(message).toMatch(/already failed in this session.*blocked/s);
    expect(ide.readFileBinary).toHaveBeenCalledTimes(1);
  });

  test("repeat guard is per session", async () => {
    const fail = async () => {
      throw new Error("ENOENT: no such file or directory");
    };
    const { extras } = makeExtras("session-a", fail);
    await imageError("~/photos/photo_0005.jpeg", extras);
    const { extras: otherSession } = makeExtras("session-b", fail);
    const message = await imageError("~/photos/photo_0005.jpeg", otherSession);
    expect(message).not.toContain("blocked");
    expect(message).not.toContain("ENOENT");
  });

  test("absolute missing path inside workspace gets recovery", async () => {
    const { extras, ide } = makeExtras();
    const message = await imageError("/workspace/photo_00055.jpeg", extras);
    expect(message).toContain("- photo_0005.jpeg");
    expect(ide.readFileBinary).not.toHaveBeenCalled();
  });

  test("parent-escaping path gets no suggestions or root entries", async () => {
    const { extras, listDir } = makeExtras();
    const message = await imageError("../photo_0005.jpeg", extras);
    expect(message).toContain("never invent image paths");
    expect(message).not.toContain("Did you mean");
    expect(message).not.toContain("photo_0005-sibling");
    expect(listDir).not.toHaveBeenCalled();
  });

  test("existing external image keeps the read and approval flow", async () => {
    const { extras, ide } = makeExtras("session-1", async () => makeJpeg());
    const items = await readImageImpl(
      { filepath: "/elsewhere/real-photo.jpg" },
      extras,
    );
    expect(ide.readFileBinary).toHaveBeenCalledTimes(1);
    expect(items[0].imageUrl).toMatch(/^data:image\/jpeg;base64,/);
  });

  test("approval denial is not converted to missing-file recovery", async () => {
    const { extras } = makeExtras("session-1", async () => {
      throw new Error("path is outside every registered root");
    });
    const message = await imageError("/elsewhere/real-photo.jpg", extras);
    expect(message).toBe("path is outside every registered root");
  });

  test("existing workspace image still reads normally", async () => {
    const { extras } = makeExtras("session-1", async () => makeJpeg());
    const items = await readImageImpl({ filepath: "photo_0005.jpeg" }, extras);
    expect(items[0].imageUrl).toMatch(/^data:image\/jpeg;base64,/);
  });
});

describe("read_image tool prompt grounding", () => {
  test("description forbids invented prefixes, keeps screenshot split", () => {
    const description = readImageTool.function.description ?? "";
    expect(description).toContain("Copy the exact relative filename");
    expect(description).toContain("Never invent a folder or tilde prefix");
    expect(description).toContain("~/photos/photo_0005.jpeg");
    expect(description).toContain(
      "take_screenshot only shows the user's desktop, never file contents",
    );
    expect(
      readImageTool.function.parameters?.properties?.filepath.description,
    ).toContain("only when the user gave that exact path");
    expect(readImageTool.systemMessageDescription?.prefix).toContain(
      "never invent folder or tilde prefixes",
    );
    expect(readImageTool.systemMessageDescription?.prefix).toContain(
      "never take_screenshot for files on disk",
    );
  });
});
