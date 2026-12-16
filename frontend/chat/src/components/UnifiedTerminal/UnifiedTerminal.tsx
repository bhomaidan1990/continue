import { ChevronDownIcon } from "@heroicons/react/24/outline";
import Anser, { AnserJsonEntry } from "anser";
import { ToolCallState } from "@continuedev/shared";
import { escapeCarriageReturn } from "escape-carriage";
import { type JSX, useContext, useMemo, useState } from "react";
import styled, { keyframes } from "styled-components";
import { IdeMessengerContext } from "../../context/IdeMessenger";
import { ToolCallMeta } from "../../pages/gui/ToolCallDiv/ToolCallMeta";
import { useAppDispatch } from "../../redux/hooks";
import { cancelToolCall } from "../../redux/slices/sessionSlice";
import { moveTerminalProcessToBackground } from "../../redux/thunks/moveTerminalProcessToBackground";
import { getFontSize, isDesktopShell } from "../../util";
import Spinner from "../gui/Spinner";
import { CheckIcon } from "@heroicons/react/24/outline";
import { CopyButton } from "../StyledMarkdownPreview/StepContainerPreToolbar/CopyButton";
import { RunInTerminalButton } from "../StyledMarkdownPreview/StepContainerPreToolbar/RunInTerminalButton";
import { ButtonContent, SpoilerButton } from "../ui/SpoilerButton";

const blinkCursor = keyframes`
  0%, 50% { opacity: 1; }
  51%, 100% { opacity: 0; }
`;

const BlinkingCursor = styled.span`
  &::after {
    content: "█";
    animation: ${blinkCursor} 1s infinite;
    color: var(--foreground);
  }
`;

const AnsiSpan = styled.span<{
  bg?: string;
  fg?: string;
  decoration?: string;
}>`
  ${({ bg }) => bg && `background-color: rgb(${bg});`}
  ${({ fg }) => fg && `color: rgb(${fg});`}
  ${({ decoration }) => {
    switch (decoration) {
      case "bold":
        return "font-weight: bold;";
      case "dim":
        return "opacity: 0.5;";
      case "italic":
        return "font-style: italic;";
      case "hidden":
        return "visibility: hidden;";
      case "strikethrough":
        return "text-decoration: line-through;";
      case "underline":
        return "text-decoration: underline;";
      case "blink":
        return "text-decoration: blink;";
      default:
        return "";
    }
  }}
`;

const AnsiLink = styled.a`
  color: var(--link);
  text-decoration: none;
  &:hover {
    text-decoration: underline;
  }
`;

const StyledTerminalContainer = styled.div<{
  fontSize?: number;
}>`
  background-color: var(--background);
  font-family:
    ui-sans-serif,
    system-ui,
    -apple-system,
    BlinkMacSystemFont,
    "Segoe UI",
    Roboto,
    "Helvetica Neue",
    Arial,
    "Noto Sans",
    sans-serif;
  font-size: ${(props) => props.fontSize || getFontSize()}px;
  color: var(--foreground);
  line-height: 1.5;

  > *:last-child {
    margin-bottom: 0;
  }
`;

const TerminalContent = styled.div`
  pre {
    white-space: pre-wrap;
    max-width: calc(100vw - 24px);
    overflow-x: scroll;
    overflow-y: hidden;
    padding: 8px;
    margin: 0;
  }

  code {
    span.line:empty {
      display: none;
    }
    word-wrap: break-word;
    border-radius: 0.5rem;
    background-color: var(--editor-background);
    font-size: ${getFontSize() - 2}px;
    font-family:
      ui-monospace, SFMono-Regular, "SF Mono", Consolas, "Liberation Mono",
      Menlo, monospace;
  }

  code:not(pre > code) {
    font-family:
      ui-monospace, SFMono-Regular, "SF Mono", Consolas, "Liberation Mono",
      Menlo, monospace;
    color: var(--input-placeholder);
  }
`;

function ansiToJSON(
  input: string,
  use_classes: boolean = false,
): AnserJsonEntry[] {
  input = escapeCarriageReturn(fixBackspace(input));
  return Anser.ansiToJson(input, {
    json: true,
    remove_empty: true,
    use_classes,
  });
}

function createClass(bundle: AnserJsonEntry): string | null {
  let classNames: string = "";

  if (bundle.bg) {
    classNames += `${bundle.bg}-bg `;
  }
  if (bundle.fg) {
    classNames += `${bundle.fg}-fg `;
  }
  if (bundle.decoration) {
    classNames += `ansi-${bundle.decoration} `;
  }

  if (classNames === "") {
    return null;
  }

  classNames = classNames.substring(0, classNames.length - 1);
  return classNames;
}

function convertBundleIntoReact(
  linkify: boolean,
  useClasses: boolean,
  bundle: AnserJsonEntry,
  key: number,
): JSX.Element {
  const className = useClasses ? createClass(bundle) : null;
  const decorationProp = bundle.decoration
    ? String(bundle.decoration)
    : undefined;

  if (!linkify) {
    return (
      <AnsiSpan
        key={key}
        className={className || undefined}
        bg={useClasses ? undefined : bundle.bg}
        fg={useClasses ? undefined : bundle.fg}
        decoration={decorationProp}
      >
        {bundle.content}
      </AnsiSpan>
    );
  }

  const content: React.ReactNode[] = [];
  const linkRegex = /(\s|^)(https?:\/\/[^\s]+|www\.[^\s]+\.[^\s]{2,})/g;

  let index = 0;
  let match: RegExpExecArray | null;
  while ((match = linkRegex.exec(bundle.content)) !== null) {
    const [, pre, url] = match;

    const startIndex = match.index + pre.length;
    if (startIndex > index) {
      content.push(bundle.content.substring(index, startIndex));
    }

    const href = url.startsWith("www.") ? `http://${url}` : url;

    content.push(
      <AnsiLink key={index} href={href} target="_blank">
        {url}
      </AnsiLink>,
    );

    index = linkRegex.lastIndex;
  }

  if (index < bundle.content.length) {
    content.push(bundle.content.substring(index));
  }

  return (
    <AnsiSpan
      key={key}
      className={className || undefined}
      bg={useClasses ? undefined : bundle.bg}
      fg={useClasses ? undefined : bundle.fg}
      decoration={decorationProp}
    >
      {content}
    </AnsiSpan>
  );
}

function fixBackspace(txt: string) {
  let tmp = txt;
  do {
    txt = tmp;
    tmp = txt.replace(/[^\n]\x08/gm, "");
  } while (tmp.length < txt.length);
  return txt;
}

function AnsiRenderer({
  children,
  linkify = false,
}: {
  children?: string;
  linkify?: boolean;
}) {
  const ansiContent = ansiToJSON(children ?? "", false).map((bundle, i) =>
    convertBundleIntoReact(linkify, false, bundle, i),
  );

  return <>{ansiContent}</>;
}

interface StatusIconProps {
  status: "running" | "completed" | "failed" | "background";
}

function StatusIcon({ status }: StatusIconProps) {
  const getStatusColor = () => {
    switch (status) {
      case "running":
        return "bg-success";
      case "completed":
        return "bg-success";
      case "background":
        return "bg-accent";
      case "failed":
        return "bg-error";
      default:
        return "bg-success";
    }
  };

  return (
    <span
      className={`mr-2 h-2 w-2 rounded-full ${getStatusColor()} ${
        status === "running" ? "animate-pulse" : ""
      }`}
    />
  );
}

interface IndicatorOnlyProps {
  hiddenLinesCount: number;
  isExpanded: boolean;
  onToggle: () => void;
}

function IndicatorOnly({
  hiddenLinesCount,
  isExpanded,
  onToggle,
}: IndicatorOnlyProps) {
  return (
    <div className="flex justify-center">
      <SpoilerButton onClick={onToggle}>
        <ButtonContent>
          <span>
            {isExpanded ? "Collapse" : `+${hiddenLinesCount} more lines`}
          </span>
          <ChevronDownIcon
            className={`h-3 w-3 ${isExpanded ? "rotate-180" : ""}`}
          />
        </ButtonContent>
      </SpoilerButton>
    </div>
  );
}

interface CollapsibleOutputContainerProps {
  limitedContent: string;
  fullContent: string;
  isExpanded: boolean;
  onToggle: () => void;
}

function CollapsibleOutputContainer({
  limitedContent,
  fullContent,
  isExpanded,
  onToggle,
}: CollapsibleOutputContainerProps) {
  return (
    <div className="relative">
      {/* Gradient overlay when collapsed */}
      {!isExpanded && (
        <div className="pointer-events-none absolute left-0 right-0 top-0 z-[5] h-[100px] rounded-t-md bg-gradient-to-b from-editor to-transparent" />
      )}

      <div onClick={onToggle} className="cursor-pointer">
        <div>
          <AnsiRenderer linkify>
            {isExpanded ? fullContent : limitedContent}
          </AnsiRenderer>
        </div>
      </div>
    </div>
  );
}

interface UnifiedTerminalCommandProps {
  command: string;
  output?: string;
  status?: "running" | "completed" | "failed" | "background";
  statusMessage?: string;
  toolCallState?: ToolCallState;
  toolCallId?: string;
  displayLines?: number;
}

export function UnifiedTerminalCommand({
  command,
  output = "",
  status = "completed",
  statusMessage = "",
  toolCallState,
  toolCallId,
  displayLines = 15,
}: UnifiedTerminalCommandProps) {
  const dispatch = useAppDispatch();
  const [isExpanded, setIsExpanded] = useState(true);
  const [outputExpanded, setOutputExpanded] = useState(false);

  // Determine running state
  const isRunning = toolCallState?.status === "calling" || status === "running";
  const hasOutput = output.length > 0;

  // Process terminal content for line limiting
  const processedTerminalContent = useMemo(() => {
    if (!output) {
      return {
        fullContent: "",
        limitedContent: "",
        totalLines: 0,
        isLimited: false,
        hiddenLinesCount: 0,
      };
    }

    const lines = output.split("\n");
    const totalLines = lines.length;

    if (totalLines > displayLines) {
      const lastLines = lines.slice(-displayLines);
      return {
        fullContent: output,
        limitedContent: lastLines.join("\n"),
        totalLines,
        isLimited: true,
        hiddenLinesCount: totalLines - displayLines,
      };
    }

    return {
      fullContent: output,
      limitedContent: output,
      totalLines,
      isLimited: false,
      hiddenLinesCount: 0,
    };
  }, [output, displayLines]);

  // Determine status type
  let statusType: "running" | "completed" | "failed" | "background" = status;
  if (isRunning) {
    statusType = "running";
  } else if (statusMessage?.includes("failed")) {
    statusType = "failed";
  } else if (statusMessage?.includes("background")) {
    statusType = "background";
  }

  const ideMessenger = useContext(IdeMessengerContext);
  const handleStop = async () => {
    if (toolCallId) {
      try {
        await ideMessenger.request("process/killTerminalProcess", {
          toolCallId,
        });
      } catch (error) {
        console.error(`Failed to kill terminal process ${toolCallId}:`, error);
      } finally {
        dispatch(cancelToolCall({ toolCallId }));
      }
    }
  };

  const handleMoveToBackground = () => {
    if (toolCallId) {
      void dispatch(
        moveTerminalProcessToBackground({
          toolCallId,
        }),
      );
    }
  };

  // Create combined content for copying (command + output)
  const copyContent = useMemo(() => {
    let content = command;
    if (hasOutput) {
      content += `\n\n${output}`;
    }
    return content;
  }, [command, output, hasOutput]);

  if (isDesktopShell()) {
    // Design page 2: the inset keeps the first lines (e.g. npm warn)
    // and the last lines (e.g. "added N packages"), with the middle
    // behind "Show full log" — a plain tail would hide the warning.
    const allLines = processedTerminalContent.fullContent.split("\n");
    const logText = outputExpanded
      ? processedTerminalContent.fullContent
      : processedTerminalContent.isLimited
        ? [...allLines.slice(0, 2), "…", ...allLines.slice(-displayLines)].join(
            "\n",
          )
        : processedTerminalContent.limitedContent;
    return (
      <div data-testid="terminal-container" className="py-1">
        <div className="flex min-w-0 items-center gap-2 text-[13px]">
          {isRunning || toolCallState?.status === "generated" ? (
            <span className="flex h-4 w-4 shrink-0 items-center justify-center">
              <Spinner />
            </span>
          ) : statusType === "failed" ? (
            <span className="shrink-0 text-error">✕</span>
          ) : (
            <CheckIcon
              className="h-4 w-4 shrink-0 text-success"
              aria-hidden="true"
            />
          )}
          <span className="min-w-0 flex-1 truncate">
            {isRunning ? "Running " : ""}
            <span className="font-mono">{command}</span>
          </span>
          {toolCallState && <ToolCallMeta toolCallState={toolCallState} />}
          {isRunning && toolCallId && (
            <button
              type="button"
              onClick={() => void handleStop()}
              className="shrink-0 cursor-pointer rounded-lg border border-solid border-[#f26d6d55] bg-transparent px-2.5 py-0.5 text-xs text-error hover:brightness-125"
              data-testid="terminal-stop"
            >
              Stop
            </button>
          )}
        </div>
        {hasOutput && (
          <pre className="mt-2 max-h-[320px] overflow-auto whitespace-pre-wrap rounded-lg border border-solid border-vsc-input-border bg-[#f1f3f8] p-3 font-mono text-xs leading-5 dark:bg-[#0a0c10]">
            {logText.split("\n").map((line, index) => (
              <div
                key={index}
                className={
                  /\b(warn|warning|deprecated)\b/i.test(line)
                    ? "text-warning"
                    : /^(added|success|done|✓)/i.test(line.trim())
                      ? "text-success"
                      : line.startsWith(">")
                        ? "text-description"
                        : undefined
                }
              >
                <AnsiRenderer linkify>{line || " "}</AnsiRenderer>
              </div>
            ))}
          </pre>
        )}
        {processedTerminalContent.isLimited && (
          <button
            type="button"
            onClick={() => setOutputExpanded(!outputExpanded)}
            className="mt-1.5 cursor-pointer border-none bg-transparent p-0 text-xs text-link underline"
          >
            {outputExpanded ? "Show less" : "Show full log"}
          </button>
        )}
      </div>
    );
  }

  return (
    <StyledTerminalContainer
      fontSize={getFontSize()}
      className="mx-2 mb-4"
      data-testid="terminal-container"
    >
      <div className="!my-2 flex min-w-0 flex-col rounded-default bg-editor outline outline-1 outline-command-border">
        {/* Toolbar */}
        <div
          className={`find-widget-skip sticky -top-2 z-10 m-0 flex items-center justify-between gap-3 bg-editor px-1.5 py-1 ${
            isExpanded
              ? "rounded-t-default border-b border-command-border"
              : "rounded-default"
          }`}
          style={{ fontSize: `${getFontSize() - 2}px` }}
        >
          <div className="flex max-w-[50%] flex-row items-center">
            <ChevronDownIcon
              onClick={() => setIsExpanded(!isExpanded)}
              className={`h-3.5 w-3.5 flex-shrink-0 cursor-pointer text-description hover:brightness-125 ${
                isExpanded ? "rotate-0" : "-rotate-90"
              }`}
            />
            <span className="ml-2 select-none text-description">Terminal</span>
          </div>

          <div className="flex items-center gap-2.5">
            {!isRunning && (
              <div className="hidden items-center gap-2.5 xs:flex">
                <CopyButton text={copyContent} />
                <RunInTerminalButton command={command} />
              </div>
            )}
          </div>
        </div>

        {/* Content */}
        {isExpanded && (
          <TerminalContent>
            <pre className="bg-editor">
              <code>
                {/* Command is always visible */}
                <div className="pb-2 text-terminal">{command}</div>

                {/* Running state with cursor */}
                {isRunning && !hasOutput && (
                  <div className="mt-1 flex items-center gap-1">
                    <BlinkingCursor />
                  </div>
                )}

                {/* Output with optional collapsible functionality */}
                {hasOutput && (
                  <div className="mt-1">
                    {/* Expand/Collapse indicator positioned between command and output */}
                    {processedTerminalContent.isLimited && (
                      <IndicatorOnly
                        hiddenLinesCount={
                          processedTerminalContent.hiddenLinesCount
                        }
                        isExpanded={outputExpanded}
                        onToggle={() => setOutputExpanded(!outputExpanded)}
                      />
                    )}

                    <div className="pt-2">
                      {processedTerminalContent.isLimited ? (
                        <CollapsibleOutputContainer
                          limitedContent={
                            processedTerminalContent.limitedContent
                          }
                          fullContent={processedTerminalContent.fullContent}
                          isExpanded={outputExpanded}
                          onToggle={() => setOutputExpanded(!outputExpanded)}
                        />
                      ) : (
                        <div>
                          <AnsiRenderer linkify>
                            {processedTerminalContent.fullContent}
                          </AnsiRenderer>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </code>
            </pre>
          </TerminalContent>
        )}

        {/* Status information */}
        {(statusMessage || isRunning) && (
          <div
            className="flex items-center px-2 pb-2 pt-2 text-xs text-description"
            style={{
              borderTop:
                "1px solid var(--vscode-commandCenter-inactiveBorder, #555555)",
            }}
          >
            <StatusIcon status={statusType} />
            {isRunning ? "Running" : statusMessage}
            {toolCallState && (
              <span className="ml-2">
                <ToolCallMeta toolCallState={toolCallState} />
              </span>
            )}
            {isRunning && toolCallId && (
              <button
                type="button"
                onClick={() => void handleStop()}
                className="ml-auto cursor-pointer rounded border border-solid border-error bg-transparent px-2 py-0.5 text-2xs text-error hover:brightness-125"
                data-testid="terminal-stop"
              >
                Stop
              </button>
            )}
            {isRunning && toolCallId && (
              <a
                href="#"
                onClick={(e) => {
                  e.preventDefault();
                  handleMoveToBackground();
                }}
                className="ml-3 cursor-pointer text-xs text-link no-underline hover:underline"
              >
                Move to background
              </a>
            )}
          </div>
        )}
      </div>
    </StyledTerminalContainer>
  );
}
