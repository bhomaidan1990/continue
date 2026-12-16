import {
  ArrowPathIcon,
  ChevronDownIcon,
  PlusIcon,
  ShieldCheckIcon,
  ShieldExclamationIcon,
  TrashIcon,
} from "@heroicons/react/24/outline";
import type { ManagedMcpServer } from "@continuedev/shared";
import {
  formatKeyValueLines,
  McpServerInput,
  normalizeMcpServerInput,
  parseArgsLines,
  parseKeyValueLines,
  parseMcpServerJsonPaste,
} from "@continuedev/shared/context/mcp/mcpServerInput";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import Alert from "../../../components/gui/Alert";
import Switch from "../../../components/gui/Switch";
import { ToolTip } from "../../../components/gui/Tooltip";
import { Button, Card, EmptyState } from "../../../components/ui";
import { IdeMessengerContext } from "../../../context/IdeMessenger";
import { useAppDispatch, useAppSelector } from "../../../redux/hooks";
import { renameMcpServerToolPolicies } from "../../../redux/slices/uiSlice";
import { ConfigHeader } from "../components/ConfigHeader";
import { mcpOAuthAction } from "./mcpOAuth";
import { mcpToolPinningState, planToolPolicyRename } from "./mcpPinning";

/**
 * MCP server manager.
 *
 * Design adapted from aaif-goose/goose (Apache-2.0) extension manager
 * (ui/desktop/src/components/settings/extensions), reimplemented for
 * Continue's config sources, workspace trust (#24) and tool pinning (#25).
 */

const ORIGIN_LABELS: Record<ManagedMcpServer["origin"], string> = {
  global: "Global (~/.continue/mcpServers)",
  "workspace-continue": "Workspace (.continue/mcpServers)",
  "workspace-mcp-json": "Workspace (.mcp.json)",
  "workspace-cursor": "Workspace (.cursor/mcp.json)",
  "workspace-config": "Workspace config",
  config: "Config file",
  unknown: "Unknown source",
};

const STATUS_LABELS: Record<ManagedMcpServer["status"], string> = {
  connected: "Connected",
  connecting: "Connecting",
  "not-connected": "Not connected",
  disabled: "Disabled",
  authenticating: "Authenticating",
  error: "Error",
  untrusted: "Not trusted — not started",
};

const STATUS_COLORS: Record<ManagedMcpServer["status"], string> = {
  connected: "bg-success",
  connecting: "bg-warning",
  "not-connected": "bg-description-muted",
  disabled: "bg-description-muted",
  authenticating: "bg-warning",
  error: "bg-error",
  untrusted: "bg-warning",
};

const inputClassName =
  "border-command-border bg-vsc-input-background text-foreground w-full rounded-md border border-solid px-2 py-1 text-sm outline-none";
const labelClassName = "text-description mb-1 block text-xs font-medium";

type Scope = "global" | "workspace";
type TransportChoice = "stdio" | "streamable-http" | "sse";

interface ServerFormState {
  name: string;
  transport: TransportChoice;
  command: string;
  args: string;
  cwd: string;
  env: string;
  url: string;
  headers: string;
  apiKey: string;
}

const EMPTY_FORM: ServerFormState = {
  name: "",
  transport: "stdio",
  command: "",
  args: "",
  cwd: "",
  env: "",
  url: "",
  headers: "",
  apiKey: "",
};

function formFromServer(server: ManagedMcpServer): ServerFormState {
  return {
    name: server.name,
    transport:
      server.transport === "sse"
        ? "sse"
        : server.transport === "stdio"
          ? "stdio"
          : "streamable-http",
    command: server.command ?? "",
    args: (server.args ?? []).join("\n"),
    cwd: server.cwd ?? "",
    env: formatKeyValueLines(server.env),
    url: server.url ?? "",
    headers: formatKeyValueLines(server.headers),
    apiKey: server.apiKey ?? "",
  };
}

function inputFromForm(form: ServerFormState): McpServerInput {
  return normalizeMcpServerInput({
    name: form.name,
    type: form.transport,
    command: form.transport === "stdio" ? form.command : undefined,
    args: form.transport === "stdio" ? parseArgsLines(form.args) : undefined,
    cwd: form.transport === "stdio" ? form.cwd || undefined : undefined,
    env:
      form.transport === "stdio"
        ? parseKeyValueLines(form.env, "environment variable")
        : undefined,
    url: form.transport === "stdio" ? undefined : form.url,
    headers:
      form.transport === "stdio"
        ? undefined
        : parseKeyValueLines(form.headers, "header"),
    apiKey: form.transport === "stdio" ? undefined : form.apiKey || undefined,
  });
}

function ServerFormFields({
  form,
  setForm,
  nameDisabled,
}: {
  form: ServerFormState;
  setForm: (form: ServerFormState) => void;
  nameDisabled?: boolean;
}) {
  const set = (patch: Partial<ServerFormState>) =>
    setForm({ ...form, ...patch });
  return (
    <div className="space-y-3">
      <div className="flex gap-3">
        <div className="flex-1">
          <label className={labelClassName}>Name</label>
          <input
            className={inputClassName}
            value={form.name}
            disabled={nameDisabled}
            placeholder="echo"
            onChange={(e) => set({ name: e.target.value })}
          />
        </div>
        <div>
          <label className={labelClassName}>Transport</label>
          <select
            className={inputClassName}
            value={form.transport}
            onChange={(e) =>
              set({ transport: e.target.value as TransportChoice })
            }
          >
            <option value="stdio">stdio (local command)</option>
            <option value="streamable-http">Streamable HTTP</option>
            <option value="sse">SSE</option>
          </select>
        </div>
      </div>
      {form.transport === "stdio" ? (
        <>
          <div>
            <label className={labelClassName}>Command</label>
            <input
              className={inputClassName}
              value={form.command}
              placeholder="node"
              onChange={(e) => set({ command: e.target.value })}
            />
          </div>
          <div>
            <label className={labelClassName}>Arguments (one per line)</label>
            <textarea
              className={inputClassName}
              rows={3}
              value={form.args}
              placeholder={"/path/to/server.mjs"}
              onChange={(e) => set({ args: e.target.value })}
            />
          </div>
          <div>
            <label className={labelClassName}>
              Working directory (optional)
            </label>
            <input
              className={inputClassName}
              value={form.cwd}
              onChange={(e) => set({ cwd: e.target.value })}
            />
          </div>
          <div>
            <label className={labelClassName}>
              Environment variables (KEY=VALUE per line)
            </label>
            <textarea
              className={inputClassName}
              rows={3}
              value={form.env}
              placeholder={"TOKEN=${{ secrets.MY_TOKEN }}"}
              onChange={(e) => set({ env: e.target.value })}
            />
          </div>
        </>
      ) : (
        <>
          <div>
            <label className={labelClassName}>URL</label>
            <input
              className={inputClassName}
              value={form.url}
              placeholder="https://example.com/mcp"
              onChange={(e) => set({ url: e.target.value })}
            />
          </div>
          <div>
            <label className={labelClassName}>
              Headers (KEY=VALUE per line)
            </label>
            <textarea
              className={inputClassName}
              rows={3}
              value={form.headers}
              placeholder={"Authorization=Bearer ${{ secrets.API_KEY }}"}
              onChange={(e) => set({ headers: e.target.value })}
            />
          </div>
          <div>
            <label className={labelClassName}>API key (optional)</label>
            <input
              className={inputClassName}
              value={form.apiKey}
              placeholder={"${{ secrets.API_KEY }}"}
              onChange={(e) => set({ apiKey: e.target.value })}
            />
            <p className="mt-1 text-xs text-description">
              Sent as a Bearer token. Stored as the YAML apiKey field, or as an
              Authorization header in JSON definitions. Changing it (or headers)
              on a workspace server asks for trust again.
            </p>
          </div>
        </>
      )}
      <p className="text-xs text-description">
        Use {"${{ secrets.NAME }}"} for secrets: the value is read from
        ~/.continue/.env or the process environment when the server starts and
        is never stored in the server definition.
      </p>
    </div>
  );
}

/** ideMessenger.request wraps results; surface core errors as throws. */
async function unwrap<T>(
  request: Promise<
    { status: "success"; content: T } | { status: "error"; error: string }
  >,
): Promise<T> {
  const result = await request;
  if (result.status === "error") {
    throw new Error(result.error);
  }
  return result.content;
}

function Badge({ children }: { children: React.ReactNode }) {
  return (
    <span className="rounded bg-input px-1.5 py-0.5 text-2xs text-description">
      {children}
    </span>
  );
}

export function McpSection() {
  const ideMessenger = useContext(IdeMessengerContext);
  const dispatch = useAppDispatch();
  const toolSettings = useAppSelector((state) => state.ui.toolSettings);
  const approvedToolDefinitions = useAppSelector(
    (state) => state.ui.approvedToolDefinitions,
  );
  const configStatuses = useAppSelector(
    (state) => state.config.config.mcpServerStatuses,
  );

  const [servers, setServers] = useState<ManagedMcpServer[] | undefined>(
    undefined,
  );
  const [error, setError] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState<string | undefined>(undefined);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [editingId, setEditingId] = useState<string | undefined>(undefined);
  const [editForm, setEditForm] = useState<ServerFormState>(EMPTY_FORM);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | undefined>(
    undefined,
  );
  const [showAdd, setShowAdd] = useState(false);
  const [addMode, setAddMode] = useState<"form" | "json">("form");
  const [addForm, setAddForm] = useState<ServerFormState>(EMPTY_FORM);
  const [addJson, setAddJson] = useState("");
  const [addScope, setAddScope] = useState<Scope>("global");
  const requestSeq = useRef(0);

  const refresh = useCallback(
    async (reload = false) => {
      const seq = ++requestSeq.current;
      try {
        const result = await unwrap(
          ideMessenger.request("mcp/listServers", { reload }),
        );
        if (requestSeq.current === seq) {
          setServers(result);
          setError(undefined);
        }
      } catch (e) {
        if (requestSeq.current === seq) {
          setError(e instanceof Error ? e.message : String(e));
        }
      }
    },
    [ideMessenger],
  );

  // Connection state changes arrive as config updates; re-list so health,
  // tools and stderr stay current after add/enable/restart.
  useEffect(() => {
    void refresh();
  }, [refresh, configStatuses]);

  const run = async (
    label: string,
    action: () => Promise<ManagedMcpServer[] | void>,
  ) => {
    setBusy(label);
    setError(undefined);
    try {
      const result = await action();
      if (result) {
        setServers(result);
      } else {
        await refresh();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(undefined);
    }
  };

  const onToggleEnabled = (server: ManagedMcpServer) =>
    run(server.id, async () => {
      await unwrap(
        ideMessenger.request("mcp/setServerEnabled", {
          id: server.id,
          enabled: !server.enabled,
        }),
      );
    });

  const onRestart = (server: ManagedMcpServer) =>
    run(server.id, async () => {
      if (!server.enabled) {
        await unwrap(
          ideMessenger.request("mcp/setServerEnabled", {
            id: server.id,
            enabled: true,
          }),
        );
      } else {
        await unwrap(
          ideMessenger.request("mcp/reloadServer", { id: server.id }),
        );
      }
    });

  const onSetTrust = (server: ManagedMcpServer, trusted: boolean) =>
    run(server.id, () =>
      unwrap(
        ideMessenger.request("mcp/setServerTrust", {
          id: server.id,
          trusted,
        }),
      ),
    );

  const onRemove = (server: ManagedMcpServer) =>
    run(server.id, async () => {
      const result = await unwrap(
        ideMessenger.request("mcp/removeServer", { id: server.id }),
      );
      setConfirmRemoveId(undefined);
      return result;
    });

  const onSaveEdit = (server: ManagedMcpServer) =>
    run(server.id, async () => {
      const { servers: result, update } = await unwrap(
        ideMessenger.request("mcp/updateServer", {
          id: server.id,
          server: inputFromForm(editForm),
        }),
      );
      setEditingId(undefined);
      const notes: string[] = [];
      if (update.renamed) {
        const { oldName, newName, toolNames } = update.renamed;
        const plan = planToolPolicyRename(
          oldName,
          newName,
          toolNames,
          toolSettings,
          approvedToolDefinitions,
        );
        dispatch(
          renameMcpServerToolPolicies({
            oldServerName: oldName,
            newServerName: newName,
            moves: plan.moves,
          }),
        );
        notes.push(
          `Renamed "${oldName}" to "${newName}".` +
            (update.trustPreserved
              ? " Workspace trust carried over (definition unchanged)."
              : ""),
        );
        if (toolNames.length === 0) {
          notes.push(
            "It was not connected, so its tools were unknown: existing tool approvals were not carried over and will ask first again.",
          );
        }
        if (plan.collisions.length > 0) {
          notes.push(
            `Tool approvals for ${plan.collisions.join(", ")} already existed under the new name and were left untouched.`,
          );
        }
      }
      if (update.requiresReconsent) {
        notes.push(
          "This workspace server's security-relevant definition changed (or was never trusted): review the diff below and choose Trust & start before it will run.",
        );
      }
      setNotice(notes.length > 0 ? notes.join(" ") : undefined);
      return result;
    });

  const onOAuth = (server: ManagedMcpServer, remove: boolean) =>
    run(server.id, async () => {
      if (!server.url) {
        return;
      }
      await unwrap(
        ideMessenger.request(
          remove ? "mcp/removeAuthentication" : "mcp/startAuthentication",
          { serverId: server.id, serverUrl: server.url },
        ),
      );
      await refresh(true);
    });

  const onAdd = () =>
    run("add", async () => {
      const inputs =
        addMode === "json"
          ? parseMcpServerJsonPaste(addJson, addForm.name || undefined)
          : [inputFromForm(addForm)];
      const result = await unwrap(
        ideMessenger.request("mcp/addServers", {
          servers: inputs,
          scope: addScope,
        }),
      );
      setShowAdd(false);
      setAddForm(EMPTY_FORM);
      setAddJson("");
      return result;
    });

  return (
    <>
      <ConfigHeader
        title="MCP Servers"
        subtext="Add, enable, inspect and restart Model Context Protocol servers from every config source"
        className="mb-2"
      />
      <div className="mb-4 flex items-center gap-2">
        <Button
          variant="secondary"
          size="sm"
          onClick={() => setShowAdd(!showAdd)}
        >
          <PlusIcon className="mr-1 inline h-3 w-3" /> Add server
        </Button>
        <Button
          variant="ghost"
          size="sm"
          disabled={busy !== undefined}
          onClick={() => void refresh(true)}
        >
          <ArrowPathIcon className="mr-1 inline h-3 w-3" /> Refresh
        </Button>
      </div>

      {error && (
        <div className="mb-4">
          <Alert type="error" size="sm">
            <span className="text-xs">{error}</span>
          </Alert>
        </div>
      )}

      {notice && (
        <div className="mb-4">
          <Alert type="info" size="sm">
            <span className="text-xs">{notice}</span>
          </Alert>
        </div>
      )}

      {showAdd && (
        <Card className="mb-4">
          <div className="mb-3 flex items-center gap-2">
            <Button
              variant={addMode === "form" ? "secondary" : "ghost"}
              size="sm"
              onClick={() => setAddMode("form")}
            >
              Form
            </Button>
            <Button
              variant={addMode === "json" ? "secondary" : "ghost"}
              size="sm"
              onClick={() => setAddMode("json")}
            >
              Paste JSON
            </Button>
            <div className="flex-1" />
            <label className="text-xs text-description">Save to</label>
            <select
              className="rounded-md border border-solid border-command-border bg-vsc-input-background px-2 py-1 text-sm text-foreground"
              value={addScope}
              onChange={(e) => setAddScope(e.target.value as Scope)}
            >
              <option value="global">Global (~/.continue/mcpServers)</option>
              <option value="workspace">
                Workspace (.continue/mcpServers)
              </option>
            </select>
          </div>
          {addMode === "form" ? (
            <ServerFormFields form={addForm} setForm={setAddForm} />
          ) : (
            <div className="space-y-3">
              <div>
                <label className={labelClassName}>
                  Name (only for a single-server object without one)
                </label>
                <input
                  className={inputClassName}
                  value={addForm.name}
                  placeholder="echo"
                  onChange={(e) =>
                    setAddForm({ ...addForm, name: e.target.value })
                  }
                />
              </div>
              <div>
                <label className={labelClassName}>
                  JSON (single server, or {"{"}"mcpServers": {"{"}...{"}"}
                  {"}"})
                </label>
                <textarea
                  className={`${inputClassName} font-mono`}
                  rows={8}
                  value={addJson}
                  placeholder={
                    '{\n  "mcpServers": {\n    "echo": {\n      "command": "node",\n      "args": ["/path/to/echo.mjs"]\n    }\n  }\n}'
                  }
                  onChange={(e) => setAddJson(e.target.value)}
                />
              </div>
            </div>
          )}
          {addScope === "workspace" && (
            <p className="mt-3 text-xs text-description">
              Workspace servers are trust-gated: after adding, review the
              definition below and choose Trust before it will start.
            </p>
          )}
          <div className="mt-3 flex gap-2">
            <Button size="sm" disabled={busy === "add"} onClick={onAdd}>
              Add
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setShowAdd(false)}>
              Cancel
            </Button>
          </div>
        </Card>
      )}

      {servers === undefined ? (
        <Card>
          <EmptyState message="Loading MCP servers..." />
        </Card>
      ) : servers.length === 0 ? (
        <Card>
          <EmptyState message="No MCP servers configured. Add one above, or define servers in ~/.continue/mcpServers, workspace .continue/mcpServers, .mcp.json or .cursor/mcp.json." />
        </Card>
      ) : (
        <div className="space-y-3">
          {servers.map((server) => {
            const isExpanded = !!expanded[server.id];
            const isEditing = editingId === server.id;
            return (
              <Card key={server.id}>
                <div className="flex items-center gap-3">
                  <ToolTip content={STATUS_LABELS[server.status]}>
                    <div
                      className={`h-2 w-2 flex-shrink-0 rounded-full ${STATUS_COLORS[server.status]}`}
                    />
                  </ToolTip>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="my-0 text-sm font-medium">
                        {server.name}
                      </h3>
                      <Badge>{STATUS_LABELS[server.status]}</Badge>
                      <Badge>{ORIGIN_LABELS[server.origin]}</Badge>
                      {server.trust === "trusted" && (
                        <Badge>
                          <ShieldCheckIcon className="mr-0.5 inline h-3 w-3" />
                          Trusted workspace server
                        </Badge>
                      )}
                      {server.trust === "untrusted" && (
                        <Badge>
                          <ShieldExclamationIcon className="mr-0.5 inline h-3 w-3" />
                          Untrusted workspace server
                        </Badge>
                      )}
                      <Badge>
                        {server.tools.length} tool
                        {server.tools.length === 1 ? "" : "s"}
                      </Badge>
                    </div>
                    <p className="my-0 truncate text-xs text-description">
                      {server.command
                        ? [server.command, ...(server.args ?? [])].join(" ")
                        : server.url}
                      {server.sourceFile ? ` — ${server.sourceFile}` : ""}
                    </p>
                  </div>
                  {server.trust === "untrusted" && (
                    <Button
                      size="sm"
                      data-testid={`mcp-trust-${server.name}`}
                      aria-label={`Trust and start ${server.name}`}
                      title="Review the definition by expanding, then trust to start this workspace server"
                      disabled={busy === server.id}
                      onClick={() => void onSetTrust(server, true)}
                    >
                      <ShieldCheckIcon className="mr-1 inline h-3 w-3" />
                      Trust & start
                    </Button>
                  )}
                  {server.trust === "trusted" && (
                    <Button
                      variant="ghost"
                      size="sm"
                      data-testid={`mcp-revoke-trust-${server.name}`}
                      aria-label={`Revoke trust for ${server.name}`}
                      disabled={busy === server.id}
                      onClick={() => void onSetTrust(server, false)}
                    >
                      Revoke trust
                    </Button>
                  )}
                  <Switch
                    isToggled={server.enabled}
                    disabled={
                      busy === server.id || server.status === "untrusted"
                    }
                    onToggle={() => void onToggleEnabled(server)}
                    text=""
                    tooltip={
                      server.status === "untrusted"
                        ? "Trust this server before enabling it"
                        : server.enabled
                          ? "Disable (tools are removed from the agent)"
                          : "Enable"
                    }
                  />
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy === server.id}
                    aria-expanded={isExpanded}
                    aria-label={`${isExpanded ? "Collapse" : "Expand"} ${server.name} details`}
                    title={`${isExpanded ? "Collapse" : "Expand"} details`}
                    onClick={() =>
                      setExpanded({
                        ...expanded,
                        [server.id]: !isExpanded,
                      })
                    }
                  >
                    <ChevronDownIcon
                      aria-hidden="true"
                      className={`h-4 w-4 transition-transform ${isExpanded ? "rotate-180" : ""}`}
                    />
                  </Button>
                </div>

                {server.errors.length > 0 && (
                  <div className="mt-2 space-y-2">
                    {server.errors.map((message, index) => (
                      <Alert
                        key={index}
                        type={
                          server.status === "untrusted" ? "warning" : "error"
                        }
                        size="sm"
                      >
                        <span className="whitespace-pre-wrap text-xs">
                          {message}
                        </span>
                      </Alert>
                    ))}
                  </div>
                )}

                {isExpanded && (
                  <div className="mt-3 space-y-3">
                    <div className="flex flex-wrap gap-2">
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={
                          busy === server.id || server.status === "untrusted"
                        }
                        onClick={() => void onRestart(server)}
                      >
                        <ArrowPathIcon className="mr-1 inline h-3 w-3" />
                        {server.enabled ? "Restart" : "Enable & start"}
                      </Button>
                      {server.editable && !isEditing && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setEditForm(formFromServer(server));
                            setEditingId(server.id);
                          }}
                        >
                          Edit
                        </Button>
                      )}
                      {(() => {
                        const oauth = mcpOAuthAction(server);
                        if (!oauth) {
                          return null;
                        }
                        return (
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={
                              busy === server.id || oauth === "authenticating"
                            }
                            onClick={() =>
                              void onOAuth(
                                server,
                                oauth === "remove-authentication",
                              )
                            }
                          >
                            {oauth === "authenticate"
                              ? "Authenticate"
                              : oauth === "authenticating"
                                ? "Authenticating..."
                                : "Remove authentication"}
                          </Button>
                        );
                      })()}
                      {server.editable &&
                        (confirmRemoveId === server.id ? (
                          <>
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={busy === server.id}
                              onClick={() => void onRemove(server)}
                            >
                              Confirm remove
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => setConfirmRemoveId(undefined)}
                            >
                              Keep
                            </Button>
                          </>
                        ) : (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setConfirmRemoveId(server.id)}
                          >
                            <TrashIcon className="mr-1 inline h-3 w-3" />
                            Remove
                          </Button>
                        ))}
                    </div>

                    {!server.editable && (
                      <p className="text-xs text-description">
                        Defined in {server.sourceFile ?? "config"} — edit that
                        file to change it; it cannot be rewritten from here.
                      </p>
                    )}
                    {server.trustDiff && server.trustDiff.length > 0 && (
                      <Alert type="warning" size="sm">
                        <span className="text-xs">
                          This definition changed since you trusted it. Review
                          before re-trusting:
                        </span>
                        <ul className="my-1 list-none pl-0">
                          {server.trustDiff.map((line) => (
                            <li
                              key={line}
                              className="whitespace-pre-wrap font-mono text-xs"
                            >
                              {line}
                            </li>
                          ))}
                        </ul>
                      </Alert>
                    )}
                    {server.trust !== "not-required" && (
                      <p className="text-xs text-description">
                        Workspace trust is pinned to the security-relevant
                        definition (command, args, cwd, URL, env names,
                        transport, headers, apiKey)
                        {server.fingerprint
                          ? ` — fingerprint ${server.fingerprint.slice(0, 19)}…`
                          : ""}
                        . Changing those asks for trust again before it starts;
                        comments, renames, and secret-value rotation do not.
                      </p>
                    )}

                    {isEditing && (
                      <div>
                        <ServerFormFields
                          form={editForm}
                          setForm={setEditForm}
                        />
                        <p className="mt-2 text-xs text-description">
                          Renaming keeps workspace trust only if the definition
                          is otherwise unchanged; tool approvals move to the new
                          name for tools known while connected.
                        </p>
                        <div className="mt-3 flex gap-2">
                          <Button
                            size="sm"
                            disabled={busy === server.id}
                            onClick={() => void onSaveEdit(server)}
                          >
                            Save & restart
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setEditingId(undefined)}
                          >
                            Cancel
                          </Button>
                        </div>
                      </div>
                    )}

                    <div>
                      <h4 className="my-0 mb-1 text-xs font-semibold text-description">
                        Tools
                      </h4>
                      {server.tools.length === 0 ? (
                        <p className="text-xs italic text-description">
                          {server.status === "connected"
                            ? "This server exposes no tools."
                            : "Tools appear here once the server is connected."}
                        </p>
                      ) : (
                        <div className="space-y-1">
                          {server.tools.map((tool) => {
                            const pinning = mcpToolPinningState(
                              server.id,
                              server.name,
                              tool,
                              toolSettings,
                              approvedToolDefinitions,
                            );
                            return (
                              <div
                                key={tool.name}
                                className="flex flex-wrap items-center gap-2 text-xs"
                              >
                                <code>{tool.name}</code>
                                <Badge>{pinning.label}</Badge>
                                {tool.description && (
                                  <span className="text-description">
                                    {tool.description}
                                  </span>
                                )}
                              </div>
                            );
                          })}
                          <p className="text-xs text-description">
                            Approval policies are set in the Tools tab.
                            Auto-approved tools are pinned to their current
                            description and schema; if the server changes
                            either, the tool asks first again.
                          </p>
                        </div>
                      )}
                    </div>

                    {(server.prompts.length > 0 ||
                      server.resources.length > 0) && (
                      <p className="text-xs text-description">
                        {server.prompts.length} prompt
                        {server.prompts.length === 1 ? "" : "s"},{" "}
                        {server.resources.length} resource
                        {server.resources.length === 1 ? "" : "s"}
                      </p>
                    )}

                    {server.lastStderr && (
                      <div>
                        <h4 className="my-0 mb-1 text-xs font-semibold text-description">
                          Last stderr
                        </h4>
                        <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded bg-input p-2 text-xs">
                          {server.lastStderr}
                        </pre>
                      </div>
                    )}
                  </div>
                )}
              </Card>
            );
          })}
        </div>
      )}
    </>
  );
}
