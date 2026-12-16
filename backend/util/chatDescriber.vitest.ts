import { describe, expect, it, vi } from "vitest";
import { ChatDescriber } from "./chatDescriber";

describe("ChatDescriber.describe", () => {
  it("budgets 256 tokens so thinking models can still emit a title", async () => {
    const chat = vi
      .fn()
      .mockResolvedValue({ role: "assistant", content: '"Hello World"' });
    const options: any = {};
    const title = await ChatDescriber.describe(
      { chat } as any,
      options,
      "hello there",
    );
    expect(ChatDescriber.maxTokens).toBe(256);
    expect(options.maxTokens).toBe(256);
    expect(title).toBe("Hello World");
  });

  it("returns undefined instead of surfacing a title failure as a chat error, logging once", async () => {
    (ChatDescriber as any).loggedTitleFailure = false;
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const chat = vi.fn().mockRejectedValue(new Error("auth failed"));
    await expect(
      ChatDescriber.describe({ chat } as any, {} as any, "hi"),
    ).resolves.toBeUndefined();
    await expect(
      ChatDescriber.describe({ chat } as any, {} as any, "hi again"),
    ).resolves.toBeUndefined();
    expect(debug).toHaveBeenCalledTimes(1);
    debug.mockRestore();
  });
});
