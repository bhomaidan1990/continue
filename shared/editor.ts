export interface Entry {
  name: string;
  isDir: boolean;
}

export interface ApplyState {
  streamId: string;
  sessionId?: string;
  restored?: boolean;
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

export interface ProjectInfo {
  id: string;
  path: string;
  name: string;
}

export interface ReviewState {
  sessionId: string;
  txIds: string[];
}

export interface ProjectState {
  activeId: string | null;
  reviewState?: ReviewState;
  projects: ProjectInfo[];
}

export type SshConnection =
  | { mode: "existing"; localPort: number }
  | {
      mode: "managed";
      host: string;
      user?: string;
      sshPort?: number;
      remotePort: number;
      localPort?: number;
      autoConnect: boolean;
      startOllama?: boolean;
    };

export interface SshStatus {
  state: "connecting" | "connected" | "offline" | "failed" | "disconnected";
  port?: number;
  detail: string;
}

export interface ProviderInfo {
  id: string;
  provider: string;
  title: string;
  models: string[];
  apiBase?: string;
  hasKey: boolean;
  ssh?: SshConnection;
  sshStatus?: SshStatus;
}

export interface PlaintextSecretInfo {
  id: string;
  source: string;
  label: string;
  secretName: string;
  secretRef: string;
  hasKey: boolean;
  replacesExisting: boolean;
}

export interface SettingsInfo {
  ollamaUrl: string;
  managesConfig: boolean;
  configPath: string;
  canStoreKeys: boolean;
  providers: ProviderInfo[];
}

export interface ChatModel {
  title: string;
  provider: string;
  apiBase?: string;
}

export interface ChatModels {
  models: ChatModel[];
  selected: string | null;
}

export interface ModelState {
  roles: Record<string, ChatModels>;
  autoCompact: { enabled: boolean; thresholdPercent: number };
  profiles: { id: string; title: string }[];
  selectedProfileId: string | null;
}

export interface ShellOutcome {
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

export interface Desktop {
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
      sessionId: string;
      txId: string;
      workspaceId: string;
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
  toggleTheme(): Promise<void>;
  setOllama(url: string): Promise<void>;
  saveProvider(
    provider: unknown,
  ): Promise<{ hasKey: boolean; persisted: boolean; warning?: string }>;
  removeProvider(id: string): Promise<{ removed: boolean; hasKey: boolean }>;
  testProvider(id: string): Promise<{ ok: boolean; detail: string }>;
  setSshConnected(id: string, connected: boolean): Promise<void>;
  onSshStatus(handler: () => void): void;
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
  onOpenFile(
    handler: (file: { filepath: string; txId?: string }) => void,
  ): void;
  onApplyState(handler: (state: ApplyState) => void): void;
  onModelState(handler: (state: ModelState) => void): void;
  readConfig(): Promise<{ path: string; text: string }>;
  writeConfig(text: string): Promise<{ ok: boolean; error?: string }>;
  platform: string;
  popupMenu(label: string, x: number, y: number): void;
}
