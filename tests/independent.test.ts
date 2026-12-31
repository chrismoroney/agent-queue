import { expect, it } from 'vitest';
import { buildApp } from '../src/server/app.ts';
import { MergeWatcher } from '../src/server/merges.ts';
import { FakeProvider } from '../src/server/providers/fake.ts';
import { Harness } from './helpers.ts';

it('lets a queued task be made independent, so that it can start beside another', async () => {
  const h = new Harness([new FakeProvider(100)]);
  const p = h.project();
  const first = h.task(p.id, { prompt: '[fake:slow]' });
  const second = h.task(p.id, { prompt: '[fake:slow]' });
  await h.scheduler.start();
  const app = buildApp({ ...h, merges: new MergeWatcher(h.store), dataDir: h.dir, port: 4747 });
  const set = (id: number, independent: unknown) => app.inject({
    method: 'PUT', url: `/api/tasks/${id}/independent`, headers: { host: '127.0.0.1:4747' }, payload: { independent },
  });
  await h.until(first.id, 'running');
  expect(h.scheduler.waitingFor(second)).toContain(`task ${first.id}`);

  expect((await set(second.id, 'yes')).statusCode).toBe(400);
  expect((await set(second.id, false)).statusCode).toBe(200); // no change, so it still waits
  expect(h.store.getTask(second.id)!.status).toBe('queued');
  expect((await set(second.id, true)).statusCode).toBe(200);
  await h.until(second.id, 'running');
  expect(h.store.getTask(first.id)!.status).toBe('running');
  expect((await set(second.id, false)).statusCode).toBe(409); // too late
});
