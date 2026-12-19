import { ConfigDependentToolParams, Tool } from "..";
import { isRecommendedAgentModel } from "@continuedev/shared/llm/toolSupport";
import * as toolDefinitions from "./definitions";
import { loadMarkdownSkills } from "../config/markdown/loadMarkdownSkills";

// I'm writing these as functions because we've messed up 3 TIMES by pushing to const, causing duplicate tool definitions on subsequent config loads.
export const getBaseToolDefinitions = () => [
  toolDefinitions.readFileTool,
  toolDefinitions.readFileRangeTool,
  toolDefinitions.createNewFileTool,
  toolDefinitions.renameFileTool,
  toolDefinitions.runTerminalCommandTool,
  toolDefinitions.globSearchTool,
  toolDefinitions.viewDiffTool,
  toolDefinitions.readCurrentlyOpenFileTool,
  toolDefinitions.lsTool,
  toolDefinitions.createRuleBlock,
  toolDefinitions.fetchUrlContentTool,
];

export const getConfigDependentToolDefinitions = async (
  params: ConfigDependentToolParams,
): Promise<Tool[]> => {
  const { modelName, enableExperimentalTools, enableSubagents, isRemote } =
    params;
  const tools: Tool[] = [];

  tools.push(await toolDefinitions.requestRuleTool(params));

  const { skills, errors } = await loadMarkdownSkills(params.ide, {
    includeContent: false,
  });
  params.configErrors?.push(...errors);
  if (skills.length > 0) {
    tools.push(toolDefinitions.readSkillTool, toolDefinitions.searchSkillsTool);
  }

  // Web search and semantic codebase retrieval are core agent capabilities,
  // not experimental features.
  tools.push(
    toolDefinitions.searchWebTool,
    toolDefinitions.codebaseTool,
    toolDefinitions.searchMcpToolsTool,
    toolDefinitions.callMcpToolTool,
    toolDefinitions.createPlanTool,
    toolDefinitions.updatePlanTool,
    toolDefinitions.rememberFactTool,
    toolDefinitions.recallMemoryTool,
    toolDefinitions.forgetFactTool,
    toolDefinitions.searchSessionsTool,
  );

  // Subagents are default-off/manual-enable: the delegate tool is only
  // exposed when the user turned it on in Settings (experimental).
  if (enableSubagents) {
    tools.push(
      toolDefinitions.delegateTool,
      toolDefinitions.delegateStatusTool,
    );
  }

  if (enableExperimentalTools) {
    tools.push(
      toolDefinitions.viewRepoMapTool,
      toolDefinitions.viewSubdirectoryTool,
    );
  }

  if (modelName && isRecommendedAgentModel(modelName)) {
    tools.push(toolDefinitions.multiEditTool);
  } else {
    tools.push(toolDefinitions.editFileTool);
    tools.push(toolDefinitions.singleFindAndReplaceTool);
  }

  if (params.ide.captureScreenshot) {
    tools.push(toolDefinitions.takeScreenshotTool);
  }

  if (params.ide.readFileBinary) {
    tools.push(toolDefinitions.readImageTool);
  }

  // missing support for remote os calls: https://github.com/microsoft/vscode/issues/252269
  if (!isRemote) {
    tools.push(toolDefinitions.grepSearchTool);
  }

  return tools;
};

export { serializeTool } from "@continuedev/shared/tools";
