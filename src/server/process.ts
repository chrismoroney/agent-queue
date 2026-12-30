import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const KILL_AFTER_MS = 5000;

export interface ProcessOptions {
  file: string;
  args: string[];
  cwd: string;
  signal?: AbortSignal;
  /** Written to stdin, which is then closed. */
  input?: string;
  env?: NodeJS.ProcessEnv;
  onStdout?: (line: string) => void;
  onStderr?: (line: string) => void;
  onPid?: (pid: number) => void;
}

function signalGroup(pid: number, signal: NodeJS.Signals) {
  try { process.kill(-pid, signal); } catch { /* the group is already gone */ }
}

/**
 * Runs a program with no shell. It gets its own process group, so stopping it
 * also stops whatever it started. Aborting resolves, rather than rejects, once
 * the process has exited: callers check the signal.
 */
export function runProcess(options: ProcessOptions): Promise<{ code: number | null }> {
  const { signal } = options;
  if (signal?.aborted) return Promise.resolve({ code: null });
  return new Promise((resolve, reject) => {
    const child = spawn(options.file, options.args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const { pid } = child;
    let killTimer: NodeJS.Timeout | undefined;
    const stop = () => {
      if (!pid) return;
      signalGroup(pid, 'SIGTERM');
      killTimer = setTimeout(() => signalGroup(pid, 'SIGKILL'), KILL_AFTER_MS);
    };
    signal?.addEventListener('abort', stop, { once: true });
    const cleanup = () => {
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', stop);
    };

    if (pid) options.onPid?.(pid);
    if (options.onStdout) createInterface({ input: child.stdout }).on('line', options.onStdout);
    else child.stdout.resume();
    if (options.onStderr) createInterface({ input: child.stderr }).on('line', options.onStderr);
    else child.stderr.resume();
    child.stdin.on('error', () => { /* it exited without reading its input */ });
    child.stdin.end(options.input ?? '');

    child.on('error', (error) => { cleanup(); reject(error); });
    // Once the main process exits, stop leftovers such as dev servers. They
    // would otherwise hold the output pipes open and 'close' would never come.
    child.on('exit', () => { if (pid) signalGroup(pid, 'SIGKILL'); });
    child.on('close', (code) => { cleanup(); resolve({ code }); });
  });
}

/** When a process started, used to tell it from a later one that got the same pid. */
export async function processStartTime(pid: number): Promise<string | null> {
  try {
    const { stdout } = await exec('ps', ['-o', 'lstart=', '-p', String(pid)], {
      env: { ...process.env, LC_ALL: 'C' },
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/** Stops a process group left behind by an earlier server, if it is still the same one. */
export async function stopOrphan(pid: number, started: string | null) {
  if (!started || (await processStartTime(pid)) !== started) return;
  signalGroup(pid, 'SIGTERM');
  for (let i = 0; i < KILL_AFTER_MS / 100; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if ((await processStartTime(pid)) !== started) break;
  }
  // The group id cannot be reused while any member is alive.
  signalGroup(pid, 'SIGKILL');
}
