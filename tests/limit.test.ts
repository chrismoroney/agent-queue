import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.ts';
import { readProviderLimit } from '../src/server/config.ts';
import { MergeWatcher } from '../src/server/merges.ts';
import { FakeProvider } from '../src/server/providers/fake.ts';
import type { Provider } from '../src/server/providers/types.ts';
import { Harness, tempDir } from './helpers.ts';

describe('the config file', () => {
  const read = (text: string) => {
    const dir = tempDir();
    writeFileSync(join(dir, 'config.json'), text);
    return readProviderLimit(dir);
  };

  it('limits only if it is there', () => {
    expect(readProviderLimit(tempDir())).toBeNull();
    expect(read('{"providers": ["codex"]}\n')).toEqual(['codex']);
    expect(read('{"providers": ["codex", "fake", "codex"]}')).toEqual(['codex', 'fake']);
  });

  it('is never ignored when it has a mistake', () => {
    for (const bad of ['', '{', '[]', 'null', '"codex"', '{}', '{"providers": []}', '{"providers": "codex"}', '{"provider": ["codex"]}',
      '{"providers": ["Codex"]}', '{"providers": ["codex", "gpt"]}', '{"providers": ["codex"], "other": 1}']) {
      expect(() => read(bad), bad).toThrow('will not start');
    }
  });

  it('stops the real server from starting when it has a mistake', () => {
    const home = tempDir();
    writeFileSync(join(home, 'config.json'), '{"providers": ["codx"]}');
    const root = resolve(import.meta.dirname, '..');
    const { status, stderr } = spawnSync(process.execPath, ['--import', 'tsx', join(root, 'src/server/index.ts')], {
      cwd: root, encoding: 'utf8', timeout: 20_000, env: { ...process.env, AGENT_QUEUE_HOME: home, AGENT_QUEUE_PORT: '4791' },
    });
    expect(status).toBe(1);
    expect(stderr).toContain('"codx" is not one of');
    expect(existsSync(join(home, 'queue.db'))).toBe(false);
  }, 25_000);

  it.runIf(process.getuid?.() !== 0)('is an error when it cannot be read', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'config.json'), '{"providers": ["codex"]}');
    chmodSync(join(dir, 'config.json'), 0);
    expect(() => readProviderLimit(dir)).toThrow('Cannot read');
  });
});

describe('a computer limited to Codex', () => {
  const setup = async () => {
    const codex = Object.assign(new FakeProvider(5), { id: 'codex', label: 'Codex' }) as Provider;
    const h = new Harness([codex]);
    const app = buildApp({ ...h, merges: new MergeWatcher(h.store), limited: true, dataDir: h.dir, port: 4747 });
    const send = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) =>
      app.inject({ method, url, headers: { host: '127.0.0.1:4747' }, ...(payload && { payload }) });
    return { h, send };
  };

  it('refuses projects and tasks for Claude', async () => {
    const { h, send } = await setup();
    // As left over from before the limit.
    const p = h.project({ allowedProviders: ['claude', 'codex'], defaultProvider: 'claude' });
    const { id: _, ...input } = p;
    expect((await send('PUT', `/api/projects/${p.id}`, input)).json().error).toContain('claude provider is turned off');
    expect((await send('POST', '/api/projects', { ...input, name: 'other' })).statusCode).toBe(400);
    expect((await send('POST', '/api/tasks', { project: p.id, prompt: 'p' })).json().error).toContain('turned off');
    expect((await send('POST', '/api/tasks', { project: p.id, prompt: 'p', provider: 'claude' })).statusCode).toBe(400);
    expect((await send('POST', '/api/tasks', { project: p.id, prompt: 'p', provider: 'codex' })).statusCode).toBe(201);
    const state = (await send('GET', '/api/state')).json();
    expect(state.limited).toBe(true);
    expect(state.providers.map((x: { id: string }) => x.id)).toEqual(['codex']);
  });

  it('does nothing with a Claude task that was already queued', async () => {
    const { h, send } = await setup();
    const p = h.project({ allowedProviders: ['claude'], defaultProvider: 'claude', setupCommand: 'touch ran' });
    const t = h.task(p.id, { provider: 'claude' });
    await h.scheduler.start();
    const stopped = await h.until(t.id, 'needs_me');
    expect(stopped).toMatchObject({ statusReason: 'The claude provider is turned off on this computer.', branch: null, worktree: null });
    expect((await send('POST', `/api/tasks/${t.id}/retry`, {})).statusCode).toBe(400);
  });
});
