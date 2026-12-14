import * as monaco from "monaco-editor";

import "./workbench.css";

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
}

interface Desktop {
  info(): Promise<{
    path: string;
    name: string;
    branch: string;
    ollamaModels: number | null;
  }>;
  list(dir: string): Promise<Entry[]>;
  read(path: string): Promise<string>;
  write(path: string, content: string): Promise<void>;
  layout(rect: { x: number; y: number; width: number; height: number }): void;
  settleDiff(accept: boolean, streamId: string): void;
  onOpenFile(handler: (path: string) => void): void;
  onApplyState(handler: (state: ApplyState) => void): void;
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
const tabs: Tab[] = [];
let workspacePath = "";
let activeTab: Tab | undefined;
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

function showReview(state: ApplyState) {
  review = state;
  const path = toRelative(state.filepath ?? "");
  editor?.dispose();
  editor = undefined;
  diffEditor?.dispose();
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
  byId("review-file").textContent = path;
  byId("review-stats").replaceChildren();
  diffEditor.onDidUpdateDiff(() =>
    renderStats(diffEditor?.getLineChanges() ?? []),
  );
  reviewBar.hidden = false;
  setEditorVisible(true);
  renderTabs();
}

async function closeReview(state: ApplyState) {
  if (review?.streamId !== state.streamId) {
    return;
  }
  const models = diffEditor?.getModel();
  diffEditor?.dispose();
  models?.original.dispose();
  models?.modified.dispose();
  diffEditor = undefined;
  review = undefined;
  reviewBar.hidden = true;
  const path = toRelative(state.filepath ?? "");
  const open = tabs.find((tab) => tab.path === path);
  if (open) {
    open.model.setValue(await desktop.read(path));
    open.savedVersion = open.model.getAlternativeVersionId();
  }
  if (activeTab) {
    activate(activeTab);
  }
  renderTabs();
}

const chevronIcon = '<svg viewBox="0 0 16 16"><path d="M6 4l4 4-4 4" /></svg>';
const folderIcon =
  '<svg viewBox="0 0 16 16"><path d="M1.75 4.25a1 1 0 0 1 1-1h3.2l1.5 1.5h5.8a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1z" /></svg>';
const fileIcon =
  '<svg viewBox="0 0 16 16"><path d="M4 1.75h5.25L12.5 5v9.25H4z" /><path d="M9.25 1.75V5h3.25" /></svg>';

const extensionColors: Record<string, string> = {
  py: "#5aa9f0",
  ts: "#4f8ff7",
  tsx: "#4f8ff7",
  js: "#f0c94a",
  jsx: "#f0c94a",
  mjs: "#f0c94a",
  cjs: "#f0c94a",
  json: "#e8a64b",
  md: "#8b93a7",
  yaml: "#c678dd",
  yml: "#c678dd",
  rs: "#e07b53",
  go: "#4fc3d8",
  java: "#e06c5a",
  c: "#7f9cf5",
  cpp: "#7f9cf5",
  h: "#a78bfa",
  hpp: "#a78bfa",
  sh: "#3ecf8e",
  css: "#56b6f2",
  html: "#ef7f53",
  toml: "#b0b7c6",
  lock: "#5b6273",
};

function colorFor(name: string) {
  return extensionColors[name.split(".").pop()!.toLowerCase()] ?? "#9aa3b5";
}

async function renderDir(dir: string, container: HTMLElement, depth: number) {
  const entries = await desktop.list(dir);
  container.replaceChildren(
    ...entries.map((entry) => {
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      const wrapper = document.createElement("div");
      const node = document.createElement("div");
      node.className = "node";
      node.style.paddingLeft = `${8 + depth * 14}px`;
      node.dataset.path = path;
      const twisty = document.createElement("span");
      twisty.className = "twisty";
      twisty.innerHTML = entry.isDir ? chevronIcon : "";
      const icon = document.createElement("span");
      icon.className = "icon";
      icon.innerHTML = entry.isDir ? folderIcon : fileIcon;
      icon.style.color = entry.isDir ? "#c9a86a" : colorFor(entry.name);
      const label = document.createElement("span");
      label.className = "label";
      label.textContent = entry.name;
      node.append(twisty, icon, label);
      wrapper.append(node);
      if (entry.isDir) {
        const children = document.createElement("div");
        children.hidden = true;
        wrapper.append(children);
        node.onclick = async () => {
          const opening = children.hidden;
          node.classList.toggle("open", opening);
          children.hidden = !opening;
          if (opening) {
            await renderDir(path, children, depth + 1);
          }
        };
      } else {
        node.onclick = () => void openFile(path);
      }
      return wrapper;
    }),
  );
}

async function init() {
  const info = await desktop.info();
  workspacePath = info.path;
  document.title = `${info.name} - Continue`;
  byId("workspace-name").textContent = info.name;
  const branch = byId("branch");
  branch.hidden = !info.branch;
  branch.textContent = info.branch;
  const ollama = byId("ollama");
  ollama.className = `chip ${info.ollamaModels === null ? "off" : "ok"}`;
  ollama.innerHTML = `<span class="dot"></span>${
    info.ollamaModels === null
      ? "Ollama offline"
      : `Ollama - ${info.ollamaModels} model${info.ollamaModels === 1 ? "" : "s"}`
  }`;

  const tree = byId("tree");
  await renderDir("", tree, 0);
  byId("refresh").onclick = () => void renderDir("", tree, 0);

  const toggleExplorer = () => {
    app.classList.toggle("no-explorer");
    syncChatBounds();
  };
  const toggleEditor = () =>
    setEditorVisible(app.classList.contains("no-editor"));
  byId("toggle-explorer").onclick = toggleExplorer;
  byId("toggle-editor").onclick = toggleEditor;
  window.addEventListener("keydown", (event) => {
    if (!(event.ctrlKey || event.metaKey)) {
      return;
    }
    if (event.key === "b") {
      event.preventDefault();
      toggleExplorer();
    } else if (event.key === "e") {
      event.preventDefault();
      toggleEditor();
    }
  });

  byId("accept").onclick = () =>
    review && desktop.settleDiff(true, review.streamId);
  byId("reject").onclick = () =>
    review && desktop.settleDiff(false, review.streamId);

  desktop.onOpenFile((path) => void openFile(path));
  desktop.onApplyState((state) => {
    if (state.status === "done") {
      showReview(state);
    } else if (state.status === "closed") {
      void closeReview(state);
    }
  });

  new ResizeObserver(syncChatBounds).observe(byId("chat-slot"));
  syncChatBounds();
}

void init();
