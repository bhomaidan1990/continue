import { Console } from "node:console";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { Core } from "core/core";
import { FromCoreProtocol, ToCoreProtocol } from "core/protocol";
import { ReverseMessageIde } from "core/protocol/messenger/reverseMessageIde";

import { registerApplyHandlers } from "./applyEdits";

import { IpcMessenger } from "./IpcMessenger";
import { NodeIde } from "./NodeIde";
import { runHeadlessCli } from "./runCli";

globalThis.console = new Console(process.stderr, process.stderr);

const workspaceDir = process.argv[2];
// Headless `continue run` / `continue schedule …` (PR-G): when the first
// argument is a CLI command instead of a workspace dir, run it and exit
// with its exit code. stdout is reserved for run output / JSON (console
// is redirected to stderr above).
if (
  workspaceDir === "run" ||
  workspaceDir === "schedule" ||
  workspaceDir === "help" ||
  workspaceDir === "--help"
) {
  runHeadlessCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
} else if (!workspaceDir) {
  console.error(
    "usage: engine <workspace-dir> | engine run --prompt <text> [--json] | engine schedule <list|add|…>",
  );
  process.exit(2);
} else {
  startEngine(workspaceDir);
}

function startEngine(workspaceDir: string) {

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
}
