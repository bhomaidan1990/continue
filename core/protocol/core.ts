import type { ToCoreFromIdeOrWebviewProtocol as WireProtocol } from "@continuedev/shared/protocol/core";
import type { RangeInFileWithNextEditInfo } from "../index";
import type { AutocompleteCodeSnippet } from "../autocomplete/snippets/types";
import type { GetLspDefinitionsFunction } from "../autocomplete/types";
import type { RecentlyEditedRange } from "../autocomplete/util/types";
import type { ConfigHandler } from "../config/ConfigHandler";

export {
  OnboardingModes,
  type ListHistoryOptions,
} from "@continuedev/shared/protocol/core";

export type BackendProtocol = {
  // Main-process SecretStore injection into the engine env. Sent only
  // by desktop main; renderer-originated secrets/* messages are dropped
  // in main; it is not part of the webview-to-core protocol.
  "secrets/setEnv": [{ name: string; value: string }, void];
  "files/smallEdit": [
    {
      actions: RangeInFileWithNextEditInfo[];
      configHandler: ConfigHandler;
      getDefsFromLspFunction: GetLspDefinitionsFunction;
      recentlyEditedRanges: RecentlyEditedRange[];
      recentlyVisitedRanges: AutocompleteCodeSnippet[];
    },
    void,
  ];
};

export type ToCoreFromIdeOrWebviewProtocol = WireProtocol & BackendProtocol;
