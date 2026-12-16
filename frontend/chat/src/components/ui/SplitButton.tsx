import { Menu, MenuButton, MenuItem, MenuItems } from "@headlessui/react";
import { ChevronDownIcon } from "@heroicons/react/24/outline";
import { ReactNode } from "react";
import { cn } from "../../util/cn";

interface SplitButtonOption {
  label: string;
  title?: string;
  onClick: () => void;
  testId?: string;
}

interface SplitButtonProps {
  children: ReactNode;
  onClick: () => void;
  options: SplitButtonOption[];
  optionsLabel: string;
  variant: "primary" | "ghost" | "outline";
  size?: "sm" | "md";
  testId?: string;
  menuTestId?: string;
}

const variants = {
  primary: "border-none bg-primary text-primary-foreground",
  ghost: "border-none bg-inherit text-description-muted hover:bg-input",
  outline:
    "border border-solid border-vsc-input-border bg-transparent text-foreground hover:brightness-125",
};

export function SplitButton({
  children,
  onClick,
  options,
  optionsLabel,
  variant,
  size = "sm",
  testId,
  menuTestId,
}: SplitButtonProps) {
  return (
    <Menu as="div" className="relative my-1 flex items-stretch">
      <button
        type="button"
        data-testid={testId}
        onClick={onClick}
        className={cn(
          size === "md"
            ? "flex cursor-pointer items-center rounded-l-lg px-3 py-1.5 text-[13px] font-medium hover:brightness-125"
            : "flex cursor-pointer items-center rounded-l-md px-1.5 py-0.5 text-2xs font-medium hover:brightness-125",
          variants[variant],
        )}
      >
        {children}
      </button>
      <MenuButton
        data-testid={menuTestId}
        aria-label={optionsLabel}
        className={cn(
          size === "md"
            ? "flex cursor-pointer items-center rounded-r-lg border-l border-solid border-black/20 px-1.5 hover:brightness-125"
            : "flex cursor-pointer items-center rounded-r-md border-l border-solid border-black/20 px-1 hover:brightness-125",
          variants[variant],
        )}
      >
        <ChevronDownIcon className="h-3 w-3" />
      </MenuButton>
      <MenuItems
        anchor="top end"
        className="z-50 flex min-w-40 flex-col rounded-md border border-solid border-command-border bg-vsc-input-background p-1 shadow-lg"
      >
        {options.map((option) => (
          <MenuItem key={option.label}>
            <button
              type="button"
              title={option.title}
              data-testid={option.testId}
              onClick={option.onClick}
              className="cursor-pointer rounded border-none bg-transparent px-2 py-1 text-left text-xs text-foreground data-[focus]:bg-list-active"
            >
              {option.label}
            </button>
          </MenuItem>
        ))}
      </MenuItems>
    </Menu>
  );
}
