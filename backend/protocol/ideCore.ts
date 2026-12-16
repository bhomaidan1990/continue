import type { ToCoreFromIdeProtocol as WireProtocol } from "@continuedev/shared/protocol/ideCore";
import type { BackendProtocol } from "./core";

export type { ToIdeFromCoreProtocol } from "@continuedev/shared/protocol/ideCore";
export type ToCoreFromIdeProtocol = WireProtocol & BackendProtocol;
