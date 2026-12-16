import type { Tool } from "../..";

import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export const takeScreenshotTool: Tool = {
  type: "function",
  displayTitle: "Take Screenshot",
  wouldLikeTo: "take a screenshot of your screen",
  isCurrently: "taking a screenshot",
  hasAlready: "took a screenshot",
  readonly: true,
  isInstant: true,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.TakeScreenshot,
    description:
      "Captures the user's primary screen and returns it as an image. Use it when you need to see what is on the user's screen, such as a running app, a rendered UI or an error dialog.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
  defaultToolPolicy: "allowedWithPermission",
  systemMessageDescription: {
    prefix: `To see the user's screen, use the ${BuiltInToolNames.TakeScreenshot} tool.`,
  },
  toolCallIcon: "CameraIcon",
};
