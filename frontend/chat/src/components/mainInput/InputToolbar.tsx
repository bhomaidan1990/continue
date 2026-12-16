import {
  AtSymbolIcon,
  FolderOpenIcon,
  PhotoIcon,
} from "@heroicons/react/24/outline";
import { ArrowUpIcon, StopIcon } from "@heroicons/react/24/solid";
import { InputModifiers } from "@continuedev/shared";
import { modelSupportsImages } from "@continuedev/shared/llm/modelCapabilities";
import { memo, useContext, useRef } from "react";
import { IdeMessengerContext } from "../../context/IdeMessenger";
import { useAppDispatch, useAppSelector } from "../../redux/hooks";
import { selectUseActiveFile } from "../../redux/selectors";
import { selectToolCallsByStatus } from "../../redux/selectors/selectToolCalls";
import { selectSelectedChatModel } from "../../redux/slices/configSlice";
import { cancelStream } from "../../redux/thunks/cancelStream";
import { exitEdit } from "../../redux/thunks/edit";
import {
  getMetaKeyLabel,
  isDesktopShell,
  isMetaEquivalentKeyPressed,
} from "../../util";
import { ToolTip } from "../gui/Tooltip";
import ModelSelect from "../modelSelection/ModelSelect";
import { ModeSelect } from "../ModeSelect";
import { Button } from "../ui";
import { useFontSize } from "../ui/font";
import ContextStatus from "./ContextStatus";
import HoverItem from "./InputToolbar/HoverItem";
import { inputToolbarPropsEqual } from "./inputToolbarPropsEqual";

export interface ToolbarOptions {
  hideUseCodebase?: boolean;
  hideImageUpload?: boolean;
  hideAddContext?: boolean;
  enterText?: string;
  hideSelectModel?: boolean;
}

interface InputToolbarProps {
  onEnter?: (modifiers: InputModifiers) => void;
  onAddContextItem?: () => void;
  onClick?: () => void;
  onImageFileSelected?: (file: File) => void;
  hidden?: boolean;
  activeKey: string | null;
  toolbarOptions?: ToolbarOptions;
  disabled?: boolean;
  isMainInput?: boolean;
}

function InputToolbar(props: InputToolbarProps) {
  const dispatch = useAppDispatch();
  const ideMessenger = useContext(IdeMessengerContext);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const defaultModel = useAppSelector(selectSelectedChatModel);
  const useActiveFile = useAppSelector(selectUseActiveFile);
  const useCurrentFileAsContext = useAppSelector(
    (state) => state.config.config.experimental?.useCurrentFileAsContext,
  );
  const isInEdit = useAppSelector((store) => store.session.isInEdit);
  const isStreaming = useAppSelector((store) => store.session.isStreaming);
  const hasCallingTools = useAppSelector(
    (store) => selectToolCallsByStatus(store, "calling").length > 0,
  );
  const showStop = props.isMainInput && (isStreaming || hasCallingTools);
  const desktopMainInput = isDesktopShell() && props.isMainInput && !isInEdit;
  const workspaceName =
    (window as { workspacePaths?: string[] }).workspacePaths?.[0]
      ?.replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .pop() ?? "";
  const codeToEdit = useAppSelector((store) => store.editModeState.codeToEdit);
  const isEnterDisabled =
    props.disabled || (isInEdit && codeToEdit.length === 0);

  const supportsImages =
    defaultModel &&
    modelSupportsImages(
      defaultModel.provider,
      defaultModel.model,
      defaultModel.title,
      defaultModel.capabilities,
    );

  const smallFont = useFontSize(-2);
  const tinyFont = useFontSize(-3);

  return (
    <>
      <div
        onClick={props.onClick}
        className={`find-widget-skip flex select-none flex-row items-center justify-between gap-1 bg-vsc-input-background pt-1 ${props.hidden ? "pointer-events-none h-0 cursor-default opacity-0" : "pointer-events-auto mt-2 cursor-text opacity-100"}`}
        style={{
          fontSize: smallFont,
        }}
      >
        <div className="flex flex-row items-center gap-1 xs:gap-1.5">
          {!isInEdit && (
            <ToolTip place="top" content="Select Mode">
              <HoverItem className="!p-0">
                <ModeSelect />
              </HoverItem>
            </ToolTip>
          )}
          {!props.toolbarOptions?.hideSelectModel && (
            <ToolTip place="top" content="Select Model">
              <HoverItem className="!p-0">
                <ModelSelect />
              </HoverItem>
            </ToolTip>
          )}
          <div className="-mb-1 hidden items-center text-description transition-colors duration-200 xs:flex">
            {props.toolbarOptions?.hideImageUpload ||
              (supportsImages && (
                <>
                  <input
                    type="file"
                    ref={fileInputRef}
                    style={{ display: "none" }}
                    accept=".jpg,.jpeg,.png,.gif,.svg,.webp"
                    onChange={(e) => {
                      const files = e.target?.files ?? [];
                      for (const file of files) {
                        props.onImageFileSelected?.(file);
                      }
                      if (fileInputRef.current) {
                        fileInputRef.current.value = "";
                      }
                    }}
                  />

                  <ToolTip place="top" content="Attach Image">
                    <HoverItem className="">
                      <PhotoIcon
                        className="h-3 w-3 hover:brightness-125"
                        onClick={(e) => {
                          fileInputRef.current?.click();
                        }}
                      />
                    </HoverItem>
                  </ToolTip>
                </>
              ))}
            {props.toolbarOptions?.hideAddContext || (
              <ToolTip place="top" content="Attach Context">
                <HoverItem onClick={props.onAddContextItem}>
                  <AtSymbolIcon className="h-3 w-3 hover:brightness-125" />
                </HoverItem>
              </ToolTip>
            )}
          </div>
        </div>

        <div
          className="flex items-center gap-2 whitespace-nowrap text-description"
          style={{
            fontSize: tinyFont,
          }}
        >
          {!isInEdit && !desktopMainInput && <ContextStatus />}
          {!desktopMainInput &&
            useCurrentFileAsContext &&
            !props.toolbarOptions?.hideUseCodebase &&
            !isInEdit && (
              <div className="hidden transition-colors duration-200 hover:underline md:flex">
                <HoverItem
                  className={
                    props.activeKey === "Meta" ||
                    props.activeKey === "Control" ||
                    props.activeKey === "Alt"
                      ? "underline"
                      : ""
                  }
                  onClick={(e) =>
                    props.onEnter?.({
                      useCodebase: false,
                      noContext: !useActiveFile,
                    })
                  }
                >
                  <ToolTip
                    place="top-end"
                    content={`${
                      useActiveFile
                        ? "Send Without Active File"
                        : "Send With Active File"
                    } (${getMetaKeyLabel()}⏎)`}
                  >
                    <span>
                      {getMetaKeyLabel()}⏎{" "}
                      {useActiveFile ? "No active file" : "Active file"}
                    </span>
                  </ToolTip>
                </HoverItem>
              </div>
            )}
          {isInEdit && (
            <HoverItem
              className="hidden hover:underline sm:flex"
              onClick={async () => {
                void dispatch(exitEdit({}));
                ideMessenger.post("focusEditor", undefined);
              }}
            >
              <span>
                <i>Esc</i> to exit Edit
              </span>
            </HoverItem>
          )}
          {showStop ? (
            <ToolTip place="top" content="Stop">
              <button
                type="button"
                aria-label="Stop"
                data-testid="stop-input-button"
                onClick={() => void dispatch(cancelStream())}
                className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full border border-solid border-[#f26d6d66] bg-[#fde8e8] text-[#d64545] hover:brightness-125 dark:bg-[#2a1418] dark:text-[#f26d6d]"
              >
                <StopIcon className="h-3.5 w-3.5" />
              </button>
            </ToolTip>
          ) : desktopMainInput ? (
            <ToolTip place="top" content="Send (⏎)">
              <button
                type="button"
                aria-label="Send"
                data-testid="submit-input-button"
                disabled={isEnterDisabled}
                onClick={(e) =>
                  props.onEnter?.({
                    useCodebase: false,
                    noContext: useActiveFile
                      ? isMetaEquivalentKeyPressed(e as any) || e.altKey
                      : !(isMetaEquivalentKeyPressed(e as any) || e.altKey),
                  })
                }
                className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full border-0 bg-primary text-primary-foreground hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <ArrowUpIcon className="h-3.5 w-3.5" />
              </button>
            </ToolTip>
          ) : (
            <ToolTip place="top" content="Send (⏎)">
              <Button
                type="button"
                variant={props.isMainInput ? "primary" : "secondary"}
                size="sm"
                data-testid="submit-input-button"
                onClick={async (e) => {
                  if (props.onEnter) {
                    props.onEnter({
                      useCodebase: false,
                      noContext: useActiveFile
                        ? isMetaEquivalentKeyPressed(e as any) || e.altKey
                        : !(isMetaEquivalentKeyPressed(e as any) || e.altKey),
                    });
                  }
                }}
                disabled={isEnterDisabled}
              >
                <span className="hidden md:inline">
                  ⏎ {props.toolbarOptions?.enterText ?? "Enter"}
                </span>
                <span className="md:hidden">⏎</span>
              </Button>
            </ToolTip>
          )}
        </div>
      </div>
      {desktopMainInput && !props.hidden && (
        <div className="mt-2 flex min-w-0 items-center gap-2 text-xs text-description">
          {workspaceName && (
            <span
              data-testid="input-scope"
              className="flex min-w-0 flex-1 items-center gap-1"
              title={`The agent can read the whole workspace folder: ${workspaceName}`}
            >
              <FolderOpenIcon
                className="h-4 w-4 shrink-0 text-[#b7791f] dark:text-[#ffc764]"
                aria-hidden="true"
              />
              <span className="truncate">{workspaceName}/</span>
              <span className="shrink-0"> · whole folder</span>
            </span>
          )}
          <ContextStatus showLabel />
        </div>
      )}
    </>
  );
}

export default memo(InputToolbar, inputToolbarPropsEqual);
