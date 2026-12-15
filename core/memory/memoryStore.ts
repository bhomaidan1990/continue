// Design adapted from aaif-goose/goose (Apache-2.0), memory extension
// (crates/goose-mcp/src/memory). Reimplemented in TypeScript for Continue;
// no goose branding. Facts are stored locally in ~/.continue/memory.json.
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";

import { getMemoryFilePath } from "../util/paths.js";

export interface MemoryFact {
  id: string;
  text: string;
  createdAt: number;
  updatedAt: number;
  /** Where the fact came from: "gui", "tool", or free-form. */
  source?: string;
}

export const MAX_MEMORY_FACT_LENGTH = 2000;
export const MAX_MEMORY_FACTS = 500;

const SECRET_PATTERNS: { label: string; regex: RegExp }[] = [
  { label: "private key", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { label: "API key", regex: /\bsk-(ant-)?[A-Za-z0-9_-]{16,}\b/ },
  {
    label: "GitHub token",
    regex: /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/,
  },
  { label: "GitHub token", regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { label: "AWS access key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "Slack token", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { label: "bearer token", regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i },
  {
    label: "JWT",
    regex: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  },
  { label: "Google API key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { label: "GitLab token", regex: /\bglpat-[A-Za-z0-9_-]{16,}\b/ },
  { label: "npm token", regex: /\bnpm_[A-Za-z0-9]{30,}\b/ },
  { label: "AWS access key", regex: /\bASIA[0-9A-Z]{16}\b/ },
  {
    label: "URL credentials",
    regex: /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i,
  },
  {
    label: "credential assignment",
    regex:
      /\b(api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|secret|private[_-]?key)\s*[:=]\s*\S+/i,
  },
];

/**
 * Returns a human-readable reason if the text looks like it contains a
 * secret, otherwise null. Memory is plain local JSON, so secrets must
 * never be stored in it by default.
 */
export function detectSecret(text: string): string | null {
  for (const { label, regex } of SECRET_PATTERNS) {
    if (regex.test(text)) {
      return label;
    }
  }
  return null;
}

export class MemorySecretError extends Error {
  constructor(label: string) {
    super(
      `Refusing to store this in memory: it looks like it contains a ${label}. ` +
        `Memory is plain local JSON (~/.continue/memory.json); keep secrets in ` +
        `~/.continue/.env or a secret manager instead.`,
    );
    this.name = "MemorySecretError";
  }
}

function validateFactText(text: string): string {
  const trimmed = (text ?? "").trim();
  if (!trimmed) {
    throw new Error("Memory fact must not be empty");
  }
  if (trimmed.length > MAX_MEMORY_FACT_LENGTH) {
    throw new Error(
      `Memory fact is too long (${trimmed.length} > ${MAX_MEMORY_FACT_LENGTH} characters)`,
    );
  }
  const secret = detectSecret(trimmed);
  if (secret) {
    throw new MemorySecretError(secret);
  }
  return trimmed;
}

function isValidFact(value: any): value is MemoryFact {
  return (
    value &&
    typeof value.id === "string" &&
    typeof value.text === "string" &&
    typeof value.createdAt === "number" &&
    typeof value.updatedAt === "number"
  );
}

export class MemoryStore {
  constructor(private filepath: string = getMemoryFilePath()) {}

  private read(): MemoryFact[] {
    if (!fs.existsSync(this.filepath)) {
      return [];
    }
    const raw = fs.readFileSync(this.filepath, "utf8");
    if (!raw.trim()) {
      return [];
    }
    try {
      const parsed = JSON.parse(raw);
      const facts = Array.isArray(parsed) ? parsed : parsed?.facts;
      if (!Array.isArray(facts)) {
        throw new Error("memory file has no facts array");
      }
      return facts.filter(isValidFact);
    } catch (e) {
      // Never silently destroy user data: move the corrupt file aside.
      const backup = `${this.filepath}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(this.filepath, backup);
        console.warn(
          `Memory file ${this.filepath} was unreadable (${e}); moved to ${backup}`,
        );
      } catch {
        console.warn(`Memory file ${this.filepath} was unreadable: ${e}`);
      }
      return [];
    }
  }

  private write(facts: MemoryFact[]): void {
    fs.mkdirSync(path.dirname(this.filepath), { recursive: true });
    const tmp = `${this.filepath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, facts }, undefined, 2), {
      mode: 0o600,
    });
    fs.renameSync(tmp, this.filepath);
    try {
      fs.chmodSync(this.filepath, 0o600);
    } catch {
      // best effort (e.g. Windows)
    }
  }

  list(query?: string): MemoryFact[] {
    const facts = this.read().sort((a, b) => b.updatedAt - a.updatedAt);
    const q = query?.trim().toLowerCase();
    if (!q) {
      return facts;
    }
    const terms = q.split(/\s+/).filter(Boolean);
    return facts.filter((fact) => {
      const haystack = fact.text.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  }

  add(text: string, source?: string): MemoryFact {
    const trimmed = validateFactText(text);
    const facts = this.read();
    const existing = facts.find(
      (fact) => fact.text.toLowerCase() === trimmed.toLowerCase(),
    );
    if (existing) {
      return existing;
    }
    if (facts.length >= MAX_MEMORY_FACTS) {
      throw new Error(
        `Memory is full (${MAX_MEMORY_FACTS} facts); delete some facts first`,
      );
    }
    const now = Date.now();
    const fact: MemoryFact = {
      id: crypto.randomUUID(),
      text: trimmed,
      createdAt: now,
      updatedAt: now,
      ...(source ? { source } : {}),
    };
    facts.push(fact);
    this.write(facts);
    return fact;
  }

  update(id: string, text: string): MemoryFact {
    const trimmed = validateFactText(text);
    const facts = this.read();
    const fact = facts.find((f) => f.id === id);
    if (!fact) {
      throw new Error(`Memory fact ${id} not found`);
    }
    fact.text = trimmed;
    fact.updatedAt = Date.now();
    this.write(facts);
    return fact;
  }

  delete(id: string): boolean {
    const facts = this.read();
    const remaining = facts.filter((f) => f.id !== id);
    if (remaining.length === facts.length) {
      return false;
    }
    this.write(remaining);
    return true;
  }

  clear(): void {
    this.write([]);
  }
}

let singleton: MemoryStore | undefined;

export function getMemoryStore(): MemoryStore {
  if (!singleton) {
    singleton = new MemoryStore();
  }
  return singleton;
}
