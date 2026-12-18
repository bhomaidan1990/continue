import { ResourceRef } from "@continuedev/shared/fleet/types";

const LOCAL_RUNNERS = new Set([
  "ollama",
  "lmstudio",
  "llama.cpp",
  "llamafile",
  "vllm",
]);

const DEFAULT_LIMITS: Record<ResourceRef["kind"], number> = {
  "local-gpu": 1,
  "remote-gpu": 1,
  cloud: 4,
  cpu: 1,
};

export function resourceForModel(model: {
  providerName?: string;
  apiBase?: string;
}): ResourceRef {
  const provider = model.providerName ?? "unknown";
  if (!LOCAL_RUNNERS.has(provider)) {
    return { poolId: `cloud:${provider}`, kind: "cloud", provider };
  }
  const url = new URL(model.apiBase || "http://localhost:11434");
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const kind = loopback ? "local-gpu" : "remote-gpu";
  return { poolId: `${kind}:${url.host}`, kind, provider };
}

export function poolLimit(
  resource: ResourceRef,
  settings: {
    subagentPoolLimits?: Record<string, number>;
    subagentMaxParallel?: number;
  },
): number {
  const configured =
    settings.subagentPoolLimits?.[resource.poolId] ??
    settings.subagentPoolLimits?.[resource.kind] ??
    (resource.kind === "cloud" ? settings.subagentMaxParallel : undefined);
  const limit = Math.floor(configured ?? DEFAULT_LIMITS[resource.kind]);
  return Number.isFinite(limit) ? Math.min(16, Math.max(1, limit)) : 1;
}

interface Waiter {
  priority: number;
  order: number;
  grant: () => void;
}

export class ResourcePools {
  private readonly active = new Map<string, number>();
  private readonly limits = new Map<string, number>();
  private readonly queues = new Map<string, Waiter[]>();
  private order = 0;

  acquire(
    poolId: string,
    limit: number,
    priority: number,
    signal: AbortSignal,
  ): Promise<() => void> {
    this.limits.set(poolId, limit);
    return new Promise((resolve, reject) => {
      const queue = this.queues.get(poolId) ?? [];
      this.queues.set(poolId, queue);
      const onAbort = () => {
        queue.splice(queue.indexOf(waiter), 1);
        reject(new Error("Cancelled while queued"));
      };
      const waiter: Waiter = {
        priority,
        order: this.order++,
        grant: () => {
          signal.removeEventListener("abort", onAbort);
          this.active.set(poolId, (this.active.get(poolId) ?? 0) + 1);
          let released = false;
          resolve(() => {
            if (released) return;
            released = true;
            this.active.set(poolId, this.active.get(poolId)! - 1);
            this.pump(poolId);
          });
        },
      };
      if (signal.aborted) {
        reject(new Error("Cancelled while queued"));
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      queue.push(waiter);
      queue.sort((a, b) => b.priority - a.priority || a.order - b.order);
      this.pump(poolId);
    });
  }

  usage(poolId: string): { active: number; queued: number; limit?: number } {
    return {
      active: this.active.get(poolId) ?? 0,
      queued: this.queues.get(poolId)?.length ?? 0,
      limit: this.limits.get(poolId),
    };
  }

  private pump(poolId: string): void {
    const queue = this.queues.get(poolId) ?? [];
    while (
      queue.length &&
      (this.active.get(poolId) ?? 0) < this.limits.get(poolId)!
    ) {
      queue.shift()!.grant();
    }
  }
}
