import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, symlinkSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.ts';
import { MergeWatcher } from '../src/server/merges.ts';
import type { ProjectInput } from '../src/shared/types.ts';
import { git, Harness, makeRepo } from './helpers.ts';

function setup(project: Partial<ProjectInput> = {}, port = 4747) {
  const h = new Harness();
  const p = h.project(project);
  const app = buildApp({ ...h, merges: new MergeWatcher(h.store), dataDir: h.dir, port });
  const post = async (url: string, payload: object = {}) => {
    const response = await app.inject({ method: 'POST', url, headers: { host: `127.0.0.1:${port}` }, payload });
    return { code: response.statusCode, ...response.json() };
  };
  const suggest = (values: object = {}) => post('/api/agent/suggest', { folder: p.repoPath, title: 'Dark mode', prompt: 'Add it', ...values });
  return { h, p, app, post, suggest };
}

describe('suggestions', () => {
  it('wait for approval, then run as the user changed them', async () => {
    const { h, p, post, suggest } = setup();
    await h.scheduler.start();
    const { code, id } = await suggest({ agent: 'claude-code' });
    expect(code).toBe(201);
    h.scheduler.tick();
    await new Promise((done) => setTimeout(done, 100));
    expect(h.store.getTask(id)).toMatchObject({ projectId: p.id, status: 'suggested', statusReason: expect.stringContaining('claude-code'), branch: null });
    expect(h.store.listRuns(id)).toEqual([]);
    for (const action of ['cancel', 'retry', 'archive', 'pull-request']) {
      expect((await post(`/api/tasks/${id}/${action}`, action === 'archive' ? { archived: true } : {})).code, action).toBeGreaterThanOrEqual(400);
    }

    expect((await post(`/api/tasks/${id}/approve`, { title: 'Dark', prompt: 'Changed', provider: 'claude' })).code).toBe(400);
    expect((await post(`/api/tasks/${id}/approve`, { title: 'Dark', prompt: 'Changed', provider: 'fake', startAt: null })).code).toBe(200);
    expect(await h.until(id, 'done')).toMatchObject({ title: 'Dark', prompt: 'Changed' });
    expect((await post(`/api/tasks/${id}/approve`, { title: 'x', prompt: 'x', provider: 'fake' })).code).toBe(409);
    expect((await post(`/api/tasks/${id}/dismiss`)).code).toBe(409);

    expect(await post('/api/agent/get', { folder: p.repoPath, id })).toMatchObject({ answer: 'All finished.', status: 'done', prompt: 'Changed' });
  });

  it('can be scheduled, chained and dismissed', async () => {
    const { h, post, suggest } = setup();
    const a = (await suggest()).id;
    const b = (await suggest({ after: a })).id;
    const approve = { title: 't', prompt: 'p', provider: 'fake' };
    expect((await post(`/api/tasks/${b}/approve`, approve)).error).toContain(`Approve task ${a} first`);
    expect((await post('/api/tasks', { project: 'repo', prompt: 'p', dependsOn: a })).code).toBe(409);
    expect((await post(`/api/tasks/${a}/dismiss`)).error).toContain(`Task ${b} builds on this one`);
    expect((await post(`/api/tasks/${b}/dismiss`)).code).toBe(200);
    expect(h.store.getTask(b)).toBeUndefined();
    await post(`/api/tasks/${a}/approve`, { ...approve, startAt: new Date(Date.now() + 3_600_000).toISOString() });
    expect(h.store.getTask(a)).toMatchObject({ status: 'queued', startAt: expect.any(Number) });
  });

  it('follow the project\'s rules, and stop at a limit', async () => {
    const { suggest } = setup();
    expect((await suggest({ provider: 'claude' })).error).toContain('does not allow the claude provider');
    expect((await suggest({ after: 99 })).code).toBe(400);
    expect((await suggest({ prompt: ' ' })).code).toBe(400);
    for (let i = 0; i < 30; i++) expect((await suggest()).code).toBe(201);
    expect((await suggest()).code).toBe(429);
  });
});

it('keeps an agent to the project that it works in', async () => {
  const { h, p, post, suggest } = setup();
  const other = h.project({ name: 'secret' });
  const hidden = h.task(other.id, { title: 'Hidden', prompt: 'private' });
  const mine = (await suggest()).id;
  mkdirSync(join(p.repoPath, 'sub'));
  symlinkSync(p.repoPath, join(h.dir, 'link'));
  git(p.repoPath, 'worktree', 'add', '-q', join(h.dir, 'own-worktree'));
  for (const folder of [join(p.repoPath, 'sub'), join(h.dir, 'link'), join(h.dir, 'own-worktree')]) {
    const list = await post('/api/agent/list', { folder });
    expect(list.tasks.map((t: { id: number }) => t.id), folder).toEqual([mine]);
    expect(JSON.stringify(list)).not.toContain('secret');
  }
  expect((await post('/api/agent/get', { folder: p.repoPath, id: hidden.id })).code).toBe(404);
  expect((await suggest({ after: hidden.id })).code).toBe(400);
  expect((await post('/api/agent/list', { folder: makeRepo(h.dir, 'unknown') })).code).toBe(404);
  expect((await post('/api/agent/list', { folder: h.dir })).code).toBe(404);
  expect((await post('/api/agent/list', { folder: '/no/such/folder' })).code).toBe(400);

  // An agent that Agent Queue started works in one of these.
  const worktree = join(h.dir, 'worktrees', 'project-1', '1-task');
  git(p.repoPath, 'worktree', 'add', '-q', worktree);
  expect((await suggest({ folder: worktree })).error).toContain('Do the work yourself');
});

it('works through the tool that agents start', async () => {
  const probe = setup();
  await probe.app.listen({ host: '127.0.0.1', port: 0 });
  const { port } = probe.app.server.address() as AddressInfo;
  await probe.app.close();
  const { h, p, app } = setup({}, port);

  const env = { ...process.env, AGENT_QUEUE_PORT: String(port) };
  delete (env as NodeJS.ProcessEnv).CLAUDE_PROJECT_DIR;
  const tool = spawn(process.execPath, [resolve(import.meta.dirname, '../agent-tool.js')], { cwd: p.repoPath, env, stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: tool.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const ask = async (method: string, params: object = {}) => {
    tool.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params })}\n`);
    const message = JSON.parse((await lines.next()).value);
    expect(message.id).toBe(id);
    return message.result ?? message.error;
  };
  const use = (name: string, args: object = {}) => ask('tools/call', { name, arguments: args });
  try {
    expect(await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex' } }))
      .toMatchObject({ protocolVersion: '2025-06-18', serverInfo: { name: 'agent-queue' } });
    tool.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    expect((await ask('tools/list')).tools.map((t: { name: string }) => t.name)).toEqual(['suggest_task', 'list_tasks', 'get_task']);
    expect(await use('list_tasks')).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('not running') }] });

    await app.listen({ host: '127.0.0.1', port });
    expect((await use('suggest_task', { title: 'Dark mode', prompt: 'Add it' })).isError).toBeUndefined();
    expect(h.store.listTasks()).toMatchObject([{ title: 'Dark mode', status: 'suggested', statusReason: 'Suggested by codex. Waiting for your approval.' }]);
    expect((await use('list_tasks')).content[0].text).toContain('Dark mode');
    expect(await use('get_task', { id: 99 })).toMatchObject({ isError: true });
    expect(await use('constructor')).toMatchObject({ code: -32602 });
    expect(await ask('nonsense')).toMatchObject({ code: -32601 });
  } finally {
    tool.stdin.end();
    await once(tool, 'exit'); // ends by itself when the agent goes away
    await app.close();
  }
});
