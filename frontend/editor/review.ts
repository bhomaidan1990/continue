import type {
  ApplyState,
  Desktop,
  ReviewState,
} from "@continuedev/shared/editor";
import type { editor } from "monaco-editor";

export interface Tab {
  path: string;
  model: editor.ITextModel;
  savedVersion: number | null;
}

export function sessionReviews(queue: ApplyState[], scope?: ReviewState) {
  return queue.filter(
    (edit) =>
      edit.txId &&
      scope?.txIds.includes(edit.txId) &&
      (!edit.sessionId || edit.sessionId === scope.sessionId),
  );
}

export function selectReview(queue: ApplyState[], txId: string) {
  return queue.find((item) => item.txId === txId);
}

export function visibleReview(
  queue: ApplyState[],
  previous: ReviewState | undefined,
  scope: ReviewState | undefined,
  visible: ApplyState | undefined,
) {
  if (!scope || previous?.sessionId !== scope.sessionId) return;
  const pending = sessionReviews(queue, scope);
  if (visible?.txId) return selectReview(pending, visible.txId);
  if (!previous.txIds.length && pending.length === 1 && !pending[0].restored) {
    return pending[0];
  }
}

export const reviewKey = (state: ApplyState) => state.txId ?? state.streamId;

export function removeReview(
  queue: ApplyState[],
  settled: ApplyState,
  visible: ApplyState | undefined,
) {
  const key = reviewKey(settled);
  const index = queue.findIndex((item) => reviewKey(item) === key);
  if (index < 0) return;
  queue.splice(index, 1);
  return {
    visible: visible && reviewKey(visible) !== key ? visible : undefined,
  };
}

export function reconcileReview(tab: Tab, state: ApplyState) {
  const text =
    state.txOutcome === "applied"
      ? state.fileContent
      : state.txOutcome === "conflict"
        ? state.originalFileContent
        : undefined;
  if (text === undefined) return;
  const { model } = tab;
  if (model.getValue() !== text) {
    if (tab.savedVersion !== model.getAlternativeVersionId()) {
      tab.savedVersion = null;
      return;
    }
    model.pushStackElement();
    model.pushEditOperations(
      [],
      [{ range: model.getFullModelRange(), text }],
      () => null,
    );
    model.pushStackElement();
  }
  tab.savedVersion = model.getAlternativeVersionId();
}

export async function saveTab(
  tab: Tab,
  desktop: Pick<Desktop, "write">,
  confirmOverwrite: (message: string) => boolean,
) {
  if (
    tab.savedVersion === null &&
    !confirmOverwrite(
      `${tab.path} changed on disk. Overwrite the disk version with your unsaved edits?`,
    )
  ) {
    return;
  }
  const version = tab.model.getAlternativeVersionId();
  await desktop.write(tab.path, tab.model.getValue());
  tab.savedVersion = version;
}
