import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, vi } from 'vitest';
import type { ProjectInput, Task, TaskStatus } from '../src/shared/types.ts';
import { FakeProvider } from '../src/server/providers/fake.ts';
import type { Provider, ProviderMap } from '../src/server/providers/types.ts';
import { Scheduler } from '../src/server/scheduler.ts';
import { Store, type NewTask } from '../src/server/store.ts';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

export function tempDir() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-queue-test-')));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export function makeRepo(dir: string, name = 'repo') {
  const repo = join(dir, name);
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(repo, 'README.md'), 'hello\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'first');
  return repo;
}

export class Harness {
  dir = tempDir();
  store = new Store(join(this.dir, 'queue.db'));
  providers: ProviderMap;
  scheduler: Scheduler;
  private open = true;

  constructor(providers: Provider[] = [new FakeProvider(5)]) {
    this.providers = new Map(providers.map((p) => [p.id, p]));
    this.scheduler = this.newScheduler();
    cleanups.push(() => this.stop());
  }

  private newScheduler() {
    return new Scheduler(this.store, this.providers, join(this.dir, 'worktrees'));
  }

  async stop() {
    if (!this.open) return;
    this.open = false;
    await this.scheduler.shutdown();
    this.store.close();
  }

  /** Reopens the same database, as a restarted server would. */
  async restart(betweenServers?: (store: Store) => void) {
    await this.stop();
    this.store = new Store(join(this.dir, 'queue.db'));
    this.open = true;
    betweenServers?.(this.store);
    this.scheduler = this.newScheduler();
    await this.scheduler.start();
  }

  project(values: Partial<ProjectInput> = {}) {
    const name = values.name ?? 'repo';
    return this.store.createProject({
      name, repoPath: values.repoPath ?? makeRepo(this.dir, name), baseBranch: 'main', setupCommand: '', checkCommand: '',
      allowedProviders: ['fake'], defaultProvider: 'fake', ...values,
    });
  }

  task(projectId: number, values: Partial<NewTask> = {}) {
    return this.store.createTask({
      projectId, title: 'A task', prompt: 'Do it', provider: 'fake', dependsOn: null,
      independent: false, priority: 0, timeLimitMinutes: 5, ...values,
    });
  }

  async until(id: number, status: TaskStatus): Promise<Task> {
    return vi.waitFor(() => {
      const task = this.store.getTask(id)!;
      if (task.status !== status) throw new Error(`Task ${id} is ${task.status} (${task.statusReason}), not ${status}`);
      return task;
    }, { timeout: 10_000, interval: 10 });
  }
}
