import {
  ContinueError,
  ContinueErrorReason,
} from "@continuedev/shared/util/errors";
import { joinPathsToUri } from "@continuedev/shared/util/uri";

import type { IDE } from "../..";
import { isSecurityConcern } from "../../indexing/ignore";

/**
 * Recovery for hallucinated / mistyped read paths (issue #91).
 *
 * A missing-file error must not dead-end a small local model: it names
 * close real files (bounded did-you-mean), tells the model to search
 * (file_glob_search / ls / grep_search) instead of guessing another
 * path, and refuses an identical repeat of a path that already failed
 * in the same session so the model cannot loop on its guess.
 */

export const MAX_PATH_SUGGESTIONS = 5;
const MAX_GLOB_CANDIDATES = 100;
const MAX_PARENT_DIR_ENTRIES = 200;
const SUGGESTION_SEARCH_TIMEOUT_MS = 5_000;
const MISSING_PATH_TTL_MS = 10 * 60 * 1_000;
const MAX_TRACKED_MISSING_PATHS = 200;

interface MissingPathRecord {
  suggestions: string[];
  expiresAt: number;
}

// Keyed by session (falling back to a single process-wide bucket when
// the caller has no session id) + normalized requested path.
const missingPathRecords = new Map<string, MissingPathRecord>();

export function normalizeRequestedPath(filepath: string): string {
  let normalized = filepath.trim().replace(/\\/g, "/");
  normalized = normalized.replace(/^file:\/\//, "");
  try {
    normalized = decodeURIComponent(normalized);
  } catch {
    // Keep the raw path if it is not valid URI encoding.
  }
  normalized = normalized.replace(/^(\.\/)+/, "");
  return normalized;
}

function recordKey(sessionId: string | undefined, filepath: string): string {
  return `${sessionId ?? "default"}::${normalizeRequestedPath(filepath).toLowerCase()}`;
}

export function clearMissingPathRecord(
  sessionId: string | undefined,
  filepath: string,
): void {
  missingPathRecords.delete(recordKey(sessionId, filepath));
}

export function resetMissingPathRecordsForTests(): void {
  missingPathRecords.clear();
}

function getMissingPathRecord(
  sessionId: string | undefined,
  filepath: string,
): MissingPathRecord | undefined {
  const key = recordKey(sessionId, filepath);
  const record = missingPathRecords.get(key);
  if (!record) {
    return undefined;
  }
  if (record.expiresAt <= Date.now()) {
    missingPathRecords.delete(key);
    return undefined;
  }
  return record;
}

function recordMissingPath(
  sessionId: string | undefined,
  filepath: string,
  suggestions: string[],
): void {
  if (missingPathRecords.size >= MAX_TRACKED_MISSING_PATHS) {
    // Evict oldest entries first (Map preserves insertion order).
    for (const key of missingPathRecords.keys()) {
      missingPathRecords.delete(key);
      if (missingPathRecords.size < MAX_TRACKED_MISSING_PATHS) {
        break;
      }
    }
  }
  missingPathRecords.set(recordKey(sessionId, filepath), {
    suggestions,
    expiresAt: Date.now() + MISSING_PATH_TTL_MS,
  });
}

function splitTokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^a-zA-Z0-9]+/)
    .map((token) => token.toLowerCase())
    .filter((token) => token.length >= 2);
}

function basenameOf(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function stemAndExtension(basename: string): { stem: string; ext: string } {
  const dot = basename.lastIndexOf(".");
  if (dot <= 0) {
    return { stem: basename, ext: "" };
  }
  return { stem: basename.slice(0, dot), ext: basename.slice(dot + 1) };
}

function levenshtein(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  if (!a.length) {
    return b.length;
  }
  if (!b.length) {
    return a.length;
  }
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length];
}

function scoreCandidate(requested: string, candidate: string): number {
  const requestedBase = basenameOf(requested);
  const candidateBase = basenameOf(candidate);
  const requestedParts = requested.split("/").filter(Boolean);
  const candidateParts = candidate.split("/").filter(Boolean);
  const { stem: requestedStem, ext: requestedExt } =
    stemAndExtension(requestedBase);
  const { stem: candidateStem, ext: candidateExt } =
    stemAndExtension(candidateBase);

  let score = 0;
  let meaningful = false;

  if (candidateBase.toLowerCase() === requestedBase.toLowerCase()) {
    score += 100;
    meaningful = true;
  } else if (candidateStem.toLowerCase() === requestedStem.toLowerCase()) {
    score += 80;
    meaningful = true;
  }

  const requestedTokens = new Set(splitTokens(requestedStem));
  const candidateTokens = new Set(splitTokens(candidateStem));
  let tokenOverlap = 0;
  for (const token of requestedTokens) {
    if (candidateTokens.has(token)) {
      tokenOverlap++;
    }
  }
  if (tokenOverlap > 0) {
    score += tokenOverlap * 25;
    meaningful = true;
  }

  // Shared trailing directory segments (same folder the model meant).
  const requestedDirs = requestedParts.slice(0, -1);
  const candidateDirs = candidateParts.slice(0, -1);
  let sharedDirs = 0;
  while (
    sharedDirs < requestedDirs.length &&
    sharedDirs < candidateDirs.length &&
    requestedDirs[requestedDirs.length - 1 - sharedDirs].toLowerCase() ===
      candidateDirs[candidateDirs.length - 1 - sharedDirs].toLowerCase()
  ) {
    sharedDirs++;
  }
  if (sharedDirs > 0) {
    score += sharedDirs * 10;
    // Same directory alone is only meaningful with some name similarity.
    if (tokenOverlap > 0 || candidateStem.length > 0) {
      meaningful = meaningful || sharedDirs >= 2;
    }
  }

  const distance = levenshtein(
    requestedBase.toLowerCase(),
    candidateBase.toLowerCase(),
  );
  const maxDistance = Math.max(2, Math.floor(requestedBase.length / 3));
  if (distance <= maxDistance) {
    score += (maxDistance - distance + 1) * 8;
    meaningful = true;
  }

  if (
    requestedExt &&
    candidateExt.toLowerCase() === requestedExt.toLowerCase()
  ) {
    score += 3;
  }

  return meaningful ? score : 0;
}

/**
 * Rank existing candidate paths against a requested (missing) path.
 * Pure and bounded: at most `limit` suggestions, best first.
 */
export function rankPathSuggestions(
  requestedPath: string,
  candidates: string[],
  limit: number = MAX_PATH_SUGGESTIONS,
): string[] {
  const requested = normalizeRequestedPath(requestedPath);
  const seen = new Set<string>();
  const scored: { path: string; score: number }[] = [];

  for (const rawCandidate of candidates) {
    const candidate = normalizeRequestedPath(rawCandidate);
    const dedupeKey = candidate.toLowerCase();
    if (
      !candidate ||
      dedupeKey === requested.toLowerCase() ||
      seen.has(dedupeKey) ||
      isSecurityConcern(candidate)
    ) {
      continue;
    }
    seen.add(dedupeKey);
    const score = scoreCandidate(requested, candidate);
    if (score > 0) {
      scored.push({ path: candidate, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.path.length - b.path.length);
  return scored.slice(0, limit).map((entry) => entry.path);
}

async function withTimeout<T>(promise: Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(
          () => resolve(fallback),
          SUGGESTION_SEARCH_TIMEOUT_MS,
        );
      }),
    ]);
  } catch {
    return fallback;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/**
 * Collect a bounded set of real candidate paths near the requested one:
 * one glob search on the longest filename token, plus the entries of
 * the nearest existing ancestor directory. Never throws.
 */
export async function findPathSuggestions(
  ide: IDE,
  filepath: string,
): Promise<string[]> {
  const requested = normalizeRequestedPath(filepath);
  const candidates: string[] = [];

  const { stem } = stemAndExtension(basenameOf(requested));
  const tokens = splitTokens(stem)
    .filter((token) => token.length >= 3)
    .sort((a, b) => b.length - a.length);
  if (tokens.length > 0 && typeof ide.getFileResults === "function") {
    const globResults = await withTimeout(
      ide.getFileResults(`**/*${tokens[0]}*`, MAX_GLOB_CANDIDATES),
      [] as string[],
    );
    candidates.push(...globResults);
  }

  // Entries of the nearest existing ancestor directory (relative paths
  // only; absolute paths outside the workspace keep their own errors).
  const isAbsolute =
    requested.startsWith("/") || /^[a-zA-Z]:\//.test(requested);
  const dirParts = requested.split("/").filter(Boolean).slice(0, -1);
  if (!isAbsolute && dirParts.length > 0) {
    try {
      const workspaceDirs = await ide.getWorkspaceDirs();
      outer: for (const workspaceDir of workspaceDirs.slice(0, 3)) {
        for (let depth = dirParts.length; depth >= 1; depth--) {
          const ancestorParts = dirParts.slice(0, depth);
          const ancestorUri = joinPathsToUri(
            workspaceDir,
            ancestorParts.join("/"),
          );
          if (!(await ide.fileExists(ancestorUri))) {
            continue;
          }
          const entries = await withTimeout(
            ide.listDir(ancestorUri),
            [] as [string, unknown][],
          );
          for (const [name, fileType] of entries.slice(
            0,
            MAX_PARENT_DIR_ENTRIES,
          )) {
            // FileType.Directory === 2; suggest files, not folders.
            if (fileType !== 2) {
              candidates.push(`${ancestorParts.join("/")}/${name}`);
            }
          }
          break outer;
        }
      }
    } catch {
      // Suggestions are best-effort; never mask the original error.
    }
  }

  return rankPathSuggestions(requested, candidates);
}

function formatSuggestions(suggestions: string[]): string {
  if (suggestions.length === 0) {
    return "";
  }
  return `\nDid you mean one of these existing files?\n${suggestions
    .map((suggestion) => `- ${suggestion}`)
    .join("\n")}`;
}

const SEARCH_NEXT_STEP =
  "Do not guess another path. Next, search for the real file with " +
  "file_glob_search (e.g. a pattern with part of the filename), ls on " +
  "the containing directory, or grep_search, then copy the exact path " +
  "from the search results into read_file.";

/**
 * Build the FileNotFound error for a missing read path, recording the
 * failure so an identical repeat in the same session is refused with
 * guidance instead of looping.
 */
export async function buildMissingFileError(
  ide: IDE,
  filepath: string,
  sessionId?: string,
): Promise<ContinueError> {
  const previous = getMissingPathRecord(sessionId, filepath);
  if (previous) {
    return new ContinueError(
      ContinueErrorReason.FileNotFound,
      `File "${filepath}" still does not exist. This exact path already ` +
        `failed in this session, so repeating it is blocked; it will not ` +
        `start existing by retrying.${formatSuggestions(previous.suggestions)}\n${SEARCH_NEXT_STEP}`,
    );
  }

  let suggestions: string[] = [];
  try {
    suggestions = await findPathSuggestions(ide, filepath);
  } catch {
    suggestions = [];
  }
  recordMissingPath(sessionId, filepath, suggestions);

  return new ContinueError(
    ContinueErrorReason.FileNotFound,
    `File "${filepath}" does not exist or is not accessible. ` +
      `The path may have been guessed or mistyped; never invent file paths.` +
      `${formatSuggestions(suggestions)}\n${SEARCH_NEXT_STEP}`,
  );
}
