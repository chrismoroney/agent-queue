import type { Project, Task } from '../shared/types.ts';
import * as git from './git.ts';
import type { Store } from './store.ts';

const EVERY_MS = 5 * 60_000;

/** Notices when task branches have been merged. It only looks: the user does the merging. */
export class MergeWatcher {
  private timer: NodeJS.Timeout | undefined;
  private current: Promise<string[]> = Promise.resolve([]);

  constructor(private store: Store) {}

  start() {
    const look = () => void this.check(false);
    this.timer = setInterval(look, EVERY_MS);
    look();
  }

  async stop() {
    clearInterval(this.timer);
    await this.current;
  }

  /**
   * Looks for merges on this computer and on GitHub, and returns any problems. Unless
   * `everywhere`, it only contacts GitHub for projects with a branch that was pushed.
   */
  check(everywhere: boolean): Promise<string[]> {
    this.current = this.current.then(() => this.run(everywhere));
    return this.current;
  }

  private async run(everywhere: boolean): Promise<string[]> {
    const waiting = this.store.listTasks().filter(mayBeMerged);
    const problems: string[] = [];
    for (const project of this.store.listProjects()) {
      const tasks = waiting.filter((t) => t.projectId === project.id);
      if (!tasks.length) continue;
      try {
        await this.checkProject(project, tasks, everywhere, problems);
      } catch (error) {
        problems.push(`${project.name}: ${(error as Error).message}`);
      }
    }
    return problems;
  }

  private async checkProject(project: Project, tasks: Task[], everywhere: boolean, problems: string[]) {
    const repo = project.repoPath;
    const pushed = await Promise.all(tasks.map((t) => git.wasPushed(repo, t.branch!)));
    if ((everywhere || pushed.includes(true)) && (await git.originUrls(repo)).length) {
      // Merges on this computer still count when GitHub cannot be reached.
      await git.fetchBranch(repo, project.baseBranch)
        .catch((error: Error) => problems.push(`${project.name}: ${error.message}`));
    }
    const bases = await git.baseTips(repo, project.baseBranch);
    for (const task of tasks) {
      const tip = await git.branchTip(repo, task.branch!).catch(() => null);
      // A branch with no changes of its own is not worth calling merged.
      if (!tip || tip === task.baseCommit) continue;
      for (const base of bases) {
        if (!(await git.isMerged(repo, tip, base))) continue;
        // The task may have been retried in the meantime.
        const now = this.store.getTask(task.id)!;
        if (mayBeMerged(now) && now.branch === task.branch) this.store.markTask(task.id, { mergedAt: Date.now() });
        break;
      }
    }
  }
}

const mayBeMerged = (t: Task) =>
  t.branch !== null && t.mergedAt === null && t.archivedAt === null && ['done', 'failed', 'needs_me'].includes(t.status);
