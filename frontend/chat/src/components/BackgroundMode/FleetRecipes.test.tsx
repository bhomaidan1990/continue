import { screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { MockIdeMessenger } from "../../context/MockIdeMessenger";
import { renderWithProviders } from "../../util/test/render";
import { FleetRecipes } from "./FleetRecipes";

it("lists recipes, inspects tasks and launches only after confirmation", async () => {
  const messenger = new MockIdeMessenger();
  messenger.responses["fleet/listRecipes"] = {
    recipes: [
      {
        recipe: {
          version: 1,
          name: "ws-review",
          description: "Workspace review",
          inputs: [{ name: "target", required: true }],
          tasks: [
            {
              id: "look",
              title: "Look",
              profile: "implementer",
              prompt: "Look at {{target}}",
              externalResources: ["network"],
              budget: { maxSteps: 5 },
            },
            {
              id: "synth",
              title: "Synthesis",
              profile: "researcher",
              dependsOn: ["look"],
              prompt: "Combine",
            },
          ],
        },
        provenance: {
          name: "ws-review",
          version: 1,
          source: "workspace",
          path: "/ws/.continue/fleet-recipes/review.yaml",
          hash: "abc",
        },
      },
    ],
    errors: [
      {
        source: "workspace",
        path: "/ws/bad.yaml",
        message: "tasks: too small",
      },
    ],
  };
  const launch = vi.fn(async () => ({
    runId: "12345678-0000-0000-0000-000000000000",
    workerIds: ["a", "b"],
  }));
  messenger.responseHandlers["fleet/launchRecipe"] = launch;
  const { user } = await renderWithProviders(
    <FleetRecipes sessionId="session-1" />,
    { mockIdeMessenger: messenger },
  );

  expect(await screen.findByText("ws-review")).toBeTruthy();
  expect(screen.getByTestId("fleet-recipe-error").textContent).toContain(
    "tasks: too small",
  );
  await user.click(screen.getByLabelText("Inspect fleet recipe ws-review"));
  expect(screen.getByTestId("fleet-recipe-inspect").textContent).toContain(
    "after look",
  );
  expect(screen.getByTestId("fleet-recipe-inspect").textContent).toContain(
    "grants network",
  );

  await user.click(screen.getByLabelText("Launch fleet recipe ws-review"));
  const confirm = screen.getByLabelText(
    "Confirm launch of fleet recipe ws-review",
  ) as HTMLButtonElement;
  expect(confirm.disabled).toBe(true);
  expect(launch).not.toHaveBeenCalled();
  await user.type(
    screen.getByLabelText("Fleet recipe input target"),
    "src/fleet",
  );
  expect(confirm.disabled).toBe(false);
  await user.click(confirm);
  await waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
  expect(launch).toHaveBeenCalledWith({
    name: "ws-review",
    source: "workspace",
    inputs: { target: "src/fleet" },
    sessionId: "session-1",
  });
  expect(await screen.findByTestId("fleet-recipe-status")).toBeTruthy();
  expect(screen.getByTestId("fleet-recipe-status").textContent).toContain(
    "Launched run 12345678",
  );
});
