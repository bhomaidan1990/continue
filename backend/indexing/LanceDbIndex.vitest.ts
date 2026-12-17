import { connect } from "@lancedb/lancedb";
import { expect, test, vi } from "vitest";

import type { ILLM, IndexTag } from "../index";
import { getLanceDbPath } from "../util/paths";
import { LanceDbIndex } from "./LanceDbIndex";
import type { RefreshIndexResults } from "./types";

vi.mock("../llm/countTokens", () => ({ countTokensAsync: async () => 1 }));

test("cached files share one fragment per batch and compact without losing rows", async () => {
  const model = {
    embeddingId: "fragment-test",
    maxEmbeddingChunkSize: 512,
    embed: async (texts: string[]) => texts.map(() => [1, 2]),
  } as ILLM;
  const index = await LanceDbIndex.create(model, async (path) => path);
  if (!index) throw new Error("LanceDB unavailable");
  const files = ["a", "b", "c"].map((cacheKey) => ({
    path: `file:///workspace/${cacheKey}.txt`,
    cacheKey,
  }));
  const tag = {
    directory: "file:///workspace",
    branch: "main",
    artifactId: index.artifactId,
  };
  const branch = { ...tag, branch: "feature" };
  const update = async (
    target: IndexTag,
    changes: Partial<RefreshIndexResults>,
  ) => {
    const batch = {
      compute: [],
      addTag: [],
      del: [],
      removeTag: [],
      ...changes,
    };
    for await (const _ of index.update(target, batch, vi.fn(), undefined)) {
    }
  };
  await update(tag, { compute: files });
  await update(branch, { addTag: files.slice(0, 2) });
  const db = await connect(getLanceDbPath());
  const table = await db.openTable(index.tableNameForTag(branch));
  expect((await table.stats()).fragmentStats.numFragments).toBe(1);
  await update(branch, { addTag: files.slice(2) });
  await table.checkoutLatest();
  expect((await table.stats()).fragmentStats.numFragments).toBe(2);
  await index.optimize(branch);
  await table.checkoutLatest();
  expect((await table.stats()).fragmentStats.numFragments).toBe(1);
  const rows = await table.query().toArray();
  expect(rows.map((row) => row.path).sort()).toEqual(
    files.map((file) => file.path),
  );
  table.close();
  db.close();
});
