import { ToolImpl } from ".";
import { ContextItem } from "../..";
import { pruneStringFromBottom } from "../../llm/countTokens";

export const DEFAULT_GIT_DIFF_LINE_LIMIT = 5000;

export const viewDiffImpl: ToolImpl = async (args, extras) => {
  const diffs = await extras.ide.getDiff(true);
  // TODO includeUnstaged should be an option

  const deletion = (diff: string) => Number(/^deleted file mode /m.test(diff));
  const combinedDiff = diffs
    .sort((a, b) => deletion(a) - deletion(b))
    .join("\n");

  if (!combinedDiff.trim()) {
    return [
      {
        name: "Diff",
        description: "current Git diff",
        content:
          "No staged or unstaged tracked changes. Git diff does not include untracked files.",
      },
    ];
  }

  const diffLines = combinedDiff.split("\n");

  const lineLimited = diffLines
    .slice(0, DEFAULT_GIT_DIFF_LINE_LIMIT)
    .join("\n");
  const processedDiff = pruneStringFromBottom(
    extras.llm.model,
    Math.floor(extras.llm.contextLength / 2),
    lineLimited,
  );

  const contextItems: ContextItem[] = [
    {
      name: "Diff",
      description: "The current git diff",
      content: processedDiff,
    },
  ];

  if (processedDiff !== combinedDiff) {
    const limit =
      processedDiff !== lineLimited
        ? "the model's input budget"
        : `${DEFAULT_GIT_DIFF_LINE_LIMIT} lines`;
    contextItems.push({
      name: "Truncation warning",
      description: "",
      content: `The Git diff was truncated because it exceeded ${limit}. Report that the review is partial.`,
    });
  }

  return contextItems;
};
