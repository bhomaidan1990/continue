export interface RetrievalBenchmarkCase {
  query?: string;
  expectedPaths: string[];
  baselinePaths: string[];
  selectedPaths: string[];
}

export interface RetrievalBenchmarkSummary {
  hits: number;
  hitRate: number;
  recall: number;
  mrr: number;
}

export interface RetrievalBenchmarkResult {
  queries: number;
  k: number;
  baseline: RetrievalBenchmarkSummary;
  listwise: RetrievalBenchmarkSummary;
  delta: {
    hits: number;
    hitRate: number;
    recall: number;
    mrr: number;
  };
}

export function evaluateRetrievalCases(
  cases: RetrievalBenchmarkCase[],
  k?: number,
): RetrievalBenchmarkResult;
