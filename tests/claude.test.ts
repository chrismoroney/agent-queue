import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ClaudeParser, ClaudeProvider } from '../src/server/providers/claude.ts';
import type { ProviderEvent, StartOptions } from '../src/server/providers/types.ts';
import { Harness, tempDir } from './helpers.ts';

// Shapes copied from a real run of Claude Code 2.1.358.
const INIT = { type: 'system', subtype: 'init', session_id: 's1', model: 'some-model', permissionMode: 'auto', apiKeySource: 'none', claude_code_version: '2.1.358' };
const RESULT = {
  type: 'result', subtype: 'success', is_error: false, result: 'Did it.', session_id: 's1', total_cost_usd: 0.25,
  usage: { input_tokens: 4, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 50 },
};
const say = (text: string, error?: string) => ({ type: 'assistant', error, message: { content: [{ type: 'text', text }] } });
const tool = (id: string, name: string, input: object) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
const output = (id: string, content: unknown, is_error = false) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] } });
const limitEvent = (status: string, resetsAt?: number) => ({ type: 'rate_limit_event', rate_limit_info: { status, resetsAt } });

function parse(messages: object[], code = 0, errors = '', parser = new ClaudeParser()) {
  return [...messages.flatMap((m) => parser.message(m)), ...parser.finish(code, errors)];
}

/** A stand-in for `claude` that records how it was called, then runs `body`. */
function stub(body: string) {
  const dir = tempDir();
  const file = join(dir, 'claude');
  writeFileSync(file, `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
const input = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(join(dir, 'calls'))}, JSON.stringify({ args, input, cwd: process.cwd() }) + '\\n');
const print = (m) => console.log(JSON.stringify(m));
const INIT = ${JSON.stringify(INIT)}, RESULT = ${JSON.stringify(RESULT)};
${body}`);
  chmodSync(file, 0o755);
  const calls = () => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { file, dir, calls };
}

async function collect(provider: ClaudeProvider, options: Partial<StartOptions> & { cwd: string }) {
  const events: ProviderEvent[] = [];
  for await (const e of provider.start({ prompt: 'p', sessionId: null, sessionCostUsd: 0, ...options }).events) events.push(e);
  return events;
}

describe('reading the stream', () => {
  it('reports the session, activity, usage and result', () => {
    const events = parse([
      INIT, say('Looking.'), tool('t1', 'Bash', { command: 'ls' }), output('t1', 'a.txt'),
      tool('t2', 'Read', { file_path: '/x' }), output('t2', 'secret file contents'),
      tool('t3', 'Edit', { file_path: '/y' }), output('t3', [{ type: 'text', text: 'no match' }], true),
      { type: 'something_new' }, RESULT,
    ]);
    expect(events[0]).toEqual({ type: 'session', sessionId: 's1' });
    expect(events.flatMap((e) => (e.type === 'log' ? [`${e.kind}|${e.text}`] : []))).toEqual([
      'system|Claude Code 2.1.358 with some-model', 'agent|Looking.', 'tool|Bash: ls', 'tool|a.txt',
      'tool|Read: /x', 'tool|Edit: /y', 'error|no match',
    ]);
    expect(events.at(-2)).toEqual({ type: 'usage', usage: { inputTokens: 1104, outputTokens: 50, costUsd: 0.25 } });
    expect(events.at(-1)).toEqual({ type: 'result', ok: true, message: 'Did it.' });
  });

  it('takes earlier runs out of a resumed session\'s cost', () => {
    const usage = parse([INIT, RESULT], 0, '', new ClaudeParser(0.1)).find((e) => e.type === 'usage');
    expect(usage).toMatchObject({ usage: { costUsd: 0.15 } });
  });

  it('spots a usage limit and its reset time', () => {
    const text = "You've hit your session limit · resets 3:45pm";
    const events = parse([
      INIT, limitEvent('rejected', 1798655400), say(text, 'rate_limit'),
      { ...RESULT, is_error: true, api_error_status: 429, result: text },
    ], 1);
    expect(events.at(-2)).toEqual({ type: 'unavailable', message: text, resetsAt: 1798655400_000 });
    expect(events.at(-1)).toMatchObject({ ok: false });
  });

  it('spots a limit from its message alone', () => {
    const failed = { ...RESULT, is_error: true, result: "You've hit your weekly limit · resets Mon 12:00am" };
    expect(parse([INIT, failed], 1).some((e) => e.type === 'unavailable')).toBe(true);
  });

  it('does not take temporary throttling or a limit warning for a usage limit', () => {
    const text = 'API Error: Server is temporarily limiting requests (not your usage limit)';
    const failed = { ...RESULT, is_error: true, api_error_status: 429, result: text };
    const events = parse([INIT, limitEvent('allowed_warning', 1), say(text, 'rate_limit'), failed], 1);
    expect(events.some((e) => e.type === 'unavailable')).toBe(false);
    expect(events.at(-1)).toMatchObject({ ok: false, message: text });
  });

  it('holds the queue when signed out', () => {
    const text = 'Not logged in · Please run /login';
    const events = parse([INIT, say(text, 'authentication_failed'), { ...RESULT, is_error: true, result: text }], 1);
    expect(events.at(-2)).toEqual({ type: 'unavailable', message: text });
  });

  it('fails without a result, on an error result, and on a bad exit code', () => {
    expect(parse([], 1, 'unknown option').at(-1)).toEqual({ type: 'result', ok: false, message: 'unknown option' });
    const failed = { ...RESULT, subtype: 'error_during_execution', is_error: true, result: undefined, errors: ['Broke'] };
    expect(parse([INIT, failed], 1).at(-1)).toEqual({ type: 'result', ok: false, message: 'Broke' });
    expect(parse([INIT, RESULT], 1).at(-1)).toMatchObject({ ok: false });
  });

  it('says when auto mode or the subscription is not in use', () => {
    const text = JSON.stringify(parse([{ ...INIT, permissionMode: 'default', apiKeySource: 'ANTHROPIC_API_KEY' }, RESULT]));
    expect(text).toContain('Auto mode is not available');
    expect(text).toContain('Using an API key (ANTHROPIC_API_KEY)');
  });
});

describe('starting the command', () => {
  it('sends the prompt through stdin only, with no bypass flags', async () => {
    const claude = stub('print(INIT); print(RESULT);');
    const prompt = '--resume $(touch hacked) `touch hacked`; "quotes"\nline two';
    const events = await collect(new ClaudeProvider(claude.file), { cwd: claude.dir, prompt });
    expect(events.at(-1)).toMatchObject({ ok: true });
    const [{ args, input, cwd }] = claude.calls();
    expect(input).toBe(prompt);
    expect(cwd).toBe(claude.dir);
    expect(args.join(' ')).not.toMatch(/hacked|dangerously|bypass|--resume/);
    expect(args).toEqual(expect.arrayContaining(['stream-json', '--verbose', 'auto', 'none', 'Bash(git push *)']));
  });

  it('starts a new session when the old one is gone', async () => {
    const claude = stub(`if (args.includes('--resume')) {
      print({ ...RESULT, subtype: 'error_during_execution', is_error: true, result: undefined, errors: ['No conversation found with session ID: old'] });
      process.exit(1);
    }
    print(INIT); print(RESULT);`);
    const events = await collect(new ClaudeProvider(claude.file), { cwd: claude.dir, sessionId: 'old', sessionCostUsd: 1 });
    expect(claude.calls()).toHaveLength(2);
    expect(events.filter((e) => e.type === 'result')).toEqual([{ type: 'result', ok: true, message: 'Did it.' }]);
    expect(events.filter((e) => e.type === 'usage').at(-1)).toMatchObject({ usage: { costUsd: 0.25 } });
  });

  it('holds the queue when claude is not installed', async () => {
    const events = await collect(new ClaudeProvider('/nowhere/claude'), { cwd: tempDir() });
    expect(events.map((e) => e.type)).toEqual(['unavailable', 'result']);
  });
});

describe('in the scheduler', () => {
  const claudeProject = { allowedProviders: ['claude' as const], defaultProvider: 'claude' as const };

  it('resumes the session after a failed check', async () => {
    const claude = stub(`const again = args.includes('--resume');
      fs.writeFileSync(again ? 'fixed' : 'started', '');
      print(INIT); print({ ...RESULT, total_cost_usd: again ? 0.4 : 0.25 });`);
    const h = new Harness([new ClaudeProvider(claude.file)]);
    const t = h.task(h.project({ ...claudeProject, checkCommand: 'test -f fixed' }).id, { provider: 'claude' });
    await h.scheduler.start();
    await h.until(t.id, 'done');
    expect(claude.calls()[1].args.slice(-2)).toEqual(['--resume', 's1']);
    const costs = h.store.listRuns(t.id).map((r) => r.usage!.costUsd!);
    expect(costs[0]).toBeCloseTo(0.25);
    expect(costs[1]).toBeCloseTo(0.15);
  });

  it('pauses until the reset time at a limit', async () => {
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    const claude = stub(`print(INIT); print(${JSON.stringify(limitEvent('rejected', resetsAt))});
      print({ ...RESULT, is_error: true, api_error_status: 429, result: "You've hit your session limit" }); process.exitCode = 1;`);
    const h = new Harness([new ClaudeProvider(claude.file)]);
    const t = h.task(h.project(claudeProject).id, { provider: 'claude' });
    await h.scheduler.start();
    await vi.waitFor(() => expect(h.store.getPause('claude')?.until).toBe(resetsAt * 1000), { timeout: 5000 });
    expect((await h.until(t.id, 'queued')).statusReason).toContain('session limit');
  });

  it('cancels a running claude process', async () => {
    const claude = stub('print(INIT); setInterval(() => {}, 1000);');
    const h = new Harness([new ClaudeProvider(claude.file)]);
    const t = h.task(h.project(claudeProject).id, { provider: 'claude' });
    await h.scheduler.start();
    const pid = await vi.waitFor(() => {
      expect(h.store.getTask(t.id)!.sessionId).toBe('s1');
      const run = h.store.listRuns(t.id)[0]!;
      expect(run.pid).not.toBeNull();
      return run.pid!;
    }, { timeout: 5000 });
    h.scheduler.cancel(t.id);
    await h.until(t.id, 'failed');
    expect(() => process.kill(pid, 0)).toThrow();
  });
});
