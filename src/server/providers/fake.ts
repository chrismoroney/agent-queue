import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Provider, ProviderEvent, ProviderRun, StartOptions } from './types.ts';

/**
 * Pretends to be a coding agent. A tag in the prompt picks what happens:
 *   [fake:fail]         the agent reports an error
 *   [fake:limit]        the first start hits a usage limit
 *   [fake:broken]       leaves a file named BROKEN every time
 *   [fake:broken-once]  leaves BROKEN, then removes it when resumed
 *   [fake:nochange]     changes no files
 *   [fake:slow]         takes about a minute
 * With the check command `test ! -f BROKEN`, the broken tags fail the check.
 */
export class FakeProvider implements Provider {
  readonly id = 'fake';
  readonly label = 'Fake';
  constructor(private stepMs = 700) {}

  start(options: StartOptions): ProviderRun {
    const controller = new AbortController();
    return { events: this.run(options, controller.signal), cancel: () => controller.abort() };
  }

  private async *run({ prompt, cwd, sessionId }: StartOptions, signal: AbortSignal): AsyncGenerator<ProviderEvent> {
    // The session id carries the mode, so a resumed run remembers it.
    const mode = sessionId?.split(':')[1] ?? /\[fake:([a-z-]+)\]/.exec(prompt)?.[1] ?? 'ok';
    const id = sessionId?.split(':')[2] ?? Math.random().toString(36).slice(2, 10);
    yield { type: 'session', sessionId: `fake:${mode}:${id}` };
    yield { type: 'log', kind: 'agent', text: sessionId ? 'Picking up where I left off.' : 'Reading the project.' };

    const steps = mode === 'slow' ? 60 : 4;
    for (let step = 1; step <= steps; step++) {
      await sleep(mode === 'slow' ? Math.max(this.stepMs, 100) : this.stepMs, signal);
      if (signal.aborted) return yield { type: 'result', ok: false, message: 'Cancelled' };
      yield { type: 'log', kind: 'tool', text: `Pretend step ${step} of ${steps}` };
    }

    if (mode === 'limit' && !sessionId) {
      yield { type: 'unavailable', message: 'Pretend usage limit reached' };
      return yield { type: 'result', ok: false, message: 'Pretend usage limit reached' };
    }
    if (mode === 'fail') return yield { type: 'result', ok: false, message: 'Pretend agent error' };

    if (mode !== 'nochange') {
      mkdirSync(join(cwd, 'fake-agent'), { recursive: true });
      writeFileSync(join(cwd, 'fake-agent', `${id}.md`), `${prompt}\n`);
    }
    if (mode === 'broken' || (mode === 'broken-once' && !sessionId)) {
      writeFileSync(join(cwd, 'BROKEN'), 'The check should fail.\n');
    } else if (mode === 'broken-once') {
      rmSync(join(cwd, 'BROKEN'), { force: true });
    }
    yield { type: 'log', kind: 'agent', text: 'All finished.' };
    yield { type: 'usage', usage: { inputTokens: 1200, outputTokens: 340 } };
    yield { type: 'result', ok: true, message: 'All finished.' };
  }
}

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });
}
