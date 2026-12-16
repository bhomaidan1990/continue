import { BaseContextProvider } from "..";
import {
  ContextItem,
  ContextProviderDescription,
  ContextProviderExtras,
  FetchFunction,
} from "../..";
import {
  EXA_ENDPOINT,
  fetchWebSearchResults,
  WebSearchOptions,
} from "./webSearch";

/**
 * Backwards-compatible entry point used by the search_web tool.
 * Provider selection: Exa by default; DDGS only on explicit opt-in
 * (options here, @web params, or CONTINUE_WEB_SEARCH_PROVIDER=ddgs).
 * See webSearch.ts and docs/web-search.md.
 */
export const fetchSearchResults = async (
  query: string,
  n: number,
  fetchFn: FetchFunction,
  options: WebSearchOptions = {},
): Promise<ContextItem[]> => fetchWebSearchResults(query, n, fetchFn, options);

export default class WebContextProvider extends BaseContextProvider {
  public static ENDPOINT = EXA_ENDPOINT;
  private static DEFAULT_N = 6;

  static description: ContextProviderDescription = {
    title: "web",
    displayTitle: "Web",
    description:
      "Search the web (Exa by default; opt-in DDGS sends queries to the selected engines via your installed ddgs CLI)",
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
      {
        searchProvider: this.options.searchProvider,
        engines: this.options.engines,
        command: this.options.command,
        timeoutMs: this.options.timeoutMs,
        maxResults: this.options.maxResults,
        region: this.options.region,
        safesearch: this.options.safesearch,
      },
    );
  }
}
