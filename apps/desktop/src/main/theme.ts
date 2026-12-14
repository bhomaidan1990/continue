export const palette = {
  background: "#0f1115",
  surface: "#151920",
  raised: "#1b2029",
  border: "#262c38",
  text: "#e6e9ef",
  muted: "#8b93a7",
  accent: "#7c8cff",
  accentHover: "#95a2ff",
  success: "#3ecf8e",
  warning: "#f5b74f",
  error: "#f26d6d",
};

const p = palette;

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
  "button-foreground": "#0b0d12",
  "button-hoverBackground": p.accentHover,
  "button-secondaryBackground": p.raised,
  "button-secondaryForeground": p.text,
  "button-secondaryHoverBackground": p.border,
  "badge-background": p.raised,
  "badge-foreground": p.text,
  "list-activeSelectionBackground": "#232a3a",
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

export const guiTheme = `
:root {
${Object.entries(variables)
  .map(([name, value]) => `  --vscode-${name}: ${value};`)
  .join("\n")}
}
body { font-family: var(--vscode-font-family); }
::-webkit-scrollbar { width: 10px; height: 10px; }
::-webkit-scrollbar-thumb { background: ${p.border}; border-radius: 8px; border: 2px solid transparent; background-clip: padding-box; }
::-webkit-scrollbar-track { background: transparent; }
`;
