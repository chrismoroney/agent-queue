export const PROVIDER_IDS = ['claude', 'codex', 'fake'] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

export const REPEATS = ['daily', 'weekdays', 'weekly'] as const;
export type Repeat = (typeof REPEATS)[number];

/** A suggested task came from an agent, and does nothing until the user approves it. */
export type TaskStatus = 'suggested' | 'queued' | 'running' | 'checking' | 'done' | 'failed' | 'needs_me';

export type RunStatus =
  | 'running'
  | 'checking'
  | 'succeeded'
  | 'check_failed'
  | 'failed'
  | 'cancelled'
  | 'timed_out'
  /** The server stopped while this run was going. */
  | 'interrupted'
  /** The provider hit a usage limit, or has no working login. */
  | 'limited';

export interface Project {
  id: number;
  name: string;
  repoPath: string;
  baseBranch: string;
  setupCommand: string;
  checkCommand: string;
  allowedProviders: ProviderId[];
  defaultProvider: ProviderId;
  /** Push each finished task and open its pull request page without being asked. */
  autoPullRequest: boolean;
}
export type ProjectInput = Omit<Project, 'id'>;
/** A repository that could be added as a project. */
export type FoundProject = Omit<ProjectInput, 'allowedProviders' | 'defaultProvider' | 'autoPullRequest'>;

export interface Task {
  id: number;
  projectId: number;
  title: string;
  prompt: string;
  provider: ProviderId;
  dependsOn: number | null;
  independent: boolean;
  /** Higher runs first. */
  priority: number;
  timeLimitMinutes: number;
  /** It must not start before this time. */
  startAt: number | null;
  /** How often it repeats. Only the next task in a series has this: it moves on when that task starts. */
  repeat: Repeat | null;
  /** The time the series counts from. */
  repeatFrom: number | null;
  status: TaskStatus;
  /** Why the task is in its current status, in words for the user. */
  statusReason: string;
  branch: string | null;
  worktree: string | null;
  /** The commit the task's branch started from. */
  baseCommit: string | null;
  sessionId: string | null;
  setupDone: boolean;
  /** The one automatic retry after a failed check has been used. */
  autoRetried: boolean;
  /** Stopped while checking, so the agent need not run again. */
  resumeAtCheck: boolean;
  /** When its branch was last pushed for a pull request. */
  pushedAt: number | null;
  /** When its branch was first seen to be merged. */
  mergedAt: number | null;
  /** When the user archived it, which takes it off the board. */
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
}

export interface DiffSummary {
  files: number;
  insertions: number;
  deletions: number;
}

export interface Run {
  id: number;
  taskId: number;
  provider: ProviderId;
  status: RunStatus;
  branch: string | null;
  startedAt: number;
  endedAt: number | null;
  diffSummary: DiffSummary | null;
  checkResult: 'passed' | 'failed' | 'skipped' | null;
  checkOutput: string;
  /** The agent's final answer, as Markdown. Empty if it did not finish. */
  output: string;
  usage: Usage | null;
  error: string;
  /** The live child process, kept so a restarted server can stop it. */
  pid: number | null;
  pidStarted: string | null;
}

export type LogKind = 'system' | 'setup' | 'agent' | 'tool' | 'error' | 'check';
export interface LogLine {
  id: number;
  runId: number;
  at: number;
  kind: LogKind;
  text: string;
}

export interface ProviderState {
  id: ProviderId;
  label: string;
  pausedUntil: number | null;
  pauseReason: string;
}

export interface BoardTask extends Task {
  /** For queued tasks: what it is waiting for, or '' if nothing. */
  waitingFor: string;
  /** Without its long texts, since the board is sent on every change. */
  lastRun: Omit<Run, 'output' | 'checkOutput'> | null;
}

export interface BoardState {
  projects: Project[];
  tasks: BoardTask[];
  providers: ProviderState[];
  settings: Settings;
  /** When the summary was last cleared, or 0. */
  summarySince: number;
  /** Whether the app is keeping this computer from going to sleep. */
  keepingAwake: boolean;
  /** What went wrong the last time the app looked for merges, for each project. */
  mergeProblems: string[];
  /** Whether this computer is limited to the listed providers. */
  limited: boolean;
  /** Where the tool is that lets agents suggest tasks. */
  agentTool: string;
}

export interface Settings {
  maxConcurrent: number;
}
