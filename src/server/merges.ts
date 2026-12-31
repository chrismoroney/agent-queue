import type { Project, Task } from '../shared/types.ts';
import * as git from './git.ts';
import type { Store } from './store.ts';

const EVERY_MS = 60_000;
const MIN_GAP_MS = 10_000;
const DAY_MS = 24 * 60 * 60_000;

/** Notices when task branches have been merged. It only looks: the user does the merging. */
export class MergeWatcher {
  private timer: NodeJS.Timeout | undefined;
  private current: Promise<string[]> = Promise.resolve([]);
  private lastLook = 0;
  /** What went wrong the last time, for the board. */
  problems: string[] = [];

  constructor(private store: Store) {}

  start() {
    this.timer = setInterval(() => void this.check(false), EVERY_MS);
    this.look();
  }

  async stop() {
    clearInterval(this.timer);
    await this.current;
  }

  /** Looks now, unless it has only just done so. For when the user comes back to the page. */
  look() {
    if (Date.now() - this.lastLook >= MIN_GAP_MS) void this.check(false);
  }

  /**
   * Looks for merges on this computer and on GitHub, and returns any problems. Unless
   * `everywhere`, it only contacts GitHub for projects with a branch that was pushed.
   */
  check(everywhere: boolean): Promise<string[]> {
    this.lastLook = Date.now();
    this.current = this.current.then(() => this.run(everywhere)).catch((error: Error) => [error.message]).then((problems) => {
      if (problems.join() !== this.problems.join()) {
        this.problems = problems;
        this.store.emit('change');
      }
      return problems;
    });
    return this.current;
  }

  private async run(everywhere: boolean): Promise<string[]> {
    const waiting = this.store.listTasks().filter(mayBeMerged);
    const problems = await Promise.all(this.store.listProjects().map(async (project) => {
      const tasks = waiting.filter((t) => t.projectId === project.id);
      if (!tasks.length) return '';
      return this.checkProject(project, tasks, everywhere).catch((error: Error) => error.message)
        .then((problem) => problem && `${project.name}: ${problem}`);
    }));
    return problems.filter(Boolean);
  }

  /** Returns what went wrong, or ''. */
  private async checkProject(project: Project, tasks: Task[], everywhere: boolean): Promise<string> {
    const repo = project.repoPath;
    // Tasks are often archived right after the merge. Later, they are not worth contacting GitHub for,
    // since some were archived because they will never be merged.
    const recent = tasks.filter((t) => t.archivedAt === null || t.archivedAt > Date.now() - DAY_MS);
    const pushed = await Promise.all(recent.map(async (t) => t.pushedAt !== null || git.wasPushed(repo, t.branch!)));
    let problem = '';
    if ((everywhere || pushed.includes(true)) && (await git.originUrls(repo)).length) {
      // Merges on this computer still count when GitHub cannot be reached.
      await git.fetchBranch(repo, project.baseBranch).catch((error: Error) => { problem = error.message; });
    }
    const bases = await git.baseTips(repo, project.baseBranch);
    for (const task of tasks) {
      if (!(await this.isMerged(repo, task, bases))) continue;
      // The task may have been retried in the meantime.
      const now = this.store.getTask(task.id)!;
      if (mayBeMerged(now) && now.branch === task.branch) this.store.markTask(task.id, { mergedAt: Date.now() });
    }
    return problem;
  }

  private async isMerged(repo: string, task: Task, bases: string[]) {
    const tips = await git.taskTips(repo, task.branch!);
    // A branch with no changes of its own is not worth calling merged.
    if (!tips.length || tips[0] === task.baseCommit) return false;
    for (const tip of tips) {
      for (const base of bases) if (await git.isMerged(repo, tip, base)) return true;
    }
    return false;
  }
}

const mayBeMerged = (t: Task) =>
  t.branch !== null && t.mergedAt === null && ['done', 'failed', 'needs_me'].includes(t.status);
