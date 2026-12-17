import { randomUUID } from "node:crypto";

import type { ApplyState, ApplyToFilePayload, IDE } from "@continuedev/shared";
import { assertTextEditTarget } from "@continuedev/shared/edit/searchAndReplace/validateArgs";
import { type Core, ApplyAbortManager, applyCodeBlock } from "core/engine";
import { inferResolvedUriFromRelativePath } from "@continuedev/shared/util/ideUtils";
import { getUriPathBasename } from "@continuedev/shared/util/uri";

import {
  EditTransactionService,
  EditTransactionStore,
  openVscodeSqlite,
  type EditTransaction,
  type SettleResult,
} from "./editTransactions.ts";

interface Bus {
  on(messageType: string, handler: (msg: any) => unknown): void;
  send(messageType: string, data: unknown): void;
}

export interface ApplyHandlerOptions {
  /** Stable workspace identity (see ipc/workspaceId.ts). */
  workspaceId: string;
  workspacePath: string;
  engineGeneration: number;
  /** SQLite file under Electron userData (injected by main). */
  editTxDbPath: string;
}

/**
 * Agent edits as durable transactions (PR-2.1 / ADR-03). The proposed
 * edit is committed to SQLite before the diff is shown, new files are
 * reviewed like modifications (no immediate-write bypass), and
 * accept/reject settle by tx_id + workspace + generation through
 * {@link EditTransactionService}. If the DB cannot be opened, applies
 * fail closed — never an unrecorded write.
 */
export function registerApplyHandlers(
  messenger: Bus,
  core: Core,
  ide: IDE,
  options: ApplyHandlerOptions,
) {
  const sendState = (state: ApplyState) =>
    messenger.send("updateApplyState", state);

  const servicePromise: Promise<EditTransactionService> = (async () => {
    const store = new EditTransactionStore(
      await openVscodeSqlite(options.editTxDbPath),
    );
    const service = new EditTransactionService(store, {
      workspaceId: options.workspaceId,
      workspacePath: options.workspacePath,
      engineGeneration: options.engineGeneration,
      io: {
        read: async (uri) =>
          (await ide.fileExists(uri)) ? ide.readFile(uri) : null,
        write: (uri, content) => ide.writeFile(uri, content),
      },
    });
    // Reconcile crash leftovers + expire stale before any settle.
    await service.restore();
    return service;
  })();
  // Avoid an unhandled rejection if no apply ever arrives; awaiters
  // of servicePromise still observe the failure.
  servicePromise.catch(() => undefined);

  const stateFor = (
    tx: EditTransaction,
    status: ApplyState["status"],
    extra: Partial<ApplyState> = {},
  ): ApplyState => ({
    streamId: tx.streamId,
    sessionId: tx.sessionId,
    status,
    numDiffs: status === "done" ? 1 : 0,
    filepath: tx.filepath,
    fileContent: tx.proposedContent,
    originalFileContent: tx.originalContent ?? "",
    toolCallId: tx.toolCallId,
    txId: tx.txId,
    workspaceId: tx.workspaceId,
    engineGeneration: tx.engineGeneration,
    kind: tx.kind,
    txStatus: tx.status,
    txOutcome: tx.settleOutcome,
    ...extra,
  });

  const emitPending = async () => {
    const service = await servicePromise;
    for (const tx of await service.listPending()) {
      sendState(stateFor(tx, "done", { restored: true }));
    }
  };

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
    const service = await servicePromise; // fail closed if DB unavailable
    const uri = await resolveUri(payload.filepath ?? "");
    assertTextEditTarget(getUriPathBasename(uri));
    // Authorize the write target before persisting anything: a denied
    // (sensitive/outside-workspace) path must never reach the tx DB.
    (ide as any).assertWritable?.(uri);
    const exists = await ide.fileExists(uri);
    const original = exists ? await ide.readFile(uri) : null;
    const txId = randomUUID();
    sendState({
      streamId: payload.streamId,
      sessionId: payload.sessionId,
      status: "streaming",
      filepath: uri,
      toolCallId: payload.toolCallId,
      originalFileContent: original ?? "",
      txId,
      workspaceId: options.workspaceId,
      engineGeneration: options.engineGeneration,
      kind: exists ? "modify" : "create",
    });
    const fileContent = await computeFinal(uri, original ?? "", payload);
    // Persist BEFORE the diff is shown; if this throws, no diff and
    // no write — the apply request errors back to the GUI.
    const tx = await service.propose({
      txId,
      sessionId: payload.sessionId,
      streamId: payload.streamId,
      toolCallId: payload.toolCallId,
      filepath: uri,
      kind: exists ? "modify" : "create",
      originalContent: original,
      proposedContent: fileContent,
    });
    sendState(stateFor(tx, "done"));
  });

  const settle = async (msg: any, accept: boolean) => {
    const data = msg.data ?? {};
    const service = await servicePromise;
    const result: SettleResult = await service.settle({
      txId: data.txId,
      streamId: data.streamId,
      filepath: data.filepath,
      workspaceId: data.workspaceId,
      engineGeneration: data.engineGeneration,
      decision: accept ? "accept" : "reject",
      idempotencyKey: data.idempotencyKey,
    });
    switch (result.outcome) {
      case "applied":
      case "rejected":
      case "expired":
      case "failed":
        sendState(stateFor(result.tx, "closed"));
        break;
      case "conflict":
        // Closed with the current on-disk content so the GUI can show
        // what changed; the proposed content was NOT written.
        sendState(
          stateFor(result.tx, "closed", {
            originalFileContent: result.currentContent ?? "",
          }),
        );
        break;
      case "already-settled":
        // Idempotent replay: re-send the recorded outcome, no write.
        sendState(stateFor(result.tx, "closed"));
        break;
      case "in-progress":
        // Another settler owns this tx; its terminal state follows.
        console.error(
          `Edit transaction ${result.tx.txId} settle already in progress`,
        );
        break;
      default:
        console.error(`Edit transaction settle denied: ${result.message}`);
        if (result.tx) {
          // Still pending (e.g. stale generation): re-show the review.
          sendState(stateFor(result.tx, "done"));
        }
    }
  };

  messenger.on("acceptDiff", (msg: any) => settle(msg, true));
  messenger.on("rejectDiff", (msg: any) => settle(msg, false));
  // Main asks for a replay on project activate / GUI load so restored
  // (and background-project) pending reviews surface in the UI.
  messenger.on("editTx/listPending", () => emitPending());

  return {
    /** Resolves once the DB is open and crash leftovers reconciled. */
    ready: servicePromise.then(() => undefined),
    emitPending,
  };
}
