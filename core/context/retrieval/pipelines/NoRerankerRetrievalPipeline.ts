import { Chunk } from "../../../";

import { renderChatMessage } from "../../../util/messageContent";
import { RETRIEVAL_PARAMS } from "../../../util/parameters";
import { findUriInDirs } from "../../../util/uri";
import { requestFilesFromRepoMap } from "../repoMapRequest";
import { deduplicateChunks } from "../util";

import BaseRetrievalPipeline, {
  RetrievalPipelineRunArguments,
} from "./BaseRetrievalPipeline";

export default class NoRerankerRetrievalPipeline extends BaseRetrievalPipeline {
  private async selectWithLlm(
    input: string,
    ftsChunks: Chunk[],
    embeddingsChunks: Chunk[],
    ftsNFinal: number,
    embeddingsNFinal: number,
  ): Promise<Chunk[]> {
    const fallback = [
      ...ftsChunks.slice(0, ftsNFinal),
      ...embeddingsChunks.slice(0, embeddingsNFinal),
    ];
    const pool = deduplicateChunks([...ftsChunks, ...embeddingsChunks]);
    if (pool.length <= fallback.length) {
      return fallback;
    }
    const listing = pool
      .map((chunk, i) => {
        const lines = chunk.content
          .split("\n")
          .filter((line) => line.trim())
          .slice(0, 12)
          .map((line) => line.slice(0, 120));
        return `[${i}] ${chunk.filepath}\n${lines.join("\n")}`;
      })
      .join("\n\n");
    const prompt = `Task: ${input}\n\nBelow are numbered code snippets from the repository. Which snippets come from files a developer must read or edit for this task? Reply with only the snippet numbers, best first, comma separated, for example: 4, 11, 0. No other text.\n\n${listing}\n\nAnswer:`;
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      RETRIEVAL_PARAMS.llmSelectTimeoutMs,
    );
    try {
      const answer = renderChatMessage(
        await this.options.llm.chat(
          [{ role: "user", content: prompt }],
          controller.signal,
          { temperature: 0, maxTokens: 100, reasoning: false },
        ),
      );
      const bracketed = [...answer.matchAll(/\[(\d+)\]/g)].map((m) => m[1]);
      const picked = (
        bracketed.length
          ? bracketed
          : (answer.split("\n")[0].match(/\d+/g) ?? [])
      )
        .map(Number)
        .filter((i) => i < pool.length);
      const order = [...new Set([...picked, ...pool.keys()])];
      return order.slice(0, fallback.length).map((i) => pool[i]);
    } catch (error) {
      return fallback;
    } finally {
      clearTimeout(timer);
    }
  }

  async run(args: RetrievalPipelineRunArguments): Promise<Chunk[]> {
    const { input, nFinal, filterDirectory, config } = this.options;

    // We give 1/4 weight to recently edited files, 1/4 to full text search,
    // and the remaining 1/2 to embeddings
    const recentlyEditedNFinal = nFinal * 0.25;
    const ftsNFinal = nFinal * 0.25;
    const embeddingsNFinal = nFinal - recentlyEditedNFinal - ftsNFinal;

    let retrievalResults: Chunk[] = [];

    let ftsChunks: Chunk[] = [];
    try {
      ftsChunks = await this.retrieveFts(
        args,
        ftsNFinal * RETRIEVAL_PARAMS.llmSelectPoolFactor,
      );
    } catch (error) {
      // console.error("Error retrieving FTS chunks:", error);
    }

    let embeddingsChunks: Chunk[] = [];
    try {
      embeddingsChunks = !!config.selectedModelByRole.embed
        ? await this.retrieveEmbeddings(
            input,
            embeddingsNFinal * RETRIEVAL_PARAMS.llmSelectPoolFactor,
          )
        : [];
    } catch (error) {
      console.error("Error retrieving embeddings:", error);
    }

    let recentlyEditedFilesChunks: Chunk[] = [];
    try {
      recentlyEditedFilesChunks =
        await this.retrieveAndChunkRecentlyEditedFiles(recentlyEditedNFinal);
    } catch (error) {
      console.error("Error retrieving recently edited files:", error);
    }

    let repoMapChunks: Chunk[] = [];
    try {
      repoMapChunks = await requestFilesFromRepoMap(
        this.options.llm,
        this.options.config,
        this.options.ide,
        input,
        filterDirectory,
      );
    } catch (error) {
      console.error("Error retrieving repo map chunks:", error);
    }

    if (this.options.config.experimental?.codebaseToolCallingOnly) {
      let toolBasedChunks: Chunk[] = [];
      try {
        toolBasedChunks = await this.retrieveWithTools(input);
      } catch (error) {
        console.error("Error retrieving tool based chunks:", error);
      }
      retrievalResults.push(...toolBasedChunks);
    } else {
      retrievalResults.push(
        ...recentlyEditedFilesChunks,
        ...(await this.selectWithLlm(
          input,
          ftsChunks,
          embeddingsChunks,
          ftsNFinal,
          embeddingsNFinal,
        )),
        ...repoMapChunks,
      );
    }

    if (filterDirectory) {
      // Backup if the individual retrieval methods don't listen
      retrievalResults = retrievalResults.filter(
        (chunk) =>
          !!findUriInDirs(chunk.filepath, [filterDirectory]).foundInDir,
      );
    }

    const deduplicatedRetrievalResults: Chunk[] =
      deduplicateChunks(retrievalResults);

    return deduplicatedRetrievalResults;
  }
}
