import { ILLM } from "../..";
import { countTokensAsync } from "../../llm/countTokens";
import {
  ContinueError,
  ContinueErrorReason,
} from "@continuedev/shared/util/errors";

export async function throwIfFileExceedsHalfOfContext(
  filepath: string,
  content: string,
  model: ILLM | null,
) {
  if (model) {
    const [tokens, context] = await Promise.all([
      countTokensAsync(content, model.model),
      model.currentContext?.(),
    ]);
    const tokenLimit = (context?.current ?? model.contextLength) / 2;
    if (tokens > tokenLimit) {
      throw new ContinueError(
        ContinueErrorReason.FileTooLarge,
        `File ${filepath} is too large (${tokens} tokens vs ${tokenLimit} token limit). Try another approach`,
      );
    }
  }
}
