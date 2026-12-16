import { Popover, PopoverButton, PopoverPanel } from "@headlessui/react";
import {
  CameraIcon,
  CommandLineIcon,
  GlobeAltIcon,
  ServerIcon,
} from "@heroicons/react/24/outline";
import { MCPServerStatus, Tool } from "@continuedev/shared";
import {
  modelSupportsImages,
  modelSupportsReasoning,
} from "@continuedev/shared/llm/modelCapabilities";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { ComponentType } from "react";
import { isDesktopShell } from "../util";
import { useAppDispatch, useAppSelector } from "../redux/hooks";
import { selectSelectedChatModel } from "../redux/slices/configSlice";
import { setHasReasoningEnabled } from "../redux/slices/sessionSlice";
import {
  DEFAULT_TOOL_SETTING,
  setReasoningSetting,
  setToolPolicy,
  toggleToolGroupSetting,
  toolDefinition,
} from "../redux/slices/uiSlice";
import { ToolTip } from "./gui/Tooltip";
import { BrainIcon } from "./svg/BrainIcon";

type IconType = ComponentType<{ className?: string }>;

const iconColors = new Map<IconType, string>([
  [BrainIcon, "text-[#8f4fd6] dark:text-[#c7a6ff]"],
  [GlobeAltIcon, "text-[#0f8fa8] dark:text-[#58d7f6]"],
  [CameraIcon, "text-[#d6467a] dark:text-[#ff91ba]"],
  [CommandLineIcon, "text-[#1f9d63] dark:text-[#5de3ad]"],
  [ServerIcon, "text-[#b7791f] dark:text-[#ffbf69]"],
]);

const BUILT_IN_TOOLS: { toolName: string; label: string; icon: IconType }[] = [
  { toolName: BuiltInToolNames.SearchWeb, label: "Web", icon: GlobeAltIcon },
  {
    toolName: BuiltInToolNames.TakeScreenshot,
    label: "Screen",
    icon: CameraIcon,
  },
  {
    toolName: BuiltInToolNames.RunTerminalCommand,
    label: "Shell",
    icon: CommandLineIcon,
  },
];

const VISIBLE_MCP_SERVERS = 3;

interface RailButtonProps {
  label: string;
  tooltip: string;
  icon: IconType;
  enabled: boolean;
  warning?: boolean;
  unavailable?: boolean;
  onToggle: () => void;
  testId: string;
}

function RailButton({
  label,
  tooltip,
  icon: Icon,
  enabled,
  warning,
  unavailable,
  onToggle,
  testId,
}: RailButtonProps) {
  const desktop = isDesktopShell();
  return (
    <ToolTip place={desktop ? "top" : "left"} content={tooltip}>
      <button
        type="button"
        data-testid={testId}
        aria-pressed={enabled}
        // Unavailable (e.g. Screen on a text-only model) stays focusable with
        // aria-disabled instead of native disabled, so keyboard users can
        // still reach it and hear why; activation is a no-op below.
        aria-disabled={unavailable || undefined}
        data-unavailable={unavailable || undefined}
        aria-label={tooltip}
        title={tooltip}
        onClick={
          unavailable
            ? (event) => {
                event.preventDefault();
                event.stopPropagation();
              }
            : onToggle
        }
        onKeyDown={
          unavailable
            ? (event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                }
              }
            : undefined
        }
        className={`relative flex h-[52px] w-[54px] flex-col items-center justify-center gap-1 rounded-[10px] border border-solid px-0 transition-colors duration-150 ${
          unavailable
            ? "cursor-not-allowed border-transparent bg-transparent text-description opacity-50"
            : enabled
              ? "cursor-pointer border-[#7c8cff] bg-[#e3e7f7] text-foreground dark:border-[#4b56a8] dark:bg-[#1d2340]"
              : "cursor-pointer border-transparent bg-transparent text-description hover:text-foreground"
        }`}
      >
        <Icon
          className={`h-5 w-5 ${enabled && desktop ? iconColors.get(Icon) : ""}`}
        />
        <span className="max-w-12 truncate text-[11px] leading-tight">
          {label}
        </span>
        {warning && (
          <span
            data-testid={`${testId}-warning`}
            className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-warning"
          />
        )}
      </button>
    </ToolTip>
  );
}

export function ToolRail() {
  const dispatch = useAppDispatch();
  const model = useAppSelector(selectSelectedChatModel);
  const mode = useAppSelector((store) => store.session.mode);
  const isInEdit = useAppSelector((store) => store.session.isInEdit);
  const hasReasoningEnabled = useAppSelector(
    (store) => store.session.hasReasoningEnabled,
  );
  const tools = useAppSelector((store) => store.config.config.tools as Tool[]);
  const mcpServers = useAppSelector(
    (store) => store.config.config.mcpServerStatuses,
  );
  const toolSettings = useAppSelector((store) => store.ui.toolSettings);
  const toolGroupSettings = useAppSelector(
    (store) => store.ui.toolGroupSettings,
  );

  const toolsAvailable = !isInEdit && mode !== "chat";
  const supportsReasoning = modelSupportsReasoning(model);
  const supportsImages =
    !!model &&
    modelSupportsImages(
      model.provider,
      model.model,
      model.title,
      model.capabilities,
    );

  const builtIns = toolsAvailable
    ? BUILT_IN_TOOLS.flatMap((entry) => {
        const tool = tools.find((t) => t.function.name === entry.toolName);
        return tool ? [{ ...entry, tool }] : [];
      })
    : [];
  const servers = toolsAvailable
    ? mcpServers.filter((server) => server.status !== "disabled")
    : [];

  if (!supportsReasoning && !builtIns.length && !servers.length) {
    return null;
  }

  const toggleReasoning = () => {
    dispatch(setHasReasoningEnabled(!hasReasoningEnabled));
    if (model?.title) {
      dispatch(
        setReasoningSetting({
          modelTitle: model.title,
          enabled: !hasReasoningEnabled,
        }),
      );
    }
  };

  const isToolEnabled = (tool: Tool) => {
    const policy =
      toolSettings[tool.function.name] ??
      tool.defaultToolPolicy ??
      DEFAULT_TOOL_SETTING;
    return policy !== "disabled" && toolGroupSettings[tool.group] !== "exclude";
  };

  const toggleTool = (tool: Tool) => {
    const enabled = isToolEnabled(tool);
    dispatch(
      setToolPolicy({
        toolName: tool.function.name,
        policy: enabled
          ? "disabled"
          : (tool.defaultToolPolicy ?? DEFAULT_TOOL_SETTING),
        definition: toolDefinition(tool),
      }),
    );
  };

  const serverButton = (server: MCPServerStatus) => {
    const enabled = toolGroupSettings[server.name] !== "exclude";
    const warning = server.status === "error";
    return (
      <RailButton
        key={server.id}
        testId={`tool-rail-mcp-${server.name}`}
        label={server.name}
        tooltip={
          warning
            ? `${server.name}: not connected`
            : `${enabled ? "Disable" : "Enable"} ${server.name} tools`
        }
        icon={ServerIcon}
        enabled={enabled}
        warning={warning}
        onToggle={() => dispatch(toggleToolGroupSetting(server.name))}
      />
    );
  };

  const hiddenServers = servers.slice(VISIBLE_MCP_SERVERS);

  return (
    <nav
      aria-label="Tools"
      data-testid="tool-rail"
      className={
        isDesktopShell()
          ? "task-tools"
          : "flex w-[70px] shrink-0 flex-col items-center gap-1.5 overflow-y-auto border-0 border-l border-solid border-vsc-input-border px-2 py-2.5"
      }
    >
      <span className="mb-1 text-[11px] font-semibold uppercase tracking-[0.08em] text-description">
        Tools
      </span>
      {supportsReasoning && (
        <RailButton
          testId="tool-rail-thinking"
          label="Think"
          tooltip={
            hasReasoningEnabled
              ? "Disable model reasoning"
              : "Enable model reasoning"
          }
          icon={BrainIcon}
          enabled={!!hasReasoningEnabled}
          onToggle={toggleReasoning}
        />
      )}
      {builtIns.map(({ tool, label, icon }) => {
        const unavailable =
          tool.function.name === BuiltInToolNames.TakeScreenshot &&
          !supportsImages;
        const enabled = !unavailable && isToolEnabled(tool);
        return (
          <RailButton
            key={tool.function.name}
            testId={`tool-rail-${tool.function.name}`}
            label={label}
            tooltip={
              unavailable
                ? `Screen unavailable: screen capture needs a model that accepts images. ${model?.title ?? "The selected model"} is text-only: switch to a vision model to use it.`
                : `${enabled ? "Disable" : "Enable"} ${tool.displayTitle}`
            }
            icon={icon}
            enabled={enabled}
            unavailable={unavailable}
            onToggle={() => toggleTool(tool)}
          />
        );
      })}
      {servers.length > 0 && (
        <span className="my-1 h-px w-7 bg-vsc-input-border" />
      )}
      {servers.slice(0, VISIBLE_MCP_SERVERS).map(serverButton)}
      {hiddenServers.length > 0 && (
        <Popover className="relative">
          <PopoverButton
            data-testid="tool-rail-more"
            aria-label={`${hiddenServers.length} more MCP servers`}
            className="h-9 w-[54px] cursor-pointer rounded-[10px] border border-dashed border-vsc-input-border bg-transparent text-xs text-description hover:text-foreground"
          >
            +{hiddenServers.length}
          </PopoverButton>
          <PopoverPanel
            anchor="left start"
            className="z-50 flex flex-col gap-1 rounded-md border border-solid border-command-border bg-vsc-input-background p-1.5 shadow-lg"
          >
            {hiddenServers.map(serverButton)}
          </PopoverPanel>
        </Popover>
      )}
    </nav>
  );
}
