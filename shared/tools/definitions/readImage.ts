import type { Tool } from "../..";

import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export const readImageTool: Tool = {
  type: "function",
  displayTitle: "Read Image",
  wouldLikeTo: "look at {{{ filepath }}}",
  isCurrently: "looking at {{{ filepath }}}",
  hasAlready: "looked at {{{ filepath }}}",
  readonly: true,
  isInstant: true,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.ReadImage,
    description:
      "Load an image file (PNG, JPEG, GIF or WebP, identified by content not extension; HEIC/HEIF/AVIF must be converted to JPEG/PNG first) and show it to you as an image so you can see its contents. Use this whenever a task depends on what is inside an image file, e.g. describing, classifying or renaming photos. When the user asks about images 'here' or in a folder, first list that directory to find the image files, then call read_image on them (in parallel batches; if there are very many, read a stated sample or ask, and say how many you skipped). Listing a directory or reading a file as text does NOT show you image contents, and take_screenshot only shows the user's desktop, never file contents. Requires a vision-capable chat model and user permission: the image (EXIF/GPS metadata stripped) is sent to the selected model, which may be a cloud provider.",
    parameters: {
      type: "object",
      required: ["filepath"],
      properties: {
        filepath: {
          type: "string",
          description:
            "The path of the image file. Can be a relative path (from workspace root), absolute path, tilde path (~/...), or file:// URI",
        },
      },
    },
  },
  systemMessageDescription: {
    prefix: `To see the contents of an image file, use the ${BuiltInToolNames.ReadImage} tool. For images in a folder, list the directory first, then read_image each file; never take_screenshot for files on disk.`,
    exampleArgs: [["filepath", "path/to/photo.jpg"]],
  },
  // Permission required: the image is sent to the selected model,
  // which may be a cloud provider, so loading one is never silent.
  defaultToolPolicy: "allowedWithPermission",
  toolCallIcon: "PhotoIcon",
};
