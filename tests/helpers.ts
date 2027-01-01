import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, vi } from 'vitest';
import type { ProjectInput, Task, TaskStatus } from '../src/shared/types.ts';
import { FakeProvider } from '../src/server/providers/fake.ts';
import type { Provider, ProviderEvent, ProviderMap, StartOptions } from '../src/server/providers/types.ts';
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

/** A stand-in for an agent's command that records how it was called, then runs `body`. */
export function stubCli(body: string) {
  const dir = tempDir();
  const file = join(dir, 'agent');
  writeFileSync(file, `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
const input = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(join(dir, 'calls'))}, JSON.stringify({ args, input, cwd: process.cwd() }) + '\\n');
const print = (m) => console.log(JSON.stringify(m));
${body}`);
  chmodSync(file, 0o755);
  const calls = () => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { file, dir, calls };
}

/** Runs a provider to the end and returns everything it reported. */
export async function collect(provider: Provider, options: Partial<StartOptions> & { cwd: string }) {
  const events: ProviderEvent[] = [];
  for await (const e of provider.start({ prompt: 'p', sessionId: null, sessionUsage: {}, ...options }).events) events.push(e);
  return events;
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
      allowedProviders: ['fake'], defaultProvider: 'fake', autoPullRequest: false, ...values,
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
