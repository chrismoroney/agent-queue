import { expect, it } from 'vitest';
import { buildApp } from '../src/server/app.ts';
import { MergeWatcher } from '../src/server/merges.ts';
import { summarize } from '../src/shared/summary.ts';
import type { BoardState, TaskStatus } from '../src/shared/types.ts';
import { Harness } from './helpers.ts';

const board = (summarySince: number, ...tasks: [TaskStatus, number][]) => ({
  summarySince, tasks: tasks.map(([status, updatedAt], id) => ({ id, status, updatedAt })),
}) as unknown as BoardState;
const ids = (tasks: { id: number }[]) => tasks.map((t) => t.id);

it('lists new results, latest first, and every task that needs me', () => {
  const s = summarize(board(100,
    ['done', 90], ['done', 110], ['done', 120], ['failed', 100], ['failed', 130], ['needs_me', 50], ['needs_me', 105],
    ['queued', 200], ['running', 200], ['checking', 200]));
  expect(ids(s.done)).toEqual([2, 1]);
  expect(ids(s.failed)).toEqual([4]);
  expect(ids(s.needsMe)).toEqual([6, 5]);
  expect(s).toMatchObject({ newCount: 4, running: 2, queued: 1, upTo: 130 });
});

it('has nothing new once cleared, except what finishes later', () => {
  expect(summarize(board(130, ['done', 130], ['needs_me', 90]))).toMatchObject({ newCount: 0, upTo: 130 });
  expect(summarize(board(130, ['done', 131])).newCount).toBe(1);
  expect(summarize(board(0))).toMatchObject({ newCount: 0, upTo: 0 });
});

it('remembers when it was cleared across restarts, and never clears the future', async () => {
  const h = new Harness();
  const app = () => buildApp({ ...h, merges: new MergeWatcher(h.store), dataDir: h.dir, port: 4747 });
  const headers = { host: '127.0.0.1:4747' };
  const clear = (since: unknown) => app().inject({ method: 'PUT', url: '/api/summary', headers, payload: { since } });
  const since = async () => (await app().inject({ url: '/api/state', headers })).json().summarySince;
  expect(await since()).toBe(0);
  await clear(1234);
  await h.restart();
  expect(await since()).toBe(1234);
  await clear(Date.now() + 1e9);
  expect(await since()).toBeLessThanOrEqual(Date.now());
  expect((await clear('soon')).statusCode).toBe(400);
});
