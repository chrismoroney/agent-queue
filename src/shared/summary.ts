import type { BoardState, BoardTask } from './types.ts';

export interface Summary {
  /** Every task that needs the user, however old, so that none is forgotten. */
  needsMe: BoardTask[];
  /** Failed since the summary was last cleared. */
  failed: BoardTask[];
  /** Finished since the summary was last cleared. */
  done: BoardTask[];
  /** Tasks still to come. */
  running: number;
  queued: number;
  /** How many tasks are new since the summary was last cleared. */
  newCount: number;
  /** Clearing up to here covers what is listed, and nothing that finishes later. */
  upTo: number;
}

export function summarize({ tasks: all, summarySince }: Pick<BoardState, 'tasks' | 'summarySince'>): Summary {
  const tasks = all.filter((t) => !t.archivedAt);
  // A task's last update is when it reached its final status.
  const latestFirst = [...tasks].sort((a, b) => b.updatedAt - a.updatedAt);
  const isNew = (task: BoardTask) => task.updatedAt > summarySince;
  const needsMe = latestFirst.filter((t) => t.status === 'needs_me');
  const failed = latestFirst.filter((t) => t.status === 'failed' && isNew(t));
  const done = latestFirst.filter((t) => t.status === 'done' && isNew(t));
  return {
    needsMe, failed, done,
    running: tasks.filter((t) => t.status === 'running' || t.status === 'checking').length,
    queued: tasks.filter((t) => t.status === 'queued').length,
    newCount: needsMe.filter(isNew).length + failed.length + done.length,
    upTo: Math.max(summarySince, ...[...needsMe, ...failed, ...done].map((t) => t.updatedAt)),
  };
}
