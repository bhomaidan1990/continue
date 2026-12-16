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
  const screenshots = await extras.ide.captureScreenshot();
  if (!screenshots.length) {
    throw new Error("The screen could not be captured.");
  }
  return screenshots.map((screenshot) => ({
    name: `Screenshot: ${screenshot.label}`,
    description: `${screenshot.width}x${screenshot.height}`,
    content: `Screenshot of ${screenshot.label}, one of ${screenshots.length} screens (${screenshot.width}x${screenshot.height}), is attached as an image. You captured it with take_screenshot, and the app already displays it to the user in the chat. Describe what it shows; never write image links.`,
    imageUrl: screenshot.dataUrl,
  }));
};
