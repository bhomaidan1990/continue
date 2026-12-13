import { ApplyState } from "core";

export interface PendingFileChanges {
  filepath: string;
  applyStates: ApplyState[];
  diffCount: number;
}

/**
 * Groups unfinished apply operations by file so the Changes panel can present
 * one review row per file while retaining every underlying stream ID.
 */
export function groupPendingFileChanges(
  applyStates: ApplyState[],
): PendingFileChanges[] {
  const grouped = new Map<string, ApplyState[]>();

  for (const applyState of applyStates) {
    if (
      !applyState.filepath ||
      applyState.status === "closed" ||
      applyState.status === undefined
    ) {
      continue;
    }
    const existing = grouped.get(applyState.filepath) ?? [];
    existing.push(applyState);
    grouped.set(applyState.filepath, existing);
  }

  return Array.from(grouped.entries())
    .map(([filepath, states]) => ({
      filepath,
      applyStates: states,
      diffCount: states.reduce(
        (total, state) => total + (state.numDiffs ?? 1),
        0,
      ),
    }))
    .sort((a, b) => a.filepath.localeCompare(b.filepath));
}

export function getReviewableApplyStates(
  applyStates: ApplyState[],
): ApplyState[] {
  return applyStates.filter((state) => state.status === "done");
}
