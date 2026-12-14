import { Console } from "node:console";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { Core } from "core/core";
import { FromCoreProtocol, ToCoreProtocol } from "core/protocol";
import { ReverseMessageIde } from "core/protocol/messenger/reverseMessageIde";

import { registerApplyHandlers } from "./applyEdits";

import { IpcMessenger } from "./IpcMessenger";
import { NodeIde } from "./NodeIde";

globalThis.console = new Console(process.stderr, process.stderr);

const workspaceDir = process.argv[2];
if (!workspaceDir) {
  console.error("usage: engine <workspace-dir>");
  process.exit(2);
}

const ide = new NodeIde(pathToFileURL(resolve(workspaceDir)).href);

class EngineMessenger extends IpcMessenger<ToCoreProtocol, FromCoreProtocol> {
  request<T extends keyof FromCoreProtocol>(
    messageType: T,
    data: FromCoreProtocol[T][0],
  ): Promise<FromCoreProtocol[T][1]> {
    if (messageType === "getIdeInfo") {
      return ide.getIdeInfo() as Promise<FromCoreProtocol[T][1]>;
    }
    if (messageType === "getIdeSettings") {
      return ide.getIdeSettings() as Promise<FromCoreProtocol[T][1]>;
    }
    return super.request(messageType, data);
  }
}

const messenger = new EngineMessenger();
ide.showToast = (...params) => messenger.request("showToast", params);
const core = new Core(messenger, ide);
new ReverseMessageIde(messenger.on.bind(messenger) as any, ide);
registerApplyHandlers(messenger as any, core, ide);
