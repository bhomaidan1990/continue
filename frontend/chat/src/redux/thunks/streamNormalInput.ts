import { createAsyncThunk, unwrapResult } from "@reduxjs/toolkit";
import { v4 as uuidv4 } from "uuid";
import {
  LLMFullCompletionOptions,
  ModelDescription,
  Tool,
} from "@continuedev/shared";
import {
  classifyToolRisk,
  sanitizePermissionMode,
} from "@continuedev/shared/tools/permissions/permissionModes";
import { getRuleId } from "@continuedev/shared/llm/rules/getSystemMessageWithRules";
import { ToCoreProtocol } from "@continuedev/shared/protocol";
import {
  BUILT_IN_GROUP_NAME,
  BuiltInToolNames,
} from "@continuedev/shared/tools/builtIn";
import { normalizeToMessageParts } from "@continuedev/shared/util/messageContent";
import { isDelegatedTurn, isEditTool } from "../../util/toolCallState";
import { selectActiveTools } from "../selectors/selectActiveTools";
import { selectSelectedChatModel } from "../slices/configSlice";
import {
  abortStream,
  addPromptCompletionPair,
  errorToolCall,
  setActive,
  setAppliedRulesAtIndex,
  setContextBreakdown,
  setContextPercentage,
  setInactive,
  setInlineErrorMessage,
  setIsPruned,
  setToolGenerated,
  streamUpdate,
} from "../slices/sessionSlice";
import { ThunkApiType } from "../store";
import { constructMessages } from "../util/constructMessages";

import { modelSupportsNativeTools } from "@continuedev/shared/llm/toolSupport";
import { applyToolOverrides } from "@continuedev/shared/tools/applyToolOverrides";
import { addSystemMessageToolsToSystemMessage } from "@continuedev/shared/tools/systemMessageTools/buildToolsSystemMessage";
import { interceptSystemToolCalls } from "@continuedev/shared/tools/systemMessageTools/interceptSystemToolCalls";
import { SystemMessageToolCodeblocksFramework } from "@continuedev/shared/tools/systemMessageTools/toolCodeblocks";

import {
  selectCurrentToolCalls,
  selectPendingToolCalls,
} from "../selectors/selectToolCalls";
import { getBaseSystemMessage } from "../util/getBaseSystemMessage";
import { callToolById } from "./callToolById";
import { evaluateToolPolicies } from "./evaluateToolPolicies";
import { preprocessToolCalls } from "./preprocessToolCallArgs";
import { streamResponseAfterToolCall } from "./streamResponseAfterToolCall";

function isLeadTool(tool: Tool) {
  const name = tool.function.name;
  return (
    !tool.uri &&
    (name === BuiltInToolNames.Delegate ||
      isEditTool(name) ||
      (tool.readonly && classifyToolRisk(name) === "read"))
  );
}

/**
 * Builds completion options with reasoning configuration based on session state and model capabilities.
 *
 * @param baseOptions - Base completion options to extend
 * @param hasReasoningEnabled - Whether reasoning is enabled in the session
 * @param model - The selected model with provider and completion options
 * @returns Completion options with reasoning configuration
 */
function buildReasoningCompletionOptions(
  baseOptions: LLMFullCompletionOptions,
  hasReasoningEnabled: boolean | undefined,
  model: ModelDescription,
): LLMFullCompletionOptions {
  if (hasReasoningEnabled === undefined) {
    return baseOptions;
  }

  const reasoningOptions: LLMFullCompletionOptions = {
    ...baseOptions,
    reasoning: !!hasReasoningEnabled,
  };

  // Add reasoning budget tokens if reasoning is enabled and provider supports it
  if (hasReasoningEnabled && model.underlyingProviderName !== "ollama") {
    // Ollama doesn't support limiting reasoning tokens at this point
    reasoningOptions.reasoningBudgetTokens =
      model.completionOptions?.reasoningBudgetTokens ?? 2048;
  }

  return reasoningOptions;
}

export const streamNormalInput = createAsyncThunk<
  void,
  {
    legacySlashCommandData?: ToCoreProtocol["llm/streamChat"][0]["legacySlashCommandData"];
    composerText?: string;
    depth?: number;
  },
  ThunkApiType
>(
  "chat/streamNormalInput",
  async (
    { legacySlashCommandData, composerText, depth = 0 },
    { dispatch, extra, getState },
  ) => {
    if (import.meta.env.MODE === "test" && depth > 50) {
      const message = `Max stream depth of ${50} reached in test`;
      console.error(message, JSON.stringify(getState(), null, 2));
      throw new Error(message);
    }
    const state = getState();
    const selectedChatModel = selectSelectedChatModel(state);

    if (!selectedChatModel) {
      throw new Error("No chat model selected");
    }

    // Get tools and apply model-level overrides (disabled, description, etc.)
    let activeTools = selectActiveTools(state);
    if (selectedChatModel.toolOverrides?.length) {
      const { tools: overriddenTools, errors } = applyToolOverrides(
        activeTools,
        selectedChatModel.toolOverrides,
      );
      activeTools = overriddenTools;
      for (const error of errors) {
        if (!error.fatal) {
          console.warn(`Tool override warning: ${error.message}`);
        }
      }
    }
    if (isDelegatedTurn(state.session.history)) {
      activeTools = activeTools.filter(isLeadTool);
    }

    // Use the centralized selector to determine if system message tools should be used
    const useNativeTools = state.config.config.experimental
      ?.onlyUseSystemMessageTools
      ? false
      : modelSupportsNativeTools(selectedChatModel);
    const systemToolsFramework = !useNativeTools
      ? new SystemMessageToolCodeblocksFramework()
      : undefined;

    // Construct completion options
    let completionOptions: LLMFullCompletionOptions = {};
    if (useNativeTools && activeTools.length > 0) {
      completionOptions = {
        tools: activeTools,
      };
    }

    completionOptions = buildReasoningCompletionOptions(
      completionOptions,
      state.session.hasReasoningEnabled,
      selectedChatModel,
    );

    // Construct messages (excluding system message)
    const baseSystemMessage = getBaseSystemMessage(
      state.session.mode,
      selectedChatModel,
      activeTools,
    );

    const systemMessage = systemToolsFramework
      ? addSystemMessageToolsToSystemMessage(
          systemToolsFramework,
          baseSystemMessage,
          activeTools,
        )
      : baseSystemMessage;

    const withoutMessageIds = state.session.history.map((item) => {
      const { id, ...messageWithoutId } = item.message;
      return { ...item, message: messageWithoutId };
    });

    const { messages, appliedRules, appliedRuleIndex } = constructMessages(
      withoutMessageIds,
      systemMessage,
      state.config.config.rules,
      state.ui.ruleSettings,
      systemToolsFramework,
    );

    const input = withoutMessageIds.findLast(
      (item) => item.message.role === "user",
    );
    const parts =
      input && !input.contextItems.length
        ? normalizeToMessageParts(input.message)
        : [];
    const question =
      parts.length === 1 && parts[0].type === "text" ? parts[0].text : "";
    const listWorkspace =
      !legacySlashCommandData &&
      activeTools.some(
        (tool) => tool.function.name === BuiltInToolNames.LSTool,
      ) &&
      /^(?:please )?(?:show|list)(?: me)? (?:the )?(?:files and folders|files and directories|(?:file|folder|directory) tree)(?: here| in (?:this|the) (?:repo(?:sitory)?|workspace|project))?[?.!]?$/i.test(
        question.trim(),
      );
    if (listWorkspace && depth > 0) {
      const [listing] = selectCurrentToolCalls(state);
      if (
        listing?.toolCall.function.name === BuiltInToolNames.LSTool &&
        listing.status === "done" &&
        listing.output?.length
      ) {
        const entries = listing.output.map((item) => item.content).join("\n");
        dispatch(
          streamUpdate([
            {
              role: "assistant",
              content: `Workspace files and folders:\n\n${entries.replace(/^/gm, "    ")}`,
            },
          ]),
        );
        dispatch(setInactive());
        return;
      }
    }
    if (
      !legacySlashCommandData &&
      /\b(today|yesterday|tonight|tomorrow|last night|latest|currently|recent|right now|search the web)\b/i.test(
        question,
      ) &&
      !/\b(offline|without|do not|don't|no web|local|workspace|repo|codebase|files?|folders?|commits?)\b/i.test(
        question,
      ) &&
      activeTools.some(
        (tool) => tool.function.name === BuiltInToolNames.SearchWeb,
      )
    ) {
      const latest = messages.at(-1);
      if (depth === 0 && latest?.role === "user") {
        latest.content = [
          ...normalizeToMessageParts(latest),
          {
            type: "text",
            text: "\nFor time-sensitive public facts, use the search_web tool now. Do not send private data or local queries. Resolve relative dates to calendar dates in your query.",
          },
        ];
      } else if (
        depth > 0 &&
        selectCurrentToolCalls(state).some(
          (call) =>
            call.status === "done" &&
            call.toolCall.function.name === BuiltInToolNames.SearchWeb,
        )
      ) {
        messages.push({
          role: "user",
          content:
            "Answer the original question using the web results. For a broad request, give a short sample of distinct examples from a single relevant source. Cite its URL. Preserve names exactly and omit unrequested details and categories.",
        });
      }
    }

    // TODO parallel tool calls will cause issues with this
    // because there will be multiple tool messages, so which one should have applied rules?
    dispatch(
      setAppliedRulesAtIndex({
        index: appliedRuleIndex,
        appliedRules: appliedRules,
      }),
    );

    dispatch(setActive());
    dispatch(setInlineErrorMessage(undefined));

    const precompiledRes = await extra.ideMessenger.request("llm/compileChat", {
      messages,
      options: completionOptions,
      ...(composerText ? { composerText } : {}),
    });

    const current = getState().session;
    if (
      current.id !== state.session.id ||
      current.streamAborter !== state.session.streamAborter ||
      state.session.streamAborter.signal.aborted
    ) {
      return;
    }

    if (precompiledRes.status === "error") {
      if (precompiledRes.error.includes("Not enough context")) {
        dispatch(setInlineErrorMessage("out-of-context"));
        dispatch(setInactive());
        return;
      } else {
        throw new Error(precompiledRes.error);
      }
    }

    const { compiledChatMessages, didPrune, contextPercentage, breakdown } =
      precompiledRes.content;

    dispatch(setIsPruned(didPrune));
    dispatch(setContextPercentage(contextPercentage));
    dispatch(setContextBreakdown(breakdown));

    const start = Date.now();
    const streamAborter = state.session.streamAborter;
    try {
      let gen = extra.ideMessenger.llmStreamChat(
        {
          completionOptions,
          title: selectedChatModel.title,
          messages: compiledChatMessages,
          ...(composerText ? { composerText } : {}),
          legacySlashCommandData,
          messageOptions: { precompiled: true },
        },
        streamAborter.signal,
      );
      if (systemToolsFramework && activeTools.length > 0) {
        gen = interceptSystemToolCalls(
          gen,
          streamAborter,
          systemToolsFramework,
        );
      }

      const requestListing = listWorkspace && depth === 0;
      if (requestListing) {
        dispatch(
          streamUpdate([
            {
              role: "assistant",
              content: "",
              toolCalls: [
                {
                  id: uuidv4(),
                  type: "function",
                  function: {
                    name: BuiltInToolNames.LSTool,
                    arguments: JSON.stringify({
                      dirPath: ".",
                      recursive: /\btree\b/i.test(question),
                    }),
                  },
                },
              ],
            },
          ]),
        );
      }
      let next = requestListing ? undefined : await gen.next();
      while (next && !next.done) {
        if (!getState().session.isStreaming) {
          dispatch(abortStream());
          break;
        }

        dispatch(streamUpdate(next.value));
        next = await gen.next();
      }

      // Attach prompt log and end thinking for reasoning models
      if (next?.done && next.value) {
        dispatch(addPromptCompletionPair([next.value]));

        try {
          extra.ideMessenger.post("devdata/log", {
            name: "chatInteraction",
            data: {
              prompt: next.value.prompt,
              completion: next.value.completion,
              modelProvider: selectedChatModel.underlyingProviderName,
              modelName: selectedChatModel.title,
              modelTitle: selectedChatModel.title,
              sessionId: state.session.id,
              ...(!!activeTools.length && {
                tools: activeTools.map((tool) => tool.function.name),
              }),
              ...(appliedRules.length > 0 && {
                rules: appliedRules.map((rule) => ({
                  id: getRuleId(rule),
                  slug: rule.slug,
                })),
              }),
            },
          });
        } catch (e) {
          console.error("Failed to send dev data interaction log", e);
        }
      }
    } catch (e) {
      const toolCallsToCancel = selectCurrentToolCalls(getState());
      if (
        toolCallsToCancel.length > 0 &&
        e instanceof Error &&
        e.message.toLowerCase().includes("premature close")
      ) {
        for (const tc of toolCallsToCancel) {
          dispatch(
            errorToolCall({
              toolCallId: tc.toolCallId,
              output: [
                {
                  name: "Tool Call Error",
                  description: "Premature Close",
                  content: `"Premature Close" error: this tool call was aborted mid-stream because the arguments took too long to stream or there were network issues. Please re-attempt by breaking the operation into smaller chunks or trying something else`,
                  icon: "problems",
                },
              ],
            }),
          );
        }
      } else {
        throw e;
      }
    }

    // Tool call sequence:
    // 1. Mark generating tool calls as generated
    const state1 = getState();
    if (streamAborter.signal.aborted || !state1.session.isStreaming) {
      return;
    }
    const originalToolCalls = selectCurrentToolCalls(state1);
    const generatingCalls = originalToolCalls.filter(
      (tc) => tc.status === "generating",
    );
    for (const { toolCallId } of generatingCalls) {
      dispatch(
        setToolGenerated({
          toolCallId,
          tools: state1.config.config.tools,
        }),
      );
    }

    // 2. Pre-process args to catch invalid args before checking policies
    const state2 = getState();
    if (streamAborter.signal.aborted || !state2.session.isStreaming) {
      return;
    }
    const generatedCalls2 = selectPendingToolCalls(state2);
    await preprocessToolCalls(dispatch, extra.ideMessenger, generatedCalls2);

    // 3. Security check: evaluate updated policies based on args
    const state3 = getState();
    if (streamAborter.signal.aborted || !state3.session.isStreaming) {
      return;
    }
    const generatedCalls3 = selectPendingToolCalls(state3);
    if (
      originalToolCalls.some(
        (call) => call.toolCall.function.name === BuiltInToolNames.Delegate,
      )
    ) {
      activeTools = activeTools.filter(
        (tool) => isLeadTool(tool) && !isEditTool(tool.function.name),
      );
    }
    const toolPolicies = state3.ui.toolSettings;
    const policies = await evaluateToolPolicies(
      dispatch,
      extra.ideMessenger,
      activeTools,
      generatedCalls3,
      toolPolicies,
      state3.config.config.tools,
      state3.ui.toolGroupSettings,
      state3.session.mode ?? "agent",
      state3.ui.approvedToolDefinitions,
      {
        mode: sanitizePermissionMode(state3.ui.permissionMode),
        rules: state3.ui.permissionRules ?? [],
        autonomousOptedIn:
          state3.ui.autonomousOptInSessionId !== null &&
          state3.ui.autonomousOptInSessionId === state3.session.id,
        sessionId: state3.session.id,
      },
    );
    const autoApprovedPolicies = policies.filter(
      ({ policy }) => policy === "allowedWithoutPermission",
    );
    const needsApprovalPolicies = policies.filter(
      ({ policy }) => policy === "allowedWithPermission",
    );

    // 4. Execute remaining tool calls
    if (originalToolCalls.length === 0) {
      dispatch(setInactive());
    } else if (needsApprovalPolicies.length > 0) {
      const builtInReadonlyAutoApproved = autoApprovedPolicies.filter(
        ({ toolCallState }) =>
          toolCallState.tool?.group === BUILT_IN_GROUP_NAME &&
          toolCallState.tool?.readonly,
      );

      if (builtInReadonlyAutoApproved.length > 0) {
        const state4 = getState();
        if (streamAborter.signal.aborted || !state4.session.isStreaming) {
          return;
        }
        await Promise.all(
          builtInReadonlyAutoApproved.map(async ({ toolCallState }) => {
            unwrapResult(
              await dispatch(
                callToolById({
                  toolCallId: toolCallState.toolCallId,
                  isAutoApproved: true,
                  depth: depth + 1,
                }),
              ),
            );
          }),
        );
      }

      dispatch(setInactive());
    } else {
      // auto stream cases increase thunk depth by 1 for debugging
      const state4 = getState();
      if (streamAborter.signal.aborted || !state4.session.isStreaming) {
        return;
      }
      if (autoApprovedPolicies.length > 0) {
        await Promise.all(
          autoApprovedPolicies.map(async ({ toolCallState }) => {
            unwrapResult(
              await dispatch(
                callToolById({
                  toolCallId: toolCallState.toolCallId,
                  isAutoApproved: true,
                  depth: depth + 1,
                }),
              ),
            );
          }),
        );
      } else {
        for (const { toolCallId } of originalToolCalls) {
          unwrapResult(
            await dispatch(
              streamResponseAfterToolCall({
                toolCallId,
                depth: depth + 1,
              }),
            ),
          );
        }
      }
    }
  },
);
