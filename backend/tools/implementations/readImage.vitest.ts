import { describe, expect, it, vi } from "vitest";
import { ToolExtras } from "../..";
import { readImageImpl } from "./readImage";

const visionModel = {
  providerName: "ollama",
  model: "lfm3-vl",
  title: "LFM Vision",
  capabilities: ["image_input"],
};
function extras(model: object, readImageFile?: unknown) {
  return {
    config: { selectedModelByRole: { chat: model } },
    ide: {
      readImageFile,
      getWorkspaceDirs: async () => ["file:///ws"],
      fileExists: async () => true,
    },
  } as unknown as ToolExtras;
}
describe("readImageImpl", () => {
  it("returns image context item rendered in chat and sent to model", async () => {
    const read = vi.fn().mockResolvedValue("data:image/png;base64,AAA");
    const items = await readImageImpl(
      { filepath: "/ws/diagram.png" },
      extras(visionModel, read),
    );
    expect(read).toHaveBeenCalledWith("file:///ws/diagram.png");
    expect(items[0]).toMatchObject({
      name: "Image: diagram.png",
      imageUrl: "data:image/png;base64,AAA",
    });
  });
  it("refuses text-only model", async () => {
    await expect(
      readImageImpl(
        { filepath: "/ws/a.png" },
        extras(
          { providerName: "ollama", model: "qwen2.5-coder", title: "Q" },
          vi.fn(),
        ),
      ),
    ).rejects.toThrow("does not accept images");
  });
});
