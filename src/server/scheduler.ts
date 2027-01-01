import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { LogKind, Project, Repeat, Run, RunStatus, Task, TaskStatus, Usage } from '../shared/types.ts';
import * as git from './git.ts';
import { processStartTime, runProcess, stopOrphan } from './process.ts';
import { nextRepeat } from './repeat.ts';
import type { ProviderMap } from './providers/types.ts';
import type { Store } from './store.ts';

type StopReason = 'cancel' | 'timeout' | 'shutdown';

const DEFAULT_PAUSE_MS = 30 * 60_000;
const MAX_INTERRUPTIONS = 3;
const OUTPUT_TAIL = 8000;

/** Ends an execution with a final or requeued state. */
class Stop extends Error {
  constructor(
    readonly runStatus: RunStatus,
    readonly taskStatus: TaskStatus,
    readonly reason: string,
  ) { super(reason); }
}

export class Scheduler {
  private active = new Map<number, { controller: AbortController; done: Promise<void> }>();
  private repoLocks = new Map<string, Promise<unknown>>();
  private timer: NodeJS.Timeout | undefined;
  private accepting = false;
  private lastTick = Date.now();
  /** Called when a task is done and has changes. Must not throw. */
  onDone: ((taskId: number, runId: number) => Promise<void>) | undefined;

  constructor(
    private store: Store,
    private providers: ProviderMap,
    private worktreeRoot: string,
  ) {}

  async start() {
    await this.recover();
    this.accepting = true;
    // Most starts happen right after an event. The timer catches start times and the end of provider pauses.
    this.timer = setInterval(() => this.tick(), 5000);
    this.tick();
  }

  /** Stops the agents and puts their tasks back in the queue for the next start. */
  async shutdown() {
    this.accepting = false;
    clearInterval(this.timer);
    for (const { controller } of this.active.values()) controller.abort('shutdown' satisfies StopReason);
    await Promise.all([...this.active.values()].map(({ done }) => done));
  }

  /** Cleans up runs that were going when the last server died. */
  private async recover() {
    for (const run of this.store.openRuns()) {
      if (run.pid) await stopOrphan(run.pid, run.pidStarted);
      this.store.addLog(run.taskId, run.id, 'system', 'The server stopped during this run.');
      this.endRun(run.id, 'interrupted');
    }
    for (const task of this.store.listTasks()) {
      if (task.status !== 'running' && task.status !== 'checking') continue;
      this.requeueInterrupted(task);
    }
  }

  private requeueInterrupted(task: Task) {
    // A task that keeps taking the server down with it must not loop forever.
    const recent = this.store.listRuns(task.id).slice(-MAX_INTERRUPTIONS);
    const looping = recent.length === MAX_INTERRUPTIONS && recent.every((r) => r.status === 'interrupted');
    this.store.updateTask(task.id, {
      resumeAtCheck: task.status === 'checking',
      status: looping ? 'needs_me' : 'queued',
      statusReason: looping
        ? `The server stopped during this task ${MAX_INTERRUPTIONS} times in a row.`
        : 'Requeued after the server restarted.',
    });
  }

  /** What a queued task is waiting for, or '' if it could start now. */
  waitingFor(task: Task): string {
    if (task.startAt !== null && task.startAt > Date.now()) return 'Waiting for its start time';
    if (task.dependsOn !== null && this.store.getTask(task.dependsOn)?.status !== 'done') {
      return `Waiting for task ${task.dependsOn} to be done`;
    }
    const pause = this.store.getPause(task.provider);
    if (pause) return `${this.providers.get(task.provider)?.label ?? task.provider} is paused`;
    if (!task.independent) {
      for (const id of this.active.keys()) {
        const other = this.store.getTask(id)!;
        if (other.projectId === task.projectId && !other.independent) return `Waiting for task ${id} to finish`;
      }
    }
    if (this.active.size >= this.store.getSettings().maxConcurrent) return 'Waiting for a free slot';
    return '';
  }

  tick() {
    if (!this.accepting) return;
    const since = this.lastTick;
    const now = this.lastTick = Date.now();
    // listTasks is in priority order, then oldest first.
    const tasks = this.store.listTasks();
    // A task whose time has come may still have to wait for something else, which the board should show.
    if (tasks.some((t) => t.status === 'queued' && t.startAt !== null && t.startAt > since && t.startAt <= now)) {
      this.store.emit('change');
    }
    for (const task of tasks) {
      if (task.status !== 'queued' || this.active.has(task.id) || this.waitingFor(task)) continue;
      this.launch(task);
    }
  }

  cancel(id: number) {
    const running = this.active.get(id);
    if (running) return running.controller.abort('cancel' satisfies StopReason);
    this.store.updateTask(id, { status: 'failed', statusReason: 'Cancelled before it ran.', repeat: null, repeatFrom: null });
  }

  /**
   * Changes when a queued task may start. Null means as soon as possible, which leaves the rest
   * of its series as it was.
   */
  setStart(id: number, startAt: number | null, repeat: Repeat | null) {
    this.store.updateTask(id, { startAt, ...(startAt !== null && { repeat, repeatFrom: repeat && startAt }) });
    this.tick();
  }

  /** Changes whether a queued task may run alongside others in its project. */
  setIndependent(id: number, independent: boolean) {
    this.store.updateTask(id, { independent });
    this.tick();
  }

  /** Queues a finished task again, on its existing branch, or on a new one if `fresh`. */
  retry(id: number, fresh: boolean) {
    this.store.updateTask(id, {
      status: 'queued', statusReason: '', autoRetried: false, resumeAtCheck: false, mergedAt: null, archivedAt: null,
      startAt: null,
      ...(fresh && { pushedAt: null, branch: null, worktree: null, baseCommit: null, sessionId: null, setupDone: false }),
    });
    this.tick();
  }

  /**
   * Takes a finished task off the board and removes its worktree, which can be large.
   * The branch stays, and a retry makes the worktree again. Returns a note for the user
   * if the folder had to stay.
   */
  async archive(task: Task): Promise<string> {
    this.store.markTask(task.id, { archivedAt: Date.now() });
    const { repoPath } = this.store.getProject(task.projectId)!;
    if (!task.worktree || !existsSync(task.worktree)) return '';
    return this.withRepoLock(repoPath, () => git.removeWorktree(repoPath, task.worktree!))
      .then(() => '', (error: Error) => `Archived, but its worktree stays at ${task.worktree}. ${error.message}`);
  }

  isActive(id: number) { return this.active.has(id); }

  private launch(task: Task) {
    if (task.repeat && task.repeatFrom !== null) {
      this.store.addNextInSeries(task, nextRepeat(task.repeat, task.repeatFrom, Date.now()));
    }
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort('timeout' satisfies StopReason), task.timeLimitMinutes * 60_000);
    this.store.updateTask(task.id, {
      status: task.resumeAtCheck ? 'checking' : 'running', statusReason: '',
    });
    const done = this.execute(task.id, controller.signal)
      .catch((error) => {
        console.error(`Task ${task.id}:`, error);
        this.store.updateTask(task.id, { status: 'failed', statusReason: `Internal error: ${error.message}` });
      })
      .finally(() => {
        clearTimeout(timer);
        this.active.delete(task.id);
        this.store.emit('change');
        this.tick();
      });
    this.active.set(task.id, { controller, done });
  }

  private async execute(taskId: number, signal: AbortSignal) {
    let task = this.store.getTask(taskId)!;
    const project = this.store.getProject(task.projectId)!;
    const history = this.store.listRuns(taskId);
    let run = this.store.createRun(task);
    const log = (kind: LogKind, text: string) => this.store.addLog(taskId, run.id, kind, text);

    try {
      // Checked here as well as in the API, because the project may have changed since.
      if (!project.allowedProviders.includes(task.provider)) {
        throw new Stop('failed', 'needs_me', `${project.name} no longer allows this provider.`);
      }
      if (!this.providers.has(task.provider)) {
        throw new Stop('failed', 'needs_me', `The ${task.provider} provider is turned off on this computer.`);
      }
      task = await this.prepareBranch(task, project, run);
      this.checkSignal(signal);
      if (!task.setupDone) {
        if (project.setupCommand) await this.setup(project, task, run, signal);
        task = this.store.updateTask(taskId, { setupDone: true });
      }

      let prompt = nextPrompt(task, history);
      let skipAgent = task.resumeAtCheck;
      for (;;) {
        if (!skipAgent) {
          await this.runAgent(task, prompt, run, signal);
          await this.commit(task, project, run);
        } else {
          log('system', 'The agent had already finished. Running the check again.');
          await this.recordDiff(task, project, run);
        }
        skipAgent = false;
        const output = await this.check(project, task, run, signal);
        if (output === null) break;

        this.endRun(run.id, 'check_failed');
        task = this.store.getTask(taskId)!;
        if (task.autoRetried) {
          this.store.updateTask(taskId, {
            status: 'needs_me', statusReason: 'The check still fails after one retry.', resumeAtCheck: false,
          });
          return;
        }
        task = this.store.updateTask(taskId, { autoRetried: true, status: 'running', resumeAtCheck: false });
        run = this.store.createRun(task);
        log('system', 'The check failed. Trying once more with its output.');
        prompt = checkFailedPrompt(task, output);
      }

      const { diffSummary } = this.store.getRun(run.id)!;
      this.endRun(run.id, 'succeeded');
      this.store.updateTask(taskId, {
        status: 'done', resumeAtCheck: false,
        statusReason: diffSummary?.files ? '' : 'Finished without changing any files.',
      });
      if (diffSummary?.files) await this.onDone?.(taskId, run.id);
    } catch (error) {
      await this.handleStop(taskId, project, run, signal, error as Error);
    }
  }

  private async handleStop(taskId: number, project: Project, run: Run, signal: AbortSignal, error: Error) {
    const task = this.store.getTask(taskId)!;
    if (signal.aborted && signal.reason === 'shutdown') {
      this.endRun(run.id, 'interrupted');
      this.requeueInterrupted(task);
      return;
    }
    const stop = signal.aborted && signal.reason === 'cancel' ? new Stop('cancelled', 'failed', 'Cancelled.')
      : signal.aborted ? new Stop('timed_out', 'failed', `Stopped at the ${task.timeLimitMinutes}-minute time limit.`)
      : error instanceof Stop ? error
      : new Stop('failed', 'failed', error.message);
    this.store.addLog(taskId, run.id, 'system', stop.reason);
    const agentRan = task.setupDone && this.store.getRun(run.id)!.status === 'running';
    if (stop.taskStatus !== 'queued' && task.worktree && agentRan) {
      // Keep partial work on the branch, so that it shows in the diff.
      await this.commit(task, project, run, ' (incomplete)').catch((commitError: Error) =>
        this.store.addLog(taskId, run.id, 'error', `Partial work is not committed. ${commitError.message}`));
    }
    this.endRun(run.id, stop.runStatus, stop.reason);
    this.store.updateTask(taskId, {
      status: stop.taskStatus, statusReason: stop.reason, resumeAtCheck: false,
    });
  }

  private endRun(id: number, status: RunStatus, error = '') {
    this.store.updateRun(id, { status, error, endedAt: Date.now(), pid: null, pidStarted: null });
  }

  private checkSignal(signal: AbortSignal) {
    if (signal.aborted) throw new Error('Stopped');
  }

  /** Git locks its files while it adds a worktree, so do one at a time per repo. */
  private withRepoLock<T>(repo: string, action: () => Promise<T>): Promise<T> {
    const result = (this.repoLocks.get(repo) ?? Promise.resolve()).then(action);
    this.repoLocks.set(repo, result.catch(() => {}));
    return result;
  }

  private prepareBranch(task: Task, project: Project, run: Run): Promise<Task> {
    return this.withRepoLock(project.repoPath, async () => {
      if (!task.branch || !task.worktree || !task.baseCommit) {
        const parent = task.dependsOn === null ? null : this.store.getTask(task.dependsOn)!;
        const startBranch = parent?.branch ?? project.baseBranch;
        const slug = task.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-+|-+$/g, '');
        const stem = `${task.id}-${slug || 'task'}`;
        let name = stem;
        for (let n = 2; await git.branchExists(project.repoPath, `agent-queue/${name}`); n++) name = `${stem}-${n}`;
        // Saved before the branch is made, so that a crash in between is recoverable.
        task = this.store.updateTask(task.id, {
          branch: `agent-queue/${name}`,
          worktree: join(this.worktreeRoot, `project-${project.id}`, name),
          baseCommit: await git.branchTip(project.repoPath, startBranch),
        });
        this.store.addLog(task.id, run.id, 'system', `Starting ${task.branch} from ${startBranch}.`);
      }
      this.store.updateRun(run.id, { branch: task.branch });
      const isNew = await git.ensureWorktree(project.repoPath, task.worktree!, task.branch!, task.baseCommit!);
      return isNew ? this.store.updateTask(task.id, { setupDone: false }) : task;
    });
  }

  private async trackProcess(run: Run, pid: number) {
    const started = await processStartTime(pid);
    if (this.store.getRun(run.id)?.endedAt === null) {
      this.store.updateRun(run.id, { pid, pidStarted: started });
    }
  }

  /** Runs a command from the project's settings. These are the user's own shell commands. */
  private async command(command: string, kind: LogKind, task: Task, run: Run, signal: AbortSignal) {
    this.store.addLog(task.id, run.id, kind, `$ ${command}`);
    let output = '';
    const onLine = (line: string) => {
      output = `${output}${line}\n`.slice(-OUTPUT_TAIL);
      this.store.addLog(task.id, run.id, kind, line);
    };
    let tracking: Promise<void> | undefined;
    const { code } = await runProcess({
      file: '/bin/sh', args: ['-c', command], cwd: task.worktree!, signal,
      onStdout: onLine, onStderr: onLine,
      onPid: (pid) => { tracking = this.trackProcess(run, pid); },
    });
    await tracking;
    this.checkSignal(signal);
    return { code, output };
  }

  private async setup(project: Project, task: Task, run: Run, signal: AbortSignal) {
    const { code } = await this.command(project.setupCommand, 'setup', task, run, signal);
    if (code !== 0) throw new Stop('failed', 'failed', `The setup command failed (exit code ${code}).`);
  }

  private async runAgent(task: Task, prompt: string, run: Run, signal: AbortSignal) {
    const provider = this.providers.get(task.provider);
    if (!provider) throw new Stop('failed', 'needs_me', `The ${task.provider} provider is not available.`);

    // Starting over changes both the branch and the session, so the branch finds the session's runs.
    const sessionUsage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
    for (const { branch, usage } of this.store.listRuns(task.id)) {
      if (branch !== task.branch) continue;
      sessionUsage.inputTokens += usage?.inputTokens ?? 0;
      sessionUsage.outputTokens += usage?.outputTokens ?? 0;
      sessionUsage.costUsd += usage?.costUsd ?? 0;
    }
    const agent = provider.start({ prompt, cwd: task.worktree!, sessionId: task.sessionId, sessionUsage });
    const cancel = () => agent.cancel();
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();

    let unavailable: { message: string; resetsAt?: number } | undefined;
    let result = { ok: false, message: 'The agent stopped without a result.' };
    let usage: Usage | undefined;
    const tracking: Promise<void>[] = [];
    try {
      for await (const event of agent.events) {
        switch (event.type) {
          case 'process': tracking.push(this.trackProcess(run, event.pid)); break;
          case 'session':
            task = this.store.updateTask(task.id, { sessionId: event.sessionId });
            break;
          case 'log': this.store.addLog(task.id, run.id, event.kind, event.text); break;
          case 'usage':
            usage = { ...usage, ...event.usage };
            this.store.updateRun(run.id, { usage });
            break;
          case 'unavailable': unavailable = event; break;
          case 'result': result = event; break;
        }
      }
    } finally {
      signal.removeEventListener('abort', cancel);
      await Promise.all(tracking);
    }
    this.checkSignal(signal);
    if (result.ok) {
      this.store.updateRun(run.id, { output: result.message.trim() });
      return;
    }
    if (unavailable) {
      const now = Date.now();
      const until = unavailable.resetsAt ? Math.max(unavailable.resetsAt, now + 60_000) : now + DEFAULT_PAUSE_MS;
      this.store.setPause(task.provider, until, unavailable.message);
      throw new Stop('limited', 'queued', `Requeued because ${provider.label} was not available. ${unavailable.message}`);
    }
    throw new Stop('failed', 'failed', result.message);
  }

  private async commit(task: Task, project: Project, run: Run, suffix = '') {
    const branch = await git.currentBranch(task.worktree!);
    if (branch !== task.branch) {
      throw new Stop('failed', 'needs_me',
        `The worktree is on ${branch || 'no branch'} instead of ${task.branch}, so nothing was committed.`);
    }
    try {
      await git.commitAll(task.worktree!, `${task.title}${suffix}\n\nAgent Queue task ${task.id}`);
    } catch (error) {
      throw new Stop('failed', 'needs_me', (error as Error).message);
    }
    await this.recordDiff(task, project, run);
  }

  private async recordDiff(task: Task, project: Project, run: Run) {
    this.store.updateRun(run.id, {
      diffSummary: await git.diffSummary(project.repoPath, task.baseCommit!, task.branch!),
    });
  }

  /** Returns null if the check passed, or its output if it failed. */
  private async check(project: Project, task: Task, run: Run, signal: AbortSignal): Promise<string | null> {
    this.checkSignal(signal);
    if (!project.checkCommand) {
      this.store.updateRun(run.id, { checkResult: 'skipped' });
      return null;
    }
    this.store.updateTask(task.id, { status: 'checking' });
    this.store.updateRun(run.id, { status: 'checking' });
    const { code, output } = await this.command(project.checkCommand, 'check', task, run, signal);
    const passed = code === 0;
    this.store.addLog(task.id, run.id, 'check', passed ? 'Check passed.' : `Check failed (exit code ${code}).`);
    this.store.updateRun(run.id, { checkResult: passed ? 'passed' : 'failed', checkOutput: output });
    return passed ? null : output;
  }
}

function checkFailedPrompt(task: Task, output: string) {
  return `Your changes for this task did not pass the project's check command. Fix the cause.

The end of the check's output:
${output || '(no output)'}

The original task:
${task.prompt}`;
}

/** The first prompt of an execution, which may carry on from earlier runs. */
function nextPrompt(task: Task, history: Run[]) {
  const last = history.filter((r) => r.branch === task.branch && r.status !== 'interrupted' && r.status !== 'limited').at(-1);
  if (last?.status === 'check_failed') return checkFailedPrompt(task, last.checkOutput);
  if (!task.sessionId) return task.prompt;
  return `You were stopped before finishing this task. Look at what is already done, then finish it.

The original task:
${task.prompt}`;
}
