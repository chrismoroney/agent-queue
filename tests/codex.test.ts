import { describe, expect, it, vi } from 'vitest';
import { CodexParser, CodexProvider, resetTime } from '../src/server/providers/codex.ts';
import { collect, Harness, stubCli, tempDir } from './helpers.ts';

// Shapes copied from real runs of codex-cli 0.180.0.
const STARTED = { type: 'thread.started', thread_id: 't1' };
const COMPLETED = { type: 'turn.completed', usage: { input_tokens: 200, cached_input_tokens: 80, output_tokens: 20 } };
const LIMIT = 'You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 31st, 2026 5:53 PM.';
const item = (values: object, type = 'item.completed') => ({ type, item: { id: 'i', ...values } });

function parse(messages: object[], code = 0, errors = '', parser = new CodexParser()) {
  return [...messages.flatMap((m) => parser.message(m)), ...parser.finish(code, errors)];
}
const stub = (body: string) =>
  stubCli(`const STARTED = ${JSON.stringify(STARTED)}, COMPLETED = ${JSON.stringify(COMPLETED)};\n${body}`);

describe('reading the stream', () => {
  it('reports the session, activity, usage and result', () => {
    const command = { type: 'command_execution', command: "/bin/zsh -lc 'ls'", aggregated_output: '', status: 'in_progress' };
    const events = parse([
      STARTED, item({ type: 'error', message: 'Heads up', severity: 'warning' }), { type: 'turn.started' },
      item(command, 'item.started'), item({ ...command, aggregated_output: 'a.txt\n', status: 'completed' }),
      item({ ...command, aggregated_output: 'Command denied by sandbox', status: 'failed' }),
      item({ type: 'file_change', changes: [{ path: 'a.txt', kind: 'update' }], status: 'completed' }),
      item({ type: 'reasoning', text: 'hmm' }), item({ type: 'agent_message', text: 'All done.' }), COMPLETED,
    ]);
    expect(events[0]).toEqual({ type: 'session', sessionId: 't1' });
    expect(events.flatMap((e) => (e.type === 'log' ? [`${e.kind}|${e.text}`] : []))).toEqual([
      'system|Heads up', "tool|Shell: 'ls'", 'tool|a.txt', 'error|Command denied by sandbox',
      'tool|Edit: update a.txt', 'agent|All done.',
    ]);
    expect(events.at(-2)).toEqual({ type: 'usage', usage: { inputTokens: 200, outputTokens: 20 } });
    expect(events.at(-1)).toEqual({ type: 'result', ok: true, message: 'All done.' });
  });

  it('takes earlier runs out of a resumed session\'s usage', () => {
    const parser = new CodexParser({ inputTokens: 150, outputTokens: 5 });
    expect(parse([STARTED, COMPLETED], 0, '', parser).at(-2)).toEqual({ type: 'usage', usage: { inputTokens: 50, outputTokens: 15 } });
  });

  it('spots a usage limit and its reset time', () => {
    const events = parse([STARTED, { type: 'error', message: LIMIT }, { type: 'turn.failed', error: { message: LIMIT } }], 1);
    expect(events.at(-2)).toEqual({ type: 'unavailable', message: LIMIT, resetsAt: new Date(2026, 11, 31, 17, 54).getTime() });
    expect(events.at(-1)).toMatchObject({ ok: false });
  });

  it('holds the queue when signed out', () => {
    const events = parse([], 1, 'WARNING: something\nError: Not logged in. Run `codex login` or set CODEX_API_KEY.');
    expect(events[0]).toEqual({ type: 'unavailable', message: 'Not logged in. Run `codex login` or set CODEX_API_KEY.' });
  });

  it('carries on through a passing error, and fails on a real one', () => {
    const passing = { type: 'error', message: 'Reconnecting... 1/5' };
    expect(parse([STARTED, passing, COMPLETED]).at(-1)).toMatchObject({ ok: true });
    const busy = 'Selected model is at capacity. Please try a different model.';
    const events = parse([STARTED, { type: 'turn.failed', error: { message: busy } }], 1);
    expect(events.at(-1)).toEqual({ type: 'result', ok: false, message: busy });
    expect(events.some((e) => e.type === 'unavailable')).toBe(false);
    expect(parse([STARTED], 0).at(-1)).toMatchObject({ ok: false });
  });

  it('reads reset times', () => {
    const now = new Date(2026, 5, 1, 9, 0);
    expect(resetTime('Try again later.', now)).toBeUndefined();
    expect(resetTime('or try again at 3:45 PM.', now)).toBe(new Date(2026, 5, 1, 15, 46).getTime());
    expect(resetTime('or try again at Jun 2nd, 2026 12:05 AM.', now)).toBe(new Date(2026, 5, 2, 0, 6).getTime());
  });
});

describe('starting the command', () => {
  it('sends the prompt through stdin only, inside the sandbox', async () => {
    const codex = stub('print(STARTED); print(COMPLETED);');
    const prompt = 'resume $(touch hacked) "quotes"\nline two';
    expect((await collect(new CodexProvider(codex.file), { cwd: codex.dir, prompt })).at(-1)).toMatchObject({ ok: true });
    const [{ args, input }] = codex.calls();
    expect(input.endsWith(`The task:\n${prompt}`)).toBe(true);
    expect(args.slice(0, 4)).toEqual(['exec', '--json', '--sandbox', 'workspace-write']);
    expect(args).toContain('sandbox_workspace_write.network_access=false');
    expect(args.join(' ')).not.toMatch(/hacked|dangerous|bypass|danger-full-access|--trust/);
  });

  it('keeps the sandbox when it resumes, and starts over when the session is gone', async () => {
    const codex = stub(`if (args.includes('resume')) {
      console.error('Error: thread/resume: thread/resume failed: no rollout found for thread id old (code -32600)'); process.exit(1);
    }
    print(STARTED); print(COMPLETED);`);
    const events = await collect(new CodexProvider(codex.file), { cwd: codex.dir, sessionId: 'old', sessionUsage: { inputTokens: 999 } });
    const [first, second] = codex.calls().map((c) => c.args);
    expect(first.indexOf('--sandbox')).toBeLessThan(first.indexOf('resume'));
    expect(first.slice(-3)).toEqual(['resume', 'old', '-']);
    expect(second).not.toContain('resume');
    expect(events.filter((e) => e.type === 'result')).toHaveLength(1);
    expect(events.at(-2)).toMatchObject({ usage: { inputTokens: 200 } });
  });

  it('holds the queue when codex is not installed', async () => {
    const events = await collect(new CodexProvider('/nowhere/codex'), { cwd: tempDir() });
    expect(events.map((e) => e.type)).toEqual(['unavailable', 'result']);
  });
});

it('at a limit, pauses Codex but not Claude', async () => {
  const soon = new Date(Date.now() + 26 * 3600_000);
  const when = `${soon.toLocaleString('en-US', { month: 'short' })} ${soon.getDate()}th, ${soon.getFullYear()} 5:53 PM`;
  const codex = stub(`print(STARTED); print({ type: 'turn.failed', error: { message: 'You’ve hit your usage limit. Try again at ${when}.'.replace('Try', 'try') } }); process.exitCode = 1;`);
  const h = new Harness([new CodexProvider(codex.file)]);
  const p = h.project({ allowedProviders: ['codex'], defaultProvider: 'codex' });
  const t = h.task(p.id, { provider: 'codex' });
  await h.scheduler.start();
  await vi.waitFor(() => expect(h.store.getPause('codex')).toBeDefined(), { timeout: 5000 });
  soon.setHours(17, 54, 0, 0);
  expect(h.store.getPause('codex')!.until).toBe(soon.getTime());
  expect(h.store.getPause('claude')).toBeUndefined();
  await h.until(t.id, 'queued');
});
