import { screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { MockIdeMessenger } from "../../../context/MockIdeMessenger";
import { renderWithProviders } from "../../../util/test/render";
import { MemorySection } from "./MemorySection";

it("requires opt-in and a separate action to save or share a legacy fact", async () => {
  const mockIdeMessenger = new MockIdeMessenger();
  const fact = { id: "old", text: "We use yarn", createdAt: 1, updatedAt: 1 };
  mockIdeMessenger.responseHandlers["memory/list"] = async (data) =>
    data?.scope === "legacy" ? [fact] : [];
  mockIdeMessenger.responseHandlers["memory/setEnabled"] = async ({
    enabled,
  }) => enabled;
  const add = vi.fn(async () => fact);
  mockIdeMessenger.responseHandlers["memory/add"] = add;
  const { user } = await renderWithProviders(<MemorySection />, {
    mockIdeMessenger,
  });
  const toggle = screen.getByRole("button", { name: "Workspace memory" });
  await waitFor(() => expect(toggle).toBeEnabled());
  expect(toggle).toHaveAttribute("aria-pressed", "false");
  expect(screen.queryByLabelText("New memory")).toBeNull();
  await user.click(toggle);
  expect(toggle).toHaveAttribute("aria-pressed", "true");
  const scope = screen.getByLabelText("Memory scope");
  await user.selectOptions(scope, "legacy");
  await user.click(await screen.findByText("Copy to workspace"));
  expect(screen.getByLabelText("New memory")).toHaveValue(fact.text);
  expect(add).not.toHaveBeenCalled();
  await user.click(screen.getByText("Add"));
  expect(add).toHaveBeenCalledWith({ scope: "workspace", text: fact.text });
  await user.selectOptions(scope, "personal");
  expect(screen.getByLabelText("New memory")).toHaveValue("");
  await user.type(screen.getByLabelText("New memory"), "Brief replies");
  await user.click(screen.getByText("Share preference"));
  expect(add).toHaveBeenCalledWith({
    scope: "personal",
    text: "Brief replies",
  });
});
