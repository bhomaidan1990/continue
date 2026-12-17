import { screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { renderWithProviders } from "../../../util/test/render";
import { UserSettingsSection } from "./UserSettingsSection";

it("discloses DDGS engine switching and saves the selected search preset", async () => {
  const { user, store, ideMessenger } = await renderWithProviders(
    <UserSettingsSection />,
  );
  const post = vi.spyOn(ideMessenger, "post");
  const select = screen.getByRole("combobox", { name: /@web and search_web/ });
  expect(select).toHaveValue("exa");
  expect(select).toHaveAccessibleDescription(
    /send your query to other engines/,
  );
  for (const [label, preset] of [
    ["DDGS: DuckDuckGo + Brave + Wikipedia", "ddgs"],
    ["DDGS: request DuckDuckGo only", "ddgs-duckduckgo"],
    ["Exa (default)", "exa"],
  ]) {
    await user.selectOptions(select, label);
    expect(select).toHaveValue(preset);
    expect(store.getState().config.config.experimental?.webSearchPreset).toBe(
      preset,
    );
    expect(post).toHaveBeenLastCalledWith("config/updateSharedConfig", {
      webSearchPreset: preset,
    });
  }
});
