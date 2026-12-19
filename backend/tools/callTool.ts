import { ContextItem, McpUiState, Tool, ToolCall, ToolExtras } from "..";
import { MCPManagerSingleton } from "../context/mcp/MCPManagerSingleton";
import {
  ContinueError,
  ContinueErrorReason,
} from "@continuedev/shared/util/errors";
import { canParseUrl } from "../util/url";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import {
  searchMcpToolsImpl,
  validateMcpToolArguments,
} from "./implementations/searchMcpTools";

import { codebaseToolImpl } from "./implementations/codebaseTool";
import { delegateImpl } from "./implementations/delegate";
import { delegateStatusImpl } from "./implementations/delegateStatus";
import { createNewFileImpl } from "./implementations/createNewFile";
import { renameFileImpl } from "./implementations/renameFile";
import { createRuleBlockImpl } from "./implementations/createRuleBlock";
import { fetchUrlContentImpl } from "./implementations/fetchUrlContent";
import { fileGlobSearchImpl } from "./implementations/globSearch";
import { grepSearchImpl } from "./implementations/grepSearch";
import { lsToolImpl } from "./implementations/lsTool";
import {
  forgetFactImpl,
  recallMemoryImpl,
  rememberFactImpl,
  searchSessionsImpl,
} from "./implementations/memory";
import { readCurrentlyOpenFileImpl } from "./implementations/readCurrentlyOpenFile";
import { readFileImpl } from "./implementations/readFile";

import { readFileRangeImpl } from "./implementations/readFileRange";
import { readSkillImpl } from "./implementations/readSkill";
import { searchSkillsImpl } from "./implementations/searchSkills";
import { requestRuleImpl } from "./implementations/requestRule";
import { runTerminalCommandImpl } from "./implementations/runTerminalCommand";
import { searchWebImpl } from "./implementations/searchWeb";
import { takeScreenshotImpl } from "./implementations/takeScreenshot";
import { readImageImpl } from "./implementations/readImage";
import { viewDiffImpl } from "./implementations/viewDiff";
import { viewRepoMapImpl } from "./implementations/viewRepoMap";
import { viewSubdirectoryImpl } from "./implementations/viewSubdirectory";
import { coerceArgsToSchema, safeParseToolCallArgs } from "./parseArgs";

async function callHttpTool(
  url: string,
  args: any,
  extras: ToolExtras,
): Promise<ContextItem[]> {
  const response = await extras.fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      arguments: args,
    }),
  });

  const data = await response.json();

  if (!response.ok) {
    throw new Error(`Failed to call tool at ${url}:\n${JSON.stringify(data)}`);
  }

  return data.output;
}

export function encodeMCPToolUri(mcpId: string, toolName: string): string {
  return `mcp://${encodeURIComponent(mcpId)}/${encodeURIComponent(toolName)}`;
}

export function decodeMCPToolUri(uri: string): [string, string] | null {
  const url = new URL(uri);
  if (url.protocol !== "mcp:") {
    return null;
  }
  return [
    decodeURIComponent(url.hostname),
    decodeURIComponent(url.pathname).slice(1), // to remove leading '/'
  ];
}

async function callToolFromUri(
  uri: string,
  args: any,
  extras: ToolExtras,
): Promise<{
  contextItems: ContextItem[];
  mcpUiState?: McpUiState;
}> {
  const parseable = canParseUrl(uri);
  if (!parseable) {
    throw new Error(`Invalid URI: ${uri}`);
  }
  const parsedUri = new URL(uri);

  switch (parsedUri?.protocol) {
    case "http:":
    case "https:":
      return {
        contextItems: await callHttpTool(uri, args, extras),
      };
    case "mcp:":
      const decoded = decodeMCPToolUri(uri);
      if (!decoded) {
        throw new Error(`Invalid MCP tool URI: ${uri}`);
      }
      const [mcpId, toolName] = decoded;
      const client = MCPManagerSingleton.getInstance().getConnection(mcpId);

      if (!client) {
        throw new Error("MCP connection not found");
      }
      const coercedArgs = coerceArgsToSchema(
        args,
        extras.tool?.function?.parameters,
      );
      // Through the MCP adapter (mcpAdapter.ts): same request,
      // result-schema validation, and configured timeout as the raw
      // SDK call this replaced. Authorization above is unchanged.
      const response = await client.callTool(toolName, coercedArgs);

      if (response.isError === true) {
        throw new Error(JSON.stringify(response.content));
      }

      let mcpUiState: McpUiState | undefined = undefined;
      const uiResourceUri =
        extras.tool?.mcpMeta?.ui?.resourceUri ||
        extras.tool?.mcpMeta?.["ui/resourceUri"];
      if (uiResourceUri) {
        try {
          const resource = await client.getResource(uiResourceUri);
          // only single content supported for UI for now
          if (resource.contents?.length) {
            for (const c of resource.contents) {
              if ("text" in c && typeof c.text === "string") {
                mcpUiState = {
                  content: { ...c, text: c.text },
                };
              }
            }
          }

          if (!mcpUiState) {
            console.error(
              "Invalid MCP UI resource content",
              JSON.stringify(resource),
            );
          }
        } catch (e) {
          console.error("Error fetching MCP UI resource", e);
        }
      }

      const contextItems: ContextItem[] = [];
      (response.content as any).forEach((item: any) => {
        if (item.type === "text") {
          contextItems.push({
            name: extras.tool.displayTitle,
            description: "Tool output",
            content: item.text,
            icon: extras.tool.faviconUrl,
          });
        } else if (item.type === "resource") {
          // TODO resource change subscribers https://modelcontextprotocol.io/docs/concepts/resources
          if (item.resource?.blob) {
            contextItems.push({
              name: extras.tool.displayTitle,
              description: "MCP Item Error",
              content:
                "Error: tool call received unsupported blob resource item",
              icon: extras.tool.faviconUrl,
            });
          }
          // TODO account for mimetype? // const mimeType = item.resource.mimeType
          // const uri = item.resource.uri;
          contextItems.push({
            name: extras.tool.displayTitle,
            description: "Tool output",
            content: item.resource.text,
            icon: extras.tool.faviconUrl,
          });
        } else {
          contextItems.push({
            name: extras.tool.displayTitle,
            description: "MCP Item Error",
            content: `Error: tool call received unsupported item of type "${item.type}"`,
            icon: extras.tool.faviconUrl,
          });
        }
      });
      return { contextItems, mcpUiState };
    default:
      throw new Error(`Unsupported protocol: ${parsedUri?.protocol}`);
  }
}

export async function callBuiltInTool(
  functionName: string,
  args: any,
  extras: ToolExtras,
): Promise<ContextItem[]> {
  switch (functionName) {
    case BuiltInToolNames.ReadFile:
      return await readFileImpl(args, extras);
    case BuiltInToolNames.ReadFileRange:
      return await readFileRangeImpl(args, extras);
    case BuiltInToolNames.CreateNewFile:
      return await createNewFileImpl(args, extras);
    case BuiltInToolNames.RenameFile:
      return await renameFileImpl(args, extras);
    case BuiltInToolNames.GrepSearch:
      return await grepSearchImpl(args, extras);
    case BuiltInToolNames.FileGlobSearch:
      return await fileGlobSearchImpl(args, extras);
    case BuiltInToolNames.RunTerminalCommand:
      return await runTerminalCommandImpl(args, extras);
    case BuiltInToolNames.SearchWeb:
      return await searchWebImpl(args, extras);
    case BuiltInToolNames.TakeScreenshot:
      return await takeScreenshotImpl(args, extras);
    case BuiltInToolNames.ReadImage:
      return await readImageImpl(args, extras);
    case BuiltInToolNames.FetchUrlContent:
      return await fetchUrlContentImpl(args, extras);
    case BuiltInToolNames.ViewDiff:
      return await viewDiffImpl(args, extras);
    case BuiltInToolNames.LSTool:
      return await lsToolImpl(args, extras);
    case BuiltInToolNames.ReadCurrentlyOpenFile:
      return await readCurrentlyOpenFileImpl(args, extras);
    case BuiltInToolNames.CreateRuleBlock:
      return await createRuleBlockImpl(args, extras);
    case BuiltInToolNames.RequestRule:
      return await requestRuleImpl(args, extras);
    case BuiltInToolNames.CodebaseTool:
      return await codebaseToolImpl(args, extras);
    case BuiltInToolNames.SearchMcpTools:
      return await searchMcpToolsImpl(args, extras);
    case BuiltInToolNames.ReadSkill:
      return await readSkillImpl(args, extras);
    case BuiltInToolNames.SearchSkills:
      return await searchSkillsImpl(args, extras);
    case BuiltInToolNames.RememberFact:
      return await rememberFactImpl(args, extras);
    case BuiltInToolNames.RecallMemory:
      return await recallMemoryImpl(args, extras);
    case BuiltInToolNames.ForgetFact:
      return await forgetFactImpl(args, extras);
    case BuiltInToolNames.SearchSessions:
      return await searchSessionsImpl(args, extras);
    case BuiltInToolNames.Delegate:
      return await delegateImpl(args, extras);
    case BuiltInToolNames.DelegateStatus:
      return await delegateStatusImpl(args, extras);
    case BuiltInToolNames.ViewRepoMap:
      return await viewRepoMapImpl(args, extras);
    case BuiltInToolNames.ViewSubdirectory:
      return await viewSubdirectoryImpl(args, extras);
    default:
      throw new Error(`Tool "${functionName}" not found`);
  }
}

// Handles calls for core/non-client tools
// Returns an error context item if the tool call fails
// Note: Edit tool is handled on client
export async function callTool(
  tool: Tool,
  toolCall: ToolCall,
  extras: ToolExtras,
): Promise<{
  contextItems: ContextItem[];
  errorMessage: string | undefined;
  errorReason?: ContinueErrorReason;
  mcpUiState?: McpUiState;
}> {
  try {
    const args = safeParseToolCallArgs(toolCall);
    let contextItems: ContextItem[];
    let mcpUiState: McpUiState | undefined;

    if (tool.function.name === BuiltInToolNames.CallMcpTool) {
      const serverId = typeof args.server_id === "string" ? args.server_id : "";
      const toolName = typeof args.tool_name === "string" ? args.tool_name : "";
      const toolArgs = args.arguments;
      if (
        toolArgs === null ||
        typeof toolArgs !== "object" ||
        Array.isArray(toolArgs)
      ) {
        throw new Error(
          "call_mcp_tool requires arguments to be a JSON object returned for the discovered tool",
        );
      }

      if (!serverId || !toolName) {
        throw new Error(
          "call_mcp_tool requires a server_id and tool_name returned by search_mcp_tools",
        );
      }

      const targetUri = `mcp://${encodeURIComponent(serverId)}/${encodeURIComponent(toolName)}`;
      const targetTool = extras.config.tools.find(
        (candidate) => candidate.uri === targetUri,
      );
      if (!targetTool) {
        throw new Error(
          "The requested MCP tool is no longer configured. Search MCP tools again.",
        );
      }

      const connection =
        MCPManagerSingleton.getInstance().getConnection(serverId);
      if (!connection || connection.status !== "connected") {
        throw new Error(`MCP server "${serverId}" is not connected`);
      }
      const connectionTool = connection.tools.find(
        (candidate) => candidate.name === toolName,
      );
      if (!connectionTool) {
        throw new Error(
          `MCP tool "${toolName}" is no longer available on server "${serverId}". Search MCP tools again.`,
        );
      }
      const validationError = validateMcpToolArguments(
        (connectionTool as any).inputSchema ?? targetTool.function.parameters,
        toolArgs as Record<string, unknown>,
      );
      if (validationError) {
        throw new Error(validationError);
      }

      const result = await callToolFromUri(targetTool.uri!, toolArgs, {
        ...extras,
        tool: targetTool,
      });
      contextItems = result.contextItems;
      mcpUiState = result.mcpUiState;
    } else if (tool.uri) {
      const result = await callToolFromUri(tool.uri, args, extras);
      contextItems = result.contextItems;
      mcpUiState = result.mcpUiState;
    } else {
      contextItems = await callBuiltInTool(tool.function.name, args, extras);
    }
    if (tool.faviconUrl) {
      contextItems.forEach((item) => {
        item.icon = tool.faviconUrl;
      });
    }

    return {
      contextItems,
      errorMessage: undefined,
      mcpUiState,
    };
  } catch (e) {
    let errorMessage = `${e}`;
    let errorReason: ContinueErrorReason | undefined;

    if (e instanceof ContinueError) {
      errorMessage = e.message;
      errorReason = e.reason;
    } else if (e instanceof Error) {
      errorMessage = e.message;
    }

    return {
      contextItems: [],
      errorMessage,
      errorReason,
    };
  }
}
