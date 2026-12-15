import * as monaco from "monaco-editor";

import "./workbench.css";
import { folderIcon } from "./icons";
import { parseArgvInput, parseRecipeParams } from "./shellPanelInput";

interface Entry {
  name: string;
  isDir: boolean;
}

interface ApplyState {
  streamId: string;
  status: string;
  filepath?: string;
  fileContent?: string;
  originalFileContent?: string;
  /** Durable edit transaction identity (PR-2.1). */
  txId?: string;
  workspaceId?: string;
  engineGeneration?: number;
  kind?: "create" | "modify";
  txOutcome?: string;
}

interface ProjectInfo {
  id: string;
  path: string;
  name: string;
}

interface ProjectState {
  activeId: string | null;
  projects: ProjectInfo[];
}

interface ProviderInfo {
  id: string;
  provider: string;
  title: string;
  models: string[];
  apiBase?: string;
  hasKey: boolean;
}

interface PlaintextSecretInfo {
  id: string;
  source: string;
  label: string;
  secretName: string;
  secretRef: string;
  hasKey: boolean;
  replacesExisting: boolean;
}

interface SettingsInfo {
  ollamaUrl: string;
  managesConfig: boolean;
  configPath: string;
  canStoreKeys: boolean;
  providers: ProviderInfo[];
}

interface Desktop {
  info(): Promise<{ path: string; name: string; branch: string }>;
  list(dir: string): Promise<Entry[]>;
  read(path: string): Promise<string>;
  write(path: string, content: string): Promise<void>;
  layout(rect: { x: number; y: number; width: number; height: number }): void;
  setChatVisible(visible: boolean): void;
  sendToChat(messageType: string, data: unknown): void;
  settleDiff(
    accept: boolean,
    settle: {
      streamId?: string;
      txId?: string;
      workspaceId?: string;
      engineGeneration?: number;
    },
  ): void;
  projects(): Promise<ProjectState>;
  activate(id: string | null): Promise<void>;
  closeProject(id: string): Promise<void>;
  openFolder(): Promise<void>;
  openRecent(path: string): Promise<void>;
  recent(): Promise<{ path: string; name: string; exists: boolean }[]>;
  forgetRecent(path: string): Promise<void>;
  ollamaStatus(url?: string): Promise<{ url: string; models: string[] | null }>;
  settings(): Promise<SettingsInfo>;
  setOllama(url: string): Promise<void>;
  saveProvider(
    provider: unknown,
  ): Promise<{ hasKey: boolean; persisted: boolean; warning?: string }>;
  removeProvider(id: string): Promise<{ removed: boolean; hasKey: boolean }>;
  testProvider(id: string): Promise<{ ok: boolean; detail: string }>;
  showLogs(): Promise<void>;
  openConfig(): Promise<void>;
  listPlaintextSecrets(): Promise<PlaintextSecretInfo[]>;
  migratePlaintextSecret(
    id: string,
  ): Promise<{ migrated: string; remaining: PlaintextSecretInfo[] }>;
  shellRunArgv(request: unknown): Promise<ShellOutcome>;
  shellRunRawShell(request: unknown): Promise<ShellOutcome>;
  shellLaunchRecipe(request: unknown): Promise<ShellOutcome>;
  shellCancel(runId: string): Promise<boolean>;
  onShellStarted(
    handler: (started: { runId: string; kind: string }) => void,
  ): void;
  onProjects(handler: (state: ProjectState) => void): void;
  onCommand(handler: (command: string) => void): void;
  onOpenFile(handler: (path: string) => void): void;
  onApplyState(handler: (state: ApplyState) => void): void;
  onModelState(handler: (state: ModelState) => void): void;
  readConfig(): Promise<{ path: string; text: string }>;
  writeConfig(text: string): Promise<{ ok: boolean; error?: string }>;
  platform: string;
  popupMenu(label: string, x: number, y: number): void;
}

interface ShellOutcome {
  runId?: string;
  kind: string;
  exitCode?: number | null;
  signal?: string | null;
  stdout?: string;
  stderr?: string;
  truncated?: { stdout: boolean; stderr: boolean };
  durationMs?: number;
  killReason?: "timeout" | "cancelled";
  error?: string;
  errorCode?: string;
}

interface Tab {
  path: string;
  model: monaco.editor.ITextModel;
  savedVersion: number;
}

const desktop = (window as unknown as { desktop: Desktop }).desktop;
const byId = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;

self.MonacoEnvironment = {
  getWorkerUrl: () => "./editor.worker.js",
};

monaco.editor.defineTheme("continue-dark", {
  base: "vs-dark",
  inherit: true,
  rules: [],
  colors: {
    "editor.background": "#0f1115",
    "editor.lineHighlightBackground": "#151920",
    "editorLineNumber.foreground": "#4a5163",
    "editorLineNumber.activeForeground": "#8b93a7",
    "editorGutter.background": "#0f1115",
    "diffEditor.insertedTextBackground": "#3ecf8e22",
    "diffEditor.removedTextBackground": "#f26d6d22",
    "diffEditor.insertedLineBackground": "#3ecf8e14",
    "diffEditor.removedLineBackground": "#f26d6d14",
    "scrollbarSlider.background": "#262c3880",
  },
});

const editorOptions: monaco.editor.IStandaloneEditorConstructionOptions = {
  theme: "continue-dark",
  automaticLayout: true,
  fontFamily:
    "'JetBrains Mono', 'Fira Code', 'Cascadia Code', ui-monospace, monospace",
  fontSize: 13,
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
  smoothScrolling: true,
  padding: { top: 10 },
  renderLineHighlight: "line",
};

const app = byId<HTMLDivElement>("app");
const editorHost = byId<HTMLDivElement>("editor");
const tabsEl = byId<HTMLDivElement>("tabs");
const reviewBar = byId<HTMLDivElement>("review-bar");
let tabs: Tab[] = [];
let workspacePath = "";
let activeTab: Tab | undefined;
let activeProjectId: string | null = null;
const projectTabs = new Map<string, { tabs: Tab[]; activeTab?: Tab }>();
/**
 * Pending edit reviews for the active project (PR-2.1): a queue, not
 * a single slot — a second proposed edit must not replace the first
 * in the UI while both transactions sit proposed in the DB.
 */
let reviewQueue: ApplyState[] = [];
let review: ApplyState | undefined;
let editor: monaco.editor.IStandaloneCodeEditor | undefined;
let diffEditor: monaco.editor.IStandaloneDiffEditor | undefined;

function syncChatBounds() {
  const rect = byId("chat-slot").getBoundingClientRect();
  desktop.layout({
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  });
}

function setEditorVisible(visible: boolean) {
  app.classList.toggle("no-editor", !visible);
  syncChatBounds();
}

function languageFor(path: string) {
  const ext = "." + path.split(".").pop();
  return monaco.languages
    .getLanguages()
    .find((language) => language.extensions?.includes(ext))?.id;
}

function toRelative(path: string) {
  const plain = path.startsWith("file://")
    ? decodeURIComponent(new URL(path).pathname)
    : path;
  return plain.startsWith(workspacePath + "/")
    ? plain.slice(workspacePath.length + 1)
    : plain;
}

function showEditor() {
  diffEditor?.dispose();
  diffEditor = undefined;
  if (!editor) {
    editor = monaco.editor.create(editorHost, editorOptions);
    editor.addCommand(
      monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS,
      () => void saveActive(),
    );
    editor.onDidChangeModelContent(renderTabs);
  }
  return editor;
}

function renderTabs() {
  tabsEl.replaceChildren(
    ...tabs.map((tab) => {
      const el = document.createElement("div");
      const dirty = tab.model.getAlternativeVersionId() !== tab.savedVersion;
      el.className = `tab${tab === activeTab ? " active" : ""}${dirty ? " dirty" : ""}`;
      el.title = tab.path;
      const name = document.createElement("span");
      name.className = "name";
      name.textContent = tab.path.split("/").pop()!;
      const close = document.createElement("button");
      close.className = "close";
      close.textContent = "×";
      close.onclick = (event) => {
        event.stopPropagation();
        closeTab(tab);
      };
      el.append(name, close);
      el.onclick = () => activate(tab);
      return el;
    }),
  );
  app.classList.toggle("has-file", tabs.length > 0 || !!review);
  document
    .querySelectorAll(".node[data-path]")
    .forEach((node) =>
      node.classList.toggle(
        "active",
        (node as HTMLElement).dataset.path === activeTab?.path,
      ),
    );
}

function activate(tab: Tab) {
  activeTab = tab;
  if (!review) {
    showEditor().setModel(tab.model);
  }
  renderTabs();
}

function closeTab(tab: Tab) {
  tabs.splice(tabs.indexOf(tab), 1);
  tab.model.dispose();
  if (activeTab === tab) {
    activeTab = tabs[tabs.length - 1];
    if (activeTab) {
      activate(activeTab);
    } else if (!review) {
      editor?.setModel(null);
    }
  }
  renderTabs();
}

async function openFile(path: string) {
  const relative = toRelative(path);
  let tab = tabs.find((t) => t.path === relative);
  if (!tab) {
    const content = await desktop.read(relative);
    const model = monaco.editor.createModel(
      content,
      languageFor(relative),
      monaco.Uri.file(`${workspacePath}/${relative}`),
    );
    tab = {
      path: relative,
      model,
      savedVersion: model.getAlternativeVersionId(),
    };
    tabs.push(tab);
  }
  setEditorVisible(true);
  activate(tab);
  if (review) {
    renderReview();
  }
}

async function saveActive() {
  if (!activeTab) {
    return;
  }
  await desktop.write(activeTab.path, activeTab.model.getValue());
  activeTab.savedVersion = activeTab.model.getAlternativeVersionId();
  renderTabs();
}

function renderStats(changes: monaco.editor.ILineChange[]) {
  const count = (start: number, end: number) => (end > 0 ? end - start + 1 : 0);
  const added = changes.reduce(
    (sum, c) => sum + count(c.modifiedStartLineNumber, c.modifiedEndLineNumber),
    0,
  );
  const removed = changes.reduce(
    (sum, c) => sum + count(c.originalStartLineNumber, c.originalEndLineNumber),
    0,
  );
  byId("review-stats").innerHTML =
    `<span class="added">+${added}</span><span class="removed">-${removed}</span>`;
}

const reviewKey = (state: ApplyState) => state.txId ?? state.streamId;

function renderReview() {
  review = reviewQueue[0];
  if (!review) {
    const models = diffEditor?.getModel();
    diffEditor?.dispose();
    models?.original.dispose();
    models?.modified.dispose();
    diffEditor = undefined;
    reviewBar.hidden = true;
    if (activeTab) {
      activate(activeTab);
    }
    renderTabs();
    return;
  }
  const state = review;
  // Design: edit review lives in the chat Edited card + Changes panel.
  // Do not auto-open the editor pane over them; only show the Monaco
  // diff when the user already has the editor open (or opens a file,
  // see openFile). The queue still tracks every pending transaction.
  if (app.classList.contains("no-editor")) {
    reviewBar.hidden = true;
    renderTabs();
    return;
  }
  const path = toRelative(state.filepath ?? "");
  editor?.dispose();
  editor = undefined;
  const oldModels = diffEditor?.getModel();
  diffEditor?.dispose();
  oldModels?.original.dispose();
  oldModels?.modified.dispose();
  diffEditor = monaco.editor.createDiffEditor(editorHost, {
    ...editorOptions,
    readOnly: true,
    renderSideBySide: editorHost.clientWidth > 900,
  });
  const language = languageFor(path);
  diffEditor.setModel({
    original: monaco.editor.createModel(
      state.originalFileContent ?? "",
      language,
    ),
    modified: monaco.editor.createModel(state.fileContent ?? "", language),
  });
  byId("review-file").textContent =
    path +
    (state.kind === "create" ? " (new file)" : "") +
    (reviewQueue.length > 1 ? ` — ${reviewQueue.length} pending` : "");
  byId("review-stats").replaceChildren();
  diffEditor.onDidUpdateDiff(() =>
    renderStats(diffEditor?.getLineChanges() ?? []),
  );
  reviewBar.hidden = false;
  setEditorVisible(true);
  renderTabs();
}

function showReview(state: ApplyState) {
  // Replay (restore/activate) re-emits pending states; dedupe by tx.
  const key = reviewKey(state);
  const existing = reviewQueue.findIndex((s) => reviewKey(s) === key);
  if (existing >= 0) {
    reviewQueue[existing] = state;
    if (existing === 0) {
      renderReview();
    }
    return;
  }
  reviewQueue.push(state);
  if (reviewQueue.length === 1) {
    renderReview();
  } else if (review) {
    // Refresh the pending count on the visible review.
    renderReview();
  }
}

async function closeReview(state: ApplyState) {
  const key = reviewKey(state);
  const index = reviewQueue.findIndex((s) => reviewKey(s) === key);
  if (index < 0) {
    return;
  }
  const wasVisible = index === 0;
  reviewQueue.splice(index, 1);
  const path = toRelative(state.filepath ?? "");
  const open = tabs.find((tab) => tab.path === path);
  if (open && state.txOutcome !== "rejected") {
    open.model.setValue(await desktop.read(path).catch(() => ""));
    open.savedVersion = open.model.getAlternativeVersionId();
  }
  if (wasVisible) {
    renderReview();
  } else {
    renderTabs();
  }
}

const chevronIcon =
  '<svg aria-hidden="true" viewBox="0 0 16 16"><path d="M6 4l4 4-4 4" /></svg>';

async function renderDir(dir: string, container: HTMLElement, depth: number) {
  const entries = await desktop.list(dir);
  container.replaceChildren(
    ...entries.map((entry) => {
      const path = dir && dir !== "." ? `${dir}/${entry.name}` : entry.name;
      const wrapper = document.createElement("div");
      const node = document.createElement("div");
      node.className = "node";
      node.style.paddingLeft = `${14 + depth * 14}px`;
      node.dataset.path = path;
      node.setAttribute("role", "treeitem");
      node.tabIndex = 0;
      if (entry.isDir) {
        node.setAttribute("aria-expanded", "false");
      }
      const twisty = document.createElement("span");
      twisty.className = "twisty";
      twisty.innerHTML = entry.isDir ? chevronIcon : "";
      const label = document.createElement("span");
      label.className = "label";
      label.textContent = entry.name;
      node.append(twisty, label);
      wrapper.append(node);
      if (entry.isDir) {
        const children = document.createElement("div");
        children.hidden = true;
        wrapper.append(children);
        node.onclick = async () => {
          const opening = Boolean(children.hidden);
          node.classList.toggle("open", opening);
          node.setAttribute("aria-expanded", String(opening));
          children.hidden = !opening;
          if (opening) {
            await renderDir(path, children, depth + 1);
          }
        };
      } else {
        node.onclick = () => void openFile(path);
      }
      node.onkeydown = (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          node.click();
        }
      };
      return wrapper;
    }),
  );
  // Re-apply the open-file highlight: refresh/project switch rebuild nodes.
  renderTabs();
}

const providerLabels: Record<string, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  gemini: "Google Gemini",
  openrouter: "OpenRouter",
  mistral: "Mistral",
  deepseek: "DeepSeek",
  groq: "Groq",
  "openai-compatible": "OpenAI-compatible",
  ollama: "Ollama",
};

const modelPlaceholders: Record<string, string> = {
  openai: "gpt-5-mini, gpt-5",
  anthropic: "claude-sonnet-5-5, claude-haiku-5-5",
  gemini: "gemini-3-pro",
  openrouter: "qwen/qwen3-coder",
  mistral: "codestral-latest",
  deepseek: "deepseek-chat",
  groq: "llama-4-scout",
  "openai-compatible": "my-model",
  ollama: "Leave empty to use every model on the server",
};

const tree = byId("tree");
const overlays = ["settings", "palette"].map((id) => byId(id));

interface ChatModels {
  models: { title: string; provider: string; apiBase?: string }[];
  selected: string | null;
}

interface ModelState {
  roles: Record<string, ChatModels>;
  autoCompact: { enabled: boolean; thresholdPercent: number };
  profiles: { id: string; title: string }[];
  selectedProfileId: string | null;
}

let modelState: ModelState | undefined;

function renderSettingsState() {
  if (!modelState) {
    return;
  }
  const profile = byId<HTMLSelectElement>("config-profile");
  profile.replaceChildren(
    ...modelState.profiles.map((p) =>
      Object.assign(element("option", "", p.title), {
        value: p.id,
        selected: p.id === modelState!.selectedProfileId,
      }),
    ),
    Object.assign(element("option", "", "+ New config..."), {
      value: "__new__",
    }),
  );
  for (const select of document.querySelectorAll<HTMLSelectElement>(
    ".task-models select",
  )) {
    const role = modelState.roles[select.dataset.role!];
    const canOff = ["autocomplete", "embed"].includes(select.dataset.role!);
    const qualify = (m: {
      title: string;
      provider: string;
      apiBase?: string;
    }) => {
      const { kind } = modelLocation(m.provider, m.apiBase, "");
      const where =
        m.provider === "transformers.js"
          ? "built in"
          : kind === "local"
            ? "local"
            : kind === "ssh"
              ? "ssh"
              : (providerLabels[m.provider] ?? m.provider).toLowerCase();
      return `${m.title.replace(/ \([^)]*\)$/, "")} · ${where}`;
    };
    select.replaceChildren(
      ...(canOff
        ? [
            Object.assign(element("option", "", "Off"), {
              value: "",
              selected: !role?.selected,
            }),
          ]
        : []),
      ...(role?.models.length
        ? role.models.map((m) =>
            Object.assign(element("option", "", qualify(m)), {
              value: m.title,
              selected: m.title === role.selected,
            }),
          )
        : canOff
          ? []
          : [Object.assign(element("option", "", "Off"), { value: "" })]),
    );
    select.disabled = !role?.models.length && !canOff;
  }
  const { enabled, thresholdPercent } = modelState.autoCompact;
  byId("auto-compact").setAttribute("aria-checked", String(enabled));
  byId<HTMLInputElement>("compact-threshold").value = String(thresholdPercent);
  byId<HTMLInputElement>("compact-threshold").disabled = !enabled;
  byId("compact-threshold-value").textContent = `${thresholdPercent}%`;
}

async function renderOllamaRow() {
  const status = await desktop.ollamaStatus();
  const { kind } = modelLocation("ollama", undefined, status.url);
  const online = status.models !== null;
  const row = byId("ollama-row");
  const text = element("span", "provider-text");
  text.append(
    element(
      "span",
      "provider-name",
      kind === "local" ? "Ollama" : `Ollama on ${new URL(status.url).host}`,
    ),
    element(
      "span",
      "muted server-subline",
      online
        ? `${status.url} · ${status.models!.length} model${status.models!.length === 1 ? "" : "s"}`
        : status.url,
    ),
  );
  const state = element("span", `server-status ${online ? "" : "off"}`);
  state.append(
    element("span", "dot"),
    element(
      "span",
      "",
      online ? (kind === "local" ? "Connected" : "Tunnel up") : "Offline",
    ),
  );
  const test = element("button", "button secondary small", "Test");
  test.onclick = () => void renderOllamaRow();
  const edit = element("button", "button secondary small", "Edit");
  edit.onclick = () => {
    const box = byId("ollama-edit");
    box.hidden = !box.hidden;
  };
  row.replaceChildren(
    element(
      "span",
      `server-badge ${kind === "local" ? "local" : "ssh"}`,
      kind === "local" ? "Local" : "SSH",
    ),
    text,
    state,
    test,
    edit,
  );
}

function applySettingsSearch(query: string) {
  const q = query.trim().toLowerCase();
  for (const el of document.querySelectorAll<HTMLElement>(
    "#settings-form .setting-block, #settings-form .setting-row, #settings-form .task-models label",
  )) {
    el.classList.toggle(
      "search-hidden",
      !!q && !el.textContent!.toLowerCase().includes(q),
    );
  }
  for (const block of document.querySelectorAll<HTMLElement>(
    "#settings-form .setting-block",
  )) {
    if (q && block.textContent!.toLowerCase().includes(q)) {
      block.classList.remove("search-hidden");
    }
  }
}

async function showYaml(on: boolean) {
  byId("settings-yaml").hidden = !on;
  byId("settings-form").hidden = on;
  byId("settings-saved").hidden = on;
  const toggle = byId("settings-yaml-toggle");
  toggle.setAttribute("aria-pressed", String(on));
  toggle.textContent = on ? "Edit as form" : "Edit as YAML";
  if (on) {
    const { path, text } = await desktop.readConfig();
    byId("yaml-path").textContent = path;
    byId<HTMLTextAreaElement>("yaml-text").value = text;
    setYamlStatus(true);
  }
}

function setYamlStatus(ok: boolean, error = "") {
  const status = byId("yaml-status");
  status.className = `pill ${ok ? "" : "bad"}`;
  status.textContent = ok ? "Valid" : "Invalid";
  status.title = error;
}

function showSettingsSection(section: string) {
  for (const block of document.querySelectorAll<HTMLElement>(
    "#settings-form .setting-block",
  )) {
    block.hidden = block.dataset.section !== section;
  }
  byId("settings-main").scrollTop = 0;
}

function wireSettingsPage() {
  byId<HTMLSelectElement>("config-profile").onchange = (event) => {
    const value = (event.target as HTMLSelectElement).value;
    if (value === "__new__") {
      desktop.sendToChat("desktop/newConfig", undefined);
      renderSettingsState();
      return;
    }
    desktop.sendToChat("desktop/selectProfile", { id: value });
  };
  for (const select of document.querySelectorAll<HTMLSelectElement>(
    ".task-models select",
  )) {
    select.onchange = () => {
      const roles =
        select.dataset.role === "edit"
          ? ["edit", "apply"]
          : [select.dataset.role!];
      for (const role of roles) {
        desktop.sendToChat("desktop/selectModel", {
          role,
          title: select.value,
        });
      }
    };
  }
  byId("auto-compact").onclick = () => {
    const enabled =
      byId("auto-compact").getAttribute("aria-checked") !== "true";
    byId("auto-compact").setAttribute("aria-checked", String(enabled));
    byId<HTMLInputElement>("compact-threshold").disabled = !enabled;
    desktop.sendToChat("desktop/updateSharedConfig", {
      autoCompactEnabled: enabled,
    });
  };
  const threshold = byId<HTMLInputElement>("compact-threshold");
  threshold.oninput = () => {
    byId("compact-threshold-value").textContent = `${threshold.value}%`;
  };
  threshold.onchange = () =>
    desktop.sendToChat("desktop/updateSharedConfig", {
      autoCompactThresholdPercent: Number(threshold.value),
    });
  byId("server-add").onclick = () => {
    const add = byId<HTMLDetailsElement>("provider-add");
    if (!editingProvider) {
      const kind = byId<HTMLSelectElement>("provider-kind");
      kind.value = "ollama";
      kind.dispatchEvent(new Event("change"));
    }
    add.open = true;
    add.scrollIntoView({ block: "nearest" });
  };
  for (const button of document.querySelectorAll<HTMLButtonElement>(
    "#settings-nav button",
  )) {
    button.onclick = () => {
      if (button.dataset.configTab) {
        closeOverlays();
        desktop.sendToChat("navigateTo", {
          path: `/config?tab=${button.dataset.configTab}`,
        });
        return;
      }
      void showYaml(false);
      for (const other of document.querySelectorAll("#settings-nav button")) {
        other.removeAttribute("aria-current");
      }
      button.setAttribute("aria-current", "true");
      showSettingsSection(button.dataset.section!);
    };
  }
  byId<HTMLInputElement>("settings-search").oninput = (event) =>
    applySettingsSearch((event.target as HTMLInputElement).value);
  byId("settings-yaml-toggle").onclick = () =>
    void showYaml(byId("settings-yaml").hidden === true);
  byId<HTMLTextAreaElement>("yaml-text").oninput = () =>
    byId("yaml-status").classList.add("subtle");
  byId("yaml-save").onclick = async () => {
    try {
      const result = await desktop.writeConfig(
        byId<HTMLTextAreaElement>("yaml-text").value,
      );
      setYamlStatus(result.ok, result.error);
      if (!result.ok && result.error) {
        byId("yaml-status").textContent = result.error;
      }
    } catch (error) {
      setYamlStatus(false, String(error));
      byId("yaml-status").textContent = String(error);
    }
  };
  byId("settings-show-logs").onclick = () => void desktop.showLogs();
  byId("settings-open-config").onclick = () => void desktop.openConfig();
}

const modelIcons = {
  local:
    '<svg aria-hidden="true" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>',
  ssh: '<svg aria-hidden="true" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M7 9l2 2-2 2M11 13h4M8 20h8M12 16v4"/></svg>',
  cloud:
    '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M7 18h10a4 4 0 0 0 .5-8A6 6 0 0 0 6 9.5 4.3 4.3 0 0 0 7 18z"/></svg>',
};

function modelLocation(
  provider: string,
  apiBase: string | undefined,
  ollamaUrl: string,
): { kind: keyof typeof modelIcons; where: string } {
  let url: URL;
  try {
    url = new URL(apiBase || ollamaUrl);
  } catch {
    return {
      kind: "cloud",
      where: `Cloud · ${providerLabels[provider] ?? provider}`,
    };
  }
  const local = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(
    url.hostname,
  );
  if (provider !== "ollama") {
    return local
      ? { kind: "local", where: `Local · port ${url.port || "80"}` }
      : {
          kind: "cloud",
          where: `Cloud · ${providerLabels[provider] ?? provider}`,
        };
  }
  const port = url.port || "11434";
  if (!local) {
    return { kind: "ssh", where: `SSH ${url.hostname} → :${port}` };
  }
  return port === "11434"
    ? { kind: "local", where: `Local · port ${port}` }
    : { kind: "ssh", where: `SSH tunnel → :${port}` };
}

async function renderChatModels(state: ChatModels) {
  const { ollamaUrl } = await desktop.settings();
  const rows = byId("model-rows");
  if (!state.models.length) {
    rows.replaceChildren(
      element("div", "models-empty", "No models yet. Add a model server."),
    );
    return;
  }
  rows.replaceChildren(
    ...state.models.map((model) => {
      const { kind, where } = modelLocation(
        model.provider,
        model.apiBase,
        ollamaUrl,
      );
      const row = element("button", `model-row ${kind}`);
      row.type = "button";
      row.setAttribute("aria-pressed", String(model.title === state.selected));
      row.innerHTML = modelIcons[kind];
      const text = element("span", "model-text");
      text.append(
        element("span", "", model.title),
        element("span", "model-where", where),
      );
      row.append(text);
      row.title = `${model.title} (${where})`;
      row.onclick = () =>
        desktop.sendToChat("desktop/selectModel", {
          role: "chat",
          title: model.title,
        });
      return row;
    }),
  );
}

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = "",
  text = "",
) {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = text;
  return el;
}

function setOverlay(overlay: HTMLElement | undefined) {
  for (const el of overlays) {
    el.hidden = el !== overlay;
  }
  desktop.setChatVisible(!overlay);
}

function closeOverlays() {
  setOverlay(undefined);
}

async function refreshOllama() {
  const status = await desktop.ollamaStatus();
  const online = status.models !== null;
  const host = new URL(status.url).host;
  const box = byId("welcome-models");
  if (!online) {
    box.replaceChildren(
      element("p", "muted", `No Ollama server answers at ${status.url}.`),
      Object.assign(
        element("button", "button secondary", "Set server address"),
        {
          onclick: () => void openSettings(),
        },
      ),
    );
    return;
  }
  const list = element("ul", "model-list");
  list.append(
    ...status.models!.map((name) => {
      const item = element("li");
      item.append(element("span", "dot ok"), element("span", "", name));
      return item;
    }),
  );
  box.replaceChildren(
    element(
      "p",
      "muted",
      `Connected to ${host}. Pick a model in the Models list on the left.`,
    ),
    list,
  );
}

async function renderRecent() {
  const recent = await desktop.recent();
  const list = byId("recent");
  if (!recent.length) {
    list.replaceChildren(
      element("li", "muted empty", "Folders you open appear here."),
    );
    return;
  }
  list.replaceChildren(
    ...recent.map((entry) => {
      const item = element("li", entry.exists ? "" : "missing");
      const open = element("button", "recent-open");
      const icon = element("span", "icon");
      icon.innerHTML = folderIcon(entry.name, false);
      const text = element("span", "recent-text");
      text.append(
        element("span", "recent-name", entry.name),
        element("span", "recent-path", entry.path),
      );
      open.append(icon, text);
      open.disabled = !entry.exists;
      open.onclick = () => void desktop.openRecent(entry.path);
      const forget = element("button", "icon-button small forget");
      forget.title = "Remove from list";
      forget.innerHTML =
        '<svg aria-hidden="true" viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8" /></svg>';
      forget.onclick = async () => {
        await desktop.forgetRecent(entry.path);
        await renderRecent();
      };
      item.append(open, forget);
      return item;
    }),
  );
}

function renderProjectTabs(state: ProjectState) {
  const tabStrip = byId("project-tabs");
  tabStrip.hidden = state.projects.length < 2;
  tabStrip.replaceChildren(
    ...state.projects.map((project) => {
      const tab = element(
        "div",
        `project-tab${project.id === state.activeId ? " active" : ""}`,
      );
      tab.setAttribute("role", "tab");
      tab.title = project.path;
      const icon = element("span", "icon");
      icon.innerHTML = folderIcon(project.name, project.id === state.activeId);
      const close = element("button", "close");
      close.title = "Close folder";
      close.innerHTML =
        '<svg aria-hidden="true" viewBox="0 0 16 16"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" /></svg>';
      close.onclick = (event) => {
        event.stopPropagation();
        const dirty = (
          projectTabs.get(project.id)?.tabs ??
          (project.id === activeProjectId ? tabs : [])
        ).some((t) => t.model.getAlternativeVersionId() !== t.savedVersion);
        if (
          dirty &&
          !confirm(`${project.name} has unsaved files. Close it anyway?`)
        ) {
          return;
        }
        void desktop.closeProject(project.id);
      };
      tab.append(icon, element("span", "name", project.name), close);
      tab.onclick = () => void desktop.activate(project.id);
      return tab;
    }),
  );
  byId("home").classList.toggle("active", !state.activeId);
}

async function switchProject(state: ProjectState) {
  if (state.activeId === activeProjectId) {
    return;
  }
  if (activeProjectId) {
    projectTabs.set(activeProjectId, { tabs, activeTab });
  }
  const live = new Set(state.projects.map((p) => p.id));
  for (const [id, saved] of projectTabs) {
    if (!live.has(id)) {
      saved.tabs.forEach((tab) => tab.model.dispose());
      projectTabs.delete(id);
    }
  }
  activeProjectId = state.activeId;
  // Reviews belong to the previous project; main replays the new
  // active project's pending transactions on activate (PR-2.1).
  reviewQueue = [];
  review = undefined;
  reviewBar.hidden = true;
  const restored = activeProjectId
    ? projectTabs.get(activeProjectId)
    : undefined;
  tabs = restored?.tabs ?? [];
  activeTab = restored?.activeTab;
  app.classList.toggle("home", !activeProjectId);
  if (!activeProjectId) {
    workspacePath = "";
    document.title = "Continue";
    tree.replaceChildren();
    editor?.setModel(null);
    renderTabs();
    await Promise.all([renderRecent(), refreshOllama()]);
    return;
  }
  const info = await desktop.info();
  workspacePath = info.path;
  document.title = `${info.name} - Continue`;
  byId("workspace-name").textContent = info.name;
  const branch = byId("branch");
  branch.hidden = !info.branch;
  branch.textContent = info.branch;
  if (activeTab) {
    activate(activeTab);
  } else {
    editor?.setModel(null);
  }
  setEditorVisible(tabs.length > 0);
  renderTabs();
  await renderDir(".", tree, 0);
  syncChatBounds();
}

// Provider being edited in the connect form (3A), or null when adding.
// The form is write-only for keys: blank keeps, a value rotates,
// "Remove stored key" deletes. UI payloads carry hasKey only.
let editingProvider: ProviderInfo | null = null;

function resetProviderForm() {
  editingProvider = null;
  byId<HTMLFormElement>("provider-form").reset();
  byId("provider-add-summary").textContent = "Connect a provider";
  byId("provider-submit").textContent = "Connect";
  byId<HTMLInputElement>("provider-key").placeholder = "sk-...";
  byId<HTMLInputElement>("provider-key").disabled = false;
  byId("provider-clear-key-label").hidden = true;
  byId("provider-cancel-edit").hidden = true;
}

function startEditProvider(provider: ProviderInfo) {
  editingProvider = provider;
  const kind = byId<HTMLSelectElement>("provider-kind");
  kind.value =
    provider.apiBase && provider.provider === "openai"
      ? "openai-compatible"
      : provider.provider;
  kind.dispatchEvent(new Event("change"));
  byId<HTMLInputElement>("provider-models").value = provider.models.join(", ");
  byId<HTMLInputElement>("provider-base").value = provider.apiBase ?? "";
  const key = byId<HTMLInputElement>("provider-key");
  key.value = "";
  key.placeholder = provider.hasKey
    ? "Leave blank to keep current key"
    : "sk-...";
  byId<HTMLInputElement>("provider-clear-key").checked = false;
  byId("provider-clear-key-label").hidden = !provider.hasKey;
  byId("provider-add-summary").textContent = `Edit ${provider.title}`;
  byId("provider-submit").textContent = "Save changes";
  byId("provider-cancel-edit").hidden = false;
  byId<HTMLDetailsElement>("provider-add").open = true;
}

async function renderProviders() {
  const info = await desktop.settings();
  const list = byId("provider-list");
  list.replaceChildren(
    ...info.providers.map((provider) => {
      const row = element("div", "provider");
      const text = element("div", "provider-text");
      text.append(
        element(
          "span",
          "provider-name",
          providerLabels[
            provider.apiBase && provider.provider === "openai"
              ? "openai-compatible"
              : provider.provider
          ] ?? provider.title,
        ),
        element("span", "muted", provider.models.join(", ")),
      );
      const key = element("span", "", "");
      const edit = element("button", "button secondary small", "Edit");
      edit.onclick = () => startEditProvider(provider);
      const test = element("button", "button secondary small", "Test");
      const remove = element("button", "button secondary small", "Disconnect");
      remove.onclick = async () => {
        // Removing deletes the stored key from the keychain (main).
        await desktop.removeProvider(provider.id);
        if (editingProvider?.id === provider.id) {
          resetProviderForm();
        }
        await renderProviders();
      };
      let host = providerLabels[provider.provider] ?? provider.provider;
      try {
        if (provider.apiBase) {
          host = new URL(provider.apiBase).host;
        }
      } catch {
        host = provider.apiBase ?? host;
      }
      const subline = text.lastElementChild as HTMLElement;
      subline.className = "muted server-subline";
      subline.textContent =
        provider.provider === "ollama"
          ? `${provider.apiBase ?? host} · ${provider.models.join(", ") || "autodetect models"}`
          : `${host} · ${
              provider.hasKey
                ? info.canStoreKeys
                  ? "key in system keychain"
                  : "key this session only"
                : "no key"
            }`;
      const status = element("span", "server-status");
      const dot = element("span", "dot");
      // Cloud rows are not probed until Test is pressed: no fake green.
      dot.style.background = "var(--faint)";
      key.textContent =
        provider.provider === "ollama"
          ? "Checking…"
          : provider.hasKey
            ? "Not tested"
            : "No key";
      status.append(dot, key);
      test.onclick = async () => {
        test.disabled = true;
        key.textContent = "Testing…";
        try {
          const result = await desktop.testProvider(provider.id);
          dot.style.background = result.ok ? "var(--success)" : "var(--error)";
          key.textContent = result.detail;
        } catch (error) {
          dot.style.background = "var(--error)";
          key.textContent = String(error);
        } finally {
          test.disabled = false;
        }
      };
      const { kind } = modelLocation(
        provider.provider,
        provider.apiBase,
        info.ollamaUrl,
      );
      if (provider.provider === "ollama") {
        void desktop.ollamaStatus(provider.apiBase).then((result) => {
          status.classList.toggle("off", result.models === null);
          dot.style.background =
            result.models === null ? "var(--error)" : "var(--success)";
          key.textContent =
            result.models === null
              ? "Offline"
              : `${kind === "local" ? "Connected" : "Tunnel up"} · ${result.models.length} model${result.models.length === 1 ? "" : "s"}`;
        });
      }
      row.append(
        element(
          "span",
          `server-badge ${kind}`,
          { local: "Local", ssh: "SSH", cloud: "Cloud" }[kind],
        ),
        text,
        status,
        test,
        edit,
        remove,
      );
      return row;
    }),
  );
  const note = byId("config-note");
  note.hidden = info.managesConfig && info.canStoreKeys;
  note.replaceChildren();
  if (!info.managesConfig) {
    note.append(
      element(
        "span",
        "",
        `You maintain ${info.configPath} yourself, so providers added here are not written to it.`,
      ),
      Object.assign(
        element("button", "button secondary small", "Open config.yaml"),
        {
          onclick: () => void desktop.openConfig(),
        },
      ),
    );
  } else if (!info.canStoreKeys) {
    note.append(
      element(
        "span",
        "",
        "No system keychain is available, so persistence is disabled: " +
          "keys are kept for this session only, or supplied via " +
          "environment variables. No plaintext fallback is written.",
      ),
    );
  }
  await renderPlaintextSecrets();
  byId<HTMLDetailsElement>("provider-add").hidden = !info.managesConfig;
  byId("ollama-row").hidden = info.providers.some(
    (provider) => provider.provider === "ollama",
  );
  const addServer = byId<HTMLButtonElement>("server-add");
  addServer.disabled = !info.managesConfig;
  addServer.title = info.managesConfig
    ? ""
    : "Config is maintained by hand; edit config.yaml instead";
  return info;
}

/**
 * Legacy plaintext secrets (.env / preset config apiKey), listed per
 * item with hasKey only. Migration is explicit per item and never
 * automatic; declining leaves the item listed with this warning.
 */
async function renderPlaintextSecrets() {
  const box = byId("plaintext-secrets");
  let items: PlaintextSecretInfo[] = [];
  try {
    items = await desktop.listPlaintextSecrets();
  } catch {
    items = [];
  }
  box.hidden = items.length === 0;
  box.replaceChildren();
  if (!items.length) {
    return;
  }
  box.append(
    element(
      "span",
      "",
      "Plaintext API keys found. Migrate each one into the system " +
        "keychain; config will keep only a secret reference and the " +
        "plaintext will be removed. Nothing is migrated automatically.",
    ),
  );
  for (const item of items) {
    const row = element("div", "provider");
    const text = element("div", "provider-text");
    text.append(
      element("span", "provider-name", item.label),
      element(
        "span",
        "muted",
        item.secretRef +
          (item.replacesExisting ? " (replaces stored key)" : ""),
      ),
    );
    const migrate = element(
      "button",
      "button secondary small",
      "Migrate to keychain",
    );
    migrate.onclick = async () => {
      migrate.textContent = "Migrating...";
      try {
        await desktop.migratePlaintextSecret(item.id);
        await renderProviders();
      } catch (e) {
        migrate.textContent = "Migrate to keychain";
        box.append(
          element(
            "span",
            "error-text",
            String(e).replace(
              /^Error: (Error invoking remote method '[^']+': )?(Error: )?/,
              "",
            ),
          ),
        );
      }
    };
    row.append(text, migrate);
    box.append(row);
  }
}

async function openSettings(addServer = false) {
  setOverlay(byId("settings"));
  showSettingsSection("models");
  for (const other of document.querySelectorAll("#settings-nav button")) {
    other.removeAttribute("aria-current");
  }
  document
    .querySelector('#settings-nav button[data-section="models"]')
    ?.setAttribute("aria-current", "true");
  // Chat-dependent controls are dead without an open folder; say so
  // instead of silently dropping the change.
  const chatReady = Boolean(modelState);
  for (const select of document.querySelectorAll<HTMLSelectElement>(
    ".task-models select, #config-profile",
  )) {
    select.disabled = !chatReady;
    select.title = chatReady ? "" : "Open a folder to choose models";
  }
  byId<HTMLButtonElement>("auto-compact").disabled = !chatReady;
  byId<HTMLInputElement>("compact-threshold").disabled = !chatReady;
  if (addServer) {
    const details = byId<HTMLDetailsElement>("provider-add");
    details.open = true;
    details.scrollIntoView({ block: "nearest" });
  }
  void showYaml(false);
  renderSettingsState();
  const info = await renderProviders();
  byId<HTMLInputElement>("ollama-url").value = info.ollamaUrl;
  byId("ollama-result").replaceChildren();
  byId("settings-config-path").textContent = info.configPath;
  byId("settings-saved-text").textContent =
    `Saved automatically to ${info.configPath.replace(/^\/(?:home|Users)\/[^/]+/, "~")}`;
  await renderOllamaRow();
}

function showOllamaResult(result: { url: string; models: string[] | null }) {
  const box = byId("ollama-result");
  box.className = `result ${result.models ? "ok" : "off"}`;
  box.textContent = result.models
    ? `Reached ${result.url}: ${result.models.length} model${result.models.length === 1 ? "" : "s"} (${result.models.slice(0, 4).join(", ")}${result.models.length > 4 ? ", ..." : ""})`
    : `Nothing answers at ${result.url}.`;
}

function wireSettings() {
  const urlInput = byId<HTMLInputElement>("ollama-url");
  byId("ollama-test").onclick = async () =>
    showOllamaResult(await desktop.ollamaStatus(urlInput.value));
  byId<HTMLFormElement>("ollama-form").onsubmit = async (event) => {
    event.preventDefault();
    const result = await desktop.ollamaStatus(urlInput.value);
    showOllamaResult(result);
    await desktop.setOllama(urlInput.value);
    await refreshOllama();
    await renderOllamaRow();
  };
  const kind = byId<HTMLSelectElement>("provider-kind");
  const base = byId<HTMLInputElement>("provider-base");
  const models = byId<HTMLInputElement>("provider-models");
  const syncKind = () => {
    models.placeholder = modelPlaceholders[kind.value];
    const ollama = kind.value === "ollama";
    base.required = ollama || kind.value === "openai-compatible";
    base.placeholder = ollama
      ? "http://localhost:11435"
      : "https://api.example.com/v1";
    byId("provider-base-label").querySelector(".muted")!.textContent =
      base.required ? "required" : "optional";
    byId("provider-models-label").querySelector(".muted")!.textContent = ollama
      ? "optional, comma separated"
      : "comma separated";
  };
  kind.onchange = syncKind;
  syncKind();
  byId("provider-cancel-edit").onclick = () => {
    resetProviderForm();
    syncKind();
  };
  byId<HTMLInputElement>("provider-clear-key").onchange = (event) => {
    const clear = (event.target as HTMLInputElement).checked;
    const keyInput = byId<HTMLInputElement>("provider-key");
    keyInput.disabled = clear;
    if (clear) keyInput.value = "";
  };
  byId<HTMLFormElement>("provider-form").onsubmit = async (event) => {
    event.preventDefault();
    const error = byId("provider-error");
    error.textContent = "";
    let saveResult: { warning?: string } = {};
    try {
      saveResult = await desktop.saveProvider({
        ...(editingProvider ? { id: editingProvider.id } : {}),
        provider: kind.value === "openai-compatible" ? "openai" : kind.value,
        title: editingProvider?.title ?? providerLabels[kind.value],
        models: models.value.split(","),
        apiKey: byId<HTMLInputElement>("provider-key").value,
        apiBase: base.value,
        clearKey: byId<HTMLInputElement>("provider-clear-key").checked,
      });
    } catch (e) {
      error.textContent = String(e).replace(
        /^Error: (Error invoking remote method '[^']+': )?(Error: )?/,
        "",
      );
      return;
    }
    resetProviderForm();
    syncKind();
    byId<HTMLDetailsElement>("provider-add").open = false;
    await renderProviders();
    if (saveResult.warning) {
      error.textContent = saveResult.warning;
    }
  };
}

interface Command {
  label: string;
  hint?: string;
  run: () => unknown;
}

let paletteCommands: Command[] = [];
let paletteIndex = 0;

function toggleExplorer() {
  app.classList.toggle("no-explorer");
  syncChatBounds();
}

function toggleEditor() {
  setEditorVisible(app.classList.contains("no-editor"));
}

/**
 * Terminal / recipe panel (3E). The renderer only sends requests; main
 * (ShellRunManager -> processExecution) validates, confines cwd,
 * caps output/time, and — for raw shell — asks for explicit per-run
 * confirmation natively. Nothing here can grant or remember approval.
 */
let shellRunId: string | undefined;

const SHELL_HINTS: Record<string, { placeholder: string; hint: string }> = {
  argv: {
    placeholder: "git status --short",
    hint: "Argv execution, no shell: quotes group words; ; | && $(...) * are literal argument text. Output and time are capped; Cancel kills the process tree.",
  },
  "raw-shell": {
    placeholder: "npm test 2>&1 | tail -20",
    hint: "Raw shell: full shell syntax with your privileges. The main process asks for explicit confirmation of the exact command on every run — never auto-approved, never remembered.",
  },
  recipe: {
    placeholder: ".continue/recipes/my-recipe.yaml",
    hint: "Recipe launch: runs the headless engine (run --recipe … --json) as argv through the same service. Path must be in .continue/recipes/ or the global recipes folder.",
  },
};

function toggleTerminal(force?: boolean) {
  const panel = byId<HTMLElement>("shell-panel");
  const open = force ?? Boolean(panel.hidden);
  panel.hidden = !open;
  app.classList.toggle("panel-open", open);
  syncChatBounds();
  if (open) {
    byId<HTMLInputElement>("shell-input").focus();
  }
}

function wireShellPanel() {
  const mode = byId<HTMLSelectElement>("shell-mode");
  const input = byId<HTMLInputElement>("shell-input");
  const model = byId<HTMLInputElement>("shell-model");
  const params = byId<HTMLTextAreaElement>("shell-params");
  const hint = byId<HTMLElement>("shell-hint");
  const output = byId<HTMLPreElement>("shell-output");
  const status = byId<HTMLElement>("shell-status");
  const runButton = byId<HTMLButtonElement>("shell-run");
  const cancelButton = byId<HTMLButtonElement>("shell-cancel");

  const syncMode = () => {
    const spec = SHELL_HINTS[mode.value];
    input.placeholder = spec.placeholder;
    hint.textContent = spec.hint;
    model.hidden = mode.value !== "recipe";
    params.hidden = mode.value !== "recipe";
  };
  mode.onchange = syncMode;
  syncMode();

  desktop.onShellStarted(({ runId }) => {
    shellRunId = runId;
    cancelButton.disabled = false;
  });
  cancelButton.onclick = () => {
    if (shellRunId) {
      void desktop.shellCancel(shellRunId);
    }
  };
  byId("shell-close").onclick = () => toggleTerminal(false);

  const run = async () => {
    if (runButton.disabled) {
      return;
    }
    let request: () => Promise<ShellOutcome>;
    try {
      if (mode.value === "argv") {
        const parsed = parseArgvInput(input.value);
        request = () => desktop.shellRunArgv(parsed);
      } else if (mode.value === "raw-shell") {
        const command = input.value.trim();
        if (!command) {
          throw new Error("Enter a shell command.");
        }
        request = () => desktop.shellRunRawShell({ command });
      } else {
        const recipePath = input.value.trim();
        if (!recipePath) {
          throw new Error("Enter a recipe path.");
        }
        request = () =>
          desktop.shellLaunchRecipe({
            recipePath,
            params: parseRecipeParams(params.value),
            ...(model.value.trim() ? { model: model.value.trim() } : {}),
          });
      }
    } catch (error) {
      status.textContent =
        error instanceof Error ? error.message : String(error);
      return;
    }
    runButton.disabled = true;
    status.textContent =
      mode.value === "raw-shell"
        ? "Waiting for confirmation in the main process…"
        : "Running…";
    output.textContent = "";
    try {
      const outcome = await request();
      if (outcome.error) {
        status.textContent = outcome.errorCode
          ? `${outcome.errorCode}: ${outcome.error}`
          : outcome.error;
      } else {
        const parts = [
          outcome.killReason
            ? `killed (${outcome.killReason})`
            : `exit ${outcome.exitCode ?? outcome.signal ?? "?"}`,
          `${outcome.durationMs ?? 0} ms`,
        ];
        if (outcome.truncated?.stdout || outcome.truncated?.stderr) {
          parts.push("output truncated at cap");
        }
        status.textContent = parts.join(" · ");
        // Output arrives already byte-capped from main; render as text.
        output.textContent = [outcome.stdout, outcome.stderr]
          .filter(Boolean)
          .join("\n");
      }
    } finally {
      shellRunId = undefined;
      runButton.disabled = false;
      cancelButton.disabled = true;
    }
  };
  runButton.onclick = () => void run();
  input.onkeydown = (event) => {
    if (event.key === "Enter") {
      void run();
    }
  };
}

function chatCommand(messageType: string, data: unknown = undefined) {
  closeOverlays();
  desktop.sendToChat(messageType, data);
}

async function commandsFor(): Promise<Command[]> {
  const [state, recent] = await Promise.all([
    desktop.projects(),
    desktop.recent(),
  ]);
  const inProject = !!state.activeId;
  return [
    {
      label: "Open Folder...",
      hint: "Ctrl O",
      run: () => desktop.openFolder(),
    },
    ...(inProject
      ? [
          {
            label: "New Chat",
            hint: "Ctrl N",
            run: () => chatCommand("newSession"),
          },
          {
            label: "Chat History",
            hint: "Ctrl H",
            run: () =>
              chatCommand("navigateTo", { path: "/history", toggle: true }),
          },
          { label: "Toggle Explorer", hint: "Ctrl B", run: toggleExplorer },
          { label: "Toggle Editor", hint: "Ctrl E", run: toggleEditor },
          {
            label: "Toggle Terminal",
            hint: "Ctrl `",
            run: () => toggleTerminal(),
          },
        ]
      : []),
    { label: "Model Servers", hint: "Ctrl ,", run: openSettings },
    { label: "Show Logs", run: () => void desktop.showLogs() },
    { label: "Home", run: () => desktop.activate(null) },
    ...state.projects.map((p) => ({
      label: `Switch to ${p.name}`,
      hint: p.path,
      run: () => desktop.activate(p.id),
    })),
    ...recent
      .filter((r) => r.exists && !state.projects.some((p) => p.path === r.path))
      .map((r) => ({
        label: `Open ${r.name}`,
        hint: r.path,
        run: () => desktop.openRecent(r.path),
      })),
  ];
}

function renderPalette() {
  const query = byId<HTMLInputElement>("palette-input").value.toLowerCase();
  const matches = paletteCommands.filter((c) =>
    `${c.label} ${c.hint ?? ""}`.toLowerCase().includes(query),
  );
  paletteIndex = Math.min(paletteIndex, Math.max(0, matches.length - 1));
  byId("palette-list").replaceChildren(
    ...matches.map((command, index) => {
      const item = element("li", index === paletteIndex ? "selected" : "");
      item.setAttribute("role", "option");
      item.append(
        element("span", "", command.label),
        element("span", "hint", command.hint ?? ""),
      );
      item.onmousemove = () => {
        if (paletteIndex !== index) {
          paletteIndex = index;
          renderPalette();
        }
      };
      item.onclick = () => runCommand(command);
      return item;
    }),
  );
  return matches;
}

function runCommand(command: Command) {
  closeOverlays();
  void command.run();
}

async function openPalette() {
  paletteCommands = await commandsFor();
  paletteIndex = 0;
  const input = byId<HTMLInputElement>("palette-input");
  input.value = "";
  setOverlay(byId("palette"));
  renderPalette();
  input.focus();
}

function wirePalette() {
  const input = byId<HTMLInputElement>("palette-input");
  input.oninput = () => {
    paletteIndex = 0;
    renderPalette();
  };
  input.onkeydown = (event) => {
    const matches = renderPalette();
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      paletteIndex =
        (paletteIndex + step + matches.length) % Math.max(1, matches.length);
      renderPalette();
    } else if (event.key === "Enter" && matches[paletteIndex]) {
      runCommand(matches[paletteIndex]);
    }
  };
}

function runShortcut(command: string) {
  const inProject = !!activeProjectId;
  const actions: Record<string, () => unknown> = {
    "open-folder": () => desktop.openFolder(),
    palette: openPalette,
    settings: openSettings,
    "new-chat": () => inProject && chatCommand("newSession"),
    history: () =>
      inProject &&
      chatCommand("navigateTo", { path: "/history", toggle: true }),
    "toggle-explorer": () => inProject && toggleExplorer(),
    "toggle-editor": () => inProject && toggleEditor(),
    "toggle-terminal": () => inProject && toggleTerminal(),
  };
  void actions[command]?.();
}

async function init() {
  wireSettings();
  wirePalette();
  wireShellPanel();
  byId("home").onclick = () => void desktop.activate(null);
  byId("welcome-open").onclick = () => void desktop.openFolder();
  byId("welcome-settings").onclick = () => void openSettings();
  byId("refresh").onclick = () => void renderDir(".", tree, 0);
  for (const overlay of overlays) {
    overlay.onclick = (event) => {
      if (event.target === overlay) {
        closeOverlays();
      }
    };
  }
  document
    .querySelectorAll<HTMLElement>(".close-overlay")
    .forEach((button) => (button.onclick = closeOverlays));
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && overlays.some((o) => !o.hidden)) {
      closeOverlays();
    }
  });

  const settleReview = (accept: boolean) => {
    if (!review) {
      return;
    }
    desktop.settleDiff(accept, {
      streamId: review.streamId,
      txId: review.txId,
      workspaceId: review.workspaceId ?? activeProjectId ?? undefined,
      engineGeneration: review.engineGeneration,
    });
  };
  byId("accept").onclick = () => settleReview(true);
  byId("reject").onclick = () => settleReview(false);

  desktop.onOpenFile((path) => void openFile(path));
  desktop.onModelState((state) => {
    modelState = state;
    void renderChatModels(state.roles.chat);
    renderSettingsState();
  });
  wireSettingsPage();
  byId("models-add").onclick = () => void openSettings(true);
  const menubar = byId("menubar");
  if (desktop.platform === "darwin") {
    menubar.hidden = true;
  } else {
    document.body.classList.add("custom-titlebar");
    for (const button of menubar.querySelectorAll("button")) {
      button.setAttribute("aria-haspopup", "menu");
      button.setAttribute("aria-expanded", "false");
      button.onclick = () => {
        for (const other of menubar.querySelectorAll("button")) {
          other.setAttribute("aria-expanded", String(other === button));
        }
        const rect = button.getBoundingClientRect();
        desktop.popupMenu(button.textContent ?? "", rect.left, rect.bottom);
        window.setTimeout(
          () => button.setAttribute("aria-expanded", "false"),
          300,
        );
      };
    }
  }
  desktop.onApplyState((state) => {
    if (state.workspaceId && state.workspaceId !== activeProjectId) {
      return; // another project's edit; it replays on activate
    }
    if (state.status === "done") {
      showReview(state);
    } else if (state.status === "closed") {
      void closeReview(state);
    }
  });
  desktop.onCommand(runShortcut);
  desktop.onProjects((state) => {
    renderProjectTabs(state);
    void switchProject(state);
  });

  new ResizeObserver(syncChatBounds).observe(byId("chat-slot"));
  const state = await desktop.projects();
  renderProjectTabs(state);
  activeProjectId = "";
  await switchProject(state);
  syncChatBounds();
  setInterval(() => void refreshOllama(), 15000);
}

void init();
