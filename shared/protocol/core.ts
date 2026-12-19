import type {
  BlockType,
  ConfigResult,
  DevDataLogEvent,
  ModelRole,
} from "../config/yaml-schema/browser";
import type { ToolPolicy } from "../tools/terminalSecurity";

import type {
  AutocompleteCodeSnippet,
  AutocompleteInput,
  RecentlyEditedRange,
} from "../contracts/autocomplete";
import type {
  AddCustomProviderModelInput,
  AddCustomProviderModelResult,
  CustomProviderIdentity,
  CustomProviderModelInfo,
  CustomProviderTestResult,
  RemoveCustomProviderModelResult,
  UpdateCustomProviderModelInput,
  UpdateCustomProviderModelResult,
} from "../contracts/customProvider";
import type { ProviderModelUsage } from "../contracts/providerUsage";
import type { SharedConfigSchema } from "../config/sharedConfig";
import type {
  GlobalContextModelSelections,
  ProfileDescription,
} from "../contracts/profile";

import type { McpServerInput } from "../context/mcp/mcpServerInput";
import type { McpServerScope, McpServerUpdateResult } from "../contracts/mcp";
import type {
  BaseSessionMetadata,
  BrowserSerializedContinueConfig,
  ManagedMcpServer,
  ChatMessage,
  CompiledMessagesResult,
  CompleteOnboardingPayload,
  ContextItem,
  ContextItemWithId,
  ContextSubmenuItem,
  DiffLine,
  DocsIndexingDetails,
  ExperimentalModelRoles,
  FileSymbolMap,
  IdeSettings,
  LLMFullCompletionOptions,
  McpUiState,
  MessageModes,
  MessageOption,
  ModelDescription,
  PromptLog,
  RangeInFile,
  SerializedContinueConfig,
  Session,
  SiteIndexingConfig,
  SlashCommandDescWithSource,
  StreamDiffLinesPayload,
  SubagentCardRecord,
  ToolCall,
} from "../index";
import type { MemoryFact, MemoryScope } from "../contracts/memory";
import type {
  AuditAppendInput,
  AuditListResult,
  DurableAuditEntry,
} from "../contracts/audit";
import type {
  SessionExportFormat,
  SessionLike,
  SessionSearchResult,
} from "../contracts/history";
import type { NextEditOutcome, ProcessedItem } from "../contracts/nextEdit";
import type {
  CreateScheduleInput,
  Schedule,
  ScheduleRun,
  SchedulerState,
} from "../scheduler/types";
import type { Recipe, RecipeListResult, RecipeSource } from "../recipes/types";
import type { ContinueErrorReason } from "../util/errors";
import type { FleetEvent } from "../fleet/events";
import type {
  ImageRenameStartInput,
  ImageRenameStatus,
} from "../imageRename/types";
import type {
  IntegrationCandidate,
  WorkerIntegration,
} from "../fleet/integration";
import type { FleetRecoverySummary } from "../fleet/recovery";
import type { FleetRecipeListResult, FleetRecipeSource } from "../fleet/recipe";
import type {
  FleetRun,
  SteeringInstruction,
  WorkerRecord,
} from "../fleet/types";

export enum OnboardingModes {
  API_KEY = "API Key",
  LOCAL = "Local",
}

export interface ListHistoryOptions {
  offset?: number;
  limit?: number;
  workspaceDirectory?: string;
}

export type ToCoreFromIdeOrWebviewProtocol = {
  // Special
  ping: [string, string];
  abort: [undefined, void];
  cancelApply: [undefined, void];

  // History
  "history/list": [ListHistoryOptions, BaseSessionMetadata[]];
  "history/delete": [{ id: string }, void];
  "history/load": [{ id: string }, Session];
  "history/save": [Session, void];
  "history/share": [{ id: string; outputDir?: string }, void];
  "history/clear": [undefined, void];
  "history/search": [{ query: string; limit?: number }, SessionSearchResult[]];
  "history/export": [
    { id: string; format: SessionExportFormat },
    { filename: string; content: string },
  ];
  "memory/enabled": [undefined, boolean];
  "memory/setEnabled": [{ enabled: boolean }, boolean];
  "memory/list": [
    { query?: string; scope?: MemoryScope } | undefined,
    MemoryFact[],
  ];
  "memory/add": [{ text: string; scope?: MemoryScope }, MemoryFact];
  "memory/update": [
    { id: string; text: string; scope?: MemoryScope },
    MemoryFact,
  ];
  "memory/delete": [{ id: string; scope?: MemoryScope }, boolean];
  "memory/clear": [undefined, void];
  // Durable permission audit (slice 3D). Append is allowlist-validated and
  // re-redacted in core; there is deliberately no audit/clear message.
  "audit/append": [AuditAppendInput, DurableAuditEntry];
  "audit/list": [{ limit?: number } | undefined, AuditListResult];
  "devdata/log": [DevDataLogEvent, void];
  "config/addOpenAiKey": [string, void];
  "config/addModel": [
    {
      model: SerializedContinueConfig["models"][number];
      role?: keyof ExperimentalModelRoles;
    },
    void,
  ];
  "config/addLocalWorkspaceBlock": [
    { blockType: BlockType; baseFilename?: string },
    void,
  ];
  "config/addGlobalRule": [undefined | { baseFilename?: string }, void];
  "config/deleteRule": [{ filepath: string }, void];
  "config/newPromptFile": [undefined, void];
  "config/newAssistantFile": [undefined, void];
  "config/ideSettingsUpdate": [IdeSettings, void];
  "config/getSerializedProfileInfo": [
    undefined,
    {
      result: ConfigResult<BrowserSerializedContinueConfig>;
      profileId: string | null;
      profiles: ProfileDescription[];
    },
  ];
  "config/deleteModel": [{ title: string }, { removedSecretNames: string[] }];
  // Custom OpenAI-compatible provider (Settings GUI). Desktop main
  // strips the token into SecretStore (safeStorage, no plaintext
  // fallback) and forwards only a ${{ secrets.NAME }} reference;
  // testCustomProvider is transient and must never be logged.
  "config/testCustomProvider": [
    { apiBase: string; apiKey?: string },
    CustomProviderTestResult,
  ];
  "config/addCustomProviderModel": [
    AddCustomProviderModelInput,
    AddCustomProviderModelResult,
  ];
  // Phase 3 slice 3A edit/remove. List payloads are hasKey-only;
  // update/remove results may name orphaned secrets for desktop main
  // to delete from the SecretStore, and main strips those names (and
  // any secretRef) before a renderer sees the result.
  "config/listCustomProviderModels": [undefined, CustomProviderModelInfo[]];
  "config/updateCustomProviderModel": [
    UpdateCustomProviderModelInput,
    UpdateCustomProviderModelResult,
  ];
  "config/removeCustomProviderModel": [
    CustomProviderIdentity,
    RemoveCustomProviderModelResult,
  ];
  "config/refreshProfiles": [
    (
      | undefined
      | {
          reason?: string;
          selectProfileId?: string;
        }
    ),
    void,
  ];
  "config/openProfile": [{ profileId: string | undefined }, void];
  "config/updateSharedConfig": [SharedConfigSchema, SharedConfigSchema];
  "config/updateSelectedModel": [
    {
      profileId: string;
      role: ModelRole;
      title: string | null;
    },
    GlobalContextModelSelections,
  ];
  "context/getContextItems": [
    {
      name: string;
      query: string;
      fullInput: string;
      selectedCode: RangeInFile[];
      isInAgentMode: boolean;
    },
    ContextItemWithId[],
  ];

  "mcp/reloadServer": [
    {
      id: string;
    },
    void,
  ];
  "mcp/setServerEnabled": [{ id: string; enabled: boolean }, void];
  // MCP server manager GUI. Mutations reload config and return the fresh
  // list; connection itself still goes through workspace trust (#24).
  "mcp/listServers": [{ reload?: boolean } | undefined, ManagedMcpServer[]];
  "mcp/addServers": [
    { servers: McpServerInput[]; scope: McpServerScope; disabled?: boolean },
    ManagedMcpServer[],
  ];
  "mcp/updateServer": [
    { id: string; server: McpServerInput },
    { servers: ManagedMcpServer[]; update: McpServerUpdateResult },
  ];
  "mcp/removeServer": [{ id: string }, ManagedMcpServer[]];
  "mcp/setServerTrust": [
    { id: string; trusted: boolean; sourceFile: string; fingerprint: string },
    ManagedMcpServer[],
  ];
  "mcp/getPrompt": [
    {
      serverName: string;
      promptName: string;
      args?: Record<string, string>;
    },
    {
      prompt: string;
      description: string | undefined;
    },
  ];
  "mcp/startAuthentication": [
    {
      serverId: string;
      serverUrl: string;
    },
    void,
  ];
  "mcp/removeAuthentication": [
    {
      serverId: string;
      serverUrl: string;
    },
    void,
  ];
  // Recipes (explicit list/save only; listing never executes a recipe)
  "recipes/list": [undefined, RecipeListResult];
  "recipes/delete": [{ revision: string }, void];
  "recipes/save": [{ recipe: Recipe; scope: RecipeSource }, { path: string }];
  "recipes/saveSession": [
    {
      session: SessionLike;
      name?: string;
      scope?: RecipeSource;
    },
    { path: string; recipe: Recipe },
  ];
  "context/getSymbolsForFiles": [{ uris: string[] }, FileSymbolMap];
  "context/loadSubmenuItems": [{ title: string }, ContextSubmenuItem[]];
  "autocomplete/complete": [AutocompleteInput, string[]];
  "context/addDocs": [SiteIndexingConfig, void];
  "context/removeDocs": [Pick<SiteIndexingConfig, "startUrl">, void];
  "context/indexDocs": [{ reIndex: boolean }, void];
  "autocomplete/cancel": [undefined, void];
  "autocomplete/accept": [{ completionId: string }, void];
  "nextEdit/predict": [
    {
      input: AutocompleteInput;
      options?: {
        withChain?: boolean;
        usingFullFileDiff?: boolean;
      };
    },
    NextEditOutcome | undefined,
  ];
  "nextEdit/reject": [{ completionId: string }, void];
  "nextEdit/accept": [{ completionId: string }, void];
  "nextEdit/startChain": [undefined, void];
  "nextEdit/deleteChain": [undefined, void];
  "nextEdit/isChainAlive": [undefined, boolean];
  "nextEdit/queue/getProcessedCount": [undefined, number];
  "nextEdit/queue/dequeueProcessed": [undefined, ProcessedItem | null];
  "nextEdit/queue/processOne": [
    {
      ctx: {
        completionId: string;
        manuallyPassFileContents?: string;
        manuallyPassPrefix?: string;
        selectedCompletionInfo?: AutocompleteInput["selectedCompletionInfo"];
        isUntitledFile: boolean;
        recentlyVisitedRanges: AutocompleteCodeSnippet[];
        recentlyEditedRanges: RecentlyEditedRange[];
      };
      recentlyVisitedRanges: AutocompleteCodeSnippet[];
      recentlyEditedRanges: RecentlyEditedRange[];
    },
    void,
  ];
  "nextEdit/queue/clear": [undefined, void];
  "nextEdit/queue/abort": [undefined, void];
  "llm/complete": [
    {
      prompt: string;
      completionOptions: LLMFullCompletionOptions;
      title: string;
    },
    string,
  ];
  "llm/listModels": [{ title: string }, string[] | undefined];
  "llm/streamChat": [
    {
      messages: ChatMessage[];
      composerText?: string;
      completionOptions: LLMFullCompletionOptions;
      title: string;
      messageOptions?: MessageOption;
      legacySlashCommandData?: {
        command: SlashCommandDescWithSource;
        input: string;
        contextItems: ContextItemWithId[];
        historyIndex: number;
        selectedCode: RangeInFile[];
      };
    },
    AsyncGenerator<ChatMessage, PromptLog>,
  ];
  streamDiffLines: [StreamDiffLinesPayload, AsyncGenerator<DiffLine>];
  getDiffLines: [{ oldContent: string; newContent: string }, DiffLine[]];
  "llm/compileChat": [
    {
      messages: ChatMessage[];
      options: LLMFullCompletionOptions;
      composerText?: string;
    },
    CompiledMessagesResult,
  ];
  "chatDescriber/describe": [
    {
      text: string;
    },
    string | undefined,
  ];
  "conversation/compact": [
    {
      index: number;
      sessionId: string;
      trigger?: "manual" | "auto" | "slash";
    },
    string | undefined,
  ];
  "stats/getTokensPerDay": [
    undefined,
    { day: string; promptTokens: number; generatedTokens: number }[],
  ];
  "stats/getTokensPerModel": [
    undefined,
    { model: string; promptTokens: number; generatedTokens: number }[],
  ];
  // Providers dashboard: per provider/model totals, request counts,
  // last-used, and a 14-day daily series from tokens_generated.
  "stats/getProviderUsage": [undefined, ProviderModelUsage[]];
  "tts/kill": [undefined, void];

  // Codebase indexing
  "index/setPaused": [boolean, void];
  "index/forceReIndex": [
    undefined | { dirs?: string[]; shouldClearIndexes?: boolean },
    void,
  ];
  "index/indexingProgressBarInitialized": [undefined, void];
  "onboarding/complete": [CompleteOnboardingPayload, void];

  // File changes
  "files/changed": [{ uris?: string[] }, void];
  "files/opened": [{ uris?: string[] }, void];
  "files/created": [{ uris?: string[] }, void];
  "files/deleted": [{ uris?: string[] }, void];
  "files/closed": [{ uris?: string[] }, void];

  // Docs etc. Indexing. TODO move codebase to this
  "indexing/reindex": [{ type: string; id: string }, void];
  "indexing/abort": [{ type: string; id: string }, void];
  "indexing/setPaused": [{ type: string; id: string; paused: boolean }, void];
  "docs/getSuggestedDocs": [undefined, void];
  "docs/initStatuses": [undefined, void];
  "docs/getDetails": [{ startUrl: string }, DocsIndexingDetails];
  "docs/getIndexedPages": [{ startUrl: string }, string[]];
  addAutocompleteModel: [{ model: ModelDescription }, void];

  "auth/getAuthUrl": [{ useOnboarding: boolean }, { url: string }];
  "tools/call": [
    { toolCall: ToolCall; sessionId?: string; mode?: MessageModes },
    {
      contextItems: ContextItem[];
      errorMessage?: string;
      errorReason?: ContinueErrorReason;
      mcpUiState?: McpUiState;
    },
  ];
  "tools/evaluatePolicy": [
    {
      toolName: string;
      basePolicy: ToolPolicy;
      parsedArgs: Record<string, unknown>;
      processedArgs?: Record<string, unknown>;
    },
    { policy: ToolPolicy; displayValue?: string },
  ];
  "tools/preprocessArgs": [
    { toolName: string; args: Record<string, unknown> },
    {
      preprocessedArgs?: Record<string, unknown>;
      errorReason?: ContinueErrorReason;
      errorMessage?: string;
    },
  ];
  // Subagents (3F): parent Stop cancels every active delegate tree in
  // this core (or one tree by parent tool-call id); persisted cards are
  // restored across restart, non-terminal ones reconciled to cancelled.
  "subagent/cancel": [
    { sessionId: string; parentToolCallId?: string },
    { cancelled: number },
  ];
  "subagent/cards": [{ sessionId?: string } | undefined, SubagentCardRecord[]];
  "subagent/cards/clear": [undefined, void];
  "fleet/cancelWorker": [
    { workerId: string; reason?: string },
    { cancelled: boolean },
  ];
  "fleet/retryWorker": [{ workerId: string }, { attempt: number }];
  "fleet/steerWorker": [
    { workerId: string; instruction: string },
    SteeringInstruction,
  ];
  "fleet/followUpWorker": [
    { workerId: string; instruction: string },
    { attempt: number },
  ];
  "fleet/listRuns": [{ parentSessionId?: string } | undefined, FleetRun[]];
  "fleet/resumeWorker": [{ workerId: string }, { attempt: number }];
  "fleet/recovery": [undefined, FleetRecoverySummary];
  "fleet/getRun": [
    { runId: string },
    { run: FleetRun; workers: WorkerRecord[]; lastSeq: number } | undefined,
  ];
  "fleet/events": [{ runId: string; afterSeq?: number }, FleetEvent[]];
  "fleet/prepareIntegration": [{ workerIds: string[] }, IntegrationCandidate];
  "fleet/acceptIntegration": [
    { candidateId: string; workerId: string },
    IntegrationCandidate,
  ];
  "fleet/rejectIntegration": [{ workerId: string }, WorkerIntegration];
  "fleet/disposeIntegration": [{ workerId: string }, { disposed: boolean }];
  // Fleet recipes (#116): discovery is inert, launch is an explicit
  // human GUI action only; no delegate tool exposes it.
  "fleet/listRecipes": [undefined, FleetRecipeListResult];
  // Batch image rename (#151): human GUI action only, no model tool
  // launches it. Status and events carry progress plus manifest tail.
  "imageRename/status": [undefined, ImageRenameStatus];
  "imageRename/start": [ImageRenameStartInput, ImageRenameStatus];
  "imageRename/pause": [undefined, { paused: boolean }];
  "imageRename/undo": [undefined, ImageRenameStatus];
  "fleet/launchRecipe": [
    {
      name: string;
      source?: FleetRecipeSource;
      inputs?: Record<string, string>;
      sessionId?: string;
    },
    { runId: string; workerIds: string[] },
  ];
  isItemTooBig: [{ item: ContextItemWithId }, boolean];
  "process/markAsBackgrounded": [{ toolCallId: string }, void];
  "process/isBackgrounded": [{ toolCallId: string }, boolean];
  "process/killTerminalProcess": [{ toolCallId: string }, void];
  // Scheduler + headless runs (PR-G; design adapted from
  // aaif-goose/goose scheduler, Apache-2.0, reimplemented)
  "scheduler/list": [undefined, SchedulerState];
  "scheduler/create": [CreateScheduleInput, Schedule];
  "scheduler/update": [
    { id: string; patch: Partial<CreateScheduleInput> & { enabled?: boolean } },
    Schedule,
  ];
  "scheduler/delete": [{ id: string }, void];
  "scheduler/setEnabled": [{ enabled: boolean }, SchedulerState];
  "scheduler/runNow": [{ id: string }, ScheduleRun];
  "scheduler/history": [
    { limit?: number; scheduleId?: string } | undefined,
    ScheduleRun[],
  ];

  "models/fetch": [
    { provider: string; apiKey?: string; apiBase?: string },
    {
      name: string;
      modelId?: string;
      description?: string;
      icon?: string;
      popular?: boolean;
      contextLength?: number;
      maxTokens?: number;
      supportsTools?: boolean;
    }[],
  ];
};
