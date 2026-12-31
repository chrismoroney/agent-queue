import { spawn, type ChildProcess } from 'node:child_process';
import type { Task } from '../shared/types.ts';
import type { Store } from './store.ts';

const SOON_MS = 12 * 60 * 60_000;

/** Keeps a Mac from going to sleep when idle, for as long as there are tasks to run soon. */
export class KeepAwake {
  private child: ChildProcess | undefined;
  private pending: NodeJS.Timeout | undefined;
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private readonly onChange = () => {
    // Many changes can come at once.
    this.pending ??= setTimeout(() => { this.pending = undefined; this.update(); }, 200);
  };

  constructor(private store: Store, private command = '/usr/bin/caffeinate') {}

  get active() { return this.child !== undefined; }

  start() {
    this.store.on('change', this.onChange);
    this.timer = setInterval(() => this.update(), 60_000); // start times come closer without any change
    this.update();
  }

  stop() {
    this.stopped = true;
    this.store.off('change', this.onChange);
    clearTimeout(this.pending);
    clearInterval(this.timer);
    this.child?.kill();
  }

  private update() {
    if (this.stopped || hasWork(this.store.listTasks()) === this.active) return;
    if (this.child) {
      this.child.kill();
      this.child = undefined;
    } else {
      // -i prevents only idle sleep, so the display can still turn off. With -w,
      // it ends by itself if this server dies.
      const child = spawn(this.command, ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
      this.child = child;
      child.once('error', (error) => {
        console.error(`This computer may go to sleep while tasks are waiting: ${error.message}`);
        this.stopped = true; // It would only fail again.
        this.ended(child);
      });
      child.once('exit', () => this.ended(child));
    }
    this.store.emit('change'); // so that the page shows it
  }

  private ended(child: ChildProcess) {
    if (this.child !== child) return;
    this.child = undefined;
    this.store.emit('change');
  }
}

/**
 * Whether any task is running, or will start soon without the user doing something first. Tasks
 * further ahead do not count, because a repeating task would keep the computer awake for good.
 */
export function hasWork(tasks: Pick<Task, 'id' | 'status' | 'dependsOn' | 'startAt'>[], now = Date.now()): boolean {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  return tasks.some((task) => {
    if (task.status === 'running' || task.status === 'checking') return true;
    if (task.status !== 'queued' || (task.startAt ?? 0) > now + SOON_MS) return false;
    // If the task it waits for is itself queued, that one is counted on its own.
    return task.dependsOn === null || byId.get(task.dependsOn)?.status === 'done';
  });
}
