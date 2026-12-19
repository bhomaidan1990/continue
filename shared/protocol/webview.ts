import type { FleetEvent } from "../fleet/events";
import type { ImageRenameStatus } from "../imageRename/types";
import type { ConfigResult } from "../config/yaml-schema/browser";
import type {
  BrowserSerializedContinueConfig,
  ContextItemWithId,
  ContextProviderName,
  IndexingProgressUpdate,
  IndexingStatus,
  SubagentApprovalRequest,
  SubagentEvent,
} from "../index";
import type { ProfileDescription } from "../contracts/profile";

export type ToWebviewFromIdeOrCoreProtocol = {
  configUpdate: [
    {
      result: ConfigResult<BrowserSerializedContinueConfig>;
      profileId: string | null;
      profiles: ProfileDescription[];
    },
    void,
  ];
  getDefaultModelTitle: [undefined, string | undefined];
  indexProgress: [IndexingProgressUpdate, void]; // Codebase
  "indexing/statusUpdate": [IndexingStatus, void]; // Docs, etc.
  refreshSubmenuItems: [
    {
      providers: "all" | "dependsOnIndexing" | ContextProviderName[];
    },
    void,
  ];
  didCloseFiles: [{ uris: string[] }, void];
  isContinueInputFocused: [undefined, boolean];
  addContextItem: [
    {
      historyIndex: number;
      item: ContextItemWithId;
    },
    void,
  ];
  setTTSActive: [boolean, void];
  getWebviewHistoryLength: [undefined, number];
  getCurrentSessionId: [undefined, string];
  "jetbrains/setColors": [Record<string, string | null | undefined>, void];
  sessionUpdate: [{ sessionInfo: any | undefined }, void];
  toolCallPartialOutput: [{ toolCallId: string; contextItems: any[] }, void];
  // Subagents (PR-F): live card events + approval requests. The approval
  // request is core->webview request/response so the GUI can apply the
  // parent's exact mode/tool policy and ask the user in Manual mode.
  "subagent/event": [SubagentEvent, void];
  "subagent/requestApproval": [
    SubagentApprovalRequest,
    { approved: boolean; reason?: string },
  ];
  "fleet/event": [FleetEvent, void];
  "imageRename/event": [ImageRenameStatus, void];
};
