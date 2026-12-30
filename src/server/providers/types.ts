import type { LogKind, ProviderId, Usage } from '../../shared/types.ts';

export interface StartOptions {
  prompt: string;
  /** The task's worktree. */
  cwd: string;
  /** Continue this earlier session instead of starting a new one. */
  sessionId: string | null;
  /** What earlier runs of that session cost, for providers that report a running total. */
  sessionCostUsd: number;
}

export type ProviderEvent =
  | { type: 'process'; pid: number }
  | { type: 'session'; sessionId: string }
  | { type: 'log'; kind: LogKind; text: string }
  | { type: 'usage'; usage: Usage }
  /**
   * No task can use this provider for now: a usage limit, or a missing login.
   * `resetsAt` is in ms, if the provider said.
   */
  | { type: 'unavailable'; message: string; resetsAt?: number }
  /** Always the last event. */
  | { type: 'result'; ok: boolean; message: string };

export interface ProviderRun {
  events: AsyncIterable<ProviderEvent>;
  /** Stops the agent. `events` ends once it has actually stopped. */
  cancel(): void;
}

export interface Provider {
  id: ProviderId;
  label: string;
  start(options: StartOptions): ProviderRun;
}

export type ProviderMap = Map<ProviderId, Provider>;
