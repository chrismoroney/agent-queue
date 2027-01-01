import type { Repeat, ProviderId, Run, RunStatus, TaskStatus, Usage, Task } from '../shared/types.ts';

export const STATUSES: { id: TaskStatus; label: string }[] = [
  { id: 'suggested', label: 'Suggested' },
  { id: 'queued', label: 'Queued' },
  { id: 'running', label: 'Running' },
  { id: 'checking', label: 'Checking' },
  { id: 'needs_me', label: 'Needs me' },
  { id: 'failed', label: 'Failed' },
  { id: 'done', label: 'Done' },
];
export const statusLabel = (status: TaskStatus) => STATUSES.find((s) => s.id === status)!.label;

export const PROVIDER_LABELS: Record<ProviderId, string> = { claude: 'Claude Code', codex: 'Codex', fake: 'Fake' };

export const RUN_LABELS: Record<RunStatus, string> = {
  running: 'Running', checking: 'Checking', succeeded: 'Succeeded', check_failed: 'Check failed', failed: 'Failed',
  cancelled: 'Cancelled', timed_out: 'Timed out', interrupted: 'Interrupted', limited: 'Provider unavailable',
};

export const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

export const time = (ms: number) =>
  new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/** The start time of a queued task that is still to come, or null. */
export const startsLater = (task: Pick<Task, 'status' | 'startAt'>) =>
  task.status === 'queued' && task.startAt !== null && task.startAt > Date.now() ? task.startAt : null;

export const REPEAT_LABELS: Record<Repeat, string> = { daily: 'Every day', weekdays: 'Every weekday', weekly: 'Every week' };

export const startText = (ms: number) => `Starts ${new Date(ms).toLocaleString(undefined, {
  weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;

/** The value for a date and time field, which is in local time. */
export function toField(ms: number | null) {
  if (ms === null) return '';
  const local = new Date(ms - new Date(ms).getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}
/** The reverse of toField, as the API wants it. */
export const fromField = (value: string) => (value ? new Date(value).toISOString() : null);

export function duration(run: Run, now: number) {
  const seconds = Math.max(0, Math.round(((run.endedAt ?? now) - run.startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m ${seconds % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function usageText(usage: Usage) {
  const parts: string[] = [];
  if (usage.inputTokens !== undefined) parts.push(`${usage.inputTokens.toLocaleString()} tokens in`);
  if (usage.outputTokens !== undefined) parts.push(`${usage.outputTokens.toLocaleString()} out`);
  if (usage.costUsd !== undefined) parts.push(`about $${usage.costUsd.toFixed(2)}`);
  return parts.join(', ');
}
