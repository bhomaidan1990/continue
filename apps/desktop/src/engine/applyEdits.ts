import { ApplyState, ApplyToFilePayload, IDE } from "core";
import { Core } from "core/core";
import { ApplyAbortManager } from "core/edit/applyAbortManager";
import { applyCodeBlock } from "core/edit/lazy/applyCodeBlock";
import { inferResolvedUriFromRelativePath } from "core/util/ideUtils";
import { getUriPathBasename } from "core/util/uri";

interface Bus {
  on(messageType: string, handler: (msg: any) => unknown): void;
  send(messageType: string, data: unknown): void;
}

type Pending = Omit<ApplyState, "status">;

export function registerApplyHandlers(messenger: Bus, core: Core, ide: IDE) {
  const pending = new Map<string, Pending>();

  const sendState = (state: ApplyState) =>
    messenger.send("updateApplyState", state);

  const resolveUri = async (filepath: string) =>
    filepath.includes("://")
      ? filepath
      : inferResolvedUriFromRelativePath(filepath, ide);

  const computeFinal = async (
    uri: string,
    original: string,
    payload: ApplyToFilePayload,
  ) => {
    if (payload.isSearchAndReplace || original.trim() === "") {
      return payload.text;
    }
    const { config } = await core.configHandler.loadConfig();
    const llm =
      config?.selectedModelByRole.apply ?? config?.selectedModelByRole.chat;
    if (!llm) {
      throw new Error('No model with roles "apply" or "chat" found in config.');
    }
    const { diffLinesGenerator } = await applyCodeBlock(
      original,
      payload.text,
      getUriPathBasename(uri),
      llm,
      ApplyAbortManager.getInstance().get(uri),
    );
    const lines: string[] = [];
    for await (const line of diffLinesGenerator) {
      if (line.type !== "old") {
        lines.push(line.line);
      }
    }
    return lines.join("\n");
  };

  messenger.on("applyToFile", async (msg: any) => {
    const payload: ApplyToFilePayload = msg.data;
    const uri = await resolveUri(payload.filepath ?? "");
    const original = (await ide.fileExists(uri)) ? await ide.readFile(uri) : "";
    const base = {
      streamId: payload.streamId,
      filepath: uri,
      toolCallId: payload.toolCallId,
      originalFileContent: original,
    };
    sendState({ ...base, status: "streaming" });
    const fileContent = await computeFinal(uri, original, payload);
    if (original.trim() === "") {
      await ide.writeFile(uri, fileContent);
      sendState({ ...base, status: "closed", numDiffs: 0, fileContent });
      return;
    }
    const state = { ...base, numDiffs: 1, fileContent };
    pending.set(payload.streamId, state);
    sendState({ ...state, status: "done" });
  });

  const settle = async (msg: any, accept: boolean) => {
    const { streamId, filepath } = msg.data ?? {};
    const key =
      streamId ??
      [...pending.entries()].find(([, s]) => s.filepath === filepath)?.[0];
    const state = key ? pending.get(key) : undefined;
    if (!key || !state) {
      return;
    }
    pending.delete(key);
    if (accept) {
      await ide.writeFile(state.filepath!, state.fileContent!);
    }
    sendState({ ...state, status: "closed", numDiffs: 0 });
  };

  messenger.on("acceptDiff", (msg: any) => settle(msg, true));
  messenger.on("rejectDiff", (msg: any) => settle(msg, false));
}
