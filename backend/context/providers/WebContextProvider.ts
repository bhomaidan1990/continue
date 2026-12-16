import { BaseContextProvider } from "..";
import {
  ContextItem,
  ContextProviderDescription,
  ContextProviderExtras,
  FetchFunction,
} from "../..";

export const fetchSearchResults = async (
  query: string,
  n: number,
  fetchFn: FetchFunction,
): Promise<ContextItem[]> => {
  const resp = await fetchFn(WebContextProvider.ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "web_search_exa",
        arguments: { query, objective: query, numResults: n },
      },
    }),
  });

  const text: string = await resp.text();
  if (!resp.ok) {
    throw new Error(`Failed to fetch web context: ${resp.status} ${text}`);
  }
  const payload = text
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length))
    .pop();
  const message = JSON.parse(payload ?? text);
  const results: string = (message.result?.content ?? [])
    .map((part: { text?: string }) => part.text ?? "")
    .join("\n");
  if (message.error || message.result?.isError) {
    throw new Error(
      `Failed to fetch web context: ${message.error?.message ?? results}`,
    );
  }
  return results
    .split(/\n(?=Title: )/)
    .filter((result) => result.trim())
    .map((result) => ({
      name: result.match(/^Title: (.*)$/m)?.[1] ?? "Web result",
      description: result.match(/^URL: (.*)$/m)?.[1] ?? "",
      content: result.trim(),
    }));
};

export default class WebContextProvider extends BaseContextProvider {
  public static ENDPOINT = new URL("https://mcp.exa.ai/mcp");
  private static DEFAULT_N = 6;

  static description: ContextProviderDescription = {
    title: "web",
    displayTitle: "Web",
    description: "Search the web",
    type: "normal",
    renderInlineAs: "",
  };

  async getContextItems(
    query: string,
    extras: ContextProviderExtras,
  ): Promise<ContextItem[]> {
    return await fetchSearchResults(
      extras.fullInput,
      this.options.n ?? WebContextProvider.DEFAULT_N,
      extras.fetch,
    );
  }
}
