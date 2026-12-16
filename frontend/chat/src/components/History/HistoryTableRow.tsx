import {
  ArrowDownOnSquareIcon,
  CodeBracketIcon,
  PencilSquareIcon,
  TrashIcon,
} from "@heroicons/react/24/outline";
import { BaseSessionMetadata } from "@continuedev/shared";
import { getUriPathBasename } from "@continuedev/shared/util/uri";
import React, { useContext, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Input } from "..";
import { IdeMessengerContext } from "../../context/IdeMessenger";
import { useAppDispatch, useAppSelector } from "../../redux/hooks";
import { exitEdit } from "../../redux/thunks/edit";
import {
  deleteSession,
  getSession,
  loadSession,
  updateSession,
} from "../../redux/thunks/session";
import { isShareSessionSupported } from "../../util";
import HeaderButtonWithToolTip from "../gui/HeaderButtonWithToolTip";
import { ToolTip } from "../gui/Tooltip";

const shareSessionSupported = isShareSessionSupported();

export function HistoryTableRow({
  sessionMetadata,
  index,
  snippet,
}: {
  sessionMetadata: BaseSessionMetadata;
  index: number;
  /** Full-text search excerpt, when this row came from history/search. */
  snippet?: string;
}) {
  const dispatch = useAppDispatch();
  const navigate = useNavigate();
  const ideMessenger = useContext(IdeMessengerContext);

  const [hovered, setHovered] = useState(false);
  const [editing, setEditing] = useState(false);
  const [sessionTitleEditValue, setSessionTitleEditValue] = useState(
    sessionMetadata.title,
  );
  const currentSessionId = useAppSelector((state) => state.session.id);

  useEffect(() => {
    setSessionTitleEditValue(sessionMetadata.title);
  }, [sessionMetadata]);

  const shareSession = async (sessionId: string) => {
    // "session/share" is not supported in JetBrains yet
    if (shareSessionSupported) {
      await ideMessenger.request("session/share", {
        sessionId,
      });
    }
  };

  const exportSession = async (
    sessionId: string,
    format: "markdown" | "html",
  ) => {
    const result = await ideMessenger.request("history/export", {
      id: sessionId,
      format,
    });
    if (result.status !== "success") {
      return;
    }
    const { filename, content } = result.content;
    // VS Code: open as a virtual file the user can save. Desktop/browser:
    // fall back to a blob download if the IDE does not support that.
    const shown = await ideMessenger.request("showVirtualFile", {
      name: filename,
      content,
    });
    if (shown.status === "success") {
      return;
    }
    const blob = new Blob([content], {
      type: format === "html" ? "text/html" : "text/markdown",
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const handleKeyUp = async (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      if (sessionTitleEditValue !== sessionMetadata.title) {
        // imperfect solution of loading session just to update it
        // but fine for now, pretty low latency
        const currentSession = await getSession(
          ideMessenger,
          sessionMetadata.sessionId,
        );
        await dispatch(
          updateSession({
            ...currentSession,
            title: sessionTitleEditValue,
          }),
        );
      }
      setEditing(false);
    } else if (e.key === "Escape") {
      setSessionTitleEditValue(sessionMetadata.title);
      setEditing(false);
    }
  };

  return (
    <tr
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      data-testid={`history-row-${index}`}
      className="relative mb-2 box-border flex w-full cursor-pointer overflow-hidden rounded-lg p-3 hover:bg-input"
      onClick={async () => {
        await dispatch(exitEdit({}));
        if (sessionMetadata.sessionId !== currentSessionId) {
          await dispatch(
            loadSession({
              sessionId: sessionMetadata.sessionId,
              saveCurrentSession: true,
            }),
          );
        }
        navigate("/");
      }}
    >
      <td className="flex-1 cursor-pointer space-y-1">
        {editing ? (
          <div>
            <Input
              type="text"
              className="w-full"
              ref={(titleInput) => {
                titleInput?.focus();
              }}
              value={sessionTitleEditValue}
              onChange={(e) => setSessionTitleEditValue(e.target.value)}
              onKeyUp={(e) => handleKeyUp(e)}
              onBlur={() => setEditing(false)}
            />
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <span className="line-clamp-1 break-all text-sm font-semibold">
              {sessionMetadata.title}
            </span>

            {sessionMetadata.messageCount !== undefined && (
              <ToolTip
                content={`${sessionMetadata.messageCount} message${
                  sessionMetadata.messageCount === 1 ? " is" : "s are"
                } present in this session`}
              >
                <span className="ml-auto inline-flex items-center rounded-full bg-vsc-background px-2 py-1 text-xs font-medium text-secondary-foreground">
                  {sessionMetadata.messageCount}
                </span>
              </ToolTip>
            )}
          </div>
        )}

        {snippet && (
          <div className="flex text-description-muted">
            <span className="line-clamp-2 break-all text-xs">{snippet}</span>
          </div>
        )}
        <div className="flex text-description-muted">
          <span className="line-clamp-1 break-all text-xs">
            {getUriPathBasename(sessionMetadata.workspaceDirectory || "")}
          </span>
          {/* Uncomment to show the date */}
          {/* <span className="inline-block ml-auto">
                {date.toLocaleString("en-US", {
                  year: "2-digit",
                  month: "2-digit",
                  day: "2-digit",
                  hour: "numeric",
                  minute: "2-digit",
                  hour12: true,
                })}
              </span> */}
        </div>
      </td>

      {hovered && !editing && (
        <td className="absolute right-2 top-12 ml-auto flex -translate-y-1/2 transform items-center gap-x-1 rounded-full bg-input px-2 py-1 shadow-md">
          {
            <>
              <HeaderButtonWithToolTip
                text="Edit"
                onClick={async (e) => {
                  e.stopPropagation();
                  setEditing(true);
                }}
              >
                <PencilSquareIcon width="1em" height="1em" />
              </HeaderButtonWithToolTip>
              {shareSessionSupported && (
                <HeaderButtonWithToolTip
                  text="Export as Markdown"
                  onClick={async (e) => {
                    e.stopPropagation();
                    await shareSession(sessionMetadata.sessionId);
                  }}
                >
                  <ArrowDownOnSquareIcon width="1em" height="1em" />
                </HeaderButtonWithToolTip>
              )}
              <HeaderButtonWithToolTip
                text="Export as HTML"
                onClick={async (e) => {
                  e.stopPropagation();
                  await exportSession(sessionMetadata.sessionId, "html");
                }}
              >
                <CodeBracketIcon width="1em" height="1em" />
              </HeaderButtonWithToolTip>
              <HeaderButtonWithToolTip
                text="Delete"
                onClick={async (e) => {
                  e.stopPropagation();
                  await dispatch(deleteSession(sessionMetadata.sessionId));
                }}
              >
                <TrashIcon width="1em" height="1em" />
              </HeaderButtonWithToolTip>
            </>
          }
        </td>
      )}
    </tr>
  );
}
