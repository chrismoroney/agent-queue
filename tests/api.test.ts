import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.ts';
import { MergeWatcher } from '../src/server/merges.ts';
import { Store } from '../src/server/store.ts';
import { Harness, makeRepo } from './helpers.ts';

const HOST = '127.0.0.1:4747';

function setup() {
  const h = new Harness();
  const app = buildApp({ ...h, merges: new MergeWatcher(h.store), dataDir: h.dir, port: 4747 });
  const call = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object, headers = {}) =>
    app.inject({ method, url, payload, headers: { host: HOST, ...headers } });
  return { h, app, call };
}

describe('who may call', () => {
  it('rejects other origins and hosts', async () => {
    const { call } = setup();
    const status = async (headers: object) => (await call('GET', '/api/state', undefined, headers)).statusCode;
    expect(await status({})).toBe(200);
    expect(await status({ origin: 'http://127.0.0.1:4747' })).toBe(200);
    expect(await status({ origin: 'https://evil.example' })).toBe(403);
    expect(await status({ origin: 'http://localhost:3000' })).toBe(403);
    expect(await status({ origin: 'null' })).toBe(403);
    expect(await status({ host: 'evil.example:4747' })).toBe(403);
    expect(await status({ 'sec-fetch-site': 'cross-site' })).toBe(403);
  });

  it('only accepts JSON bodies', async () => {
    const { app } = setup();
    const response = await app.inject({
      method: 'POST', url: '/api/tasks', payload: '{}', headers: { host: HOST, 'content-type': 'text/plain' },
    });
    expect(response.statusCode).toBe(415);
  });
});

describe('projects', () => {
  const body = (repoPath: string) => ({
    name: 'demo', repoPath, baseBranch: 'main', allowedProviders: ['fake'], defaultProvider: 'fake',
  });

  it('checks the repo, the branch and the providers', async () => {
    const { h, call } = setup();
    const good = body(makeRepo(h.dir));
    const attempt = async (change: object) => (await call('POST', '/api/projects', { ...good, ...change })).statusCode;
    expect(await attempt({ repoPath: '/nowhere' })).toBe(400);
    expect(await attempt({ repoPath: 'relative' })).toBe(400);
    expect(await attempt({ baseBranch: 'missing' })).toBe(400);
    expect(await attempt({ allowedProviders: ['claude'], defaultProvider: 'claude' })).toBe(400);
    expect(await attempt({ defaultProvider: 'codex' })).toBe(400);
    expect(await attempt({})).toBe(201);
    expect(await attempt({ name: 'DEMO' })).toBe(409);
  });
});

describe('tasks', () => {
  it('fills in defaults and finds the project by name', async () => {
    const { h, call } = setup();
    h.project({ name: 'Demo' });
    const response = await call('POST', '/api/tasks', { project: 'demo', prompt: 'Fix the bug\nin detail' });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({
      title: 'Fix the bug', provider: 'fake', priority: 0, independent: false, status: 'queued', timeLimitMinutes: 60,
    });
  });

  it('enforces allowed providers and rejects bad input', async () => {
    const { h, call } = setup();
    const p = h.project();
    const elsewhere = h.task(h.project({ name: 'other' }).id);
    const attempt = (change: object) => call('POST', '/api/tasks', { project: p.id, prompt: 'x', ...change });
    const refused = await attempt({ provider: 'claude' });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error).toContain('does not allow');
    expect((await attempt({ dependsOn: elsewhere.id })).statusCode).toBe(400);
    expect((await attempt({ project: 99 })).statusCode).toBe(400);
    expect((await attempt({ prompt: '  ' })).statusCode).toBe(400);
    expect((await attempt({ surprise: 1 })).statusCode).toBe(400);
  });

  it('cancels, retries and shows the diff', async () => {
    const { h, call } = setup();
    const t = h.task(h.project().id, { prompt: 'write me' });
    expect((await call('POST', `/api/tasks/${t.id}/cancel`)).statusCode).toBe(200);
    expect(h.store.getTask(t.id)!.status).toBe('failed');
    expect((await call('POST', `/api/tasks/${t.id}/cancel`)).statusCode).toBe(409);
    expect((await call('POST', `/api/tasks/${t.id}/retry`, {})).statusCode).toBe(200);
    await h.scheduler.start();
    await h.until(t.id, 'done');
    expect((await call('GET', `/api/tasks/${t.id}/diff`)).json().diff).toContain('+write me');
    expect((await call('POST', `/api/tasks/${t.id}/retry`, {})).statusCode).toBe(409);
    expect((await call('GET', '/api/tasks/999')).statusCode).toBe(404);
  });
});

it('refuses a second server on the same data', () => {
  const h = new Harness();
  expect(() => new Store(join(h.dir, 'queue.db'))).toThrow('already running');
});
