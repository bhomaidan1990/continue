import { screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { MockIdeMessenger } from "../../context/MockIdeMessenger";
import { renderWithProviders } from "../../util/test/render";
import { ImageRename } from "./ImageRename";

const status = {
  // literal state/mode for protocol typing
  state: "idle" as const,
  total: 908,
  processed: 0,
  skipped: 0,
  recent: [],
  manifestPath: ".continue/image-rename-manifest.jsonl",
  models: [
    {
      title: "LFM Vision",
      model: "lfm3-vl:latest",
      provider: "ollama",
      selected: true,
    },
  ],
};

it("shows count and model, starts propose only after confirmation", async () => {
  const messenger = new MockIdeMessenger();
  messenger.responses["imageRename/status"] = status;
  const start = vi.fn(async () => ({
    ...status,
    state: "running" as const,
    mode: "propose" as const,
  }));
  messenger.responseHandlers["imageRename/start"] = start;
  const { user } = await renderWithProviders(<ImageRename />, {
    mockIdeMessenger: messenger,
  });

  expect(await screen.findByText(/908 image/)).toBeTruthy();
  expect(screen.getByLabelText("Image rename vision model")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Propose names" }));
  expect(screen.getByTestId("image-rename-confirm").textContent).toContain(
    "Nothing is renamed",
  );
  expect(start).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Start propose" }));
  await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
  expect(start).toHaveBeenCalledWith({
    mode: "propose",
    modelTitle: "LFM Vision",
  });
});
