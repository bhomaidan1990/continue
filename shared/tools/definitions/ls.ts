import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

// Mustache inverted sections give a non-blank title when the model
// omits dirPath (workspace root), instead of "listed files in ".
const dirPathTitle =
  "{{#dirPath}}{{{ dirPath }}}{{/dirPath}}{{^dirPath}}. (workspace root){{/dirPath}}";

export const lsTool: Tool = {
  type: "function",
  displayTitle: "ls",
  wouldLikeTo: `list files in ${dirPathTitle}`,
  isCurrently: `listing files in ${dirPathTitle}`,
  hasAlready: `listed files in ${dirPathTitle}`,
  readonly: true,
  isInstant: true,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.LSTool,
    description:
      'List files and folders in a given directory. For the current workspace/folder ("here", "this repo"), use dirPath "." and present that listing; never "/" unless the user explicitly asks about the filesystem root. Only list a subdirectory whose name was given by the user or copied exactly from an earlier listing. Never invent or guess a directory name, and never turn a typo or extra word in the request into a directory name. If a name is absent from a listing you just received, do not call ls for it; answer from that listing instead. Large folders are paged: the result header states the total entry count and whether the listing is truncated. A truncated listing is NOT the complete folder. Page with offset (next offset is in the result footer) or narrow with pattern, for example pattern "*.jpg". Never repeat the same first page, and start processing from the first entry shown unless the user says otherwise.',
    parameters: {
      type: "object",
      properties: {
        dirPath: {
          type: "string",
          description:
            'The directory path: "." for the workspace root, a relative path copied exactly from a listing or named by the user, an absolute path, a tilde path (~/...), or a file:// URI. Use forward slash paths. Never a guessed or invented directory name.',
        },
        recursive: {
          type: "boolean",
          description:
            "If true, lists files and folders recursively. To prevent unexpected large results, use this sparingly",
        },
        offset: {
          type: "number",
          description:
            "Skip this many entries before listing. Use the next offset from a truncated result footer to page through a large folder deterministically. Default 0.",
        },
        limit: {
          type: "number",
          description:
            "Maximum entries to return in one page, 1 to 200. Default 200.",
        },
        pattern: {
          type: "string",
          description:
            'Only list entries matching this glob (for example "*.jpg") or substring (for example "photo_01"), matched against the entry name. Use it to narrow a large folder instead of paging through everything.',
        },
        directoriesOnly: {
          type: "boolean",
          description:
            "Only list folders, excluding files from the result limit.",
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
  systemMessageDescription: {
    prefix: `To list files and folders in a given directory, call the ${BuiltInToolNames.LSTool} tool with "dirPath" and "recursive". Use dirPath "." for the workspace root. Never invent directory names: only use a name the user gave or one copied exactly from an earlier listing, and if a name is absent from a listing you just received, answer from that listing instead of calling ls again. Large folders are paged with a total count in the header: a truncated listing is not complete, so page with offset or narrow with pattern instead of repeating the first page. For example:`,
    exampleArgs: [
      ["dirPath", "path/to/dir"],
      ["recursive", "false"],
    ],
  },
  toolCallIcon: "FolderIcon",
};
