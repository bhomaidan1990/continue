import {
  ArrowLeftIcon,
  ChatBubbleOvalLeftIcon,
  ClockIcon,
  PlusIcon,
  Squares2X2Icon,
} from "@heroicons/react/24/outline";
import {
  ChatBubbleLeftRightIcon,
  CircleStackIcon,
  DocumentCheckIcon,
  UserGroupIcon,
} from "@heroicons/react/24/solid";
import { Editor, JSONContent } from "@tiptap/react";
import { ChatHistoryItem, InputModifiers } from "@continuedev/shared";
import { renderChatMessage } from "@continuedev/shared/util/messageContent";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ErrorBoundary } from "react-error-boundary";
import { useLocation, useNavigate } from "react-router-dom";
import styled from "styled-components";
import { Button, lightGray, vscBackground } from "../../components";
import { useFindWidget } from "../../components/find/FindWidget";
import TimelineItem from "../../components/gui/TimelineItem";
import { NewSessionButton } from "../../components/mainInput/belowMainInput/NewSessionButton";
import ThinkingBlockPeek from "../../components/mainInput/belowMainInput/ThinkingBlockPeek";
import ContinueInputBox from "../../components/mainInput/ContinueInputBox";
import { useOnboardingCard } from "../../components/OnboardingCard";
import StepContainer from "../../components/StepContainer";
import {
  ChangesPanel,
  EditedFilesCard,
} from "../../components/ChangesPanel/ChangesPanel";
import { PlanPanel } from "../../components/PlanPanel/PlanPanel";
import ContextXrayDialog from "../../components/ContextXray/ContextXrayDialog";
import { ToolRail } from "../../components/ToolRail";
import { TabBar } from "../../components/TabBar/TabBar";
import { IdeMessengerContext } from "../../context/IdeMessenger";
import { useWebviewListener } from "../../hooks/useWebviewListener";
import { AgentActivityBar } from "../../components/AgentActivityBar";
import { SubagentPanel } from "../../components/BackgroundMode/SubagentPanel";
import { useAppDispatch, useAppSelector } from "../../redux/hooks";
import { selectSelectedChatModel } from "../../redux/slices/configSlice";
import {
  selectDoneApplyStates,
  selectPendingToolCalls,
} from "../../redux/selectors/selectToolCalls";
import {
  cancelToolCall,
  ChatHistoryItemWithMessageId,
  newSession,
  updateToolCallOutput,
} from "../../redux/slices/sessionSlice";
import { streamEditThunk } from "../../redux/thunks/edit";
import {
  autosaveCurrentSession,
  hasComposerDraft,
  loadLastSession,
  saveCurrentSession,
} from "../../redux/thunks/session";
import { streamResponseThunk } from "../../redux/thunks/streamResponse";
import {
  isDesktopShell,
  isJetBrains,
  isMetaEquivalentKeyPressed,
} from "../../util";
import { ToolCallDiv } from "./ToolCallDiv";

import { useStore } from "react-redux";
import FeedbackDialog from "../../components/dialogs/FeedbackDialog";

import { DeprecationBanner } from "../../components/DeprecationBanner";
import { FatalErrorIndicator } from "../../components/config/FatalErrorNotice";
import InlineErrorMessage from "../../components/mainInput/InlineErrorMessage";
import WorkspaceSwitchNotice from "../../components/WorkspaceSwitchNotice";
import { resolveEditorContent } from "../../components/mainInput/TipTapEditor/utils/resolveEditorContent";
import { setDialogMessage, setShowDialog } from "../../redux/slices/uiSlice";
import { RootState } from "../../redux/store";
import { cancelStream } from "../../redux/thunks/cancelStream";
import { getLocalStorage, setLocalStorage } from "../../util/localStorage";
import { ROUTES } from "../../util/navigation";
import { EmptyChatBody } from "./EmptyChatBody";
import { ExploreDialogWatcher } from "./ExploreDialogWatcher";
import { useAutoScroll } from "./useAutoScroll";

// Helper function to find the index of the latest conversation summary
function findLatestSummaryIndex(history: ChatHistoryItem[]): number {
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].conversationSummary) {
      return i;
    }
  }
  return -1; // No summary found
}

const StepsDiv = styled.div`
  position: relative;
  background-color: transparent;

  & > * {
    position: relative;
    max-width: 760px;
    margin-left: auto;
    margin-right: auto;
  }

  .thread-message {
    margin: 0 0 0 1px;
  }
`;

export const MAIN_EDITOR_INPUT_ID = "main-editor-input";

type TaskPanel = "Task" | "Review" | "Context" | "Agents";

function DesktopChatHeader({
  panel,
  onSelect,
  pendingFiles,
}: {
  panel: TaskPanel;
  onSelect: (panel: TaskPanel) => void;
  pendingFiles: number;
}) {
  const dispatch = useAppDispatch();
  const navigate = useNavigate();
  const title = useAppSelector((state) => state.session.title);
  const isStreaming = useAppSelector((state) => state.session.isStreaming);
  const toolBusy = useAppSelector((state) =>
    state.session.history.some((item) =>
      (item.toolCallStates ?? []).some(
        (call) => call.status === "calling" || call.status === "generated",
      ),
    ),
  );
  const startNewChat = async () => {
    try {
      await dispatch(
        saveCurrentSession({ openNewSession: false, generateTitle: true }),
      ).unwrap();
    } catch (error) {
      console.error("Failed to save session before new chat", error);
    }
    dispatch(newSession());
  };
  return (
    <header data-testid="chat-header" className="task-header">
      <div className="flex items-center gap-2 px-3 pt-2">
        <h1
          className="m-0 min-w-0 flex-1 truncate text-[15px] font-semibold"
          title={title}
        >
          {title || "New chat"}
        </h1>
        <button
          type="button"
          aria-label="History"
          title="Session history"
          data-testid="chat-header-history"
          onClick={() => navigate("/history")}
        >
          <ClockIcon aria-hidden="true" />
        </button>
        <button
          type="button"
          aria-label="Dashboard"
          title="Workbench dashboard"
          data-testid="chat-header-dashboard"
          onClick={() => navigate(ROUTES.DASHBOARD)}
        >
          <Squares2X2Icon aria-hidden="true" />
        </button>
        <button
          type="button"
          aria-label="New chat"
          data-testid="chat-header-new"
          disabled={isStreaming || toolBusy}
          onClick={() => void startNewChat()}
        >
          <PlusIcon aria-hidden="true" /> New
        </button>
      </div>
      <nav aria-label="Task views">
        {(
          [
            [
              "Task",
              ChatBubbleLeftRightIcon,
              "text-[#6a4fe0] dark:text-[#b4a0ff]",
            ],
            ["Review", DocumentCheckIcon, "text-[#1f9d63] dark:text-[#55dfae]"],
            ["Context", CircleStackIcon, "text-[#0f8fa8] dark:text-[#56d4f5]"],
            ["Agents", UserGroupIcon, "text-[#d0603a] dark:text-[#ffab76]"],
          ] as const
        ).map(([name, Icon, color]) => (
          <button
            key={name}
            type="button"
            aria-pressed={panel === name}
            aria-label={
              name === "Review" && pendingFiles > 0
                ? `Review ${pendingFiles}`
                : undefined
            }
            onClick={() => onSelect(name)}
          >
            <Icon aria-hidden="true" className={color} />
            {name}
            {name === "Review" && pendingFiles > 0 && (
              <span>{pendingFiles}</span>
            )}
          </button>
        ))}
      </nav>
    </header>
  );
}

function fallbackRender({ error, resetErrorBoundary }: any) {
  // Call resetErrorBoundary() to reset the error boundary and retry the render.

  return (
    <div
      role="alert"
      className="px-2"
      style={{ backgroundColor: vscBackground }}
    >
      <p>Something went wrong:</p>
      <pre style={{ color: "red" }}>{error.message}</pre>
      <pre style={{ color: lightGray }}>{error.stack}</pre>

      <div className="text-center">
        <Button onClick={resetErrorBoundary}>Restart</Button>
      </div>
    </div>
  );
}

export function Chat() {
  const dispatch = useAppDispatch();
  const ideMessenger = useContext(IdeMessengerContext);
  const reduxStore = useStore<RootState>();
  const onboardingCard = useOnboardingCard();
  const showSessionTabs = useAppSelector(
    (store) => store.config.config.ui?.showSessionTabs,
  );
  const isStreaming = useAppSelector((state) => state.session.isStreaming);
  const desktop = isDesktopShell();
  const inSettings = useLocation().pathname === ROUTES.CONFIG;
  const [stepsOpen] = useState<(boolean | undefined)[]>([]);
  const mainTextInputRef = useRef<HTMLInputElement>(null);
  const stepsDivRef = useRef<HTMLDivElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  const history = useAppSelector((state) => state.session.history);
  const showChatScrollbar = useAppSelector(
    (state) => state.config.config.ui?.showChatScrollbar,
  );
  const codeToEdit = useAppSelector((state) => state.editModeState.codeToEdit);
  const isInEdit = useAppSelector((store) => store.session.isInEdit);
  const [panel, setPanel] = useState<TaskPanel>("Task");

  const lastSessionId = useAppSelector((state) => state.session.lastSessionId);
  const hasDismissedExploreDialog = useAppSelector(
    (state) => state.ui.hasDismissedExploreDialog,
  );
  const jetbrains = useMemo(() => {
    return isJetBrains();
  }, []);

  useAutoScroll(stepsDivRef, history);

  const currentSessionId = useAppSelector((state) => state.session.id);
  useEffect(() => {
    setPanel("Task");
  }, [currentSessionId, isInEdit]);
  const currentSessionTitle = useAppSelector((state) => state.session.title);
  const currentSessionMode = useAppSelector((state) => state.session.mode);
  const currentPlan = useAppSelector((state) => state.session.plan);
  const composerDraft = useAppSelector((state) => state.session.composerDraft);
  const pending = useAppSelector(selectDoneApplyStates);
  const pendingFiles = new Set(pending.map((state) => state.filepath)).size;
  const previousPending = useRef(0);
  useEffect(() => {
    const needsReview = previousPending.current === 0 && pendingFiles > 0;
    previousPending.current = pendingFiles;
    if (
      needsReview &&
      desktop &&
      panel === "Task" &&
      !isInEdit &&
      !inSettings &&
      !hasComposerDraft(composerDraft) &&
      !document.activeElement?.matches("input, textarea") &&
      !stepsDivRef.current?.contains(document.activeElement)
    ) {
      setPanel("Review");
    }
  }, [desktop, panel, pendingFiles, isInEdit, inSettings, composerDraft]);

  // Save incrementally while a response is streaming. The short debounce keeps
  // disk writes bounded while preserving recent messages/context on reload.
  useEffect(() => {
    if (history.length === 0 && !hasComposerDraft(composerDraft)) {
      return;
    }
    const timeout = setTimeout(() => {
      void dispatch(autosaveCurrentSession())
        .unwrap()
        .catch((error) => {
          console.error("Failed to autosave chat session", error);
        });
    }, 1500);
    return () => clearTimeout(timeout);
  }, [
    dispatch,
    history,
    currentSessionId,
    currentSessionTitle,
    currentSessionMode,
    currentPlan,
    composerDraft,
  ]);

  useEffect(() => {
    if (inSettings) return;
    // Cmd + Backspace to delete current step
    const listener = (e: KeyboardEvent) => {
      if (
        e.key === "Backspace" &&
        (jetbrains ? e.altKey : isMetaEquivalentKeyPressed(e)) &&
        !e.shiftKey
      ) {
        void dispatch(cancelStream());
      }
    };
    window.addEventListener("keydown", listener);

    return () => {
      window.removeEventListener("keydown", listener);
    };
  }, [dispatch, inSettings, jetbrains]);

  const [pendingSend, setPendingSend] = useState<{
    editorState: JSONContent;
    modifiers: InputModifiers;
    index?: number;
    editorToClearOnSend?: Editor;
  } | null>(null);
  const selectedChatModel = useAppSelector(selectSelectedChatModel);
  const showDialog = useAppSelector((state) => state.ui.showDialog);
  // Submissions made while a modal (e.g. Context X-Ray) is open are queued
  // and flushed concatenated on close, instead of sending invisibly behind
  // the modal or racing several stream thunks.
  const modalQueuedSendsRef = useRef<
    { editorState: JSONContent; modifiers: InputModifiers }[]
  >([]);

  const { widget, highlights } = useFindWidget(
    stepsDivRef,
    tabsRef,
    isStreaming,
  );

  const sendInput = useCallback(
    async (
      editorState: JSONContent,
      modifiers: InputModifiers,
      index?: number,
      editorToClearOnSend?: Editor,
    ) => {
      const stateSnapshot = reduxStore.getState();
      const latestPendingApplyStates = selectDoneApplyStates(stateSnapshot);
      if (
        desktop &&
        !stateSnapshot.session.isInEdit &&
        latestPendingApplyStates.length
      ) {
        setPanel("Review");
        return;
      }
      if (
        stateSnapshot.ui.showDialog &&
        index === undefined &&
        !stateSnapshot.session.isInEdit
      ) {
        modalQueuedSendsRef.current.push({ editorState, modifiers });
        editorToClearOnSend?.commands.clearContent();
        return;
      }
      const latestPendingToolCalls = selectPendingToolCalls(stateSnapshot);
      const isCurrentlyInEdit = stateSnapshot.session.isInEdit;
      const codeToEditSnapshot = stateSnapshot.editModeState.codeToEdit;
      const selectedModelByRole =
        stateSnapshot.config.config.selectedModelByRole;
      const currentMode = stateSnapshot.session.mode;

      // Cancel all pending tool calls
      latestPendingToolCalls.forEach((toolCallState) => {
        dispatch(
          cancelToolCall({
            toolCallId: toolCallState.toolCallId,
          }),
        );
      });

      // Reject all pending apply states
      latestPendingApplyStates.forEach((applyState) => {
        if (applyState.status !== "closed") {
          ideMessenger.post("rejectDiff", applyState);
        }
      });
      const model = isCurrentlyInEdit
        ? (selectedModelByRole.edit ?? selectedModelByRole.chat)
        : selectedModelByRole.chat;

      if (!model) {
        setPendingSend({ editorState, modifiers, index, editorToClearOnSend });
        return;
      }

      if (isCurrentlyInEdit && codeToEditSnapshot.length === 0) {
        return;
      }

      if (isCurrentlyInEdit) {
        await dispatch(
          streamEditThunk({
            editorState,
            codeToEdit: codeToEditSnapshot,
          }),
        );
      } else {
        if (editorToClearOnSend) {
          editorToClearOnSend.commands.clearContent();
        }
        await dispatch(streamResponseThunk({ editorState, modifiers, index }));
      }

      // Increment localstorage counter for popup
      const currentCount = getLocalStorage("mainTextEntryCounter");
      if (currentCount) {
        setLocalStorage("mainTextEntryCounter", currentCount + 1);
        if (currentCount === 300) {
          dispatch(setDialogMessage(<FeedbackDialog />));
          dispatch(setShowDialog(true));
        }
      } else {
        setLocalStorage("mainTextEntryCounter", 1);
      }
    },
    [desktop, dispatch, ideMessenger, reduxStore],
  );

  useEffect(() => {
    if (showDialog || modalQueuedSendsRef.current.length === 0) {
      return;
    }
    const queued = modalQueuedSendsRef.current;
    modalQueuedSendsRef.current = [];

    // Keep each submission's modifiers intact. Sending them sequentially
    // also prevents multiple stream thunks from racing over chat history.
    void (async () => {
      for (const entry of queued) {
        await sendInput(entry.editorState, entry.modifiers);
      }
    })().catch((error) => {
      console.error("Failed to flush queued chat submissions", error);
    });
  }, [showDialog, sendInput]);

  useEffect(() => {
    if (pendingSend && selectedChatModel) {
      setPendingSend(null);
      sendInput(
        pendingSend.editorState,
        pendingSend.modifiers,
        pendingSend.index,
        pendingSend.editorToClearOnSend,
      );
    }
  }, [pendingSend, selectedChatModel, sendInput]);

  useWebviewListener(
    "newSession",
    async () => {
      // unwrapResult(response) // errors if session creation failed
      mainTextInputRef.current?.focus?.();
    },
    [mainTextInputRef],
  );

  // Handle partial tool call output for streaming updates
  useWebviewListener(
    "toolCallPartialOutput",
    async (data) => {
      // Update tool call output in Redux store
      dispatch(
        updateToolCallOutput({
          toolCallId: data.toolCallId,
          contextItems: data.contextItems,
        }),
      );
    },
    [dispatch],
  );

  const isLastUserInput = useCallback(
    (index: number): boolean => {
      return !history
        .slice(index + 1)
        .some((entry) => entry.message.role === "user");
    },
    [history],
  );

  const renderChatHistoryItem = useCallback(
    (item: ChatHistoryItemWithMessageId, index: number) => {
      const {
        message,
        editorState,
        contextItems,
        appliedRules,
        toolCallStates,
      } = item;

      // Calculate once for the entire function
      const latestSummaryIndex = findLatestSummaryIndex(history);
      const isBeforeLatestSummary =
        latestSummaryIndex !== -1 && index < latestSummaryIndex;

      if (message.role === "user") {
        const input = (
          <ContinueInputBox
            onEnter={(editorState, modifiers) =>
              sendInput(editorState, modifiers, index)
            }
            isLastUserInput={isLastUserInput(index)}
            isMainInput={false}
            editorState={editorState ?? item.message.content}
            contextItems={contextItems}
            appliedRules={appliedRules}
            inputId={message.id}
            bubble={desktop}
          />
        );
        return desktop ? (
          <div data-testid="user-bubble" className="ml-auto w-fit max-w-[80%]">
            {input}
          </div>
        ) : (
          input
        );
      }

      if (message.role === "tool") {
        return null;
      }

      if (message.role === "assistant") {
        return (
          <>
            {/* Always render assistant content through normal path */}
            <div className="thread-message">
              <TimelineItem
                item={item}
                iconElement={
                  <ChatBubbleOvalLeftIcon width="16px" height="16px" />
                }
                open={
                  typeof stepsOpen[index] === "undefined"
                    ? true
                    : stepsOpen[index]!
                }
                onToggle={() => {}}
              >
                <StepContainer
                  index={index}
                  isLast={index === history.length - 1}
                  item={item}
                  latestSummaryIndex={latestSummaryIndex}
                />
              </TimelineItem>
            </div>

            {toolCallStates && (
              <ToolCallDiv
                toolCallStates={toolCallStates}
                historyIndex={index}
              />
            )}
          </>
        );
      }

      if (message.role === "thinking") {
        const thinkingContent = renderChatMessage(message);
        if (!thinkingContent?.trim()) {
          return null;
        }
        return (
          <div className={isBeforeLatestSummary ? "opacity-50" : ""}>
            <ThinkingBlockPeek
              content={thinkingContent}
              redactedThinking={message.redactedThinking}
              index={index}
              prevItem={index > 0 ? history[index - 1] : null}
              inProgress={index === history.length - 1 && isStreaming}
              signature={message.signature}
            />
          </div>
        );
      }

      // Default case - regular assistant message
      return (
        <div className="thread-message">
          <TimelineItem
            item={item}
            iconElement={<ChatBubbleOvalLeftIcon width="16px" height="16px" />}
            open={
              typeof stepsOpen[index] === "undefined" ? true : stepsOpen[index]!
            }
            onToggle={() => {}}
          >
            <StepContainer
              index={index}
              isLast={index === history.length - 1}
              item={item}
              latestSummaryIndex={latestSummaryIndex}
            />
          </TimelineItem>
        </div>
      );
    },
    [sendInput, isLastUserInput, history, stepsOpen, isStreaming, desktop],
  );

  const showScrollbar = showChatScrollbar ?? window.innerHeight > 5000;

  return (
    <>
      {desktop && !isInEdit && (
        <DesktopChatHeader
          panel={panel}
          onSelect={setPanel}
          pendingFiles={pendingFiles}
        />
      )}
      {!desktop && showSessionTabs !== false && !isInEdit && (
        <TabBar ref={tabsRef} />
      )}
      {!isInEdit && panel === "Task" && <PlanPanel />}
      {!desktop && !isInEdit && <ChangesPanel />}
      {panel === "Task" && widget}
      {panel === "Review" && <ChangesPanel variant="aside" />}
      {panel === "Context" && (
        <div className="thin-scrollbar min-h-0 flex-1 overflow-auto">
          <ContextXrayDialog />
        </div>
      )}

      <StepsDiv
        ref={stepsDivRef}
        hidden={panel !== "Task"}
        className={`pt-[8px] ${showScrollbar ? "thin-scrollbar" : "no-scrollbar"} ${desktop || history.length > 0 ? "min-h-0 flex-1 overflow-y-scroll" : "shrink-0"}`}
      >
        <DeprecationBanner dismissable={true} />
        <WorkspaceSwitchNotice />
        {desktop && history.length === 0 && (
          <EmptyChatBody showOnboardingCard={onboardingCard.show} />
        )}
        {highlights}
        {(() => {
          const visible = history.filter(
            (item) => item.message.role !== "system",
          );
          const last = visible[visible.length - 1];
          // Design page 1: Edited card sits between tool rows and the
          // final assistant reply, not below it.
          const editedBeforeLast =
            desktop &&
            last?.message.role === "assistant" &&
            !last.toolCallStates?.length;
          return (
            <>
              {visible.map((item, index: number) => (
                <div key={item.message.id}>
                  {editedBeforeLast && index === visible.length - 1 && (
                    <EditedFilesCard onReview={() => setPanel("Review")} />
                  )}
                  <div
                    style={{
                      minHeight: index === history.length - 1 ? "200px" : 0,
                    }}
                  >
                    <ErrorBoundary
                      FallbackComponent={fallbackRender}
                      onReset={() => {
                        dispatch(newSession());
                      }}
                    >
                      {renderChatHistoryItem(item, index)}
                    </ErrorBoundary>
                    {index === history.length - 1 && <InlineErrorMessage />}
                  </div>
                </div>
              ))}
              {desktop && !editedBeforeLast && (
                <EditedFilesCard onReview={() => setPanel("Review")} />
              )}
            </>
          );
        })()}
      </StepsDiv>
      {desktop && (
        <div
          className={
            panel === "Agents"
              ? "thin-scrollbar min-h-0 flex-1 overflow-auto p-2"
              : "thin-scrollbar max-h-[25vh] overflow-auto"
          }
        >
          <SubagentPanel key={currentSessionId} expanded={panel === "Agents"} />
        </div>
      )}
      <div className="relative mx-auto w-full max-w-[808px] shrink-0">
        {!desktop && <SubagentPanel key={currentSessionId} />}
        {desktop && !isInEdit && panel !== "Review" && pendingFiles > 0 && (
          <div role="status" className="px-3 py-1">
            <button
              type="button"
              className="w-full cursor-pointer rounded border border-solid border-vsc-input-border bg-vsc-input-background px-3 py-2 text-sm font-medium text-foreground hover:underline"
              onClick={() => setPanel("Review")}
            >
              Review {pendingFiles} pending{" "}
              {pendingFiles === 1 ? "file" : "files"}
            </button>
          </div>
        )}
        {desktop && !isInEdit && <ToolRail />}
        <AgentActivityBar waitingForModel={!!pendingSend} />
        <ContinueInputBox
          isMainInput
          editorState={composerDraft}
          isLastUserInput={false}
          onEnter={(editorState, modifiers, editor) => {
            setPanel("Task");
            return sendInput(editorState, modifiers, undefined, editor);
          }}
          inputId={MAIN_EDITOR_INPUT_ID}
        />

        <div
          style={{
            pointerEvents: isStreaming ? "none" : "auto",
          }}
        >
          <div className="flex flex-row items-center justify-between pb-1 pl-0.5 pr-2">
            <div className="hidden xs:inline">
              {history.length === 0 && lastSessionId && !isInEdit && (
                <NewSessionButton
                  onClick={async () => {
                    await dispatch(loadLastSession());
                  }}
                  className="flex items-center gap-2"
                >
                  <ArrowLeftIcon className="h-3 w-3" />
                  <span className="text-xs">Last Session</span>
                </NewSessionButton>
              )}
            </div>
          </div>
          <FatalErrorIndicator />
          {!hasDismissedExploreDialog && <ExploreDialogWatcher />}
          {!desktop && history.length === 0 && (
            <EmptyChatBody showOnboardingCard={onboardingCard.show} />
          )}
        </div>
      </div>
    </>
  );
}
