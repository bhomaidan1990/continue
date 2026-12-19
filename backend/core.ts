import { fetchwithRequestOptions } from "./llm/openai-adapters/fetch";
import * as URI from "uri-js";
import { v4 as uuidv4 } from "uuid";

import { CompletionProvider } from "./autocomplete/CompletionProvider";
import {
  openedFilesLruCache,
  prevFilepaths,
} from "./autocomplete/util/openedFilesLruCache";
import { ConfigHandler } from "./config/ConfigHandler";
import {
  addCustomProviderModel,
  listCustomProviderModels,
  removeCustomProviderModel,
  testCustomProviderConnection,
  updateCustomProviderModel,
} from "./config/customProvider";
import { addModel, assertNoPlaintextApiKey, deleteModel } from "./config/util";
import { DevDataSqliteDb } from "./data/devdataSqlite";
import { DataLogger } from "./data/log";
import { CodebaseIndexer } from "./indexing/CodebaseIndexer";
import DocsService from "./indexing/docs/DocsService";
import { countTokens } from "./llm/countTokens";
import Lemonade from "./llm/llms/Lemonade";
import { fetchModels } from "./llm/fetchModels";
import Ollama from "./llm/llms/Ollama";
import { EditAggregator } from "./nextEdit/context/aggregateEdits";
import { createNewPromptFileV2 } from "./promptFiles/createNewPromptFile";
import { Scheduler } from "./scheduler/scheduler";
import { createConfigExecutor, createMockExecutor } from "./scheduler/runner";
import { SchedulerStore } from "./scheduler/store";
import { deleteRecipe, listRecipes, saveRecipe } from "./recipes/loadRecipes";
import { sessionToRecipe } from "./recipes/sessionToRecipe";
import { fileURLToPath } from "node:url";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { callTool } from "./tools/callTool";
import {
  cancelSubagentTrees,
  getActiveSubagentIds,
  raceAbort,
  launchFleetRecipe,
  registerSubagentTree,
  resumeFleetWorker,
} from "./tools/implementations/delegate";
import {
  discoverFleetRecipes,
  findFleetRecipe,
  fleetRecipeResolver,
} from "./fleet/recipes";
import { fleetService } from "./fleet/fleetService";
import { ImageRenameService } from "./imageRename/service";
import { getSubagentCardStore } from "./tools/implementations/subagentCardStore";
import { ChatDescriber, pickTitleModel } from "./util/chatDescriber";
import { compactConversation } from "./util/conversationCompaction";
import { GlobalContext } from "./util/GlobalContext";
import { assembleChatContext, recalledMemory } from "./memory/contextAssembly";
import { getMemoryStore } from "./memory/memoryStore";
import { getDurableAuditLog } from "./audit/durableAuditLog";
import historyManager from "./util/history";
import { editConfigFile, migrateV1DevDataFiles } from "./util/paths";

import {
  isProcessBackgrounded,
  killTerminalProcess,
  markProcessAsBackgrounded,
} from "./util/processTerminalStates";
import { getSymbolsForManyFiles } from "./util/treeSitter";
import { TTS } from "./util/tts";

import {
  CompleteOnboardingPayload,
  ContextItemId,
  ContextItemWithId,
  IdeSettings,
  MessageModes,
  ModelDescription,
  Position,
  RangeInFile,
  SubagentApprovalRequest,
  SubagentEvent,
  Tool,
  ToolCall,
  ToolExtras,
  type ContextItem,
  type IDE,
} from ".";

import { ConfigYaml } from "./config/yaml-schema";
import { getDiffFn, GitDiffCache } from "./autocomplete/snippets/gitDiffCache";
import { stringifyMcpPrompt } from "./commands/slash/mcpSlashCommand";
import { createNewAssistantFile } from "./config/createNewAssistantFile";
import {
  affectsConfig,
  isColocatedRulesFile,
  isContinueAgentConfigFile,
  isContinueConfigRelatedUri,
} from "./config/loadLocalAssistants";
import { CodebaseRulesCache } from "./config/markdown/loadCodebaseRules";
import {
  setupLocalConfig,
  setupProviderConfig,
  setupQuickstartConfig,
} from "@continuedev/shared/config/onboarding";
import {
  createNewGlobalRuleFile,
  createNewWorkspaceBlockFile,
} from "./config/workspace/workspaceBlocks";
import {
  addMcpServers,
  listManagedMcpServers,
  removeMcpServer,
  setMcpServerTrust,
  updateMcpServer,
} from "./context/mcp/mcpManager";
import { MCPManagerSingleton } from "./context/mcp/MCPManagerSingleton";
import { performAuth, removeMCPAuth } from "./context/mcp/MCPOauth";
import { getUntrustedWorkspaceServers } from "./context/mcp/workspaceTrust";
import { myersDiff } from "./diff/myers";
import { ApplyAbortManager } from "./edit/applyAbortManager";
import { streamDiffLines } from "./edit/streamDiffLines";
import { shouldIgnore } from "./indexing/shouldIgnore";
import { walkDirCache } from "./indexing/walkDir";
import { LLMLogger } from "./llm/logger";
import { llmStreamChat } from "./llm/streamChat";
import { BeforeAfterDiff } from "./nextEdit/context/diffFormatting";
import { processSmallEdit } from "./nextEdit/context/processSmallEdit";
import { PrefetchQueue } from "./nextEdit/NextEditPrefetchQueue";
import { NextEditProvider } from "./nextEdit/NextEditProvider";
import type { FromCoreProtocol, ToCoreProtocol } from "./protocol";
import { OnboardingModes } from "./protocol/core";
import type { IMessenger, Message } from "./protocol/messenger";
import {
  ContinueError,
  ContinueErrorReason,
} from "@continuedev/shared/util/errors";
import { shareSession } from "./util/historyUtils";
import { Logger } from "./util/Logger.js";

function unavailableTool(name: string) {
  return {
    errorReason: ContinueErrorReason.Unspecified,
    errorMessage: `Tool "${name}" is unavailable. Use only the tools provided for this request.`,
  };
}

function requireInstruction(instruction: unknown): string {
  if (typeof instruction !== "string" || !instruction.trim()) {
    throw new Error("Instruction must be a non-empty string");
  }
  return instruction.trim();
}

export class Core {
  configHandler: ConfigHandler;
  codeBaseIndexer: CodebaseIndexer;
  completionProvider: CompletionProvider;
  nextEditProvider: NextEditProvider;
  private docsService: DocsService;
  // Scheduler (PR-G): off by default; only fires while this core/engine
  // process is running. See shared/scheduler/types.ts for safety defaults.
  readonly schedulerStore = new SchedulerStore();
  scheduler?: Scheduler;
  private globalContext = new GlobalContext();
  llmLogger = new LLMLogger();

  private messageAbortControllers = new Map<string, AbortController>();
  private addMessageAbortController(id: string): AbortController {
    const controller = new AbortController();
    this.messageAbortControllers.set(id, controller);
    controller.signal.addEventListener("abort", () => {
      this.messageAbortControllers.delete(id);
    });
    return controller;
  }
  private abortById(messageId: string) {
    this.messageAbortControllers.get(messageId)?.abort();
  }

  invoke<T extends keyof ToCoreProtocol>(
    messageType: T,
    data: ToCoreProtocol[T][0],
  ): ToCoreProtocol[T][1] {
    return this.messenger.invoke(messageType, data);
  }

  send<T extends keyof FromCoreProtocol>(
    messageType: T,
    data: FromCoreProtocol[T][0],
    messageId?: string,
  ): string {
    return this.messenger.send(messageType, data, messageId);
  }

  // TODO: It shouldn't actually need an IDE type, because this can happen
  // through the messenger (it does in the case of any non-VS Code IDEs already)
  constructor(
    private readonly messenger: IMessenger<ToCoreProtocol, FromCoreProtocol>,
    private readonly ide: IDE,
  ) {
    try {
      // Ensure .continue directory is created
      migrateV1DevDataFiles();

      const ideInfoPromise = messenger.request("getIdeInfo", undefined);
      const ideSettingsPromise = messenger.request("getIdeSettings", undefined);
      this.configHandler = new ConfigHandler(this.ide, this.llmLogger);

      this.scheduler = new Scheduler(
        this.schedulerStore,
        process.env.CONTINUE_RUN_MOCK === "1"
          ? createMockExecutor()
          : createConfigExecutor(this.configHandler, {
              untrustedMcpServers: getUntrustedWorkspaceServers,
            }),
      );
      // start() is a no-op for firing while the global switch is off
      // (the default); it also applies the missed-run policy.
      void this.scheduler.start().catch((err) => Logger.error(err));

      this.docsService = DocsService.createSingleton(
        this.configHandler,
        this.ide,
        this.messenger,
      );

      MCPManagerSingleton.getInstance().onConnectionsRefreshed = () => {
        void this.configHandler.reloadConfig("MCP Connections refreshed");
      };

      this.codeBaseIndexer = new CodebaseIndexer(
        this.configHandler,
        this.ide,
        this.messenger,
        this.globalContext.get("indexingPaused"),
      );

      this.configHandler.onConfigUpdate((result) => {
        void (async () => {
          const serializedResult =
            await this.configHandler.getSerializedConfig();
          this.messenger.send("configUpdate", {
            result: serializedResult,
            profileId:
              this.configHandler.currentProfile?.profileDescription.id || null,
            profiles: this.configHandler.profileDescriptions,
          });

          if (await this.codeBaseIndexer.wasAnyOneIndexAdded()) {
            await this.codeBaseIndexer.refreshCodebaseIndex(
              await this.ide.getWorkspaceDirs(),
            );
          }

          // update additional submenu context providers registered via VSCode API
          const additionalProviders =
            this.configHandler.getAdditionalSubmenuContextProviders();
          const providers = [
            ...additionalProviders,
            ...(result.config?.contextProviders
              .map((provider) => provider.description.title)
              .filter(
                (title) => title === "capabilities" || title.startsWith("mcp-"),
              ) ?? []),
          ];
          if (providers.length > 0) {
            this.messenger.send("refreshSubmenuItems", {
              providers,
            });
          }
        })();
      });

      // Dev Data Logger
      const dataLogger = DataLogger.getInstance();
      dataLogger.core = this;
      dataLogger.ideInfoPromise = ideInfoPromise;
      dataLogger.ideSettingsPromise = ideSettingsPromise;

      void ideSettingsPromise.then((ideSettings) => {
        // Let the VS Code workbench and extension host finish startup before
        // beginning a potentially expensive workspace scan.
        setTimeout(() => {
          void this.ide.getWorkspaceDirs().then(async (dirs) => {
            // Respect pauseCodebaseIndexOnStart user settings
            if (ideSettings.pauseCodebaseIndexOnStart) {
              this.codeBaseIndexer.paused = true;
              void this.messenger.request("indexProgress", {
                progress: 0,
                desc: "Initial Indexing Skipped",
                status: "paused",
              });
              return;
            }

            // Check for disableIndexing to prevent race condition
            const { config } = await this.configHandler.loadConfig();
            if (!config || config.disableIndexing) {
              void this.messenger.request("indexProgress", {
                progress: 0,
                desc: "Indexing is disabled",
                status: "disabled",
              });
              return;
            }

            void this.codeBaseIndexer.refreshCodebaseIndex(dirs);
          });
        }, 3000);
      });

      const getLlm = async () => {
        const { config } = await this.configHandler.loadConfig();
        if (!config) {
          return undefined;
        }
        return config.selectedModelByRole.autocomplete ?? undefined;
      };
      this.completionProvider = new CompletionProvider(
        this.configHandler,
        ide,
        getLlm,
        (e) => {},
        (..._) => Promise.resolve([]),
      );

      const codebaseRulesCache = CodebaseRulesCache.getInstance();
      // Avoid competing with VS Code's initial activation work. The rules
      // scan uses the same workspace walker as indexing and can be expensive
      // in large repositories.
      setTimeout(() => {
        void codebaseRulesCache
          .refresh(ide)
          .catch(() =>
            Logger.error("Failed to initialize colocated rules cache"),
          )
          .then(() => {
            void this.configHandler.reloadConfig(
              "Initial codebase rules post-walkdir/load reload",
            );
          });
      }, 1000);
      this.nextEditProvider = NextEditProvider.initialize(
        this.configHandler,
        ide,
        getLlm,
        (e) => {},
        (..._) => Promise.resolve([]),
        "fineTuned",
      );

      this.registerMessageHandlers(ideSettingsPromise);
    } catch (error) {
      Logger.error(error);
      throw error; // Re-throw to prevent partially initialized core
    }
  }

  /* eslint-disable max-lines-per-function */
  private registerMessageHandlers(ideSettingsPromise: Promise<IdeSettings>) {
    const on = this.messenger.on.bind(this.messenger);

    // Note, VsCode's in-process messenger doesn't do anything with this
    // It will only show for jetbrains
    this.messenger.onError((message, err) => {
      // just to prevent duplicate error messages in jetbrains (same logic in webview protocol)
      if (
        ["llm/streamChat", "chatDescriber/describe"].includes(
          message.messageType,
        )
      ) {
        return;
      } else {
        void this.ide.showToast("error", err.message);
      }
    });

    on("abort", (msg) => {
      this.abortById(msg.data ?? msg.messageId);
    });

    on("ping", (msg) => {
      if (msg.data !== "ping") {
        throw new Error("ping message incorrect");
      }
      return "pong";
    });

    // Scheduler + headless runs (PR-G). Additive handlers; unattended
    // runs are chat-only and never bypass MCP trust/pinning or tool
    // approvals (see backend/scheduler/runner.ts).
    on("scheduler/list", () => {
      this.schedulerStore.reload();
      return this.schedulerStore.getState();
    });
    on("scheduler/create", (msg) => {
      return this.schedulerStore.createSchedule(msg.data);
    });
    on("scheduler/update", (msg) => {
      return this.schedulerStore.updateSchedule(msg.data.id, msg.data.patch);
    });
    on("scheduler/delete", (msg) => {
      this.schedulerStore.deleteSchedule(msg.data.id);
    });
    on("scheduler/setEnabled", (msg) => {
      return this.schedulerStore.setEnabled(msg.data.enabled);
    });
    on("scheduler/runNow", async (msg) => {
      if (!this.scheduler) {
        throw new Error("Scheduler not initialized");
      }
      return this.scheduler.runNow(msg.data.id);
    });
    on("scheduler/history", (msg) => {
      this.schedulerStore.reload();
      return this.schedulerStore.listRuns(
        msg.data?.limit,
        msg.data?.scheduleId,
      );
    });

    // History
    on("history/list", async (msg) => {
      const sessions = historyManager.list(msg.data);
      const limit = msg.data?.limit ?? 100;
      return sessions.slice(0, limit);
    });

    on("history/delete", (msg) => {
      historyManager.delete(msg.data.id);
    });

    on("history/load", (msg) => {
      return historyManager.load(msg.data.id);
    });

    on("history/save", async (msg) => {
      const store = await getMemoryStore(this.ide).catch(() => undefined);
      historyManager.save({ ...msg.data, workspaceKey: store?.workspaceKey });
    });

    on("history/share", async (msg) => {
      const session = historyManager.load(msg.data.id);
      const outputDir = msg.data.outputDir;
      const history = session.history.map((msg) => msg.message);
      await shareSession(this.ide, history, outputDir);
    });

    on("history/clear", (msg) => {
      historyManager.clearAll();
    });

    on("history/search", (msg) => {
      return historyManager.search(msg.data.query, msg.data.limit);
    });

    on("history/export", (msg) => {
      return historyManager.export(msg.data.id, msg.data.format);
    });

    // Memory (persistent facts, ~/.continue/memory.json)
    on("memory/enabled", async () => (await getMemoryStore(this.ide)).enabled);
    on("memory/setEnabled", async (msg) =>
      (await getMemoryStore(this.ide)).setEnabled(msg.data.enabled),
    );

    on("memory/list", async (msg) => {
      return (await getMemoryStore(this.ide)).list(
        msg.data?.query,
        msg.data?.scope,
      );
    });

    on("memory/add", async (msg) => {
      return (await getMemoryStore(this.ide)).add(
        msg.data.text,
        "gui",
        msg.data.scope,
      );
    });

    on("memory/update", async (msg) => {
      return (await getMemoryStore(this.ide)).update(
        msg.data.id,
        msg.data.text,
        msg.data.scope,
      );
    });

    on("memory/delete", async (msg) => {
      return (await getMemoryStore(this.ide)).delete(
        msg.data.id,
        msg.data.scope,
      );
    });

    on("memory/clear", async () => {
      (await getMemoryStore(this.ide)).clear();
    });

    // Durable permission audit (slice 3D): append-only, hash-chained,
    // no clear message. Append failures surface as protocol errors so
    // the GUI autonomy gate can downgrade auto-approvals to ask-first.
    on("audit/append", (msg) => {
      return getDurableAuditLog().append(msg.data);
    });

    on("audit/list", (msg) => {
      return getDurableAuditLog().list(msg.data?.limit);
    });

    on("devdata/log", async (msg) => {
      void DataLogger.getInstance().logDevData(msg.data);
    });

    on("config/addModel", async (msg) => {
      const model = msg.data.model;
      const { config } = await this.configHandler.loadConfig();
      const allModels = Object.values(config?.modelsByRole ?? {}).flat();
      const existing = allModels.find(
        (m) => m.providerName === model.provider && m.model === model.model,
      );
      if (existing) {
        void this.ide.showToast(
          "warning",
          "Model already exists in config. The key was stored in the keychain; if this model still uses a plaintext or different secret reference, migrate it in Settings.",
        );
        await this.configHandler.openConfigProfile();
        return;
      }
      addModel(model, msg.data.role);
      void this.configHandler.reloadConfig(
        "Model added (config/addModel message)",
      );
    });

    on("secrets/setEnv", (msg) => {
      // Main-only injection (see protocol). Never log the value.
      const { name, value } = msg.data;
      if (!/^[A-Z][A-Z0-9_]{0,127}$/.test(name) || typeof value !== "string") {
        throw new Error("Invalid secret injection");
      }
      process.env[name] = value;
    });

    on("config/testCustomProvider", async (msg) => {
      // Never log msg.data: it may contain a plaintext token.
      return testCustomProviderConnection({
        apiBase: msg.data.apiBase,
        apiKey: msg.data.apiKey,
      });
    });

    on("config/addCustomProviderModel", async (msg) => {
      const result = addCustomProviderModel(msg.data);
      if (result.added) {
        void this.configHandler.reloadConfig(
          "Custom provider model added (config/addCustomProviderModel message)",
        );
      }
      return result;
    });

    on("config/listCustomProviderModels", () => listCustomProviderModels());

    on("config/updateCustomProviderModel", async (msg) => {
      // Never log msg.data: main strips any rotation token, but a
      // plaintext token must not reach logs if interception is bypassed.
      const result = updateCustomProviderModel(msg.data);
      if (result.updated) {
        void this.configHandler.reloadConfig(
          "Custom provider model updated (config/updateCustomProviderModel message)",
        );
      }
      return result;
    });

    on("config/removeCustomProviderModel", async (msg) => {
      const result = removeCustomProviderModel(msg.data);
      if (result.removed) {
        void this.configHandler.reloadConfig(
          "Custom provider model removed (config/removeCustomProviderModel message)",
        );
      }
      return result;
    });

    on("config/deleteModel", (msg) => {
      const result = deleteModel(msg.data.title);
      void this.configHandler.reloadConfig(
        "Model removed (config/deleteModel message)",
      );
      return result;
    });

    on("config/newPromptFile", async (msg) => {
      const { config } = await this.configHandler.loadConfig();
      await createNewPromptFileV2(this.ide, config?.experimental?.promptPath);
      await this.configHandler.reloadConfig(
        "Prompt file created (config/newPromptFile message)",
      );
    });

    on("config/newAssistantFile", async (msg) => {
      await createNewAssistantFile(this.ide, undefined);
      await this.configHandler.refreshAll(
        "Assistant file created (config/newAssistantFile message)",
      );
    });

    on("config/addLocalWorkspaceBlock", async (msg) => {
      await createNewWorkspaceBlockFile(
        this.ide,
        msg.data.blockType,
        msg.data.baseFilename,
      );
      walkDirCache.invalidate();
      await this.configHandler.reloadConfig(
        "Local block created (config/addLocalWorkspaceBlock message)",
      );
    });

    on("config/addGlobalRule", async (msg) => {
      try {
        await createNewGlobalRuleFile(this.ide, msg.data?.baseFilename);
        walkDirCache.invalidate();
        await this.configHandler.reloadConfig(
          "Global rule created (config/addGlobalRule message)",
        );
      } catch (error) {
        throw error;
      }
    });

    on("config/deleteRule", async (msg) => {
      try {
        const filepath = msg.data.filepath;
        if (
          !isColocatedRulesFile(filepath) &&
          !isContinueConfigRelatedUri(filepath)
        ) {
          throw new Error("Only rule files can be deleted");
        }
        const fileExists = await this.ide.fileExists(filepath);
        if (fileExists) {
          await this.ide.removeFile(filepath);
          walkDirCache.invalidate();
          if (isColocatedRulesFile(filepath)) {
            await CodebaseRulesCache.getInstance().remove(this.ide, filepath);
          }
          await this.configHandler.reloadConfig(
            "Rule file deleted (config/deleteRule message)",
          );
        }
      } catch (error) {
        console.error("Failed to delete rule file:", error);
        throw error;
      }
    });

    on("config/openProfile", async (msg) => {
      await this.configHandler.openConfigProfile(msg.data.profileId);
    });

    on("config/ideSettingsUpdate", async (msg) => {
      await this.configHandler.updateIdeSettings(msg.data);
    });

    on("config/refreshProfiles", async (msg) => {
      // User force reloading will retrigger colocated rules
      const codebaseRulesCache = CodebaseRulesCache.getInstance();
      await codebaseRulesCache.refresh(this.ide);

      const { selectProfileId, reason } = msg.data ?? {};
      await this.configHandler.refreshAll(reason);
      if (selectProfileId) {
        await this.configHandler.setSelectedProfileId(selectProfileId);
      }
    });

    on("config/updateSharedConfig", async (msg) => {
      const newSharedConfig = this.globalContext.updateSharedConfig(msg.data);
      await this.configHandler.reloadConfig(
        "Shared config update (config/updateSharedConfig message)",
      );
      return newSharedConfig;
    });

    on("config/updateSelectedModel", async (msg) => {
      const newSelectedModels = this.globalContext.updateSelectedModel(
        msg.data.profileId,
        msg.data.role,
        msg.data.title,
      );
      await this.configHandler.reloadConfig(
        "Selected model update (config/updateSelectedModel message)",
      );
      return newSelectedModels;
    });

    // Recipes: list/save are inert; launching happens in the GUI through
    // the normal chat/agent path after an explicit user action.
    on("recipes/list", async () => {
      return listRecipes(this.ide, true);
    });
    on("recipes/delete", (msg) => {
      deleteRecipe(msg.data.revision);
    });
    on("recipes/save", async (msg) => {
      const path = await saveRecipe(this.ide, msg.data.recipe, msg.data.scope);
      return { path };
    });
    on("recipes/saveSession", async (msg) => {
      const recipe = sessionToRecipe(msg.data.session, msg.data.name);
      const path = await saveRecipe(
        this.ide,
        recipe,
        msg.data.scope ?? "global",
      );
      return { path, recipe };
    });

    on("mcp/reloadServer", async (msg) => {
      await MCPManagerSingleton.getInstance().refreshConnection(msg.data.id);
    });
    on("mcp/setServerEnabled", async (msg) => {
      const { id, enabled } = msg.data;
      await MCPManagerSingleton.getInstance().setEnabled(id, enabled);
    });
    on("mcp/listServers", async (msg) => {
      if (msg.data?.reload) {
        await this.configHandler.reloadConfig("MCP manager refresh");
      }
      return listManagedMcpServers(this.ide);
    });
    on("mcp/addServers", async (msg) => {
      await addMcpServers(this.ide, msg.data.servers, msg.data.scope, {
        disabled: msg.data.disabled,
      });
      await this.configHandler.reloadConfig("MCP server added");
      return listManagedMcpServers(this.ide);
    });
    on("mcp/updateServer", async (msg) => {
      const update = await updateMcpServer(
        this.ide,
        msg.data.id,
        msg.data.server,
      );
      await this.configHandler.reloadConfig("MCP server updated");
      return { servers: await listManagedMcpServers(this.ide), update };
    });
    on("mcp/removeServer", async (msg) => {
      await removeMcpServer(this.ide, msg.data.id);
      await this.configHandler.reloadConfig("MCP server removed");
      return listManagedMcpServers(this.ide);
    });
    on("mcp/setServerTrust", async (msg) => {
      await setMcpServerTrust(msg.data);
      await this.configHandler.reloadConfig("MCP server trust changed");
      return listManagedMcpServers(this.ide);
    });
    on("mcp/getPrompt", async (msg) => {
      const { serverName, promptName, args } = msg.data;
      const prompt = await MCPManagerSingleton.getInstance().getPrompt(
        serverName,
        promptName,
        args,
      );
      const stringifiedPrompt = stringifyMcpPrompt(prompt);
      return {
        prompt: stringifiedPrompt,
        description: prompt.description,
      };
    });
    on("mcp/startAuthentication", async (msg) => {
      if (!MCPManagerSingleton.getInstance().getConnection(msg.data.serverId)) {
        throw new Error(
          `MCP server "${msg.data.serverId}" is not loaded (untrusted, disabled, or removed); trust/enable it before authenticating`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 5000));
      MCPManagerSingleton.getInstance().setStatus(
        msg.data.serverId,
        "authenticating",
      );
      const status = await performAuth(
        msg.data.serverId,
        msg.data.serverUrl,
        this.ide,
      );
      if (status === "AUTHORIZED") {
        await MCPManagerSingleton.getInstance().refreshConnection(
          msg.data.serverId,
        );
      }
    });
    on("mcp/removeAuthentication", async (msg) => {
      removeMCPAuth(msg.data.serverUrl, this.ide);
      if (MCPManagerSingleton.getInstance().getConnection(msg.data.serverId)) {
        await MCPManagerSingleton.getInstance().refreshConnection(
          msg.data.serverId,
        );
      }
    });

    // Context providers
    on("context/addDocs", async (msg) => {
      void this.docsService.indexAndAdd(msg.data);
    });

    on("context/removeDocs", async (msg) => {
      await this.docsService.delete(msg.data.startUrl);
    });

    on("context/indexDocs", async (msg) => {
      await this.docsService.syncDocsWithPrompt(msg.data.reIndex);
    });

    on("context/loadSubmenuItems", async (msg) => {
      const { config } = await this.configHandler.loadConfig();
      if (!config) {
        return [];
      }

      try {
        const items = await config.contextProviders
          ?.find((provider) => provider.description.title === msg.data.title)
          ?.loadSubmenuItems({
            config,
            ide: this.ide,
            fetch: (url, init) =>
              fetchwithRequestOptions(url, init, config.requestOptions),
          });
        return items || [];
      } catch (e) {
        Logger.error(e);
        return [];
      }
    });

    on("context/getContextItems", this.getContextItems.bind(this));

    on("context/getSymbolsForFiles", async (msg) => {
      const { uris } = msg.data;
      return await getSymbolsForManyFiles(uris, this.ide);
    });

    on("config/getSerializedProfileInfo", async (msg) => {
      return {
        result: await this.configHandler.getSerializedConfig(),
        profileId:
          this.configHandler.currentProfile?.profileDescription.id ?? null,
        profiles: this.configHandler.profileDescriptions,
      };
    });

    this.registerModelAndWorkspaceHandlers();
  }

  private registerModelAndWorkspaceHandlers() {
    const on = this.messenger.on.bind(this.messenger);
    on("llm/streamChat", (msg) => {
      const abortController = this.addMessageAbortController(msg.messageId);
      return llmStreamChat(
        this.configHandler,
        abortController,
        msg,
        this.ide,
        this.messenger,
      );
    });

    on("llm/complete", async (msg) => {
      const { config } = await this.configHandler.loadConfig();
      const model = config?.selectedModelByRole.chat;
      if (!model) {
        throw new Error("No chat model selected");
      }
      const abortController = this.addMessageAbortController(msg.messageId);

      const completion = await model.complete(
        msg.data.prompt,
        abortController.signal,
        msg.data.completionOptions,
      );
      return completion;
    });
    on("llm/listModels", this.handleListModels.bind(this));

    on("llm/compileChat", async (msg) => {
      const { messages, options } = msg.data;
      const model = (await this.configHandler.loadConfig()).config
        ?.selectedModelByRole.chat;

      if (!model) {
        throw new Error("No chat model selected");
      }

      const { signal } = this.addMessageAbortController(msg.messageId);
      try {
        const window =
          model instanceof Ollama
            ? await model.resolveChatWindow(messages, options, signal, this.ide)
            : undefined;
        // One context-assembly API: capped, secret-screened memory is
        // injected before pruning/accounting, so X-Ray counts it.
        const assembled = await assembleChatContext(
          messages,
          this.ide,
          model,
          options,
          msg.data.composerText,
          "compile",
          window,
        );
        signal.throwIfAborted();
        const result = model.compileChatMessages(assembled, options, window);
        if (window && model instanceof Ollama)
          result.contextPlanId = model.saveChatWindow(window);
        if (result.breakdown)
          result.breakdown.recalledMemory = recalledMemory(
            result.compiledChatMessages,
          );
        return result;
      } finally {
        this.messageAbortControllers.delete(msg.messageId);
      }
    });

    // Provide messenger to utils so they can interact with GUI + state
    TTS.messenger = this.messenger;
    ChatDescriber.messenger = this.messenger;

    on("tts/kill", async () => {
      void TTS.kill();
    });

    on("chatDescriber/describe", async (msg) => {
      // Prefer a small summarize-role model for auto titles (PR-H).
      const currentModel = pickTitleModel(
        (await this.configHandler.loadConfig()).config,
      );

      if (!currentModel) {
        throw new Error("No chat model selected");
      }

      return await ChatDescriber.describe(currentModel, {}, msg.data.text);
    });

    on("conversation/compact", async (msg) => {
      const currentModel = (await this.configHandler.loadConfig()).config
        ?.selectedModelByRole.chat;

      if (!currentModel) {
        throw new Error("No chat model selected");
      }

      try {
        return await compactConversation({
          sessionId: msg.data.sessionId,
          index: msg.data.index,
          historyManager,
          currentModel,
          trigger: msg.data.trigger,
        });
      } catch (error) {
        Logger.error(
          `Error compacting conversation: ${error instanceof Error ? error.message : "unknown error"}`,
        );
        // Rethrow: returning undefined made /compact fail silently in the GUI.
        throw error;
      }
    });

    // Autocomplete
    on("autocomplete/complete", async (msg) => {
      const outcome =
        await this.completionProvider.provideInlineCompletionItems(
          msg.data,
          undefined,
        );
      return outcome ? [outcome.completion] : [];
    });
    on("autocomplete/accept", async (msg) => {
      this.completionProvider.accept(msg.data.completionId);
    });
    on("autocomplete/cancel", async (msg) => {
      this.completionProvider.cancel();
    });

    // Next Edit
    on("nextEdit/predict", async (msg) => {
      const outcome = await this.nextEditProvider.provideInlineCompletionItems(
        msg.data.input,
        undefined,
        {
          withChain: msg.data.options?.withChain ?? false,
          usingFullFileDiff: msg.data.options?.usingFullFileDiff ?? true,
        },
      );
      return outcome;
      // ? [outcome.completion, outcome.originalEditableRange]
    });
    on("nextEdit/accept", async (msg) => {
      console.log("nextEdit/accept");
      this.nextEditProvider.accept(msg.data.completionId);
    });
    on("nextEdit/reject", async (msg) => {
      console.log("nextEdit/reject");
      this.nextEditProvider.reject(msg.data.completionId);
    });
    on("nextEdit/startChain", async (msg) => {
      console.log("nextEdit/startChain");
      NextEditProvider.getInstance().startChain();
      return;
    });

    on("nextEdit/deleteChain", async (msg) => {
      console.log("nextEdit/deleteChain");
      await NextEditProvider.getInstance().deleteChain();
      return;
    });

    on("nextEdit/isChainAlive", async (msg) => {
      console.log("nextEdit/isChainAlive");
      return NextEditProvider.getInstance().chainExists();
    });

    on("nextEdit/queue/getProcessedCount", async (msg) => {
      console.log("nextEdit/queue/getProcessedCount");
      const queue = PrefetchQueue.getInstance();
      console.log(queue.processedCount);
      return queue.processedCount;
    });

    on("nextEdit/queue/dequeueProcessed", async (msg) => {
      console.log("nextEdit/queue/dequeueProcessed");
      const queue = PrefetchQueue.getInstance();
      return queue.dequeueProcessed() || null;
    });

    // NOTE: This is not used unless prefetch is used.
    // At this point this is not used because I opted to rely on the model to return multiple diffs than to use prefetching.
    on("nextEdit/queue/processOne", async (msg) => {
      console.log("nextEdit/queue/processOne");
      const { ctx, recentlyVisitedRanges, recentlyEditedRanges } = msg.data;
      const queue = PrefetchQueue.getInstance();

      await queue.process({
        ...ctx,
        recentlyVisitedRanges,
        recentlyEditedRanges,
      });
      return;
    });

    on("nextEdit/queue/clear", async (msg) => {
      console.log("nextEdit/queue/clear");
      const queue = PrefetchQueue.getInstance();
      queue.clear();
      return;
    });

    on("nextEdit/queue/abort", async (msg) => {
      console.log("nextEdit/queue/abort");
      const queue = PrefetchQueue.getInstance();
      queue.abort();
      return;
    });

    on("streamDiffLines", async (msg) => {
      const { config } = await this.configHandler.loadConfig();
      if (!config) {
        throw new Error("Failed to load config");
      }

      const { data } = msg;

      // Title can be an edit, chat, or apply model
      // Fall back to chat
      const llm =
        config.modelsByRole.edit.find((m) => m.title === data.modelTitle) ??
        config.modelsByRole.apply.find((m) => m.title === data.modelTitle) ??
        config.modelsByRole.chat.find((m) => m.title === data.modelTitle) ??
        config.selectedModelByRole.chat;

      if (!llm) {
        throw new Error("No model selected");
      }

      const abortManager = ApplyAbortManager.getInstance();
      const abortController = abortManager.get(
        data.fileUri ?? "current-file-stream",
      ); // not super important since currently cancelling apply will cancel all streams it's one file at a time

      return streamDiffLines(
        data,
        llm,
        abortController,
        undefined,
        data.includeRulesInSystemMessage ? config.rules : undefined,
      );
    });

    on("getDiffLines", (msg) => {
      return myersDiff(msg.data.oldContent, msg.data.newContent);
    });

    on("cancelApply", async (msg) => {
      const abortManager = ApplyAbortManager.getInstance();
      abortManager.clear(); // for now abort all streams
    });

    on("onboarding/complete", this.handleCompleteOnboarding.bind(this));

    on("addAutocompleteModel", this.handleAddAutocompleteModel.bind(this));

    on("stats/getTokensPerDay", async (msg) => {
      const rows = await DevDataSqliteDb.getTokensPerDay();
      return rows;
    });
    on("stats/getTokensPerModel", async (msg) => {
      const rows = await DevDataSqliteDb.getTokensPerModel();
      return rows;
    });
    on("stats/getProviderUsage", async (msg) => {
      return DevDataSqliteDb.getProviderUsage();
    });

    on("index/forceReIndex", async ({ data }) => {
      const { config } = await this.configHandler.loadConfig();
      if (!config || config.disableIndexing) {
        return; // TODO silent in case of commands?
      }
      walkDirCache.invalidate();
      if (data?.shouldClearIndexes) {
        await this.codeBaseIndexer.clearIndexes();
      }
      const dirs = data?.dirs ?? (await this.ide.getWorkspaceDirs());
      await this.codeBaseIndexer.refreshCodebaseIndex(dirs);
    });
    on("index/setPaused", (msg) => {
      this.globalContext.update("indexingPaused", msg.data);
      // Update using the new setter instead of token
      this.codeBaseIndexer.paused = msg.data;
    });
    on("index/indexingProgressBarInitialized", async (msg) => {
      // Triggered when progress bar is initialized.
      // If a non-default state has been stored, update the indexing display to that state
      const currentState = this.codeBaseIndexer.currentIndexingState;

      if (currentState.status !== "loading") {
        void this.messenger.request("indexProgress", currentState);
      }
    });

    // File changes - TODO - remove remaining logic for these from IDEs where possible
    on("files/changed", this.handleFilesChanged.bind(this));
    const refreshIfNotIgnored = async (uris: string[]) => {
      const toRefresh: string[] = [];
      for (const uri of uris) {
        const ignore = await shouldIgnore(uri, this.ide);
        if (!ignore) {
          toRefresh.push(uri);
        }
      }
      if (toRefresh.length > 0) {
        this.messenger.send("refreshSubmenuItems", {
          providers: ["file"],
        });
        const { config } = await this.configHandler.loadConfig();
        if (config && !config.disableIndexing) {
          await this.codeBaseIndexer.refreshCodebaseIndexFiles(toRefresh);
        }
      }
    };

    on("files/created", async ({ data }) => {
      if (!data?.uris?.length) {
        return;
      }

      walkDirCache.invalidate();
      void refreshIfNotIgnored(data.uris);

      const colocatedRulesUris = data.uris.filter(isColocatedRulesFile);
      const nonColocatedRuleUris = data.uris.filter(
        (uri) => !isColocatedRulesFile(uri),
      );
      if (colocatedRulesUris.length) {
        const rulesCache = CodebaseRulesCache.getInstance();
        await Promise.all(
          colocatedRulesUris.map((uri) => rulesCache.update(this.ide, uri)),
        );
        await this.configHandler.reloadConfig("Codebase rule file created");
      }

      // If it's a local config being created, we want to reload all configs so it shows up in the list
      if (nonColocatedRuleUris.some(isContinueAgentConfigFile)) {
        await this.configHandler.refreshAll("Local config file created");
      } else if (nonColocatedRuleUris.some(affectsConfig)) {
        await this.configHandler.reloadConfig(
          ".continue config-related file created",
        );
      }
    });

    on("files/deleted", async ({ data }) => {
      if (!data?.uris?.length) {
        return;
      }

      walkDirCache.invalidate();
      void refreshIfNotIgnored(data.uris);

      const colocatedRulesUris = data.uris.filter(isColocatedRulesFile);
      const nonColocatedRuleUris = data.uris.filter(
        (uri) => !isColocatedRulesFile(uri),
      );

      if (colocatedRulesUris.length) {
        const rulesCache = CodebaseRulesCache.getInstance();
        await Promise.all(
          colocatedRulesUris.map((uri) => rulesCache.remove(this.ide, uri)),
        );
        await this.configHandler.reloadConfig("Codebase rule file deleted");
      }

      // If it's a local config being deleted, we want to reload all configs so it disappears from the list
      if (nonColocatedRuleUris.some(isContinueAgentConfigFile)) {
        await this.configHandler.refreshAll("Local config file deleted");
      } else if (nonColocatedRuleUris.some(affectsConfig)) {
        await this.configHandler.reloadConfig(
          ".continue config-related file deleted",
        );
      }
    });

    on("files/closed", async ({ data }) => {
      console.debug("deleteChain called from files/closed");
      await NextEditProvider.getInstance().deleteChain();

      try {
        const fileUris = await this.ide.getOpenFiles();
        if (fileUris) {
          const filepaths = fileUris.map((uri) => uri.toString());

          if (!prevFilepaths.filepaths.length) {
            prevFilepaths.filepaths = filepaths;
          }

          // If there is a removal, including if the number of tabs is the same (which can happen with temp tabs)
          if (filepaths.length <= prevFilepaths.filepaths.length) {
            // Remove files from cache that are no longer open (i.e. in the cache but not in the list of opened tabs)
            for (const [key, _] of openedFilesLruCache.entriesDescending()) {
              if (!filepaths.includes(key)) {
                openedFilesLruCache.delete(key);
              }
            }
          }
          prevFilepaths.filepaths = filepaths;
        }
      } catch (e) {
        Logger.error(
          `didChangeVisibleTextEditors: failed to update openedFilesLruCache`,
        );
      }

      if (data.uris) {
        this.messenger.send("didCloseFiles", {
          uris: data.uris,
        });
      }
    });

    on("files/opened", async ({ data: { uris } }) => {
      if (uris) {
        for (const filepath of uris) {
          try {
            const ignore = await shouldIgnore(filepath, this.ide);
            if (!ignore) {
              // Set the active file as most recently used (need to force recency update by deleting and re-adding)
              if (openedFilesLruCache.has(filepath)) {
                openedFilesLruCache.delete(filepath);
              }
              openedFilesLruCache.set(filepath, filepath);
            }
          } catch (e) {
            Logger.error(
              `files/opened: failed to update openedFiles cache for ${filepath}`,
            );
          }
        }
      }
    });

    on("files/smallEdit", async ({ data }) => {
      const EDIT_AGGREGATION_OPTIONS = {
        deltaT: 1.0,
        deltaL: 5,
        maxEdits: 500,
        maxDuration: 120.0,
        contextSize: 5,
      };

      EditAggregator.getInstance(
        EDIT_AGGREGATION_OPTIONS,
        (
          beforeAfterdiff: BeforeAfterDiff,
          cursorPosBeforeEdit: Position,
          cursorPosAfterPrevEdit: Position,
        ) => {
          void processSmallEdit(
            beforeAfterdiff,
            cursorPosBeforeEdit,
            cursorPosAfterPrevEdit,
            data.configHandler,
            data.getDefsFromLspFunction,
            this.ide,
          );
        },
      );

      const workspaceDir =
        data.actions.length > 0 ? data.actions[0].workspaceDir : undefined;

      // Store the latest context data
      const instance = EditAggregator.getInstance();
      (instance as any).latestContextData = {
        configHandler: data.configHandler,
        getDefsFromLspFunction: data.getDefsFromLspFunction,
        recentlyEditedRanges: data.recentlyEditedRanges,
        recentlyVisitedRanges: data.recentlyVisitedRanges,
        workspaceDir: workspaceDir,
      };

      // queueMicrotask prevents blocking the UI thread during typing
      queueMicrotask(() => {
        void EditAggregator.getInstance().processEdits(data.actions);
      });
    });

    // Docs, etc. indexing
    on("indexing/reindex", async (msg) => {
      if (msg.data.type === "docs") {
        void this.docsService.reindexDoc(msg.data.id);
      }
    });
    on("indexing/abort", async (msg) => {
      if (msg.data.type === "docs") {
        this.docsService.abort(msg.data.id);
      }
    });
    on("indexing/setPaused", async (msg) => {
      if (msg.data.type === "docs") {
      }
    });
    on("docs/initStatuses", async (msg) => {
      void this.docsService.initStatuses();
    });
    on("docs/getDetails", async (msg) => {
      return await this.docsService.getDetails(msg.data.startUrl);
    });
    on("docs/getIndexedPages", async (msg) => {
      const pages = await this.docsService.getIndexedPages(msg.data.startUrl);
      return Array.from(pages);
    });

    on("didChangeSelectedProfile", async (msg) => {
      if (msg.data.id) {
        await this.configHandler.setSelectedProfileId(msg.data.id);
      }
    });

    on("auth/getAuthUrl", async (_msg) => {
      return { url: "" };
    });

    on("tools/call", async ({ data: { toolCall, sessionId, mode } }) =>
      this.handleToolCall(toolCall, sessionId, mode),
    );

    // Subagents (3F): GUI Stop cannot abort an in-flight tools/call,
    // so it cancels delegate trees explicitly; cards persist on disk
    // and restore (non-terminal -> cancelled, never resumed).
    on("subagent/cancel", (msg) => {
      return {
        cancelled: msg.data?.sessionId ? cancelSubagentTrees(msg.data) : 0,
      };
    });
    on("subagent/cards", (msg) => {
      const cards = getSubagentCardStore().restore({
        liveIds: getActiveSubagentIds(),
      });
      const sessionId = msg.data?.sessionId;
      return sessionId
        ? cards.filter((c) => !c.sessionId || c.sessionId === sessionId)
        : cards;
    });
    // #112: one-time legacy card import if the event store is empty,
    // then durable history merges with live fleet state.
    fleetService.legacyCardSource = () => getSubagentCardStore().list();
    // #115: worktree ownership, orphan detection and historical
    // integration resolve against the open workspace root.
    fleetService.workspaceRootProvider = async () => {
      const dirs = await this.ide
        .getWorkspaceDirs()
        .catch(() => [] as string[]);
      for (const dir of dirs) {
        if (!dir.startsWith("file:")) continue;
        try {
          return fileURLToPath(dir);
        } catch {
          continue;
        }
      }
      return undefined;
    };
    void fleetService.ensureHistoryLoaded();
    const fleetWorkspaceRoots = async (): Promise<string[]> => {
      const dirs = await this.ide
        .getWorkspaceDirs()
        .catch(() => [] as string[]);
      return dirs.flatMap((dir) => {
        if (!dir.startsWith("file:")) return [];
        try {
          return [fileURLToPath(dir)];
        } catch {
          return [];
        }
      });
    };
    // Fresh extras from current config for human fleet actions
    // (resume #115, recipe launch #116), approval channel included.
    const fleetExtras = async (
      sessionId: string | undefined,
    ): Promise<ToolExtras> => {
      const { config } = await this.configHandler.loadConfig();
      if (!config) throw new Error("Config not loaded");
      if (!config.selectedModelByRole.chat) {
        throw new Error("No chat model selected");
      }
      const tool =
        config.tools.find(
          (t) => t.function.name === BuiltInToolNames.Delegate,
        ) ?? config.tools[0];
      return {
        config,
        ide: this.ide,
        llm: config.selectedModelByRole.chat,
        fetch: (url, init) =>
          fetchwithRequestOptions(url, init, config.requestOptions),
        tool,
        subagentDepth: 0,
        sessionId,
        subagentCardSink: getSubagentCardStore(),
        onSubagentEvent: (event: SubagentEvent) => {
          this.messenger.send("subagent/event", event);
        },
        subagentToolExecutor: (
          tool: Tool,
          toolCall: ToolCall,
          extras: ToolExtras,
        ) => callTool(tool, toolCall, extras),
        requestSubagentApproval: async (request: SubagentApprovalRequest) => {
          const result = await this.messenger.request(
            "subagent/requestApproval",
            request,
          );
          return result ?? { approved: false, reason: "No approval handler" };
        },
      };
    };
    on("fleet/cancelWorker", (msg) => ({
      cancelled: fleetService.cancelWorker(
        msg.data.workerId,
        msg.data.reason?.trim() || "Cancelled by user",
      ),
    }));
    on("fleet/retryWorker", (msg) => ({
      attempt: fleetService.retryWorker(msg.data.workerId).number,
    }));
    on("fleet/steerWorker", (msg) =>
      fleetService.steerWorker(
        msg.data.workerId,
        requireInstruction(msg.data.instruction),
      ),
    );
    on("fleet/followUpWorker", (msg) => ({
      attempt: fleetService.followUpWorker(
        msg.data.workerId,
        requireInstruction(msg.data.instruction),
      ).number,
    }));
    // Explicit human resume (#115): fresh extras from current config,
    // approval channel included; nothing auto-resumes on startup.
    on("fleet/resumeWorker", async (msg) => {
      await fleetService.ensureHistoryLoaded();
      const worker = fleetService.getWorker(msg.data.workerId);
      if (!worker) throw new Error(`Unknown worker ${msg.data.workerId}`);
      // No parent session after a restart: approval prompts must
      // show in whichever GUI session is open, never hang unseen.
      return resumeFleetWorker(msg.data.workerId, await fleetExtras(undefined));
    });
    on("fleet/recovery", async () => {
      await fleetService.ensureHistoryLoaded();
      return fleetService.getRecoverySummary();
    });
    on("fleet/listRuns", async (msg) => {
      await fleetService.ensureHistoryLoaded();
      return fleetService.listRuns(msg.data?.parentSessionId);
    });
    on("fleet/getRun", async (msg) => {
      await fleetService.ensureHistoryLoaded();
      const run = fleetService.getRun(msg.data.runId);
      return (
        run && {
          run,
          workers: fleetService.getRunWorkers(run.runId),
          lastSeq: fleetService.getEvents(run.runId).length,
        }
      );
    });
    on("fleet/events", async (msg) => {
      await fleetService.ensureHistoryLoaded();
      return fleetService.getEvents(msg.data.runId, msg.data.afterSeq);
    });
    // Human-controlled diff integration (#111): GUI actions only, no
    // delegate tool exposes accept, so models cannot apply changes.
    on("fleet/prepareIntegration", (msg) =>
      fleetService.prepareIntegration(msg.data.workerIds),
    );
    on("fleet/acceptIntegration", (msg) =>
      fleetService.acceptIntegration(msg.data.candidateId, msg.data.workerId),
    );
    on("fleet/rejectIntegration", (msg) =>
      fleetService.rejectIntegration(msg.data.workerId),
    );
    on("fleet/disposeIntegration", async (msg) => ({
      disposed: await fleetService.disposeIntegration(msg.data.workerId),
    }));
    // Fleet recipes (#116): listing only reads files; launching is an
    // explicit human action from the GUI confirmation, never a model
    // tool call and never automatic on discovery.
    on("fleet/listRecipes", async () =>
      discoverFleetRecipes({
        workspaceRoots: await fleetWorkspaceRoots(),
      }),
    );
    on("fleet/launchRecipe", async (msg) => {
      const discovered = discoverFleetRecipes({
        workspaceRoots: await fleetWorkspaceRoots(),
      });
      const loaded = findFleetRecipe(
        discovered,
        msg.data.name,
        msg.data.source,
      );
      if (!loaded) {
        throw new Error(
          `Unknown fleet recipe "${msg.data.name}"${msg.data.source ? ` from ${msg.data.source}` : ""}`,
        );
      }
      return launchFleetRecipe(
        loaded,
        msg.data.inputs,
        fleetRecipeResolver(discovered),
        await fleetExtras(msg.data.sessionId),
      );
    });
    fleetService.onEvent((event) => this.messenger.send("fleet/event", event));
    // Batch image rename (#151): explicit human GUI action only. The
    // service enumerates the workspace itself and calls the selected
    // vision model once per image with fresh context; no model tool
    // can launch it. Deps reload config so model choices stay current.
    const imageRenameService = new ImageRenameService(async () => {
      const { config } = await this.configHandler.loadConfig();
      if (!config) throw new Error("Config not loaded");
      return {
        ide: this.ide,
        models: config.modelsByRole.chat,
        selectedModel: config.selectedModelByRole.chat,
      };
    });
    imageRenameService.onStatus((status) =>
      this.messenger.send("imageRename/event", status),
    );
    on("imageRename/status", async () => imageRenameService.status());
    on("imageRename/start", async (msg) => {
      const mode = msg.data?.mode;
      if (mode !== "propose" && mode !== "apply") {
        throw new Error('Image rename mode must be "propose" or "apply".');
      }
      const limit = msg.data?.limit;
      if (
        limit !== undefined &&
        (!Number.isInteger(limit) || limit < 1 || limit > 10000)
      ) {
        throw new Error(
          "Image rename limit must be an integer from 1 to 10000.",
        );
      }
      return imageRenameService.start({
        mode,
        modelTitle:
          typeof msg.data?.modelTitle === "string"
            ? msg.data.modelTitle
            : undefined,
        limit,
      });
    });
    on("imageRename/pause", () => imageRenameService.pause());
    on("imageRename/undo", async () => imageRenameService.undo());
    on("subagent/cards/clear", () => {
      getSubagentCardStore().clear();
    });

    on(
      "tools/evaluatePolicy",
      async ({ data: { toolName, basePolicy, parsedArgs, processedArgs } }) => {
        const { config } = await this.configHandler.loadConfig();
        if (!config) {
          throw new Error("Config not loaded");
        }

        const tool = config.tools.find((t) => t.function.name === toolName);
        if (!tool) {
          return { policy: basePolicy };
        }

        // Extract display value for specific tools
        let displayValue: string | undefined;
        if (toolName === "runTerminalCommand" && parsedArgs.command) {
          displayValue = parsedArgs.command as string;
        }

        if (tool.evaluateToolCallPolicy) {
          const evaluatedPolicy = tool.evaluateToolCallPolicy(
            basePolicy,
            parsedArgs,
            processedArgs,
          );
          return { policy: evaluatedPolicy, displayValue };
        }
        return { policy: basePolicy, displayValue };
      },
    );

    on("tools/preprocessArgs", async ({ data: { toolName, args } }) => {
      const { config } = await this.configHandler.loadConfig();
      if (!config) {
        throw new Error("Config not loaded");
      }

      const tool = config.tools.find((t) => t.function.name === toolName);
      if (!tool) {
        return unavailableTool(toolName);
      }

      try {
        const preprocessedArgs = await tool.preprocessArgs?.(args, {
          ide: this.ide,
        });
        return {
          preprocessedArgs,
        };
      } catch (e) {
        let errorReason =
          e instanceof ContinueError ? e.reason : ContinueErrorReason.Unknown;
        let errorMessage =
          e instanceof Error
            ? e.message
            : `Error preprocessing tool call args for ${toolName}\n${JSON.stringify(args)}`;
        return {
          preprocessedArgs: undefined,
          errorReason,
          errorMessage,
        };
      }
    });

    on("isItemTooBig", async ({ data: { item } }) => {
      return this.isItemTooBig(item);
    });

    // Process state handlers
    on("process/markAsBackgrounded", async ({ data: { toolCallId } }) => {
      markProcessAsBackgrounded(toolCallId);
    });

    on(
      "process/isBackgrounded",
      async ({ data: { toolCallId }, messageId }) => {
        const isBackgrounded = isProcessBackgrounded(toolCallId);
        return isBackgrounded; // Return true to indicate the message was handled successfully
      },
    );

    on("process/killTerminalProcess", async ({ data: { toolCallId } }) => {
      await killTerminalProcess(toolCallId);
    });

    on("models/fetch", async (msg) => {
      try {
        return await fetchModels(
          msg.data.provider,
          msg.data.apiKey,
          msg.data.apiBase,
        );
      } catch (error: any) {
        void this.ide.showToast("error", error.message);
        return [];
      }
    });
  }

  private async handleToolCall(
    toolCall: ToolCall,
    sessionId?: string,
    mode?: MessageModes,
  ) {
    const delegate = toolCall.function.name === BuiltInToolNames.Delegate;
    if (delegate && (mode !== "agent" || !sessionId?.trim())) {
      throw new Error("Delegation requires an active Agent mode session");
    }
    const pending = delegate
      ? registerSubagentTree(toolCall.id, sessionId)
      : undefined;
    const abortSignal = pending?.tree.controller.signal;
    let loaded;
    try {
      const loading = this.configHandler.loadConfig();
      loaded = abortSignal
        ? await raceAbort(loading, abortSignal)
        : await loading;
    } finally {
      pending?.close();
    }
    const { config } = loaded;
    if (!config) {
      throw new Error("Config not loaded");
    }

    const tool = config.tools.find(
      (t) => t.function.name === toolCall.function.name,
    );

    if (!tool) {
      return { contextItems: [], ...unavailableTool(toolCall.function.name) };
    }

    if (!config.selectedModelByRole.chat) {
      throw new Error("No chat model selected");
    }

    // Define a callback for streaming output updates
    const onPartialOutput = (params: {
      toolCallId: string;
      contextItems: ContextItem[];
    }) => {
      this.messenger.send("toolCallPartialOutput", params);
    };

    const result = await callTool(tool, toolCall, {
      config,
      ide: this.ide,
      llm: config.selectedModelByRole.chat,
      fetch: (url, init) =>
        fetchwithRequestOptions(url, init, config.requestOptions),
      tool,
      toolCallId: toolCall.id,
      onPartialOutput,
      codeBaseIndexer: this.codeBaseIndexer,
      // Subagent session spawning (PR-F): the delegate tool runs isolated
      // sessions in core; live events and approval requests go to the GUI,
      // which applies the parent's exact mode/tool policy (never more
      // permissive) and asks the user in Manual mode.
      subagentDepth: 0,
      abortSignal,
      sessionId,
      subagentCardSink: getSubagentCardStore(),
      onSubagentEvent: (event) => {
        this.messenger.send("subagent/event", event);
      },
      subagentToolExecutor: (tool, toolCall, extras) =>
        callTool(tool, toolCall, extras),
      requestSubagentApproval: async (request) => {
        const result = await this.messenger.request(
          "subagent/requestApproval",
          request,
        );
        // Fail closed if no GUI handler answered (e.g. headless engine).
        return result ?? { approved: false, reason: "No approval handler" };
      },
    });

    return result;
  }

  private async isItemTooBig(item: ContextItemWithId) {
    const { config } = await this.configHandler.loadConfig();
    if (!config) {
      return false;
    }

    const llm = config?.selectedModelByRole.chat;
    if (!llm) {
      throw new Error("No chat model selected");
    }

    const tokens = countTokens(item.content, llm.model);

    if (tokens > llm.contextLength - llm.completionOptions!.maxTokens!) {
      return true;
    }

    return false;
  }

  private handleAddAutocompleteModel(
    msg: Message<{
      model: ModelDescription;
    }>,
  ) {
    const model = msg.data.model;
    assertNoPlaintextApiKey(model.apiKey);
    editConfigFile(
      (config) => {
        return {
          ...config,
          tabAutocompleteModel: model,
        };
      },
      (config) => ({
        ...config,
        models: [
          ...(config.models ?? []),
          {
            name: model.title,
            provider: model.provider,
            model: model.model,
            apiKey: model.apiKey,
            roles: ["autocomplete"],
            apiBase: model.apiBase,
          },
        ],
      }),
    );
    void this.configHandler.reloadConfig("Autocomplete model added");
  }

  private async handleFilesChanged({
    data,
  }: Message<{
    uris?: string[];
  }>): Promise<void> {
    if (data?.uris?.length) {
      const diffCache = GitDiffCache.getInstance(getDiffFn(this.ide));
      diffCache.invalidate();
      walkDirCache.invalidate(); // safe approach for now - TODO - only invalidate on relevant changes
      const currentProfileUri =
        this.configHandler.currentProfile?.profileDescription.uri ?? "";
      for (const uri of data.uris) {
        if (URI.equal(uri, currentProfileUri)) {
          // Trigger a toast notification to provide UI feedback that config has been updated
          const showToast =
            this.globalContext.get("showConfigUpdateToast") ?? true;
          if (showToast) {
            const selection = await this.ide.showToast(
              "info",
              "Config updated",
              "Don't show again",
            );
            if (selection === "Don't show again") {
              this.globalContext.update("showConfigUpdateToast", false);
            }
          }
          await this.configHandler.reloadConfig(
            "Current profile config file updated",
          );
          continue;
        }
        if (isColocatedRulesFile(uri)) {
          try {
            const codebaseRulesCache = CodebaseRulesCache.getInstance();
            await codebaseRulesCache.update(this.ide, uri);
            await this.configHandler.reloadConfig("Codebase rule update");
          } catch (e) {
            Logger.error(`Failed to update codebase rule: ${e}`);
          }
        } else if (affectsConfig(uri)) {
          await this.configHandler.reloadConfig(
            "Local config-related file updated",
          );
        } else if (
          uri.endsWith(".continueignore") ||
          uri.endsWith(".gitignore")
        ) {
          // Reindex the workspaces
          this.invoke("index/forceReIndex", {
            shouldClearIndexes: true,
          });
        } else {
          const { config } = await this.configHandler.loadConfig();
          if (config && !config.disableIndexing) {
            // Reindex the file
            const ignore = await shouldIgnore(uri, this.ide);
            if (!ignore) {
              await this.codeBaseIndexer.refreshCodebaseIndexFiles([uri]);
            }
          }
        }
      }
    }
  }

  private async handleListModels(msg: Message<{ title: string }>) {
    const { config } = await this.configHandler.loadConfig();
    if (!config) {
      return [];
    }

    const model =
      config.modelsByRole.chat.find(
        (model) => model.title === msg.data.title,
      ) ??
      config.modelsByRole.chat.find((model) =>
        model.title?.startsWith(msg.data.title),
      );

    try {
      if (model) {
        return await model.listModels();
      } else {
        if (msg.data.title === "Ollama") {
          const models = await new Ollama({ model: "" }).listModels();
          return models;
        } else if (msg.data.title === "Lemonade") {
          const models = await new Lemonade({ model: "" }).listModels();
          return models;
        } else {
          return undefined;
        }
      }
    } catch (e) {
      console.debug(`Error listing Ollama models: ${e}`);
      return undefined;
    }
  }

  private async handleCompleteOnboarding(
    msg: Message<CompleteOnboardingPayload>,
  ) {
    const { mode, provider, apiKey } = msg.data;

    let editConfigYamlCallback: (config: ConfigYaml) => ConfigYaml;

    switch (mode) {
      case OnboardingModes.LOCAL:
        editConfigYamlCallback = setupLocalConfig;
        break;

      case OnboardingModes.API_KEY:
        if (provider && apiKey) {
          editConfigYamlCallback = (config: ConfigYaml) =>
            setupProviderConfig(config, provider, apiKey);
        } else {
          editConfigYamlCallback = setupQuickstartConfig;
        }
        break;

      default:
        Logger.error(`Invalid mode: ${mode}`);
        editConfigYamlCallback = (config) => config;
    }

    editConfigFile((c) => c, editConfigYamlCallback);

    void this.configHandler.reloadConfig("Onboarding completed");
  }

  private getContextItems = async (
    msg: Message<{
      name: string;
      query: string;
      fullInput: string;
      selectedCode: RangeInFile[];
      isInAgentMode: boolean;
    }>,
  ) => {
    const { config } = await this.configHandler.loadConfig();
    if (!config) {
      return [];
    }

    const { name, query, fullInput, selectedCode } = msg.data;

    const llm = (await this.configHandler.loadConfig()).config
      ?.selectedModelByRole.chat;

    if (!llm) {
      throw new Error("No chat model selected");
    }

    const provider = config.contextProviders?.find(
      (provider) => provider.description.title === name,
    );
    if (!provider) {
      return [];
    }

    try {
      const items = await provider.getContextItems(query, {
        config,
        llm,
        embeddingsProvider: config.selectedModelByRole.embed,
        fullInput,
        ide: this.ide,
        selectedCode,
        reranker: config.selectedModelByRole.rerank,
        fetch: (url, init) =>
          // Important note: context providers fetch uses global request options not LLM request options
          // Because LLM calls are handled separately
          fetchwithRequestOptions(url, init, config.requestOptions),
        isInAgentMode: msg.data.isInAgentMode,
      });

      return items.map((item) => {
        const id: ContextItemId = {
          providerTitle: provider.description.title,
          itemId: uuidv4(),
        };

        return { ...item, id };
      });
    } catch (e) {
      let knownError = false;

      if (e instanceof Error) {
        // After removing transformers JS embeddings provider from jetbrains
        // Should no longer see this error
        // if (e.message.toLowerCase().includes("embeddings provider")) {
        //   knownError = true;
        //   const toastOption = "See Docs";
        //   void this.ide
        //     .showToast(
        //       "error",
        //       `Set up an embeddings model to use @${name}`,
        //       toastOption,
        //     )
        //     .then((userSelection) => {
        //       if (userSelection === toastOption) {
        //         void this.ide.openUrl(
        //           "https://docs.continue.dev/customize/model-roles/embeddings",
        //         );
        //       }
        //     });
        // }
      }
      if (!knownError) {
        void this.ide.showToast(
          "error",
          `Error getting context items from ${name}: ${e}`,
        );
      }
      return [];
    }
  };
}
