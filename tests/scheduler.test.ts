import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { processStartTime } from '../src/server/process.ts';
import { FakeProvider } from '../src/server/providers/fake.ts';
import type { Provider, ProviderRun, StartOptions } from '../src/server/providers/types.ts';
import { git, Harness } from './helpers.ts';

/** Records starts and overlaps around the normal fake. */
class RecordingProvider implements Provider {
  readonly id = 'fake';
  readonly label = 'Fake';
  starts: StartOptions[] = [];
  running = 0;
  mostRunning = 0;
  constructor(private inner = new FakeProvider(15)) {}
  get prompts() { return this.starts.map((s) => s.prompt); }
  start(options: StartOptions): ProviderRun {
    this.starts.push(options);
    this.mostRunning = Math.max(this.mostRunning, ++this.running);
    const run = this.inner.start(options);
    const self = this;
    return {
      cancel: () => run.cancel(),
      events: (async function* () { try { yield* run.events; } finally { self.running--; } })(),
    };
  }
}

const NOT_BROKEN = 'test ! -f BROKEN';

describe('running a task', () => {
  it('commits to its own branch and leaves the repo alone', async () => {
    const h = new Harness();
    const p = h.project({ setupCommand: 'echo ready > setup.txt', checkCommand: 'test -f setup.txt && echo fine' });
    const head = git(p.repoPath, 'rev-parse', 'main');
    const t = h.task(p.id, { title: 'Add a thing!' });
    await h.scheduler.start();
    const done = await h.until(t.id, 'done');

    expect(done.branch).toBe(`agent-queue/${t.id}-add-a-thing`);
    expect(git(p.repoPath, 'log', '-1', '--format=%s', done.branch!)).toBe('Add a thing!');
    expect(git(p.repoPath, 'rev-parse', 'main')).toBe(head);
    expect(git(p.repoPath, 'status', '--porcelain')).toBe('');
    const [run] = h.store.listRuns(t.id);
    expect(run).toMatchObject({
      status: 'succeeded', checkResult: 'passed', checkOutput: 'fine\n', branch: done.branch, pid: null,
      diffSummary: { files: 2, insertions: 2, deletions: 0 }, usage: { inputTokens: 1200, outputTokens: 340 },
    });
  });

  it('does not reuse a branch name that already exists', async () => {
    const h = new Harness();
    const p = h.project();
    git(p.repoPath, 'branch', 'agent-queue/1-a-task');
    const t = h.task(p.id);
    await h.scheduler.start();
    expect((await h.until(t.id, 'done')).branch).toBe('agent-queue/1-a-task-2');
  });

  it('fails without starting the agent when setup fails', async () => {
    const provider = new RecordingProvider();
    const h = new Harness([provider]);
    const t = h.task(h.project({ setupCommand: 'echo nope >&2; exit 3' }).id);
    await h.scheduler.start();
    expect((await h.until(t.id, 'failed')).statusReason).toContain('exit code 3');
    expect(provider.starts).toHaveLength(0);
    expect(h.store.listLogs(t.id).map((l) => l.text)).toContain('nope');
  });

  it('needs me when the agent leaves its branch', async () => {
    const h = new Harness();
    const t = h.task(h.project({ setupCommand: 'git checkout -q -b elsewhere' }).id);
    await h.scheduler.start();
    expect((await h.until(t.id, 'needs_me')).statusReason).toContain('elsewhere');
  });

  it('refuses a provider the project no longer allows', async () => {
    const provider = new RecordingProvider();
    const h = new Harness([provider]);
    const t = h.task(h.project({ allowedProviders: ['claude'], defaultProvider: 'claude' }).id);
    await h.scheduler.start();
    await h.until(t.id, 'needs_me');
    expect(provider.starts).toHaveLength(0);
  });
});

describe('ordering', () => {
  it('runs one project in priority order, one at a time', async () => {
    const provider = new RecordingProvider();
    const h = new Harness([provider]);
    const p = h.project();
    h.task(p.id, { prompt: 'first' });
    const last = h.task(p.id, { prompt: 'second' });
    h.task(p.id, { prompt: 'urgent', priority: 5 });
    await h.scheduler.start();
    await h.until(last.id, 'done');
    expect(provider.prompts).toEqual(['urgent', 'first', 'second']);
    expect(provider.mostRunning).toBe(1);
  });

  it('runs projects in parallel, up to the limit', async () => {
    const provider = new RecordingProvider();
    const h = new Harness([provider]);
    const tasks = ['a', 'b', 'c'].map((name) => h.task(h.project({ name }).id));
    await h.scheduler.start();
    for (const t of tasks) await h.until(t.id, 'done');
    expect(provider.mostRunning).toBe(2);
  });

  it('runs independent tasks alongside others in the project', async () => {
    const provider = new RecordingProvider();
    const h = new Harness([provider]);
    const p = h.project();
    const tasks = [h.task(p.id), h.task(p.id, { independent: true })];
    await h.scheduler.start();
    for (const t of tasks) await h.until(t.id, 'done');
    expect(provider.mostRunning).toBe(2);
  });

  it('starts a dependent task from the branch it depends on', async () => {
    const h = new Harness();
    const p = h.project();
    const a = h.task(p.id, { prompt: 'parent work' });
    const b = h.task(p.id, { dependsOn: a.id });
    const c = h.task(p.id);
    await h.scheduler.start();
    const [parent, child, plain] = [await h.until(a.id, 'done'), await h.until(b.id, 'done'), await h.until(c.id, 'done')];
    expect(child.baseCommit).toBe(git(p.repoPath, 'rev-parse', parent.branch!));
    expect(plain.baseCommit).toBe(git(p.repoPath, 'rev-parse', 'main'));
  });

  it('keeps dependents queued after a failure, and runs the rest', async () => {
    const h = new Harness();
    const p = h.project();
    const a = h.task(p.id, { prompt: '[fake:fail]' });
    const b = h.task(p.id, { dependsOn: a.id });
    const c = h.task(p.id);
    await h.scheduler.start();
    await h.until(a.id, 'failed');
    await h.until(c.id, 'done');
    expect(h.store.getTask(b.id)!.status).toBe('queued');
    expect(h.scheduler.waitingFor(h.store.getTask(b.id)!)).toContain(`task ${a.id}`);
  });
});

describe('failed checks', () => {
  it('retries once with the output, in the same session', async () => {
    const provider = new RecordingProvider();
    const h = new Harness([provider]);
    const t = h.task(h.project({ checkCommand: `${NOT_BROKEN} || { echo it is broken; exit 1; }` }).id,
      { prompt: '[fake:broken-once]' });
    await h.scheduler.start();
    await h.until(t.id, 'done');
    expect(h.store.listRuns(t.id).map((r) => r.status)).toEqual(['check_failed', 'succeeded']);
    expect(provider.starts[1]!.prompt).toContain('it is broken');
    expect(provider.starts[1]!.sessionId).toMatch(/^fake:broken-once:/);
  });

  it('needs me after the second failure, and a manual retry carries on', async () => {
    const h = new Harness();
    const t = h.task(h.project({ checkCommand: NOT_BROKEN }).id, { prompt: '[fake:broken]' });
    await h.scheduler.start();
    const stuck = await h.until(t.id, 'needs_me');
    expect(h.store.listRuns(t.id)).toHaveLength(2);

    rmSync(join(stuck.worktree!, 'BROKEN'));
    h.scheduler.retry(t.id, false);
    await vi.waitFor(() => expect(h.store.listRuns(t.id)).toHaveLength(4), { timeout: 5000 });
    expect((await h.until(t.id, 'needs_me')).branch).toBe(stuck.branch);
  });

  it('starts over on a new branch and keeps the old one', async () => {
    const h = new Harness();
    const p = h.project();
    const t = h.task(p.id, { prompt: '[fake:fail]' });
    await h.scheduler.start();
    const first = await h.until(t.id, 'failed');
    h.scheduler.retry(t.id, true);
    await vi.waitFor(() => expect(h.store.listRuns(t.id)).toHaveLength(2));
    const second = await h.until(t.id, 'failed');
    expect(second.branch).not.toBe(first.branch);
    expect(git(p.repoPath, 'branch', '--list', first.branch!)).not.toBe('');
  });
});

describe('stopping', () => {
  it('cancels a running agent and lets the next task start', async () => {
    const h = new Harness();
    const p = h.project();
    const a = h.task(p.id, { prompt: '[fake:slow]' });
    const b = h.task(p.id);
    await h.scheduler.start();
    await vi.waitFor(() => expect(h.store.listLogs(a.id).some((l) => l.kind === 'tool')).toBe(true));
    h.scheduler.cancel(a.id);
    expect((await h.until(a.id, 'failed')).statusReason).toBe('Cancelled.');
    await h.until(b.id, 'done');
  });

  it('stops everything a command started', async () => {
    const h = new Harness();
    const t = h.task(h.project({ setupCommand: 'sleep 300 & echo $! > ../child.pid; wait' }).id);
    await h.scheduler.start();
    const file = join(h.dir, 'worktrees', 'project-1', 'child.pid');
    await vi.waitFor(() => expect(readFileSync(file, 'utf8').trim()).not.toBe(''), { timeout: 5000 });
    h.scheduler.cancel(t.id);
    await h.until(t.id, 'failed');
    expect(await isRunning(Number(readFileSync(file, 'utf8')))).toBe(false);
  });

  it('fails at the time limit but keeps partial work on the branch', async () => {
    const h = new Harness();
    const p = h.project({ setupCommand: 'echo partial > partial.txt' });
    const t = h.task(p.id, { prompt: '[fake:slow]', timeLimitMinutes: 1 / 60 });
    await h.scheduler.start();
    const task = await h.until(t.id, 'failed');
    expect(task.statusReason).toContain('time limit');
    expect(h.store.listRuns(t.id)[0]!.status).toBe('timed_out');
    expect(git(p.repoPath, 'show', `${task.branch}:partial.txt`)).toBe('partial');
  });
});

describe('usage limits', () => {
  it('pauses the provider, requeues the task, and carries on after resuming', async () => {
    const provider = new RecordingProvider();
    const h = new Harness([provider]);
    const p = h.project();
    const a = h.task(p.id, { prompt: '[fake:limit]' });
    const b = h.task(h.project({ name: 'other' }).id);
    h.store.setSettings({ maxConcurrent: 1 });
    await h.scheduler.start();
    await vi.waitFor(() => expect(h.store.getPause('fake')).toBeDefined());
    await h.until(a.id, 'queued');
    expect(h.scheduler.waitingFor(h.store.getTask(b.id)!)).toContain('paused');
    expect(provider.starts).toHaveLength(1);

    h.store.clearPause('fake');
    await vi.waitFor(() => expect(h.scheduler.isActive(a.id)).toBe(false));
    h.scheduler.tick();
    await h.until(a.id, 'done');
    await h.until(b.id, 'done');
    expect(h.store.listRuns(a.id).map((r) => r.status)).toEqual(['limited', 'succeeded']);
  });
});

describe('restarts', () => {
  it('requeues on a clean stop and finishes in the same worktree', async () => {
    const provider = new RecordingProvider(new FakeProvider(100));
    const h = new Harness([provider]);
    const t = h.task(h.project().id);
    await h.scheduler.start();
    await vi.waitFor(() => expect(provider.starts).toHaveLength(1));
    const before = h.store.getTask(t.id)!;
    await h.restart();
    const after = await h.until(t.id, 'done');
    expect(after.branch).toBe(before.branch);
    expect(provider.starts[1]!.cwd).toBe(provider.starts[0]!.cwd);
    expect(h.store.listRuns(t.id).map((r) => r.status)).toEqual(['interrupted', 'succeeded']);
  });

  it('recovers from a crash: stops the leftover agent and clears its git lock', async () => {
    const h = new Harness();
    const p = h.project();
    const t = h.task(p.id, { prompt: '[fake:fail]' });
    await h.scheduler.start();
    const { worktree } = await h.until(t.id, 'failed');
    const orphan = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' });
    const started = await processStartTime(orphan.pid!);
    const lock = git(worktree!, 'rev-parse', '--git-path', 'index.lock');
    writeFileSync(lock, '');

    // Put the database in the state that a killed server leaves.
    await h.restart((store) => {
      store.updateTask(t.id, { status: 'running', sessionId: null, prompt: 'Do it' });
      const run = store.createRun(store.getTask(t.id)!);
      store.updateRun(run.id, { pid: orphan.pid!, pidStarted: started });
    });
    await h.until(t.id, 'done');
    expect(await isRunning(orphan.pid!)).toBe(false);
    expect(existsSync(lock)).toBe(false);
  });

  it('never signals a process that merely has the same pid', async () => {
    const h = new Harness();
    const t = h.task(h.project().id);
    const bystander = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' });
    await h.restart((store) => {
      store.updateTask(t.id, { status: 'running' });
      const run = store.createRun(store.getTask(t.id)!);
      store.updateRun(run.id, { pid: bystander.pid!, pidStarted: 'Thu Jan  1 00:00:00 1970' });
    });
    await h.until(t.id, 'done');
    expect(await isRunning(bystander.pid!)).toBe(true);
    bystander.kill('SIGKILL');
  });

  it('only repeats the check when stopped while checking', async () => {
    const provider = new RecordingProvider();
    const h = new Harness([provider]);
    const flag = join(h.dir, 'go');
    const t = h.task(h.project({ checkCommand: `test -f '${flag}' || sleep 300` }).id);
    await h.scheduler.start();
    await h.until(t.id, 'checking');
    await h.restart(() => writeFileSync(flag, ''));
    expect((await h.until(t.id, 'done')).statusReason).toBe('');
    expect(provider.starts).toHaveLength(1);
  });

  it('gives up on a task that was interrupted three times in a row', async () => {
    const h = new Harness();
    const t = h.task(h.project().id);
    await h.restart((store) => {
      store.updateTask(t.id, { status: 'running' });
      for (let i = 0; i < 3; i++) store.createRun(store.getTask(t.id)!);
    });
    await h.until(t.id, 'needs_me');
  });
});

/** A killed child stays a zombie until its parent notices, so allow a moment. */
async function isRunning(pid: number) {
  for (let i = 0; i < 20; i++) {
    let state = '';
    try {
      state = (await import('node:child_process')).execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    } catch { /* gone */ }
    if (!state || state.startsWith('Z')) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}
