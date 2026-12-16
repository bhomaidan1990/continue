import { fireEvent, render, screen } from "@testing-library/react";
import { ToolCallState } from "@continuedev/shared";
import { Provider } from "react-redux";
import { describe, expect, it } from "vitest";
import { IdeMessengerContext } from "../../../context/IdeMessenger";
import { createMockStore } from "../../../util/test/mockStore";
import { SimpleToolCallUI } from "./SimpleToolCallUI";

const toolCallState: ToolCallState = {
  toolCallId: "call-1",
  toolCall: {
    id: "call-1",
    type: "function",
    function: { name: "take_screenshot", arguments: "{}" },
  },
  status: "done",
  parsedArgs: {},
  output: [
    {
      name: "Screenshot",
      description: "1568x882",
      content: "Screenshot attached.",
      imageUrl: "data:image/jpeg;base64,AAA",
    },
  ],
};

describe("SimpleToolCallUI", () => {
  it("expands a screenshot result into an inline image", () => {
    const { mockIdeMessenger, ...store } = createMockStore();
    render(
      <Provider store={store}>
        <IdeMessengerContext.Provider value={mockIdeMessenger}>
          <SimpleToolCallUI
            toolCallState={toolCallState}
            tool={undefined}
            historyIndex={1}
          />
        </IdeMessengerContext.Provider>
      </Provider>,
    );
    fireEvent.click(screen.getByTestId("context-items-peek"));
    const image = screen.getByAltText("Screenshot") as HTMLImageElement;
    expect(image.src).toBe("data:image/jpeg;base64,AAA");
  });
});
