const dark = {
  background: "#0f1115",
  chrome: "#0c0e12",
  surface: "#151920",
  card: "#12151b",
  raised: "#1b2029",
  border: "#262c38",
  text: "#e6e9ef",
  menuText: "#b6bccb",
  muted: "#8b93a7",
  accent: "#7c8cff",
  accentHover: "#95a2ff",
  onAccent: "#0b0d12",
  selected: "#232a3a",
  success: "#3ecf8e",
  warning: "#f5b74f",
  error: "#f26d6d",
};

type Palette = typeof dark;

export const palettes: Record<"dark" | "light", Palette> = {
  dark,
  light: {
    background: "#f6f7fb",
    chrome: "#eceef4",
    surface: "#ffffff",
    card: "#fbfbfd",
    raised: "#eef0f6",
    border: "#d9dde7",
    text: "#1b1f2a",
    menuText: "#4a5163",
    muted: "#5d6578",
    accent: "#5b6cf0",
    accentHover: "#4a5ae0",
    onAccent: "#ffffff",
    selected: "#e3e7f7",
    success: "#1f9d63",
    warning: "#b7791f",
    error: "#d64545",
  },
};

function themeCss(p: Palette) {
  const variables: Record<string, string> = {
    "font-family":
      "Inter, 'Segoe UI', system-ui, -apple-system, Ubuntu, sans-serif",
    "font-size": "13px",
    "editor-font-family":
      "'JetBrains Mono', 'Fira Code', 'Cascadia Code', ui-monospace, monospace",
    "editor-font-size": "13px",
    "editor-background": p.background,
    "editor-foreground": p.text,
    "sideBar-background": p.background,
    "sideBar-foreground": p.text,
    "sideBar-border": p.border,
    "panel-background": p.surface,
    "panel-foreground": p.text,
    "panel-border": p.border,
    border: p.border,
    focusBorder: p.accent,
    foreground: p.text,
    descriptionForeground: p.muted,
    "input-background": p.surface,
    "input-foreground": p.text,
    "input-border": p.border,
    "input-placeholderForeground": p.muted,
    "button-background": p.accent,
    "button-foreground": p.onAccent,
    "button-hoverBackground": p.accentHover,
    "button-secondaryBackground": p.raised,
    "button-secondaryForeground": p.text,
    "button-secondaryHoverBackground": p.border,
    "badge-background": p.raised,
    "badge-foreground": p.text,
    "list-activeSelectionBackground": p.selected,
    "list-activeSelectionForeground": p.text,
    "list-hoverBackground": p.raised,
    "list-deemphasizedForeground": p.muted,
    "list-errorForeground": p.error,
    "list-warningForeground": p.warning,
    "textLink-foreground": p.accentHover,
    "textCodeBlock-background": p.surface,
    "editorError-foreground": p.error,
    "editorWarning-foreground": p.warning,
    "editor-findMatchBackground": "#7c8cff55",
    "editor-findMatchHighlightBackground": "#7c8cff33",
    "charts-blue": p.accent,
    "charts-green": p.success,
    "testing-iconPassed": p.success,
    "terminal-ansiGreen": p.success,
    "gitDecoration-addedResourceForeground": p.success,
    "notebookStatusRunningIcon-foreground": p.accent,
    "notebookStatusSuccessIcon-foreground": p.success,
    "commandCenter-background": p.surface,
    "commandCenter-foreground": p.text,
    "commandCenter-activeBorder": p.accent,
    "commandCenter-inactiveBorder": p.border,
    "tab-activeBorderTop": p.accent,
    "tree-tableOddRowsBackground": p.surface,
  };

  const polish = `
* { transition: background-color 0.15s, border-color 0.15s, color 0.15s, box-shadow 0.15s; }
body { -webkit-font-smoothing: antialiased; letter-spacing: 0.1px; }

button { border-radius: 8px; }
button:focus-visible { outline: 2px solid ${p.accent}; outline-offset: 1px; }
button svg[stroke] { stroke-width: 1.8; }

[role="listbox"], [role="menu"], [role="dialog"] .bg-vsc-input-background {
  background: ${p.raised} !important;
  border: 1px solid ${p.border} !important;
  border-radius: 12px !important;
  padding: 5px !important;
  box-shadow: 0 18px 40px -12px #000c, 0 0 0 1px #ffffff08 inset !important;
}
[role="option"], [role="menuitem"] {
  border-radius: 8px !important;
  padding: 7px 10px !important;
  margin: 1px 0;
  gap: 8px;
}
[role="option"]:hover, [role="option"][data-headlessui-state~="active"], [role="option"][data-focus], [role="menuitem"]:hover {
  background: #7c8cff1f !important;
  color: ${p.text} !important;
}
[role="option"][aria-selected="true"], [role="option"][data-selected] {
  background: #7c8cff14 !important;
}
[role="option"] svg, [role="menuitem"] svg { width: 15px !important; height: 15px !important; flex-shrink: 0; }

div.cursor-text:has(.ProseMirror) {
  background: ${p.surface} !important;
  border: 1px solid ${p.border} !important;
  border-radius: 16px !important;
  box-shadow: 0 8px 28px -14px #000a;
}
div.cursor-text:has(.ProseMirror):focus-within {
  border-color: #7c8cff99 !important;
  box-shadow: 0 0 0 3px #7c8cff26, 0 10px 32px -14px #7c8cff55;
}
.ProseMirror { font-size: 14px; line-height: 1.55; min-height: 48px; }
div.cursor-text:has(.ProseMirror) svg { width: 16px !important; height: 16px !important; }
div.cursor-text:has(.ProseMirror) button:not([data-testid="submit-input-button"]):hover { background: ${p.raised} !important; color: ${p.text} !important; }

[data-testid="mode-select-button"], [data-testid="model-select-button"], [data-testid="assistant-select-button"] {
  background: ${p.raised} !important;
  border: 1px solid ${p.border} !important;
  border-radius: 999px !important;
  padding: 3px 10px !important;
  color: ${p.text} !important;
  font-size: 12px !important;
  gap: 6px !important;
}
[data-testid="mode-select-button"]:hover, [data-testid="model-select-button"]:hover, [data-testid="assistant-select-button"]:hover {
  border-color: #7c8cff88 !important;
  background: #7c8cff14 !important;
}
[data-testid="mode-select-button"] svg, [data-testid="model-select-button"] svg { width: 13px !important; height: 13px !important; }

[data-testid="submit-input-button"] {
  background: ${p.accent} !important;
  color: ${p.onAccent} !important;
  font-weight: 600;
}
[data-testid="submit-input-button"]:not([aria-label="Send"]) {
  border-radius: 9px !important;
  padding: 4px 10px !important;
}
[data-testid="chat-main"] { background: ${p.card}; }
[data-testid="chat-main"] .thread-message, [data-testid="chat-main"] .thread-message > div, [data-testid="chat-main"] .thread-message .bg-background { background: transparent !important; }
[data-testid="user-bubble"] .ProseMirror { min-height: 0; }
[data-testid="user-bubble"] div:has(> .ProseMirror), [data-testid="user-bubble"] .cursor-pointer:has(.ProseMirror) {
  background: ${p.raised} !important;
}
[data-testid="submit-input-button"]:hover { filter: brightness(1.1); }

[role="tablist"] {
  background: ${p.background} !important;
  border-bottom: 1px solid ${p.border} !important;
  padding: 6px 8px 0;
  gap: 4px;
}
[role="tab"] {
  border: 1px solid transparent !important;
  border-bottom: none !important;
  border-radius: 9px 9px 0 0 !important;
  color: ${p.muted};
}
[role="tab"][aria-selected="true"] {
  background: ${p.surface} !important;
  border-color: ${p.border} !important;
  color: ${p.text};
  box-shadow: inset 0 2px 0 ${p.accent};
}
[role="tab"]:hover { color: ${p.text}; }

table td { border-radius: 10px; }
tr:hover td { background: ${p.raised}; }
td span.font-semibold { font-weight: 500 !important; font-size: 13px !important; }
input[type="text"], input:not([type]), textarea {
  border-radius: 10px !important;
  border: 1px solid ${p.border} !important;
  background: ${p.surface} !important;
}
input:focus, textarea:focus { border-color: #7c8cff99 !important; box-shadow: 0 0 0 3px #7c8cff22; outline: none; }

[role="tooltip"], .react-tooltip {
  background: ${p.raised} !important;
  color: ${p.text} !important;
  border: 1px solid ${p.border} !important;
  border-radius: 8px !important;
  box-shadow: 0 10px 24px -10px #000c !important;
  font-size: 12px !important;
  padding: 5px 9px !important;
}

pre, code { border-radius: 10px; }
a { text-decoration-color: #7c8cff66; text-underline-offset: 2px; }
aside[class*="4xl:flex"] { display: none !important; }
`;

  return `
:root {
${Object.entries(variables)
  .map(([name, value]) => `  --vscode-${name}: ${value};`)
  .join("\n")}
}
body { font-family: var(--vscode-font-family); }
::-webkit-scrollbar { width: 10px; height: 10px; }
::-webkit-scrollbar-thumb { background: ${p.border}; border-radius: 8px; border: 2px solid transparent; background-clip: padding-box; }
::-webkit-scrollbar-track { background: transparent; }
${polish}`;
}

export const guiTheme = `${themeCss(palettes.dark)}
@media (prefers-color-scheme: light) {
${themeCss(palettes.light)}
}`;
