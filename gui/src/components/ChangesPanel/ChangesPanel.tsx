import {
  ChevronDownIcon,
  ChevronRightIcon,
  FolderOpenIcon,
} from "@heroicons/react/24/outline";
import { getUriPathBasename } from "core/util/uri";
import { useContext, useMemo, useState } from "react";
import { IdeMessengerContext } from "../../context/IdeMessenger";
import { useAppSelector } from "../../redux/hooks";
import AcceptRejectDiffButtons from "../AcceptRejectDiffButtons";
import FileIcon from "../FileIcon";
import {
  getReviewableApplyStates,
  groupConversationFileChanges,
} from "./changes";

export function ChangesPanel() {
  const ideMessenger = useContext(IdeMessengerContext);
  const applyStates = useAppSelector(
    (state) => state.session.codeBlockApplyStates.states,
  );
  const history = useAppSelector((state) => state.session.history);
  const historyToolCalls = useMemo(
    () => history.flatMap((item) => item.toolCallStates ?? []),
    [history],
  );
  const [expanded, setExpanded] = useState(true);

  const files = useMemo(
    () => groupConversationFileChanges(applyStates, historyToolCalls),
    [applyStates, historyToolCalls],
  );
  const reviewableStates = useMemo(
    () => getReviewableApplyStates(applyStates),
    [applyStates],
  );

  if (files.length === 0) {
    return null;
  }

  const totalDiffs = files.reduce((total, file) => total + file.diffCount, 0);

  const openFile = async (filepath: string) => {
    try {
      await ideMessenger.ide.openFile(filepath);
    } catch (error) {
      console.error(`Failed to open changed file ${filepath}`, error);
    }
  };

  return (
    <section
      className="mx-1.5 mb-1 rounded-md border border-border bg-vsc-input-background"
      aria-label="Workspace changes"
      data-testid="changes-panel"
    >
      <div className="flex min-h-9 items-center gap-2 px-2 py-1">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-1.5 border-none bg-transparent p-0 text-left text-xs font-semibold text-foreground"
          onClick={() => setExpanded((value) => !value)}
          aria-expanded={expanded}
        >
          {expanded ? (
            <ChevronDownIcon className="h-3.5 w-3.5 flex-shrink-0" />
          ) : (
            <ChevronRightIcon className="h-3.5 w-3.5 flex-shrink-0" />
          )}
          <span>Changes</span>
          <span className="font-normal text-description">
            {files.length} {files.length === 1 ? "file" : "files"} ·{" "}
            {totalDiffs} {totalDiffs === 1 ? "change" : "changes"}
          </span>
        </button>
        {reviewableStates.length > 0 && (
          <AcceptRejectDiffButtons
            applyStates={reviewableStates}
            testIdPrefix="changes-panel-all"
          />
        )}
      </div>

      {expanded && (
        <div className="flex flex-col border-t border-border">
          {files.map((file) => {
            const reviewable = getReviewableApplyStates(file.applyStates);
            const isApplying = file.applyStates.some(
              (state) =>
                state.status === "streaming" || state.status === "not-started",
            );
            return (
              <div
                key={file.filepath}
                className="flex min-w-0 items-center gap-2 border-b border-border px-2 py-1.5 last:border-b-0"
              >
                <button
                  type="button"
                  className="flex min-w-0 flex-1 items-center gap-1.5 border-none bg-transparent p-0 text-left text-xs text-foreground hover:brightness-125"
                  onClick={() => void openFile(file.filepath)}
                  title={file.filepath}
                >
                  <FileIcon
                    filename={file.filepath}
                    height="16px"
                    width="16px"
                  />
                  <span className="truncate">
                    {getUriPathBasename(file.filepath)}
                  </span>
                  <span className="ml-auto flex-shrink-0 text-description">
                    {file.diffCount}
                  </span>
                </button>
                {file.created && (
                  <span className="flex-shrink-0 text-2xs text-success">
                    New
                  </span>
                )}
                {isApplying && (
                  <span className="flex-shrink-0 text-2xs text-description">
                    Applying
                  </span>
                )}
                {reviewable.length > 0 && (
                  <AcceptRejectDiffButtons
                    applyStates={reviewable}
                    testIdPrefix={`changes-panel-file-${file.filepath}`}
                  />
                )}
              </div>
            );
          })}
          <div className="flex items-center gap-1 px-2 py-1 text-2xs text-description">
            <FolderOpenIcon className="h-3 w-3" />
            Review changes in the editor before accepting them.
          </div>
        </div>
      )}
    </section>
  );
}
