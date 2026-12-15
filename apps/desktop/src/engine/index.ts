import { Console } from "node:console";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type { FromCoreProtocol, ToCoreProtocol } from "core/protocol";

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
  // Dynamic import: the CLI path must not eagerly load Core (and its
  // native indexing dependencies) just to run a headless prompt.
  import("./runCli")
    .then(({ runHeadlessCli }) => runHeadlessCli(process.argv.slice(2)))
    .then(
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
  void startEngine(workspaceDir);
}

async function startEngine(workspaceDir: string) {
  const [
    { Core },
    { ReverseMessageIde },
    { registerApplyHandlers },
    { IpcMessenger },
    { NodeIde },
  ] = await Promise.all([
    import("core/core"),
    import("core/protocol/messenger/reverseMessageIde"),
    import("./applyEdits"),
    import("./IpcMessenger"),
    import("./NodeIde"),
  ]);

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
  // Ready handshake (PR-2.2 / ADR-04): main queues GUI messages until
  // this arrives and refuses a schema/generation/workspace mismatch.
  // Headless CLI runs never reach here and emit nothing.
  if (messenger.engineGeneration !== undefined) {
    messenger.send(
      "engine/ready" as any,
      {
        schemaVersion: 1,
        engineGeneration: messenger.engineGeneration,
        workspaceId: messenger.workspaceId,
      } as any,
    );
  }
}
