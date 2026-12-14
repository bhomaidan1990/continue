import * as dotenv from "dotenv";
import * as fs from "node:fs";
import * as path from "node:path";
import { getContinueGlobalPath } from "../../util/paths";

const SECRET_TEMPLATE = /\$\{\{\s*secrets\.([^}\s]+)\s*\}\}/g;

/**
 * Resolve ${{ secrets.X }} references in MCP env values, args and headers
 * at connect time. The configured options keep the template, so resolved
 * values never land in server status, the GUI, or logs.
 *
 * Lookup mirrors LocalPlatformClient for YAML config: ~/.continue/.env
 * first, then the process environment. Workspace .env files are not read
 * here, so a workspace MCP definition cannot pull values out of them.
 */
export function resolveMcpSecretRefs(
  value: string,
  lookup: (name: string) => string | undefined,
): { value: string; unresolved: string[] } {
  const unresolved: string[] = [];
  const resolved = value.replace(SECRET_TEMPLATE, (match, name: string) => {
    const secret = lookup(name);
    if (secret === undefined) {
      unresolved.push(name);
      return match;
    }
    return secret;
  });
  return { value: resolved, unresolved };
}

export function mcpSecretLookup(
  globalDir: string = getContinueGlobalPath(),
  env: NodeJS.ProcessEnv = process.env,
): (name: string) => string | undefined {
  let fileEnv: Record<string, string> = {};
  try {
    fileEnv = dotenv.parse(
      fs.readFileSync(path.join(globalDir, ".env"), "utf8"),
    );
  } catch {
    // No ~/.continue/.env: fall through to the process environment.
  }
  return (name) => fileEnv[name] ?? env[name];
}

export function resolveMcpSecretRecord(
  record: Record<string, string> | undefined,
  lookup: (name: string) => string | undefined,
): { record: Record<string, string> | undefined; unresolved: string[] } {
  if (!record) {
    return { record: undefined, unresolved: [] };
  }
  const unresolved: string[] = [];
  const resolved = Object.fromEntries(
    Object.entries(record).map(([key, value]) => {
      const result = resolveMcpSecretRefs(value, lookup);
      unresolved.push(...result.unresolved);
      return [key, result.value];
    }),
  );
  return { record: resolved, unresolved };
}
