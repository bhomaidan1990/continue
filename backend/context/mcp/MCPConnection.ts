import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  CallToolResultSchema,
  ErrorCode,
  ListToolsResultSchema,
  McpError,
  ResourceUpdatedNotificationSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { JsonSchemaValidator } from "@modelcontextprotocol/sdk/validation";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { homedir } from "os";
import { fileURLToPath } from "url";

import {
  decodeSecretLocation,
  getTemplateVariables,
} from "../../config/yaml-schema";
import {
  SSEClientTransport,
  SseError,
} from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { WebSocketClientTransport } from "@modelcontextprotocol/sdk/client/websocket.js";
import { Agent as HttpsAgent } from "https";
import {
  IDE,
  InternalMcpOptions,
  InternalSseMcpOptions,
  InternalStdioMcpOptions,
  InternalStreamableHttpMcpOptions,
  InternalWebsocketMcpOptions,
  MCPConnectionStatus,
  MCPPrompt,
  MCPResource,
  MCPResourceTemplate,
  MCPServerStatus,
  MCPTool,
} from "../..";
import { resolveRelativePathInDir } from "@continuedev/shared/util/ideUtils";
import { getEnvPathFromUserShell } from "../../util/shellPath";
import { getOauthToken } from "./MCPOauth";
import {
  MCP_ADVERTISED_CLIENT_CAPABILITIES,
  MCP_CLIENT_INFO,
  McpCallToolOptions,
  McpListChangeKind,
  McpPromptResult,
  McpReadResourceResult,
  McpServerAdapter,
  McpServerInfo,
  McpToolCallResult,
} from "./mcpAdapter";
import { collectMcpPages } from "./mcpPagination";
import {
  mcpSecretLookup,
  resolveMcpSecretRecord,
  resolveMcpSecretRefs,
} from "./resolveMcpSecrets";

const DEFAULT_MCP_TIMEOUT = 20_000; // 20 seconds

/** Debounce window coalescing bursts of `list_changed` notifications. */
const LIST_CHANGED_DEBOUNCE_MS = 250;
/** Bound on remembered `resources/updated` URIs (most recent kept). */
const MAX_UPDATED_RESOURCE_URIS = 256;
/** Server-reported identity strings are untrusted; cap before surfacing. */
const MAX_SERVER_INFO_LENGTH = 128;

function cappedServerInfoString(value: unknown): string {
  return typeof value === "string"
    ? value.slice(0, MAX_SERVER_INFO_LENGTH)
    : "";
}

// Commands that are batch scripts on Windows and need cmd.exe to execute
const WINDOWS_BATCH_COMMANDS = [
  "npx",
  "uv",
  "uvx",
  "pnpx",
  "dlx",
  "nx",
  "bunx",
];

const COMMONS_ENV_VARS = ["HOME", "USER", "USERPROFILE", "LOGNAME", "USERNAME"];

function is401Error(error: unknown) {
  return (
    (error instanceof SseError && error.code === 401) ||
    (error instanceof Error && error.message.includes("401")) ||
    (error instanceof Error && error.message.includes("Unauthorized"))
  );
}

export type MCPExtras = {
  ide: IDE;
};

/**
 * The `McpServerAdapter` implementation. The SDK `Client` and
 * transport are private: nothing outside this file may depend on SDK
 * types, so an SDK v2 migration stays confined here and in MCPOauth.
 */
class MCPConnection implements McpServerAdapter {
  private client: Client;
  public abortController: AbortController;
  public status: MCPConnectionStatus = "not-connected";
  public isProtectedResource = false;
  public errors: string[] = [];
  public infos: string[] = [];
  public prompts: MCPPrompt[] = [];
  public tools: MCPTool[] = [];
  private toolChecks = new Map<
    string,
    JsonSchemaValidator<unknown> | "task-required"
  >();
  public resources: MCPResource[] = [];
  public resourceTemplates: MCPResourceTemplate[] = [];
  public serverInfo: McpServerInfo | undefined = undefined;
  public updatedResourceUris: string[] = [];
  private listChangedListeners = new Set<(kind: McpListChangeKind) => void>();
  private resourceUpdatedListeners = new Set<(uri: string) => void>();
  private refreshInFlight = new Set<McpListChangeKind>();
  private refreshPending = new Set<McpListChangeKind>();
  private negotiatedProtocolVersion: string | undefined = undefined;
  private transport?: Transport;
  private oauthAccessToken?: string;
  private connectionPromise: Promise<unknown> | null = null;
  private stdioOutput: { stdout: string; stderr: string } = {
    stdout: "",
    stderr: "",
  };

  constructor(
    public options: InternalMcpOptions,
    public extras?: MCPExtras,
  ) {
    // Don't construct transport in constructor to avoid blocking.

    this.client = this.createClient();

    this.abortController = new AbortController();
  }

  async disconnect(disable = false) {
    this.abortController.abort();
    this.connectionPromise = null;
    const closeOperations: Promise<unknown>[] = [];
    try {
      closeOperations.push(Promise.resolve(this.client.close()));
    } catch (error) {
      closeOperations.push(Promise.reject(error));
    }
    if (this.transport) {
      try {
        closeOperations.push(Promise.resolve(this.transport.close()));
      } catch (error) {
        closeOperations.push(Promise.reject(error));
      }
    }
    this.transport = undefined;
    this.refreshInFlight.clear();
    this.refreshPending.clear();
    this.toolChecks.clear();
    this.serverInfo = undefined;
    this.negotiatedProtocolVersion = undefined;
    this.updatedResourceUris = [];
    if (disable) {
      // A disabled server must not keep advertising tools/prompts.
      this.tools = [];
      this.prompts = [];
      this.resources = [];
      this.resourceTemplates = [];
    }
    // A closed MCP Client cannot be reused when the user re-enables or refreshes
    // this server. Create a fresh client after every disconnect.
    this.client = this.createClient();
    this.status = disable ? "disabled" : "not-connected";
    await Promise.allSettled(closeOperations);
  }

  getStatus(): MCPServerStatus {
    return {
      ...this.options,
      errors: this.errors,
      infos: this.infos,
      prompts: this.prompts,
      resources: this.resources,
      resourceTemplates: this.resourceTemplates,
      tools: this.tools,
      status: this.status,
      isProtectedResource: this.isProtectedResource,
      ...(this.serverInfo && { serverInfo: this.serverInfo }),
      lastStderr: this.stdioOutput.stderr
        ? this.stdioOutput.stderr.slice(-8000)
        : undefined,
    };
  }

  async connectClient(forceRefresh: boolean, externalSignal: AbortSignal) {
    if (this.status === "disabled" || externalSignal.aborted) {
      return;
    }
    if (forceRefresh && (this.status === "connected" || this.transport)) {
      const closing = this.disconnect();
      const nextClient = this.client;
      await closing;
      if (this.client !== nextClient || externalSignal.aborted) return;
    }
    if (!forceRefresh) {
      // Already connected
      if (this.status === "connected") {
        return;
      }

      // Connection is already in progress; wait for it to complete
      if (this.connectionPromise) {
        await this.connectionPromise;
        return;
      }
    }

    this.status = "connecting";
    this.tools = [];
    this.toolChecks.clear();
    this.prompts = [];
    this.resources = [];
    this.resourceTemplates = [];
    this.errors = [];
    this.infos = [];
    this.serverInfo = undefined;
    this.negotiatedProtocolVersion = undefined;
    this.updatedResourceUris = [];
    this.stdioOutput = { stdout: "", stderr: "" };

    this.abortController.abort();
    this.abortController = new AbortController();
    const { signal: connectionSignal } = this.abortController;

    // OAuth is supported for HTTP-based transports. Keep the token separate
    // from configured headers so removing authentication cannot leave stale auth.
    this.oauthAccessToken = undefined;
    this.isProtectedResource = false;
    const ide = this.extras?.ide;
    if ("url" in this.options && this.options.type !== "websocket" && ide) {
      // An explicit apiKey outranks the OAuth token in getRequestHeaders,
      // so don't spend a network refresh on a token that won't be sent.
      const apiKeyWins = "apiKey" in this.options && !!this.options.apiKey;
      const token = await getOauthToken(this.options.url, ide, {
        refreshExpired: !apiKeyWins,
      });
      if (connectionSignal.aborted || externalSignal.aborted) return;
      this.oauthAccessToken = token;
      this.isProtectedResource = !!this.oauthAccessToken;
    }

    // ${{ secrets.X }} in env/args/headers is resolved at connect time
    // from ~/.continue/.env or the process environment (see
    // resolveMcpSecrets). Only references that resolve nowhere are errors.
    const lookup = mcpSecretLookup();
    const vars = getTemplateVariables(JSON.stringify(this.options));
    const unrendered = vars
      .map((v) => {
        const stripped = v.replace("secrets.", "");
        try {
          return decodeSecretLocation(stripped).secretName;
        } catch {
          return stripped;
        }
      })
      .filter((name) => lookup(name) === undefined);

    if (unrendered.length > 0) {
      this.errors.push(
        `${this.options.name} MCP Server has unresolved secrets: ${unrendered.join(", ")}.
Set them in ~/.continue/.env or the process environment.
Org-level secrets can only be used for MCP by Background Agents (https://docs.continue.dev/hub/agents/overview) when \"Include in Env\" is enabled.`,
      );
    }

    this.connectionPromise = Promise.race([
      // If aborted by a refresh or other, cancel and don't do anything
      new Promise((resolve) => {
        externalSignal.addEventListener("abort", () => {
          resolve(undefined);
        });
      }),
      new Promise((resolve) => {
        connectionSignal.addEventListener("abort", () => {
          resolve(undefined);
        });
      }),
      (async () => {
        const timeoutController = new AbortController();
        const listSignal = AbortSignal.any([
          connectionSignal,
          timeoutController.signal,
        ]);
        const connectionTimeout = setTimeout(
          () => timeoutController.abort(),
          this.options.timeout ?? DEFAULT_MCP_TIMEOUT,
        );

        try {
          await Promise.race([
            new Promise((_, reject) => {
              timeoutController.signal.addEventListener("abort", () => {
                reject(new Error("Connection timed out"));
              });
            }),
            (async () => {
              if ("command" in this.options) {
                // STDIO: no need to check type, just if command is present.
                const transport = await this.constructStdioTransport(
                  this.options,
                );
                if (listSignal.aborted) return;
                this.transport = transport;
                this.captureProtocolVersion(transport);
                try {
                  await this.client.connect(transport, {});
                } catch (error) {
                  if (listSignal.aborted) return;
                  // Allow the case where for whatever reason is already connected.
                  if (
                    error instanceof Error &&
                    error.message.startsWith(
                      "StdioClientTransport already started",
                    )
                  ) {
                    await this.client.close();
                    if (listSignal.aborted) return;
                    await this.client.connect(transport);
                  } else {
                    this.transport = undefined;
                    await transport.close().catch(() => undefined);
                    throw error;
                  }
                }
              } else {
                // SSE/HTTP: if type isn't explicit, try HTTP and fall back to SSE.
                if (this.options.type === "sse") {
                  const transport = this.constructSseTransport(this.options);
                  await this.connectTransport(transport);
                } else if (this.options.type === "streamable-http") {
                  const transport = this.constructHttpTransport(this.options);
                  await this.connectTransport(transport);
                } else if (this.options.type === "websocket") {
                  const transport = this.constructWebsocketTransport(
                    this.options,
                  );
                  await this.connectTransport(transport);
                } else if (this.options.type) {
                  throw new Error(
                    `Unsupported transport type: ${this.options.type}`,
                  );
                } else {
                  try {
                    const transport = this.constructHttpTransport({
                      ...this.options,
                      type: "streamable-http",
                    });
                    await this.connectTransport(transport);
                  } catch (httpError) {
                    if (listSignal.aborted) return;
                    await this.resetClientAfterError();
                    if (listSignal.aborted) return;
                    try {
                      const transport = this.constructSseTransport({
                        ...this.options,
                        type: "sse",
                      });
                      await this.connectTransport(transport);
                    } catch (sseError) {
                      throw new Error(
                        `MCP config with URL and no type specified failed both transports. HTTP: ${httpError instanceof Error ? httpError.message : String(httpError)}. SSE: ${sseError instanceof Error ? sseError.message : String(sseError)}`,
                      );
                    }
                  }
                }
              }

              if (listSignal.aborted) return;
              // Negotiated identity (display/diagnostics only).
              const serverVersion = this.client.getServerVersion();
              if (serverVersion) {
                this.serverInfo = {
                  name: cappedServerInfoString(serverVersion.name),
                  version: cappedServerInfoString(serverVersion.version),
                  ...(this.negotiatedProtocolVersion && {
                    protocolVersion: this.negotiatedProtocolVersion,
                  }),
                };
              }

              const capabilities = this.client.getServerCapabilities();

              // Resources <—> Context Provider
              if (capabilities?.resources) {
                try {
                  const resources = await this.listAllResources(listSignal);
                  if (listSignal.aborted) return;
                  this.resources = resources;
                } catch (e) {
                  if (listSignal.aborted) return;
                  this.errors.push(this.listErrorMessage("resources", e));
                }

                // Resource templates
                try {
                  const templates =
                    await this.listAllResourceTemplates(listSignal);
                  if (listSignal.aborted) return;
                  this.resourceTemplates = templates;
                } catch (e) {
                  if (listSignal.aborted) return;
                  this.errors.push(
                    this.listErrorMessage("resource templates", e),
                  );
                }
              }

              // Tools <—> Tools
              if (capabilities?.tools) {
                try {
                  await this.loadTools(listSignal);
                } catch (e) {
                  if (listSignal.aborted) return;
                  this.errors.push(this.listErrorMessage("tools", e));
                }
              }

              // Prompts <—> Slash commands
              if (capabilities?.prompts) {
                try {
                  const prompts = await this.listAllPrompts(listSignal);
                  if (listSignal.aborted) return;
                  this.prompts = prompts;
                } catch (e) {
                  if (listSignal.aborted) return;
                  this.errors.push(this.listErrorMessage("prompts", e));
                }
              }

              if (listSignal.aborted) return;
              this.status = "connected";
              // Flush list_changed notifications that arrived while
              // the initial lists were still loading.
              for (const kind of [...this.refreshPending]) {
                this.refreshPending.delete(kind);
                void this.refreshList(kind);
              }
            })(),
          ]);
        } catch (error) {
          if (connectionSignal.aborted) return;
          // Otherwise it's a connection error.
          await this.resetClientAfterError();
          if (connectionSignal.aborted) return;
          let errorMessage = `Failed to connect to "${this.options.name}"\n`;
          if (error instanceof Error) {
            const msg = error.message.toLowerCase();
            if (msg.includes("spawn") && msg.includes("enoent")) {
              const command = msg.split(" ")[1];
              errorMessage += `Error: command "${command}" not found. To use this MCP server, install the ${command} CLI.`;
              if (["uv", "uvx"].includes(command)) {
                this.infos.push(
                  'Please install uv by following the installation guide: <a href="https://docs.astral.sh/uv/getting-started/installation/">https://docs.astral.sh/uv/getting-started/installation/</a>',
                );
              }
              if (["node", "npx"].includes(command)) {
                this.infos.push(
                  'Please install npx by following the installation guide: <a href="https://docs.npmjs.com/downloading-and-installing-node-js-and-npm">https://docs.npmjs.com/downloading-and-installing-node-js-and-npm</a>',
                );
              }
            } else {
              errorMessage += "Error: " + error.message;
            }
          }

          if (is401Error(error)) {
            this.isProtectedResource = true;
          }

          // Include stdio output if available for stdio transport
          if (
            this.options.type === "stdio" &&
            (this.stdioOutput.stdout || this.stdioOutput.stderr)
          ) {
            errorMessage += "\n\nProcess output:";
            if (this.stdioOutput.stdout) {
              errorMessage += `\nSTDOUT:\n${this.stdioOutput.stdout}`;
            }
            if (this.stdioOutput.stderr) {
              errorMessage += `\nSTDERR:\n${this.stdioOutput.stderr}`;
            }
          }

          this.status = "error";
          this.errors.push(errorMessage);
        } finally {
          if (!connectionSignal.aborted) this.connectionPromise = null;
          clearTimeout(connectionTimeout);
        }
      })(),
    ]);

    await this.connectionPromise;
  }

  /**
   * Resolves the command and arguments for the current platform
   * On Windows, batch script commands need to be executed via cmd.exe
   * UNLESS we're connected to a WSL remote (where Linux commands should run)
   * @param originalCommand The original command
   * @param originalArgs The original command arguments
   * @returns An object with the resolved command and arguments
   */
  private async resolveCommandForPlatform(
    originalCommand: string,
    originalArgs: string[],
  ): Promise<{ command: string; args: string[] }> {
    // Check if we're on Windows host connected to WSL remote
    const ideInfo = await this.extras?.ide?.getIdeInfo();
    const isWindowsHostWithWslRemote =
      process.platform === "win32" && ideInfo?.remoteName === "wsl";

    // If not on Windows, or connected to WSL, or not a batch command, return as-is
    if (
      process.platform !== "win32" ||
      isWindowsHostWithWslRemote ||
      !WINDOWS_BATCH_COMMANDS.includes(originalCommand)
    ) {
      return { command: originalCommand, args: originalArgs };
    }

    // On Windows (local), we need to execute batch commands via cmd.exe
    // Format: cmd.exe /c command [args]
    return {
      command: "cmd.exe",
      args: ["/c", originalCommand, ...originalArgs],
    };
  }

  /**
   * Resolves the current working directory of the current workspace.
   * @param cwd The cwd parameter provided by user.
   * @returns Current working directory (user-provided cwd or workspace root).
   */
  private async resolveCwd(cwd?: string) {
    if (!cwd) {
      return this.resolveWorkspaceCwd(undefined);
    }

    if (cwd.startsWith("file://")) {
      return fileURLToPath(cwd);
    }

    // Return cwd if cwd is an absolute path.
    if (cwd.charAt(0) === "/") {
      return cwd;
    }

    return this.resolveWorkspaceCwd(cwd);
  }

  private async resolveWorkspaceCwd(cwd: string | undefined) {
    const IDE = this.extras?.ide;
    if (IDE) {
      const target = cwd ?? ".";
      const resolved = await resolveRelativePathInDir(target, IDE);
      if (resolved) {
        if (resolved.startsWith("file://")) {
          return fileURLToPath(resolved);
        }
        // Remote URIs (e.g. vscode-remote://ssh-remote+host/path) cannot be
        // used as a local cwd for child_process.spawn(). When the extension
        // runs in the Local Extension Host on Windows while connected to a
        // remote workspace, fall back to the user's home directory.
        if (resolved.includes("://")) {
          return homedir();
        }
        return resolved;
      }
      return resolved;
    }
    return cwd;
  }

  private constructWebsocketTransport(
    options: InternalWebsocketMcpOptions,
  ): WebSocketClientTransport {
    return new WebSocketClientTransport(new URL(options.url));
  }

  private constructSseTransport(
    options: InternalSseMcpOptions,
  ): SSEClientTransport {
    const sseAgent =
      options.requestOptions?.verifySsl === false
        ? new HttpsAgent({ rejectUnauthorized: false })
        : undefined;

    // Merge apiKey into headers if provided
    const headers = this.getRequestHeaders(options);

    return new SSEClientTransport(new URL(options.url), {
      eventSourceInit: {
        fetch: (input, init) =>
          fetch(input, {
            ...init,
            headers: {
              ...init?.headers,
              ...headers,
            },
            ...(sseAgent && { agent: sseAgent }),
          }),
      },
      requestInit: {
        headers,
        ...(sseAgent && { agent: sseAgent }),
      },
    });
  }

  private constructHttpTransport(
    options: InternalStreamableHttpMcpOptions,
  ): StreamableHTTPClientTransport {
    const { url, requestOptions } = options;
    const streamableAgent =
      requestOptions?.verifySsl === false
        ? new HttpsAgent({ rejectUnauthorized: false })
        : undefined;

    // Merge apiKey into headers if provided
    const headers = this.getRequestHeaders(options);

    return new StreamableHTTPClientTransport(new URL(url), {
      requestInit: {
        headers,
        ...(streamableAgent && { agent: streamableAgent }),
      },
    });
  }

  private async constructStdioTransport(
    options: InternalStdioMcpOptions,
  ): Promise<StdioClientTransport> {
    const commonEnvVars: Record<string, string> = Object.fromEntries(
      COMMONS_ENV_VARS.filter((key) => process.env[key] !== undefined).map(
        (key) => [key, process.env[key] as string],
      ),
    );

    const lookup = mcpSecretLookup();
    const env = {
      ...commonEnvVars,
      ...(resolveMcpSecretRecord(options.env, lookup).record ?? {}),
    };

    if (process.env.PATH !== undefined) {
      // Set the initial PATH from process.env
      env.PATH = process.env.PATH;

      // For non-Windows platforms or WSL remotes, try to get the PATH from user shell
      const ideInfo = await this.extras?.ide?.getIdeInfo();
      const isWindowsHostWithWslRemote =
        process.platform === "win32" && ideInfo?.remoteName === "wsl";
      if (process.platform !== "win32" || isWindowsHostWithWslRemote) {
        try {
          const shellEnvPath = await getEnvPathFromUserShell(
            ideInfo?.remoteName,
          );
          if (shellEnvPath && shellEnvPath !== process.env.PATH) {
            env.PATH = shellEnvPath;
          }
        } catch (err) {
          console.error("Error getting PATH:", err);
        }
      }
    }

    const { command, args } = await this.resolveCommandForPlatform(
      options.command,
      (options.args || []).map(
        (arg) => resolveMcpSecretRefs(arg, lookup).value,
      ),
    );

    const cwd = await this.resolveCwd(options.cwd);

    const transport = new StdioClientTransport({
      command,
      args,
      env,
      cwd,
      stderr: "pipe",
    });

    // Capture stdio output for better error reporting (tail only, so a
    // chatty server cannot grow this without bound).
    transport.stderr?.on("data", (data: Buffer) => {
      this.stdioOutput.stderr = (
        this.stdioOutput.stderr + data.toString()
      ).slice(-16384);
    });

    return transport;
  }

  private async connectTransport(transport: Transport): Promise<void> {
    this.transport = transport;
    this.captureProtocolVersion(transport);
    try {
      await this.client.connect(transport, {});
    } catch (error) {
      if (this.transport === transport) {
        this.transport = undefined;
      }
      try {
        await transport.close();
      } catch {
        // The transport can already have been closed by the SDK.
      }
      throw error;
    }
  }

  private async resetClientAfterError(): Promise<void> {
    const client = this.client;
    const transport = this.transport;
    this.transport = undefined;
    try {
      await client.close();
    } catch {
      // The client may not have completed its initialization.
    }
    if (transport) {
      try {
        await transport.close();
      } catch {
        // The client may already have closed the transport.
      }
    }
    if (this.client === client) this.client = this.createClient();
  }

  /**
   * The SDK reports the negotiated protocol version only through
   * `transport.setProtocolVersion`. Wrap it (defining it where the
   * transport lacks one, e.g. stdio) so the selected version can be
   * surfaced in status; the transport's own behavior is preserved.
   */
  private captureProtocolVersion(transport: Transport): void {
    const original = transport.setProtocolVersion?.bind(transport);
    transport.setProtocolVersion = (version: string) => {
      this.negotiatedProtocolVersion = cappedServerInfoString(version);
      original?.(version);
    };
  }

  private createClient(): Client {
    // `listChanged` handlers are registered by the SDK only when the
    // server advertises the matching `listChanged` capability.
    // autoRefresh stays off: the SDK fetcher reads a single page, so
    // refresh here goes through our paginated list helpers instead.
    let client: Client;
    client = new Client(MCP_CLIENT_INFO, {
      capabilities: MCP_ADVERTISED_CLIENT_CAPABILITIES,
      listChanged: {
        tools: {
          autoRefresh: false,
          debounceMs: LIST_CHANGED_DEBOUNCE_MS,
          onChanged: () => this.onListChangedNotification(client, "tools"),
        },
        prompts: {
          autoRefresh: false,
          debounceMs: LIST_CHANGED_DEBOUNCE_MS,
          onChanged: () => this.onListChangedNotification(client, "prompts"),
        },
        resources: {
          autoRefresh: false,
          debounceMs: LIST_CHANGED_DEBOUNCE_MS,
          onChanged: () => this.onListChangedNotification(client, "resources"),
        },
      },
    });
    client.setNotificationHandler(
      ResourceUpdatedNotificationSchema,
      (notification) => {
        if (this.client !== client || this.abortController.signal.aborted) {
          return;
        }
        this.onResourceUpdatedNotification(notification.params.uri);
      },
    );
    return client;
  }

  onListChanged(listener: (kind: McpListChangeKind) => void): () => void {
    this.listChangedListeners.add(listener);
    return () => {
      this.listChangedListeners.delete(listener);
    };
  }

  onResourceUpdated(listener: (uri: string) => void): () => void {
    this.resourceUpdatedListeners.add(listener);
    return () => {
      this.resourceUpdatedListeners.delete(listener);
    };
  }

  private onResourceUpdatedNotification(uri: string): void {
    if (this.status !== "connected" && this.status !== "connecting") {
      return;
    }
    // Bounded, de-duplicated, most-recent-last. URI is server-sent;
    // cap its length so a hostile server cannot bloat memory/status.
    uri = uri.slice(0, 2048);
    this.updatedResourceUris = [
      ...this.updatedResourceUris.filter((u) => u !== uri),
      uri,
    ].slice(-MAX_UPDATED_RESOURCE_URIS);
    for (const listener of this.resourceUpdatedListeners) {
      try {
        listener(uri);
      } catch {
        // Listener bugs must not break notification handling.
      }
    }
  }

  private onListChangedNotification(
    client: Client,
    kind: McpListChangeKind,
  ): void {
    if (this.client !== client || this.abortController.signal.aborted) {
      return;
    }
    if (this.status === "connecting") {
      // Initial listing is in flight; refresh once connected so the
      // notification is not lost (flushed in connectClient).
      this.refreshPending.add(kind);
      return;
    }
    if (this.status !== "connected") {
      return;
    }
    if (this.refreshInFlight.has(kind)) {
      // Coalesce bursts: one follow-up refresh after the current one.
      this.refreshPending.add(kind);
      return;
    }
    void this.refreshList(kind);
  }

  private async refreshList(kind: McpListChangeKind): Promise<void> {
    this.refreshInFlight.add(kind);
    const controller = new AbortController();
    const { signal: connectionSignal } = this.abortController;
    const signal = AbortSignal.any([connectionSignal, controller.signal]);
    const timer = setTimeout(
      () => controller.abort(),
      this.options.timeout ?? DEFAULT_MCP_TIMEOUT,
    );
    try {
      let failure: PromiseRejectedResult | undefined;
      if (kind === "tools") {
        await this.loadTools(signal);
      } else if (kind === "prompts") {
        const prompts = await this.listAllPrompts(signal);
        signal.throwIfAborted();
        this.prompts = prompts;
      } else {
        // resources/list_changed also covers resource templates.
        // Update each list independently so one failure keeps the
        // other list fresh; report the first failure.
        const [resources, resourceTemplates] = await Promise.allSettled([
          this.listAllResources(signal),
          this.listAllResourceTemplates(signal),
        ]);
        if (connectionSignal.aborted) return;
        if (resources.status === "fulfilled") {
          this.resources = resources.value;
        }
        if (resourceTemplates.status === "fulfilled") {
          this.resourceTemplates = resourceTemplates.value;
        }
        failure = [resources, resourceTemplates].find(
          (r): r is PromiseRejectedResult => r.status === "rejected",
        );
        if (
          resources.status === "rejected" &&
          resourceTemplates.status === "rejected"
        ) {
          throw resources.reason;
        }
      }
      if (connectionSignal.aborted) return;
      if (failure) {
        this.setRefreshError(kind, failure.reason);
      } else {
        this.clearRefreshError(kind);
      }
      for (const listener of this.listChangedListeners) {
        try {
          listener(kind);
        } catch {
          // Listener bugs must not break notification handling.
        }
      }
    } catch (e) {
      // Keep the previous cache; surface one error per kind.
      if (!connectionSignal.aborted) {
        this.setRefreshError(kind, e);
      }
    } finally {
      clearTimeout(timer);
      if (!connectionSignal.aborted) {
        this.refreshInFlight.delete(kind);
        if (this.refreshPending.delete(kind) && this.status === "connected") {
          void this.refreshList(kind);
        }
      }
    }
  }

  private refreshErrorPrefix(kind: McpListChangeKind): string {
    return `Error refreshing ${kind} for MCP Server ${this.options.name}`;
  }

  private setRefreshError(kind: McpListChangeKind, e: unknown): void {
    const prefix = this.refreshErrorPrefix(kind);
    this.errors = this.errors.filter((err) => !err.startsWith(prefix));
    this.errors.push(e instanceof Error ? `${prefix}: ${e.message}` : prefix);
  }

  private clearRefreshError(kind: McpListChangeKind): void {
    const prefix = this.refreshErrorPrefix(kind);
    this.errors = this.errors.filter((err) => !err.startsWith(prefix));
  }

  private listErrorMessage(what: string, e: unknown): string {
    let message = `Error loading ${what} for MCP Server ${this.options.name}`;
    if (e instanceof Error) {
      message += `: ${e.message}`;
    }
    return message;
  }

  private async loadTools(signal: AbortSignal): Promise<void> {
    const tools = await collectMcpPages<Tool>(
      async (cursor, pageSignal) => {
        const page = await this.client.request(
          { method: "tools/list", params: cursor ? { cursor } : {} },
          ListToolsResultSchema,
          { signal: pageSignal },
        );
        return { items: page.tools, nextCursor: page.nextCursor };
      },
      { signal, dedupeKey: (tool) => tool.name },
    );
    signal.throwIfAborted();
    const validator = new AjvJsonSchemaValidator();
    const checks: typeof this.toolChecks = new Map();
    this.tools = tools.filter(({ name, execution, outputSchema }) => {
      if (execution?.taskSupport === "required") {
        checks.set(name, "task-required");
        return false;
      }
      if (outputSchema) {
        checks.set(name, validator.getValidator(outputSchema));
      }
      return true;
    });
    this.toolChecks = checks;
  }

  private listAllPrompts(signal: AbortSignal): Promise<MCPPrompt[]> {
    return collectMcpPages(
      async (cursor, pageSignal) => {
        const page = await this.client.listPrompts(cursor ? { cursor } : {}, {
          signal: pageSignal,
        });
        return { items: page.prompts, nextCursor: page.nextCursor };
      },
      { signal, dedupeKey: (prompt) => prompt.name },
    );
  }

  private listAllResources(signal: AbortSignal): Promise<MCPResource[]> {
    return collectMcpPages(
      async (cursor, pageSignal) => {
        const page = await this.client.listResources(cursor ? { cursor } : {}, {
          signal: pageSignal,
        });
        return { items: page.resources, nextCursor: page.nextCursor };
      },
      { signal, dedupeKey: (resource) => resource.uri },
    );
  }

  private listAllResourceTemplates(
    signal: AbortSignal,
  ): Promise<MCPResourceTemplate[]> {
    return collectMcpPages(
      async (cursor, pageSignal) => {
        const page = await this.client.listResourceTemplates(
          cursor ? { cursor } : {},
          { signal: pageSignal },
        );
        return {
          items: page.resourceTemplates,
          nextCursor: page.nextCursor,
        };
      },
      { signal, dedupeKey: (template) => template.uriTemplate },
    );
  }

  private getRequestHeaders(options: {
    requestOptions?: InternalSseMcpOptions["requestOptions"];
    apiKey?: string;
  }): Record<string, string> {
    const lookup = mcpSecretLookup();
    return {
      ...resolveMcpSecretRecord(options.requestOptions?.headers, lookup).record,
      ...(this.oauthAccessToken && {
        Authorization: `Bearer ${this.oauthAccessToken}`,
      }),
      ...(options.apiKey && {
        Authorization: `Bearer ${resolveMcpSecretRefs(options.apiKey, lookup).value}`,
      }),
    };
  }

  async callTool(
    name: string,
    args: Record<string, unknown> | undefined,
    options?: McpCallToolOptions,
  ): Promise<McpToolCallResult> {
    const check = this.toolChecks.get(name);
    if (check === "task-required") {
      throw new McpError(
        ErrorCode.InvalidRequest,
        `Tool "${name}" requires task-based execution`,
      );
    }
    // Same request, result-schema validation, and timeout the raw
    // client call in backend/tools/callTool.ts used before the adapter.
    // Authorization stays with the caller; see mcpAdapter.ts.
    // The caller's signal (and disconnect, via abortController) cancel
    // the in-flight request: the SDK sends notifications/cancelled.
    const combined = combineAbortSignals([
      options?.signal,
      this.abortController.signal,
    ]);
    try {
      const result = (await this.client.callTool(
        { name, arguments: args },
        CallToolResultSchema,
        {
          timeout: this.options.timeout,
          signal: combined.signal,
          ...(options?.onProgress && {
            onprogress: (progress) => {
              try {
                options.onProgress?.({
                  progress: progress.progress,
                  ...(progress.total !== undefined && {
                    total: progress.total,
                  }),
                  ...(progress.message !== undefined && {
                    message: progress.message.slice(0, 500),
                  }),
                });
              } catch {
                // Progress listeners must not break the tool call.
              }
            },
          }),
        },
      )) as McpToolCallResult;
      if (check && !result.structuredContent && !result.isError) {
        throw new McpError(
          ErrorCode.InvalidRequest,
          `Tool ${name} has an output schema but did not return structured content`,
        );
      }
      if (check && result.structuredContent) {
        const validation = check(result.structuredContent);
        if (!validation.valid) {
          throw new McpError(
            ErrorCode.InvalidParams,
            `Structured content does not match the tool's output schema: ${validation.errorMessage}`,
          );
        }
      }
      return result;
    } finally {
      combined.cleanup();
    }
  }

  async getPrompt(
    name: string,
    args: Record<string, string> = {},
  ): Promise<McpPromptResult> {
    return (await this.client.getPrompt({
      name,
      arguments: args,
    })) as McpPromptResult;
  }

  async getResource(uri: string): Promise<McpReadResourceResult> {
    return (await this.client.readResource(
      { uri },
      {
        timeout: this.options.timeout,
      },
    )) as McpReadResourceResult;
  }
}

/** Abort when any input signal aborts; removes listeners on cleanup. */
function combineAbortSignals(signals: (AbortSignal | undefined)[]): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const present = signals.filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  const onAbort = () => controller.abort();
  for (const signal of present) {
    if (signal.aborted) {
      controller.abort();
      break;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      for (const signal of present) {
        signal.removeEventListener("abort", onAbort);
      }
    },
  };
}

export default MCPConnection;
