import { describe, expect, it, vi } from "vitest";
import Ollama, { emptyOllamaResponseError } from "./Ollama";

function makeOllama(chunks: string[]) {
  const instance: any = Object.create(Ollama.prototype);
  instance.model = "muse-glimmer:latest";
  instance.completionOptions = {};
  instance.ensureModelInfo = async () => {};
  instance._getModel = () => "muse-glimmer:latest";
  instance._getModelFileParams = () => ({});
  instance.getEndpoint = (p: string) => `http://localhost:11435/${p}`;
  instance.fetch = vi.fn(async () => ({
    status: 200,
    body: (async function* () {
      for (const c of chunks) {
        yield new TextEncoder().encode(c);
      }
    })(),
  }));
  return instance;
}

async function collect(gen: AsyncGenerator<any>) {
  const out = [];
  for await (const m of gen) {
    out.push(m);
  }
  return out;
}

describe("Ollama empty response", () => {
  it("error message mentions maxTokens for length + thinking", () => {
    expect(emptyOllamaResponseError("length", true).message).toContain(
      "maxTokens",
    );
    expect(emptyOllamaResponseError("stop", false).message).toContain(
      "empty reply",
    );
  });

  it("throws instead of yielding empty reply when thinking eats budget", async () => {
    const chunk =
      JSON.stringify({
        model: "muse-glimmer:latest",
        created_at: "2026-12-16T20:00:00Z",
        message: { role: "assistant", content: "", thinking: "hmm..." },
        done: true,
        done_reason: "length",
      }) + "\n";
    const ollama = makeOllama([chunk]);
    await expect(
      collect(
        ollama._streamChat(
          [{ role: "user", content: "hi" }],
          new AbortController().signal,
          { stream: true },
        ),
      ),
    ).rejects.toThrow("entire output budget on thinking");
  });

  it("does not throw when content is present", async () => {
    const chunk =
      JSON.stringify({
        model: "muse-glimmer:latest",
        created_at: "2026-12-16T20:00:00Z",
        message: { role: "assistant", content: "hello" },
        done: true,
        done_reason: "stop",
      }) + "\n";
    const ollama = makeOllama([chunk]);
    const msgs = await collect(
      ollama._streamChat(
        [{ role: "user", content: "hi" }],
        new AbortController().signal,
        { stream: true },
      ),
    );
    expect(msgs).toEqual([{ role: "assistant", content: "hello" }]);
  });

  it("does not mask an abort as an empty reply", async () => {
    const chunk =
      JSON.stringify({
        model: "muse-glimmer:latest",
        message: { role: "assistant", content: "" },
        done: true,
        done_reason: "stop",
      }) + "\n";
    const ollama = makeOllama([chunk]);
    const controller = new AbortController();
    controller.abort();
    await expect(
      collect(
        ollama._streamChat(
          [{ role: "user", content: "hi" }],
          controller.signal,
          { stream: true },
        ),
      ),
    ).rejects.toThrow(/abort/i);
  });

  it("does not throw for a tool-call-only reply", async () => {
    const chunk =
      JSON.stringify({
        model: "muse-glimmer:latest",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              function: {
                name: "read_image",
                arguments: { filepath: "x.jpg" },
              },
            },
          ],
        },
        done: true,
        done_reason: "stop",
      }) + "\n";
    const ollama = makeOllama([chunk]);
    const msgs = await collect(
      ollama._streamChat(
        [{ role: "user", content: "hi" }],
        new AbortController().signal,
        { stream: true },
      ),
    );
    expect(msgs[0].toolCalls).toHaveLength(1);
  });

  it("surfaces a server error verbatim, not as a parse error", async () => {
    const ollama = makeOllama([
      JSON.stringify({ error: "model not found" }) + "\n",
    ]);
    await expect(
      collect(
        ollama._streamChat(
          [{ role: "user", content: "hi" }],
          new AbortController().signal,
          { stream: true },
        ),
      ),
    ).rejects.toThrow(/^model not found$/);
  });
});
