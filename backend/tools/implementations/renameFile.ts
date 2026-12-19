import { ToolImpl } from ".";
import { renameWorkspaceFile } from "../../imageRename/rename";
import { getStringArg } from "../parseArgs";

/**
 * rename_file (#151): workspace-confined, no-overwrite rename through
 * the IDE filesystem boundary. Replaces model-composed shell mv
 * commands, which needed per-command approval and failed whenever
 * the model composed the command wrong.
 */
export const renameFileImpl: ToolImpl = async (args, extras) => {
  const oldPath = getStringArg(args, "oldPath");
  const newPath = getStringArg(args, "newPath");
  const result = await renameWorkspaceFile(extras.ide, oldPath, newPath);
  if (extras.codeBaseIndexer) {
    void extras.codeBaseIndexer.refreshCodebaseIndexFiles([result.newUri]);
  }
  return [
    {
      name: result.newRelative.split("/").pop() ?? result.newRelative,
      description: result.newRelative,
      content: `${result.extensionCorrectedFrom ? `Extension corrected from "${result.extensionCorrectedFrom}" to the original extension. ` : ""}Renamed "${result.oldRelative}" to "${result.newRelative}". Verified: the old name is gone and the new name exists.`,
      uri: { type: "file" as const, value: result.newUri },
    },
  ];
};
