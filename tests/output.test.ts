import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { buildApp } from '../src/server/app.ts';
import { MergeWatcher } from '../src/server/merges.ts';
import { Harness } from './helpers.ts';

it('keeps the final answer, and leaves it out of the board', async () => {
  const h = new Harness();
  const p = h.project({ checkCommand: 'echo checked' });
  const t = h.task(p.id, { prompt: 'Review [fake:nochange]' });
  await h.scheduler.start();
  await h.until(t.id, 'done');
  expect(h.store.listRuns(t.id)[0]!.output).toBe('All finished.');

  const app = buildApp({ ...h, merges: new MergeWatcher(h.store), dataDir: h.dir, port: 4747 });
  const get = async (url: string) => (await app.inject({ url, headers: { host: '127.0.0.1:4747' } })).json();
  expect((await get(`/api/tasks/${t.id}`)).runs[0].output).toBe('All finished.');
  const { lastRun } = (await get('/api/state')).tasks[0];
  expect(lastRun.checkResult).toBe('passed');
  expect(lastRun).not.toHaveProperty('output');
  expect(lastRun).not.toHaveProperty('checkOutput');
});

it('has no answer from an agent that failed', async () => {
  const h = new Harness();
  const t = h.task(h.project().id, { prompt: '[fake:fail]' });
  await h.scheduler.start();
  await h.until(t.id, 'failed');
  expect(h.store.listRuns(t.id).map((r) => r.output)).toEqual(['']);
});

it('fills in the answers of earlier tasks from their logs', async () => {
  const h = new Harness();
  const p = h.project();
  const good = h.task(p.id);
  const bad = h.task(p.id, { prompt: '[fake:fail]' });
  await h.scheduler.start();
  await h.until(good.id, 'done');
  await h.until(bad.id, 'failed');
  await h.stop();
  const old = new DatabaseSync(join(h.dir, 'queue.db'));
  old.exec('ALTER TABLE runs DROP COLUMN output');
  old.close();
  await h.restart();
  expect(h.store.listRuns(good.id)[0]!.output).toBe('All finished.');
  expect(h.store.listRuns(bad.id)[0]!.output).toBe('');
});
