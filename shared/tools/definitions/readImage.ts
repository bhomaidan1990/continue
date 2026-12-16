import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export const readImageTool: Tool = {
  type: "function",
  displayTitle: "Read Image",
  wouldLikeTo: "read an image file",
  isCurrently: "reading an image",
  hasAlready: "read an image",
  readonly: true,
  isInstant: true,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.ReadImage,
    description:
      "Reads an image file (PNG, JPEG, GIF, WebP) from the workspace and returns it as an image the model can see, displayed inline in the chat. Use for screenshots, diagrams, mockups or photos referenced by path; read_file cannot show images.",
    parameters: {
      type: "object",
      properties: {
        filepath: { type: "string", description: "Path to the image file" },
      },
      required: ["filepath"],
    },
  },
  defaultToolPolicy: "allowedWithPermission",
  systemMessageDescription: {
    prefix: `To see an image file, use the ${BuiltInToolNames.ReadImage} tool.`,
  },
  toolCallIcon: "PhotoIcon",
};
