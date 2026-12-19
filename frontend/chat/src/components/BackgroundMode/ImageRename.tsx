import type {
  ImageRenameMode,
  ImageRenameStatus,
} from "@continuedev/shared/imageRename/types";
import { useCallback, useContext, useEffect, useState } from "react";
import { IdeMessengerContext } from "../../context/IdeMessenger";
import { useWebviewListener } from "../../hooks/useWebviewListener";

/**
 * Batch image rename (#151): human-started workflow for folders of
 * images. The app enumerates the workspace, calls the selected vision
 * model once per image with fresh context, and records proposals,
 * renames, and undo in .continue/image-rename-manifest.jsonl.
 * Propose mode renames nothing; apply reuses proposals; resume skips
 * completed renames; undo reverses from the manifest.
 */
export function ImageRename() {
  const ideMessenger = useContext(IdeMessengerContext);
  const [status, setStatus] = useState<ImageRenameStatus>();
  const [modelTitle, setModelTitle] = useState<string>("");
  const [confirming, setConfirming] = useState<ImageRenameMode>();
  const [error, setError] = useState<string>();

  const refresh = useCallback(async () => {
    const result = await ideMessenger.request("imageRename/status", undefined);
    if (result.status === "success") {
      setStatus(result.content);
      setModelTitle((prev) => {
        if (prev) return prev;
        const selected = result.content.models.find((m) => m.selected);
        return selected?.title ?? result.content.models[0]?.title ?? "";
      });
    }
  }, [ideMessenger]);

  useEffect(() => {
    void refresh().catch(() => undefined);
  }, [refresh]);

  useWebviewListener("imageRename/event", async (event) => {
    setStatus(event);
  });

  const act = async (run: () => Promise<unknown>) => {
    setError(undefined);
    try {
      await run();
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const start = (mode: ImageRenameMode) =>
    act(async () => {
      const result = await ideMessenger.request("imageRename/start", {
        mode,
        modelTitle: modelTitle || undefined,
      });
      if (result.status !== "success") {
        throw new Error(result.error ?? "Could not start image rename");
      }
      setStatus(result.content);
      setConfirming(undefined);
    });

  const running = status?.state === "running";
  const recent = status?.recent ?? [];

  return (
    <section
      className="border-0 border-t border-solid border-vsc-input-border py-2"
      data-testid="image-rename"
      aria-label="Batch image rename"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-bold">Rename images by context</span>
        <span className="text-xs text-description">
          {status ? `${status.total} image(s) in workspace root` : "loading"}
        </span>
      </div>
      <div className="text-xs text-description">
        One image per fresh model call, manifest in {status?.manifestPath}.
        Propose renames nothing. Apply renames and can be undone from the
        manifest. Resume skips completed renames.
      </div>
      <label className="block py-1 text-xs">
        Vision model
        <select
          aria-label="Image rename vision model"
          className="mt-0.5 block w-full rounded border border-solid border-vsc-input-border bg-vsc-input-background px-2 py-1 text-foreground"
          value={modelTitle}
          disabled={running || (status?.models.length ?? 0) === 0}
          onChange={(event) => setModelTitle(event.target.value)}
        >
          {(status?.models ?? []).map((model) => (
            <option key={model.title} value={model.title}>
              {model.title} ({model.provider})
            </option>
          ))}
        </select>
      </label>
      {(status?.models.length ?? 0) === 0 && (
        <div className="text-xs text-description">
          No configured vision model. Add one, for example an Ollama model with
          image input, then reopen this panel.
        </div>
      )}
      <div className="flex flex-wrap gap-2 py-1">
        <button
          type="button"
          disabled={running || !modelTitle}
          onClick={() => setConfirming("propose")}
          className="cursor-pointer rounded border border-solid border-vsc-input-border bg-transparent px-2 py-0.5 text-xs text-foreground hover:underline disabled:opacity-50"
        >
          Propose names
        </button>
        <button
          type="button"
          disabled={running || !modelTitle}
          onClick={() => setConfirming("apply")}
          className="cursor-pointer rounded border border-solid border-vsc-input-border bg-transparent px-2 py-0.5 text-xs text-foreground hover:underline disabled:opacity-50"
        >
          Apply renames
        </button>
        {running && (
          <button
            type="button"
            onClick={() =>
              void act(() =>
                ideMessenger.request("imageRename/pause", undefined),
              )
            }
            className="cursor-pointer rounded border border-solid border-vsc-input-border bg-transparent px-2 py-0.5 text-xs text-foreground hover:underline"
          >
            Pause
          </button>
        )}
        {status?.state === "paused" && (
          <button
            type="button"
            disabled={!modelTitle}
            onClick={() =>
              void start(status.mode === "propose" ? "propose" : "apply")
            }
            className="cursor-pointer rounded border border-solid border-vsc-input-border bg-transparent px-2 py-0.5 text-xs text-foreground hover:underline disabled:opacity-50"
          >
            Resume
          </button>
        )}
        <button
          type="button"
          disabled={running}
          onClick={() =>
            void act(async () => {
              const result = await ideMessenger.request(
                "imageRename/undo",
                undefined,
              );
              if (result.status !== "success") {
                throw new Error(result.error ?? "Undo failed");
              }
              setStatus(result.content);
            })
          }
          className="cursor-pointer rounded border border-solid border-vsc-input-border bg-transparent px-2 py-0.5 text-xs text-foreground hover:underline disabled:opacity-50"
        >
          Undo renames
        </button>
      </div>
      {confirming && (
        <div
          className="my-1 rounded border border-solid border-vsc-input-border px-2 py-1.5 text-xs"
          role="group"
          aria-label={`Confirm image rename ${confirming}`}
          data-testid="image-rename-confirm"
        >
          <div>
            {confirming === "propose"
              ? `Propose names for ${status?.total ?? 0} image(s) with ${modelTitle}? Nothing is renamed; proposals go to the manifest for review. Images are sent to the selected model, which may be a cloud provider.`
              : `Rename images in the workspace root with ${modelTitle}? Proposals from a prior propose run are reused. Renames never overwrite, are recorded in the manifest, and can be undone. Images are sent to the selected model, which may be a cloud provider.`}
          </div>
          <div className="flex gap-2 py-1">
            <button
              type="button"
              onClick={() => void start(confirming)}
              className="cursor-pointer rounded bg-vsc-input-background px-3 py-1 text-foreground hover:underline"
            >
              {confirming === "propose" ? "Start propose" : "Start apply"}
            </button>
            <button
              type="button"
              onClick={() => setConfirming(undefined)}
              className="cursor-pointer rounded border border-solid border-vsc-input-border px-3 py-1 text-foreground hover:underline"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {status && status.state !== "idle" && (
        <div
          className="text-xs"
          data-testid="image-rename-status"
          role="status"
        >
          {status.state}
          {status.mode ? ` (${status.mode})` : ""}: {status.processed}{" "}
          processed, {status.skipped} skipped, {status.total} total
          {status.current ? `, current ${status.current}` : ""}
          {status.model ? `, model ${status.model}` : ""}
        </div>
      )}
      {(error || status?.lastError) && (
        <div className="text-xs" data-testid="image-rename-error">
          {error ?? status?.lastError}
        </div>
      )}
      {recent.length > 0 && (
        <ul className="m-0 max-h-40 list-none overflow-auto p-0 text-xs">
          {recent.slice(-10).map((entry, index) => (
            <li key={`${entry.ts}-${index}`} className="py-0.5 font-mono">
              {entry.status}: {entry.oldName} {"->"} {entry.newName}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
