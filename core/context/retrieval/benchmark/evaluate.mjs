import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

function validateCases(cases) {
  if (!Array.isArray(cases) || cases.length === 0) {
    throw new Error("The JSONL input must contain at least one benchmark case.");
  }

  cases.forEach((item, index) => {
    for (const field of ["expectedPaths", "baselinePaths", "selectedPaths"]) {
      if (
        !Array.isArray(item[field]) ||
        item[field].some((value) => typeof value !== "string")
      ) {
        throw new Error(
          "Case " +
            (index + 1) +
            " must contain a string array named " +
            field +
            ".",
        );
      }
    }
    if (item.expectedPaths.length === 0) {
      throw new Error("Case " + (index + 1) + " has no expectedPaths.");
    }
  });
}

function summarize(cases, field, k) {
  let hits = 0;
  let relevantFound = 0;
  let expectedTotal = 0;
  let reciprocalRankTotal = 0;

  for (const item of cases) {
    const expected = new Set(item.expectedPaths);
    const topK = [...new Set(item[field])].slice(0, k);
    const found = topK.filter((path) => expected.has(path));
    expectedTotal += expected.size;
    relevantFound += found.length;

    const firstRelevantRank = topK.findIndex((path) => expected.has(path));
    if (firstRelevantRank >= 0) {
      hits += 1;
      reciprocalRankTotal += 1 / (firstRelevantRank + 1);
    }
  }

  return {
    hits,
    hitRate: hits / cases.length,
    recall: expectedTotal === 0 ? 0 : relevantFound / expectedTotal,
    mrr: reciprocalRankTotal / cases.length,
  };
}

export function evaluateRetrievalCases(cases, k = 15) {
  if (!Number.isInteger(k) || k < 1) {
    throw new Error("K must be a positive integer.");
  }
  validateCases(cases);

  const baseline = summarize(cases, "baselinePaths", k);
  const listwise = summarize(cases, "selectedPaths", k);

  return {
    queries: cases.length,
    k,
    baseline,
    listwise,
    delta: {
      hits: listwise.hits - baseline.hits,
      hitRate: listwise.hitRate - baseline.hitRate,
      recall: listwise.recall - baseline.recall,
      mrr: listwise.mrr - baseline.mrr,
    },
  };
}

async function main() {
  const inputPath = process.argv[2];
  const k = process.argv[3] === undefined ? 15 : Number(process.argv[3]);

  if (!inputPath) {
    throw new Error(
      "Usage: node evaluate.mjs <benchmark.jsonl> [k]\n" +
        "Each line must contain query, expectedPaths, baselinePaths, and selectedPaths.",
    );
  }

  const contents = await readFile(resolve(inputPath), "utf8");
  const cases = contents
    .split(/\r?\n/)
    .map((line, index) => ({ line: line.trim(), lineNumber: index + 1 }))
    .filter((item) => item.line.length > 0)
    .map(({ line, lineNumber }) => {
      try {
        return JSON.parse(line);
      } catch {
        throw new Error("Invalid JSON on line " + lineNumber + ".");
      }
    });

  const result = evaluateRetrievalCases(cases, k);
  const percent = (value) => (value * 100).toFixed(1) + "%";
  const metric = (label, key) =>
    "| " +
    label +
    " | " +
    result.baseline[key].toFixed(3) +
    " | " +
    result.listwise[key].toFixed(3) +
    " | " +
    (result.delta[key] >= 0 ? "+" : "") +
    result.delta[key].toFixed(3) +
    " |";

  console.log("Retrieval selection benchmark");
  console.log("Queries: " + result.queries + " | K: " + result.k);
  console.log("");
  console.log("| Metric | Legacy | Listwise LLM | Delta |");
  console.log("| --- | ---: | ---: | ---: |");
  console.log(
    "| Hit@" +
      k +
      " | " +
      result.baseline.hits +
      "/" +
      result.queries +
      " (" +
      percent(result.baseline.hitRate) +
      ") | " +
      result.listwise.hits +
      "/" +
      result.queries +
      " (" +
      percent(result.listwise.hitRate) +
      ") | " +
      (result.delta.hits >= 0 ? "+" : "") +
      result.delta.hits +
      " |",
  );
  console.log(metric("Recall@" + k, "recall"));
  console.log(metric("MRR@" + k, "mrr"));
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
