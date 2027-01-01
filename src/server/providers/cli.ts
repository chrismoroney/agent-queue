import { runProcess } from '../process.ts';
import type { ProviderEvent, ProviderRun, StartOptions } from './types.ts';

type ResultEvent = Extract<ProviderEvent, { type: 'result' }>;

/** Turns one CLI's JSON lines into provider events. Made new for each run. */
export interface CliParser {
  /** Handles one JSON message. The final result is returned from `finish`, not here. */
  message(message: Record<string, any>): ProviderEvent[];
  /** Called once, after the process exits. `errors` is the end of its error output. */
  finish(code: number | null, errors: string): [...ProviderEvent[], ResultEvent];
}

export interface CliCommand {
  file: string;
  args: string[];
  cwd: string;
  /** The prompt, sent through stdin so that it is never on a command line. */
  input: string;
}

const ERROR_TAIL = 4000;
const MAX_OUTPUT = 1500;

/** Told to every agent, whichever CLI it runs in. */
export const INSTRUCTIONS = `You are running unattended from a task queue, in a git worktree made for this task. \
Nobody can answer questions, so make reasonable choices and say what you chose. \
Stay on the current branch. Do not commit, merge, push, or delete branches: the queue commits your work when you finish. \
Do all of the work yourself: do not send any of it to Agent Queue.`;

export const shorten = (text: string) => (text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n…` : text);

/**
 * Resumes a session, or starts a new one if the CLI no longer has it. That is safe
 * because every prompt includes the whole task.
 */
export function withSessionFallback(
  options: StartOptions, missing: RegExp, start: (options: StartOptions) => ProviderRun,
): ProviderRun {
  let run = start(options);
  let cancelled = false;
  async function* events(): AsyncGenerator<ProviderEvent> {
    for await (const event of run.events) {
      if (event.type === 'result' && !event.ok && options.sessionId && missing.test(event.message)) {
        yield { type: 'log', kind: 'system', text: 'The earlier session is gone. Starting a new one.' };
        run = start({ ...options, sessionId: null });
        if (cancelled) run.cancel();
        yield* run.events;
        return;
      }
      yield event;
    }
  }
  return { events: events(), cancel: () => { cancelled = true; run.cancel(); } };
}

/** Runs a command-line agent that prints one JSON object per line. */
export function runCli(command: CliCommand, parser: CliParser): ProviderRun {
  const controller = new AbortController();
  return { events: readEvents(command, parser, controller.signal), cancel: () => controller.abort() };
}

async function* readEvents(
  command: CliCommand, parser: CliParser, signal: AbortSignal,
): AsyncGenerator<ProviderEvent> {
  const queue: ProviderEvent[] = [];
  let wake = () => {};
  let errors = '';
  let finished = false;
  const push = (...events: ProviderEvent[]) => { queue.push(...events); wake(); };

  runProcess({
    ...command, signal,
    onPid: (pid) => push({ type: 'process', pid }),
    onStdout: (line) => {
      if (!line.trim()) return;
      let message: unknown;
      try { message = JSON.parse(line); } catch { /* not JSON, so shown as it is */ }
      if (message && typeof message === 'object') push(...parser.message(message));
      else push({ type: 'log', kind: 'system', text: line });
    },
    onStderr: (line) => {
      errors = `${errors}${line}\n`.slice(-ERROR_TAIL);
      push({ type: 'log', kind: 'system', text: line });
    },
  }).then(
    ({ code }) => push(...parser.finish(code, errors.trim())),
    (error: NodeJS.ErrnoException) => {
      const message = error.code === 'ENOENT'
        ? `The "${command.file}" command was not found. Install it, or start Agent Queue from a terminal where it works.`
        : error.message;
      // Every other task would hit this too, so hold the queue instead of failing it all.
      push({ type: 'unavailable', message }, { type: 'result', ok: false, message });
    },
  ).catch((error: Error) => push({ type: 'result', ok: false, message: error.message }))
    .finally(() => { finished = true; wake(); });

  for (;;) {
    while (queue.length) yield queue.shift()!;
    if (finished) return;
    await new Promise<void>((resolve) => { wake = resolve; });
  }
}
