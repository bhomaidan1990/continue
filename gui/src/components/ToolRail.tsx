import { Popover, PopoverButton, PopoverPanel } from "@headlessui/react";
import {
  CameraIcon,
  CommandLineIcon,
  GlobeAltIcon,
  ServerIcon,
} from "@heroicons/react/24/outline";
import { MCPServerStatus, Tool } from "core";
import { modelSupportsReasoning } from "core/llm/autodetect";
import { BuiltInToolNames } from "core/tools/builtIn";
import { ComponentType } from "react";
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
  onToggle: () => void;
  testId: string;
}

function RailButton({
  label,
  tooltip,
  icon: Icon,
  enabled,
  warning,
  onToggle,
  testId,
}: RailButtonProps) {
  return (
    <ToolTip place="left" content={tooltip}>
      <button
        type="button"
        data-testid={testId}
        aria-pressed={enabled}
        aria-label={tooltip}
        onClick={onToggle}
        className={`relative flex w-12 cursor-pointer flex-col items-center gap-0.5 rounded-lg border border-solid px-0 pb-1 pt-1.5 transition-colors duration-150 ${
          enabled
            ? "border-command-border bg-command text-foreground"
            : "border-transparent bg-transparent text-description hover:text-foreground"
        }`}
      >
        <Icon className="h-[18px] w-[18px]" />
        <span className="max-w-11 truncate text-[10px] leading-tight">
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
      className="flex w-14 shrink-0 flex-col items-center gap-1 overflow-y-auto border-0 border-l border-solid border-vsc-input-border py-2"
    >
      <span className="mb-1 text-[9px] font-semibold tracking-wider text-description">
        TOOLS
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
        const enabled = isToolEnabled(tool);
        return (
          <RailButton
            key={tool.function.name}
            testId={`tool-rail-${tool.function.name}`}
            label={label}
            tooltip={`${enabled ? "Disable" : "Enable"} ${tool.displayTitle}`}
            icon={icon}
            enabled={enabled}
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
            className="h-8 w-12 cursor-pointer rounded-lg border border-dashed border-command-border bg-transparent text-xs text-description hover:text-foreground"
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
