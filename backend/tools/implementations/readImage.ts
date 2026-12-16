import { getUriPathBasename } from "@continuedev/shared/util/uri";
import { ToolImpl } from ".";
import { throwIfFileIsSecurityConcern } from "../../indexing/ignore";
import { modelSupportsImages } from "../../llm/autodetect";
import { resolveInputPath } from "../../util/pathResolver";
import { getStringArg } from "../parseArgs";

export const readImageImpl: ToolImpl = async (args, extras) => {
  const model = extras.config.selectedModelByRole.chat;
  if (
    !model ||
    !modelSupportsImages(
      model.providerName,
      model.model,
      model.title,
      model.capabilities,
    )
  ) {
    throw new Error(
      "The selected chat model does not accept images, so an image cannot be shown to it.",
    );
  }
  if (!extras.ide.readImageFile) {
    throw new Error("Reading image files is not available in this app.");
  }
  const filepath = getStringArg(args, "filepath");
  const resolvedPath = await resolveInputPath(extras.ide, filepath);
  if (!resolvedPath) {
    throw new Error(`File "${filepath}" does not exist or is not accessible.`);
  }
  throwIfFileIsSecurityConcern(resolvedPath.displayPath);
  const dataUrl = await extras.ide.readImageFile(resolvedPath.uri);
  return [
    {
      name: `Image: ${getUriPathBasename(resolvedPath.uri)}`,
      description: resolvedPath.displayPath,
      content: `Image ${resolvedPath.displayPath} is attached as an image and displayed to the user in the chat. Describe what it shows; never write image links.`,
      imageUrl: dataUrl,
      uri: { type: "file", value: resolvedPath.uri },
    },
  ];
};
