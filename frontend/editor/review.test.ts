import assert from "node:assert/strict";
import { test } from "node:test";
import {
  reconcileReview,
  removeReview,
  saveTab,
  selectReview,
  sessionReviews,
  type Tab,
  visibleReview,
} from "./review.ts";

const first = {
  filepath: "a.ts",
  streamId: "first",
  txId: "one",
  status: "done",
};
const second = { ...first, streamId: "second", txId: "two" };

test("New chat hides the previous diff and only its owner can reopen a replay", () => {
  const edit = { ...first, sessionId: "original" };
  const empty = { sessionId: "original", txIds: [] };
  const original = { ...empty, txIds: [edit.txId] };
  const other = { sessionId: "other", txIds: [] };
  const visible = visibleReview([edit], empty, original, undefined);
  assert.equal(visible, edit);
  assert.equal(visibleReview([edit], original, other, visible), undefined);
  assert.deepEqual(sessionReviews([edit], other), []);
  const replay = { ...edit, restored: true };
  assert.deepEqual(
    sessionReviews([replay], { ...original, sessionId: "other" }),
    [],
  );
  assert.equal(visibleReview([replay], empty, original, undefined), undefined);
  assert.equal(
    selectReview(sessionReviews([replay], original), edit.txId),
    replay,
  );
});

test("same-path reviews select only the requested transaction", () => {
  const queue = [first, second];
  assert.equal(selectReview(queue, "two"), second);
  assert.equal(selectReview(queue, "stale"), undefined);
  assert.deepEqual(queue, [first, second]);
});

test("settling the visible diff closes it without selecting another session's proposal", () => {
  const next = {
    ...second,
    filepath: "b.ts",
    txId: "three",
    streamId: "third",
  };
  const queue = [first, second, next];
  const visible = selectReview(queue, "two");
  assert.deepEqual(
    removeReview(queue, { ...second, status: "closed" }, visible),
    { visible: undefined },
  );
  assert.deepEqual(queue, [first, next]);
  const reopened = selectReview(queue, "three");
  assert.equal(reopened, next);
  assert.deepEqual(removeReview(queue, first, reopened), { visible: next });
});

function setup() {
  const versions = ["base"];
  const writes: string[] = [];
  const model = {
    getValue: () => versions.at(-1)!,
    getAlternativeVersionId: () => versions.length,
    getFullModelRange: () => "all",
    pushStackElement() {},
    pushEditOperations(_: unknown, edits: { text: string; range: string }[]) {
      assert.equal(edits[0].range, "all");
      versions.push(edits[0].text);
    },
    undo: () => versions.pop(),
  };
  const tab: Tab = {
    path: first.filepath,
    model: model as unknown as Tab["model"],
    savedVersion: 1,
  };
  const desktop = {
    async write(_: string, text: string) {
      writes.push(text);
    },
  };
  return { tab, model, versions, desktop, writes };
}

const accepted = {
  ...first,
  status: "closed",
  txOutcome: "applied",
  fileContent: "accepted",
};
const conflict = {
  ...accepted,
  txOutcome: "conflict",
  originalFileContent: "external",
};

test("a clean tab follows the verified disk content and can undo and save", async () => {
  const { tab, model, desktop, writes } = setup();
  reconcileReview(tab, accepted);
  assert.equal(model.getValue(), "accepted");
  assert.equal(tab.savedVersion, model.getAlternativeVersionId());
  model.undo();
  assert.notEqual(tab.savedVersion, model.getAlternativeVersionId());
  await saveTab(tab, desktop, assert.fail);
  assert.deepEqual(writes, ["base"]);
  reconcileReview(tab, conflict);
  assert.equal(model.getValue(), "external");
  assert.equal(tab.savedVersion, model.getAlternativeVersionId());
});

test("dirty tabs preserve edits and require confirmation after an accept or conflict", async () => {
  for (const state of [accepted, conflict]) {
    const { tab, model, versions, desktop, writes } = setup();
    versions.push("local");
    reconcileReview(tab, state);
    assert.equal(model.getValue(), "local");
    assert.equal(tab.savedVersion, null);
    await saveTab(tab, desktop, () => false);
    assert.deepEqual(writes, []);
    assert.equal(tab.savedVersion, null);
    await saveTab(tab, desktop, () => true);
    assert.deepEqual(writes, ["local"]);
    assert.equal(tab.savedVersion, model.getAlternativeVersionId());
  }
});
