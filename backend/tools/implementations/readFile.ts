import { resolveInputPath } from "../../util/pathResolver";
import { getUriPathBasename } from "@continuedev/shared/util/uri";

import { ToolImpl } from ".";
import { throwIfFileIsSecurityConcern } from "../../indexing/ignore";
import { getStringArg } from "../parseArgs";
import { hasImageExtension } from "./readImage";
import { throwIfFileExceedsHalfOfContext } from "./readFileLimit";
import {
  ContinueError,
  ContinueErrorReason,
} from "@continuedev/shared/util/errors";

export const readFileImpl: ToolImpl = async (args, extras) => {
  const filepath = getStringArg(args, "filepath");

  if (hasImageExtension(filepath)) {
    throw new Error(
      `"${filepath}" is an image file; reading it as text would return binary garbage and does not show you its contents. Use the read_image tool to see the image (requires a vision-capable model; HEIC/HEIF/AVIF must be converted to JPEG/PNG first).`,
    );
  }

  // Resolve the path first to get the actual path for security check
  const resolvedPath = await resolveInputPath(extras.ide, filepath);
  if (!resolvedPath) {
    throw new ContinueError(
      ContinueErrorReason.FileNotFound,
      `File "${filepath}" does not exist or is not accessible. You might want to check the path and try again.`,
    );
  }

  // Security check on the resolved display path
  throwIfFileIsSecurityConcern(resolvedPath.displayPath);

  const content = await extras.ide.readFile(resolvedPath.uri);

  await throwIfFileExceedsHalfOfContext(
    resolvedPath.displayPath,
    content,
    extras.config.selectedModelByRole.chat,
  );

  return [
    {
      name: getUriPathBasename(resolvedPath.uri),
      description: resolvedPath.displayPath,
      content,
      uri: {
        type: "file",
        value: resolvedPath.uri,
      },
    },
  ];
};
