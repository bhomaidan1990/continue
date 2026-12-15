import { ToolImpl } from ".";
import { modelSupportsImages } from "../../llm/autodetect";

export const takeScreenshotImpl: ToolImpl = async (_, extras) => {
  const model = extras.config.selectedModelByRole.chat;
  if (
    !model ||
    !modelSupportsImages(
      model.providerName,
      model.model,
      model.title,
      model.capabilities,
    )
  ) {
    throw new Error(
      "The selected chat model does not accept images, so a screenshot cannot be shown to it.",
    );
  }
  if (!extras.ide.captureScreenshot) {
    throw new Error("Screen capture is not available in this app.");
  }
  const screenshot = await extras.ide.captureScreenshot();
  if (!screenshot) {
    throw new Error("The screen could not be captured.");
  }
  return [
    {
      name: "Screenshot",
      description: `${screenshot.width}x${screenshot.height}`,
      content: `Screenshot of the primary screen (${screenshot.width}x${screenshot.height}) is attached as an image.`,
      imageUrl: screenshot.dataUrl,
    },
  ];
};
