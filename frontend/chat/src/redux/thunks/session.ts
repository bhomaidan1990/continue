import { createAsyncThunk, unwrapResult } from "@reduxjs/toolkit";
import { BaseSessionMetadata, ChatMessage, Session } from "@continuedev/shared";
import { NEW_SESSION_TITLE } from "@continuedev/shared/util/constants";
import { renderChatMessage } from "@continuedev/shared/util/messageContent";
import { IIdeMessenger } from "../../context/IdeMessenger";
import { selectSelectedChatModel } from "../slices/configSlice";
import { selectSelectedProfile } from "../slices/profilesSlice";
import {
  deleteSessionMetadata,
  newSession,
  setAllSessionMetadata,
  setIsSessionMetadataLoading,
  setWorkspaceSwitchNotice,
  updateSessionMetadata,
} from "../slices/sessionSlice";
import { ThunkApiType } from "../store";
import { updateSelectedModelByRole } from "../thunks/updateSelectedModelByRole";
import {
  currentWorkspaceDirectory,
  decideSessionWorkspace,
  normalizeWorkspaceDirectory,
} from "../util/sessionWorkspace";

const MAX_TITLE_LENGTH = 100;

export function hasComposerDraft(value: unknown): boolean {
  const content = (value as { content?: unknown[] } | undefined)?.content;
  if (!Array.isArray(content)) return false;
  return content.some((node: any) => {
    if (node?.type !== "paragraph") return true;
    return (
      Array.isArray(node.content) &&
      node.content.some((child: any) =>
        typeof child?.text === "string"
          ? child.text.trim().length > 0
          : child?.type !== "text",
      )
    );
  });
}

// Serialize session writes so a debounced autosave cannot finish after and
// overwrite a newer explicit save.
let sessionSaveQueue: Promise<void> = Promise.resolve();

async function persistSession(
  ideMessenger: IIdeMessenger,
  session: Session,
): Promise<void> {
  const write = sessionSaveQueue
    .catch(() => undefined)
    .then(async () => {
      const result = await ideMessenger.request("history/save", session);
      if (result.status === "error") {
        throw new Error(result.error);
      }
    });
  sessionSaveQueue = write.catch(() => undefined);
  await write;
}

// Async session functions live in thunks (because of IDE messaging mostly)
// see sessionSlice for sync redux session functions

export async function getSession(
  ideMessenger: IIdeMessenger,
  id: string,
): Promise<Session> {
  const result = await ideMessenger.request("history/load", { id });
  if (result.status === "error") {
    throw new Error(result.error);
  }
  return result.content;
}

/**
 * Keep a session recorded under another workspace out of this workspace.
 * Returns the session to load (possibly with an adopted workspace for a
 * legacy record), or null when a fresh empty session was started instead
 * and the foreign session was left untouched in history. This is the
 * contamination guard for issue #145: desktop project views share
 * localStorage, so the persisted active session id is global and boot
 * restore would otherwise load the previous workspace's conversation.
 */
export function resolveSessionForWorkspace(
  dispatch: (action: any) => any,
  session: Session,
  explicitLoad: boolean,
): Session | null {
  const decision = decideSessionWorkspace({
    sessionWorkspaceDirectory: session.workspaceDirectory,
    currentWorkspaceDirectory: currentWorkspaceDirectory(),
    historyLength: session.history.length,
    explicitLoad,
  });
  if (decision.action === "fresh") {
    dispatch(newSession());
    dispatch(
      setWorkspaceSwitchNotice({
        fromWorkspace: decision.fromWorkspace,
        toWorkspace: decision.toWorkspace,
        preservedSessionId: session.sessionId,
      }),
    );
    return null;
  }
  if (decision.action === "adopt") {
    return { ...session, workspaceDirectory: decision.workspaceDirectory };
  }
  return session;
}

/**
 * True when the active session has history recorded under a different
 * workspace than the one now open. Saves in that state would reattribute
 * the session, so they are skipped; the last save from its own workspace
 * already preserved it.
 */
function activeSessionIsForeign(state: {
  session: { workspaceDirectory: string; history: unknown[] };
}): boolean {
  const recorded = normalizeWorkspaceDirectory(
    state.session.workspaceDirectory,
  );
  const current = normalizeWorkspaceDirectory(currentWorkspaceDirectory());
  return (
    state.session.history.length > 0 &&
    !!recorded &&
    !!current &&
    recorded !== current
  );
}

export const refreshSessionMetadata = createAsyncThunk<
  BaseSessionMetadata[],
  {
    offset?: number;
    limit?: number;
  },
  ThunkApiType
>("session/refreshMetadata", async ({ offset, limit }, { dispatch, extra }) => {
  const result = await extra.ideMessenger.request("history/list", {
    limit,
    offset,
  });
  if (result.status === "error") {
    throw new Error(result.error);
  }
  dispatch(setIsSessionMetadataLoading(false));
  dispatch(setAllSessionMetadata(result.content));
  return result.content;
});

export const deleteSession = createAsyncThunk<void, string, ThunkApiType>(
  "session/delete",
  async (id, { getState, dispatch, extra }) => {
    dispatch(deleteSessionMetadata(id)); // optimistic
    const state = getState();
    if (id === state.session.id) {
      await dispatch(loadLastSession());
    }
    const result = await extra.ideMessenger.request("history/delete", { id });
    if (result.status === "error") {
      throw new Error(result.error);
    }
    void dispatch(refreshSessionMetadata({}));
  },
);

export const updateSession = createAsyncThunk<void, Session, ThunkApiType>(
  "session/update",
  async (session, { extra, dispatch }) => {
    dispatch(
      updateSessionMetadata({
        sessionId: session.sessionId,
        title: session.title,
      }),
    ); // optimistic session metadata update
    await persistSession(extra.ideMessenger, session);
    await dispatch(refreshSessionMetadata({}));
  },
);

/*
 this is only used for the custom focusContinueSessionId command at the moment
*/
export const loadSession = createAsyncThunk<
  void,
  {
    sessionId: string;
    saveCurrentSession: boolean;
  },
  ThunkApiType
>(
  "session/load",
  async ({ sessionId, saveCurrentSession: save }, { extra, dispatch }) => {
    if (save) {
      // A tab switch must not race a session load against a background save.
      await dispatch(
        saveCurrentSession({
          openNewSession: false,
          generateTitle: true,
        }),
      ).unwrap();
    }
    const fetched = await getSession(extra.ideMessenger, sessionId);
    // saveCurrentSession=true marks a deliberate open (history, tab click);
    // automatic restore passes false and must not guess a legacy
    // session's workspace.
    const session = resolveSessionForWorkspace(dispatch, fetched, save);
    if (!session) {
      return;
    }
    dispatch(newSession(session));

    // Restore selected chat model before the tab is considered fully loaded.
    if (session.chatModelTitle) {
      await dispatch(
        selectChatModelForProfile(session.chatModelTitle),
      ).unwrap();
    }
  },
);

export const selectChatModelForProfile = createAsyncThunk<
  void,
  string,
  ThunkApiType
>(
  "session/selectModelForCurrentProfile",
  async (modelTitle, { extra, dispatch, getState }) => {
    const state = getState();
    const modelMatch = state.config.config?.modelsByRole?.chat?.find(
      (m) => m.title === modelTitle,
    );
    const selectedProfile = selectSelectedProfile(state);
    if (selectedProfile && modelMatch) {
      await dispatch(
        updateSelectedModelByRole({
          role: "chat",
          modelTitle: modelTitle,
          selectedProfile,
        }),
      );
    }
  },
);

export const loadLastSession = createAsyncThunk<void, void, ThunkApiType>(
  "session/loadLast",
  async (_, { extra, dispatch, getState }) => {
    let lastSessionId = getState().session.lastSessionId;

    // const lastSessionResult = await extra.ideMessenger.request("history/list", {
    //   limit: 1,
    // });
    // if (lastSessionResult.status === "success") {
    //   lastSessionId = lastSessionResult.content.at(0)?.sessionId;
    // }

    if (!lastSessionId) {
      dispatch(newSession());
      return;
    }

    let session: Session;
    try {
      session = await getSession(extra.ideMessenger, lastSessionId);
    } catch {
      // retry again after 1 sec
      await new Promise((resolve) => setTimeout(resolve, 1000));
      session = await getSession(extra.ideMessenger, lastSessionId);
    }
    const resolved = resolveSessionForWorkspace(dispatch, session, false);
    if (!resolved) {
      return;
    }
    dispatch(newSession(resolved));
    if (resolved.chatModelTitle) {
      dispatch(selectChatModelForProfile(resolved.chatModelTitle));
    }
  },
);

function getChatTitleFromMessage(message: ChatMessage) {
  const text =
    renderChatMessage(message)
      .split("\n")
      .filter((l) => l.trim() !== "")
      .slice(-1)[0] || "";

  // Truncate
  if (text.length > MAX_TITLE_LENGTH) {
    return text.slice(0, MAX_TITLE_LENGTH - 3) + "...";
  }
  return text;
}

/**
 * Persist the current conversation without refreshing the complete history
 * index. The chat view debounces this thunk while messages and tool results
 * stream, so a webview reload does not depend on the user switching tabs.
 */
export const autosaveCurrentSession = createAsyncThunk<
  void,
  void,
  ThunkApiType
>("session/autosaveCurrent", async (_, { extra, getState }) => {
  const state = getState();
  const currentSession = state.session;
  if (
    currentSession.history.length === 0 &&
    !hasComposerDraft(currentSession.composerDraft)
  ) {
    return;
  }

  if (activeSessionIsForeign(state)) {
    return;
  }

  const selectedChatModel = selectSelectedChatModel(state);
  const updatedSession: Session = {
    sessionId: currentSession.id,
    title: currentSession.title,
    // Stamp the workspace the session belongs to, never whichever folder
    // happens to be open now.
    workspaceDirectory:
      currentSession.workspaceDirectory || currentWorkspaceDirectory(),
    history: currentSession.history,
    mode: currentSession.mode,
    chatModelTitle: selectedChatModel?.title ?? null,
    plan: currentSession.plan,
    composerState: currentSession.composerDraft,
  };

  await persistSession(extra.ideMessenger, updatedSession);
});

export const saveCurrentSession = createAsyncThunk<
  void,
  { openNewSession: boolean; generateTitle: boolean },
  ThunkApiType
>(
  "session/saveCurrent",
  async ({ openNewSession, generateTitle }, { dispatch, extra, getState }) => {
    const session = getState().session; // assign to a variable so that even when current session changes, we have the reference to the old session
    if (activeSessionIsForeign(getState())) {
      // Do not save a foreign-workspace session from here: that would
      // reattribute it to this folder. It stays preserved as last saved
      // from its own workspace.
      if (openNewSession) {
        dispatch(newSession());
        dispatch(
          setWorkspaceSwitchNotice({
            fromWorkspace: normalizeWorkspaceDirectory(
              session.workspaceDirectory,
            ),
            toWorkspace: normalizeWorkspaceDirectory(
              currentWorkspaceDirectory(),
            ),
            preservedSessionId: session.id,
          }),
        );
      }
      return;
    }
    if (
      session.history.length === 0 &&
      !hasComposerDraft(session.composerDraft) &&
      !session.codeBlockApplyStates.states.some(
        (edit) => edit.status === "done" && edit.txId,
      )
    ) {
      return;
    }

    if (openNewSession) {
      dispatch(newSession());
    }

    const selectedChatModel = selectSelectedChatModel(getState());

    // New session has already been dispatched
    // Now save previous session and update chat title if relevant
    let title = session.title;
    if (title === NEW_SESSION_TITLE) {
      if (
        !getState().config.config?.disableSessionTitles &&
        selectedChatModel
      ) {
        let assistantResponse = session.history
          ?.filter((h) => h.message.role === "assistant")[0]
          ?.message?.content?.toString();

        if (assistantResponse && generateTitle) {
          try {
            const result = await extra.ideMessenger.request(
              "chatDescriber/describe",
              {
                text: assistantResponse,
              },
            );
            if (result.status === "success" && result.content) {
              title = result.content;
            }
          } catch (e) {
            console.error("Error generating chat title", e);
          }
        }
      }
      // Fallbacks if above doesn't work out or session titles disabled
      if (title === NEW_SESSION_TITLE && session.history.length > 0) {
        title = getChatTitleFromMessage(session.history[0].message);
      }
    }
    // More fallbacks in case of no title
    if (!title.length) {
      const metadata = session.allSessionMetadata.find(
        (m) => m.sessionId === session.id,
      );
      if (metadata?.title) {
        title = metadata.title;
      }
    }
    if (!title.length) {
      title = NEW_SESSION_TITLE;
    }

    const updatedSession: Session = {
      sessionId: session.id,
      title,
      workspaceDirectory:
        session.workspaceDirectory || currentWorkspaceDirectory(),
      history: session.history,
      mode: session.mode,
      chatModelTitle: selectedChatModel?.title ?? null,
      plan: session.plan,
      composerState: session.composerDraft,
    };

    const result = await dispatch(updateSession(updatedSession));
    unwrapResult(result);
  },
);
