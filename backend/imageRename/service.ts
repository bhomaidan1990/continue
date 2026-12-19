import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type {
  ImageRenameEntryStatus,
  ImageRenameManifestEntry,
  ImageRenameMode,
  ImageRenameModelOption,
  ImageRenameStartInput,
  ImageRenameStatus,
} from "@continuedev/shared/imageRename/types";

import type { ChatMessage, IDE, ILLM } from "..";
import { modelSupportsImages } from "../llm/autodetect";
import {
  MAX_IMAGE_BYTES,
  sniffImage,
  stripImageMetadata,
} from "../tools/implementations/readImage";
import { renameWorkspaceFile } from "./rename";

/**
 * Batch image rename workflow (#151).
 *
 * Why this exists in code instead of prompt text: images loaded in a
 * chat stay in history at roughly 990 tokens each, so a 32k context
 * fills after about 20 images and a 908-image folder can never finish
 * in one session. Here the app enumerates the folder itself and calls
 * the vision model once per image with only that image in context;
 * the context is discarded between images.
 *
 * Safety shape:
 * - Started only by an explicit human GUI action; no model tool can
 *   launch it.
 * - Propose mode writes planned names to the manifest and renames
 *   nothing. Apply mode renames, reusing proposals from a prior
 *   propose run for the same old name when present.
 * - Every step is appended to `.continue/image-rename-manifest.jsonl`
 *   in the workspace before and after the move, with old name, new
 *   name, status, and model. Resume skips completed renames. Undo
 *   reverses renames from the manifest, no-overwrite.
 * - Rename itself is workspace-confined and no-overwrite
 *   (renameWorkspaceFile through the IDE policy boundary).
 * - Stop on first error; pause takes effect between images.
 */

export const MANIFEST_RELATIVE_PATH = ".continue/image-rename-manifest.jsonl";

const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp"]);

export function isBatchImageName(name: string): boolean {
  return IMAGE_EXTENSIONS.has(path.extname(name).toLowerCase());
}

/** Enumerate image files in the workspace root, sorted, no truncation. */
export async function enumerateImages(ide: IDE): Promise<string[]> {
  const dirs = await ide.getWorkspaceDirs();
  if (dirs.length === 0) {
    throw new Error("No workspace folder is open.");
  }
  const entries = await ide.listDir(dirs[0]);
  return entries
    .filter(([, type]) => type === 1)
    .map(([name]) => name)
    .filter(isBatchImageName)
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}

const UMLAUTS: Record<string, string> = {
  ä: "ae",
  ö: "oe",
  ü: "ue",
  ß: "ss",
  Ä: "ae",
  Ö: "oe",
  Ü: "ue",
};

/**
 * Turn raw model output into a safe filename stem: first plausible
 * line, lowercase, umlauts transliterated, underscores only, bounded
 * length. Returns undefined when nothing usable remains.
 */
export function sanitizeProposedStem(raw: string): string | undefined {
  let text = raw.trim();
  // Models sometimes answer with JSON despite instructions.
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
      const value =
        parsed.filename ?? parsed.name ?? parsed.newName ?? parsed.stem;
      if (typeof value === "string") {
        text = value;
      }
    } catch {
      // Fall through to plain-text handling.
    }
  }
  const line =
    text
      .split("\n")
      .map((part) => part.trim().replace(/^[-*`"'#\s]+|[`"'.\s]+$/g, ""))
      .find((part) => part.length > 0) ?? "";
  const withoutExtension = line.replace(/\.(jpe?g|png|gif|webp)$/i, "");
  const stem = withoutExtension
    .replace(/[äöüßÄÖÜ]/g, (ch) => UMLAUTS[ch] ?? ch)
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80)
    .replace(/_+$/g, "");
  return stem.length >= 3 ? stem : undefined;
}

/** Collision-free name: stem.ext, then stem_2.ext, stem_3.ext, ... */
export function collisionFreeName(
  stem: string,
  extension: string,
  taken: ReadonlySet<string>,
): string {
  const lowerTaken = new Set([...taken].map((name) => name.toLowerCase()));
  let candidate = `${stem}${extension}`;
  let suffix = 2;
  while (lowerTaken.has(candidate.toLowerCase())) {
    candidate = `${stem}_${suffix}${extension}`;
    suffix += 1;
  }
  return candidate;
}

export function parseManifest(content: string): ImageRenameManifestEntry[] {
  const entries: ImageRenameManifestEntry[] = [];
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as ImageRenameManifestEntry;
      if (parsed.oldName && parsed.newName && parsed.status) {
        entries.push(parsed);
      }
    } catch {
      // A torn last line from a crash must not block resume or undo.
    }
  }
  return entries;
}

/** Latest entry per old name, in manifest order. */
export function latestByOldName(
  entries: ImageRenameManifestEntry[],
): Map<string, ImageRenameManifestEntry> {
  const latest = new Map<string, ImageRenameManifestEntry>();
  for (const entry of entries) {
    latest.set(entry.oldName, entry);
  }
  return latest;
}

export interface ImageRenameDeps {
  ide: IDE;
  /** Configured chat models; the workflow picks a vision-capable one. */
  models: ILLM[];
  selectedModel?: ILLM | null;
}

function modelLabel(model: ILLM): string {
  return model.title ?? model.model;
}

export function visionModelOptions(deps: ImageRenameDeps): {
  options: ImageRenameModelOption[];
  byTitle: Map<string, ILLM>;
} {
  const byTitle = new Map<string, ILLM>();
  const options: ImageRenameModelOption[] = [];
  for (const model of deps.models) {
    if (
      !modelSupportsImages(
        model.providerName,
        model.model,
        model.title,
        model.capabilities,
      )
    ) {
      continue;
    }
    const title = modelLabel(model);
    if (byTitle.has(title)) continue;
    byTitle.set(title, model);
    options.push({
      title,
      model: model.model,
      provider: model.providerName,
      selected: deps.selectedModel === model,
    });
  }
  return { options, byTitle };
}

const NAME_PROMPT = `You rename one image file by its visible content. Reply with ONLY a filename stem, no extension, no explanation.

Rules:
- Lowercase words joined by underscores, 3 to 8 words.
- For German learning material, start with the exam or material type when visible (goethe, dtz, telc, vokabeln, grammatik, lesen, hoeren, schreiben, sprechen), then the topic or subject.
- Name only what is actually visible. Never invent people, places, or stories that are not in the image. If a person's name is printed in the image, you may use it; otherwise do not guess one.
- Transliterate umlauts: ae, oe, ue, ss.
- Example stems: goethe_lesen_email_thomas_mexiko, dtz_lesen_internet_kleidung_moebel, die_jahreszeiten_und_die_monate, vokabeln_kueche_und_essen`;

export class ImageRenameService {
  private state: ImageRenameStatus["state"] = "idle";
  private mode: ImageRenameStatus["mode"];
  private modelTitle: string | undefined;
  private total = 0;
  private processed = 0;
  private skipped = 0;
  private current: string | undefined;
  private lastError: string | undefined;
  private pauseRequested = false;
  private abort: AbortController | undefined;
  private running: Promise<void> | undefined;
  private listeners = new Set<(status: ImageRenameStatus) => void>();

  constructor(private readonly getDeps: () => Promise<ImageRenameDeps>) {}

  onStatus(listener: (status: ImageRenameStatus) => void): void {
    this.listeners.add(listener);
  }

  private async manifestUri(ide: IDE): Promise<string> {
    const dirs = await ide.getWorkspaceDirs();
    const root = fileURLToPath(dirs[0]);
    return pathToFileURL(path.join(root, MANIFEST_RELATIVE_PATH)).href;
  }

  private async readManifest(ide: IDE): Promise<ImageRenameManifestEntry[]> {
    const uri = await this.manifestUri(ide);
    if (!(await ide.fileExists(uri))) {
      return [];
    }
    return parseManifest(await ide.readFile(uri));
  }

  private async appendManifest(
    ide: IDE,
    entry: ImageRenameManifestEntry,
  ): Promise<void> {
    const uri = await this.manifestUri(ide);
    const existing = (await ide.fileExists(uri)) ? await ide.readFile(uri) : "";
    const separator = existing && !existing.endsWith("\n") ? "\n" : "";
    await ide.writeFile(
      uri,
      `${existing}${separator}${JSON.stringify(entry)}\n`,
    );
  }

  async status(): Promise<ImageRenameStatus> {
    const deps = await this.getDeps();
    const { options } = visionModelOptions(deps);
    let recent: ImageRenameManifestEntry[] = [];
    let total = this.total;
    try {
      recent = (await this.readManifest(deps.ide)).slice(-20);
      if (this.state === "idle" || this.state === "done") {
        total = (await enumerateImages(deps.ide)).length;
      }
    } catch {
      // Status must render even when the workspace is unreadable.
    }
    return {
      state: this.state,
      mode: this.mode,
      model: this.modelTitle,
      total,
      processed: this.processed,
      skipped: this.skipped,
      current: this.current,
      lastError: this.lastError,
      recent,
      manifestPath: MANIFEST_RELATIVE_PATH,
      models: options,
    };
  }

  private async emit(): Promise<void> {
    if (this.listeners.size === 0) return;
    const status = await this.status().catch(() => undefined);
    if (status) {
      for (const listener of this.listeners) {
        listener(status);
      }
    }
  }

  pause(): { paused: boolean } {
    if (this.state !== "running") {
      return { paused: false };
    }
    this.pauseRequested = true;
    this.abort?.abort();
    return { paused: true };
  }

  /**
   * Start or resume a run. Resume is the same call: completed
   * renames in the manifest are skipped, proposals are reused in
   * apply mode, and everything else is processed in sorted order.
   */
  async start(input: ImageRenameStartInput): Promise<ImageRenameStatus> {
    if (this.state === "running") {
      throw new Error("An image rename run is already running.");
    }
    const deps = await this.getDeps();
    const { byTitle } = visionModelOptions(deps);
    const model = input.modelTitle
      ? byTitle.get(input.modelTitle)
      : deps.selectedModel &&
          byTitle.get(modelLabel(deps.selectedModel)) === deps.selectedModel
        ? deps.selectedModel
        : [...byTitle.values()][0];
    if (!model) {
      throw new Error(
        input.modelTitle
          ? `Model "${input.modelTitle}" is not a configured vision model.`
          : "No configured vision model is available for image renaming. Add a vision-capable model (for example an Ollama model with image input) and try again.",
      );
    }
    this.state = "running";
    this.mode = input.mode;
    this.modelTitle = modelLabel(model);
    this.processed = 0;
    this.skipped = 0;
    this.lastError = undefined;
    this.pauseRequested = false;
    this.abort = new AbortController();
    this.running = this.run(deps, model, input).catch(() => undefined);
    void this.emit();
    return this.status();
  }

  /** Wait for the current run; used by tests and shutdown paths. */
  async whenIdle(): Promise<void> {
    await this.running;
  }

  private async proposeName(
    deps: ImageRenameDeps,
    model: ILLM,
    oldName: string,
  ): Promise<string> {
    if (!deps.ide.readFileBinary) {
      throw new Error("Reading image files is not available in this app.");
    }
    const dirs = await deps.ide.getWorkspaceDirs();
    const uri = pathToFileURL(path.join(fileURLToPath(dirs[0]), oldName)).href;
    const raw = await deps.ide.readFileBinary(uri, MAX_IMAGE_BYTES);
    const sniffed = sniffImage(raw);
    if (!sniffed || "unsupported" in sniffed) {
      throw new Error(
        `"${oldName}" is not a supported image (PNG, JPEG, GIF, or WebP by content). Stopping so it can be converted or removed first.`,
      );
    }
    const bytes = stripImageMetadata(raw, sniffed.mime);
    const messages: ChatMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: NAME_PROMPT },
          {
            type: "imageUrl",
            imageUrl: {
              url: `data:${sniffed.mime};base64,${Buffer.from(bytes).toString("base64")}`,
            },
          },
        ],
      },
    ];
    const reply = await model.chat(messages, this.abort!.signal, {
      maxTokens: 256,
      // A filename needs no chain of thought; thinking vision models
      // otherwise burn the whole output budget and reply with nothing.
      reasoning: false,
      temperature: 0,
    });
    const text =
      typeof reply.content === "string"
        ? reply.content
        : reply.content
            .map((part) => (part.type === "text" ? part.text : ""))
            .join(" ");
    const stem = sanitizeProposedStem(text);
    if (!stem) {
      throw new Error(
        `Model returned no usable filename for "${oldName}" (reply: ${JSON.stringify(text.slice(0, 120))}). Stopping; resume will retry this file.`,
      );
    }
    return stem;
  }

  private async run(
    deps: ImageRenameDeps,
    model: ILLM,
    input: ImageRenameStartInput,
  ): Promise<void> {
    const runId = randomUUID();
    try {
      const images = await enumerateImages(deps.ide);
      this.total = images.length;
      const manifest = await this.readManifest(deps.ide);
      const latest = latestByOldName(manifest);
      const taken = new Set(images);
      for (const entry of manifest) {
        if (entry.status === "proposed" || entry.status === "renamed") {
          taken.add(entry.newName);
        }
      }
      const renamedDestinations = new Set(
        [...latest.values()]
          .filter((entry) => entry.status === "renamed")
          .map((entry) => entry.newName),
      );
      let remaining = input.limit ?? Number.POSITIVE_INFINITY;
      for (const oldName of images) {
        if (this.pauseRequested) {
          this.state = "paused";
          this.current = undefined;
          await this.emit();
          return;
        }
        if (remaining <= 0) break;
        if (renamedDestinations.has(oldName)) {
          // Already renamed by an earlier run; the meaningful name
          // on disk is the completed result, never rename it again.
          this.skipped += 1;
          continue;
        }
        const prior = latest.get(oldName);
        if (prior?.status === "renamed") {
          // Completed in an earlier run and the old name is back on
          // disk only if something recreated it; the manifest wins
          // for resume, so skip rather than rename twice.
          this.skipped += 1;
          continue;
        }
        remaining -= 1;
        this.current = oldName;
        await this.emit();
        const extension = path.extname(oldName);
        let newName: string;
        if (
          input.mode === "apply" &&
          (prior?.status === "proposed" || prior?.status === "planned") &&
          prior.newName !== oldName
        ) {
          newName = collisionFreeName(
            prior.newName.slice(0, -extension.length),
            extension,
            new Set([...taken].filter((name) => name !== prior.newName)),
          );
        } else {
          const stem = await this.proposeName(deps, model, oldName);
          newName = collisionFreeName(
            stem,
            extension,
            new Set([...taken].filter((name) => name !== oldName)),
          );
        }
        if (newName === oldName) {
          // The proposed name is the current name; already correct.
          this.skipped += 1;
          continue;
        }
        const base = {
          ts: new Date().toISOString(),
          runId,
          oldName,
          newName,
          model: this.modelTitle ?? modelLabel(model),
          mode: input.mode,
        } satisfies Omit<ImageRenameManifestEntry, "status">;
        if (input.mode === "propose") {
          await this.appendManifest(deps.ide, {
            ...base,
            status: "proposed",
          });
          taken.add(newName);
          this.processed += 1;
        } else {
          await this.appendManifest(deps.ide, { ...base, status: "planned" });
          await renameWorkspaceFile(deps.ide, oldName, newName);
          await this.appendManifest(deps.ide, {
            ...base,
            ts: new Date().toISOString(),
            status: "renamed",
          });
          taken.delete(oldName);
          taken.add(newName);
          this.processed += 1;
        }
        await this.emit();
      }
      this.state = "done";
      this.current = undefined;
      await this.emit();
    } catch (error) {
      if (this.pauseRequested) {
        this.state = "paused";
        this.current = undefined;
        await this.emit();
        return;
      }
      this.state = "error";
      this.lastError = error instanceof Error ? error.message : String(error);
      const failedName = this.current;
      this.current = undefined;
      if (failedName) {
        await this.appendManifest(deps.ide, {
          ts: new Date().toISOString(),
          runId,
          oldName: failedName,
          newName: failedName,
          status: "error" as ImageRenameEntryStatus,
          model: this.modelTitle ?? modelLabel(model),
          mode: input.mode,
          error: this.lastError,
        }).catch(() => undefined);
      }
      await this.emit();
    }
  }

  /**
   * Reverse completed renames from the manifest, newest first,
   * no-overwrite. Stops on the first conflict and reports it.
   */
  async undo(): Promise<ImageRenameStatus> {
    if (this.state === "running") {
      throw new Error("Pause the image rename run before undo.");
    }
    const deps = await this.getDeps();
    const manifest = await this.readManifest(deps.ide);
    const latest = latestByOldName(manifest);
    const renamed = [...latest.values()]
      .filter((entry) => entry.status === "renamed")
      .reverse();
    this.state = "running";
    this.mode = "undo";
    this.processed = 0;
    this.skipped = 0;
    this.total = renamed.length;
    this.lastError = undefined;
    this.pauseRequested = false;
    const runId = randomUUID();
    try {
      for (const entry of renamed) {
        this.current = entry.newName;
        await renameWorkspaceFile(deps.ide, entry.newName, entry.oldName);
        await this.appendManifest(deps.ide, {
          ts: new Date().toISOString(),
          runId,
          oldName: entry.oldName,
          newName: entry.newName,
          status: "undone",
          model: entry.model,
          mode: "undo",
        });
        this.processed += 1;
        await this.emit();
      }
      this.state = "done";
      this.current = undefined;
    } catch (error) {
      this.state = "error";
      this.lastError = error instanceof Error ? error.message : String(error);
      this.current = undefined;
    }
    await this.emit();
    return this.status();
  }
}
