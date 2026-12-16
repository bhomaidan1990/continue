import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import TextDialog from "./index";

describe("TextDialog", () => {
  it("closes on Escape from anywhere and labels the X button", () => {
    const onClose = vi.fn();
    render(
      <TextDialog
        showDialog
        onEnter={() => {}}
        onClose={onClose}
        message={<div>Context X-Ray</div>}
      />,
    );
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Close dialog" }),
    ).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not listen for Escape while hidden", () => {
    const onClose = vi.fn();
    render(
      <TextDialog
        showDialog={false}
        onEnter={() => {}}
        onClose={onClose}
        message={<div>Context X-Ray</div>}
      />,
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });
});
