# Codebase retrieval and LLM selection

## Where listwise selection runs

The SIRA-inspired listwise selector runs only in NoRerankerRetrievalPipeline, after FTS and embedding retrieval have produced their candidate pools.

When a reranker is configured, retrieval.ts continues to route requests to RerankerRetrievalPipeline. The two strategies are intentionally alternatives: this change does not add a second LLM call on top of a configured reranker and does not change the reranker pipeline's behavior.

Recently edited/open files and repo-map results remain outside the listwise selection step.

## Failure behavior and prompt budget

The selector preserves the exact pre-existing FTS/embedding selection when it has too few candidates, cannot fit enough candidates within the prompt budget, receives an empty/malformed/out-of-range response, times out, or encounters a provider error.

A valid partial ranking is accepted and completed using the legacy FTS-then-embedding order. Duplicate indices are removed. Only indices actually shown to the model are accepted.

The prompt budget is bounded by both a fraction of the selected model's context length and an absolute token cap. Candidate snippets are progressively shortened (12 lines, 4 lines, then path only) so a large repository or long code chunks cannot produce an unbounded selection prompt. Repository snippets are explicitly treated as untrusted reference data.

The request timeout is enforced with both an abort signal and a promise race, so a provider that ignores cancellation cannot hold context retrieval open indefinitely.

## Diagnostics

The selector keeps process-local counters for selected results, fallback reasons, and latency. It emits an aggregate log every 20 selection attempts. Logs contain counts, latency, prompt-token usage, and candidate count; they do not contain query text, paths, or source code.

## Reproducing retrieval-quality measurements

The evaluator compares the legacy final context with the listwise-selected final context using the same query-level ground truth. It reports Hit@K, Recall@K, and MRR@K.

Create a JSONL snapshot with one query per line:

~~~json
{
  "query": "where is the parser?",
  "expectedPaths": ["src/parser.ts"],
  "baselinePaths": ["src/index.ts", "src/parser.ts"],
  "selectedPaths": ["src/parser.ts", "src/index.ts"]
}
~~~

- expectedPaths: ground-truth relevant files, for example files changed by the target commit.
- baselinePaths: files in the original final context, in retrieval order.
- selectedPaths: files in the LLM-selected final context, in retrieval order.

Run the evaluator from the repository root:

~~~bash
node core/context/retrieval/benchmark/evaluate.mjs /path/to/retrieval-cases.jsonl 15
~~~

Use the same query set, repository revision, candidate-generation configuration, and K when comparing model/configuration changes. Keep the JSONL snapshot alongside benchmark reports (rather than committing private source snippets) to make reported aggregate scores auditable and repeatable. The evaluator validates inputs and can be run without an LLM or network access.
