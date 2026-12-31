import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.ts';
import { MergeWatcher } from '../src/server/merges.ts';
import { fromField, toField } from '../src/web/format.ts';
import { Harness } from './helpers.ts';

const HOUR = 60 * 60_000;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('start times', () => {
  it('holds a task until its time, without holding up the rest of its project', async () => {
    const h = new Harness();
    const p = h.project();
    const startAt = Date.now() + 1500;
    const later = h.task(p.id, { startAt, priority: 5 });
    const now = h.task(p.id);
    await h.scheduler.start();
    await h.until(now.id, 'done');
    h.scheduler.tick();
    expect(h.store.getTask(later.id)!.status).toBe('queued');
    expect(h.scheduler.waitingFor(later)).toBe('Waiting for its start time');
    await wait(startAt - Date.now() + 5);
    h.scheduler.tick();
    await h.until(later.id, 'done');
    expect(h.store.listRuns(later.id)[0]!.startedAt).toBeGreaterThanOrEqual(startAt);
  });

  it('starts by itself, and tells the board when a due task has to wait', async () => {
    const h = new Harness();
    const p = h.project();
    h.store.setPause('fake', Date.now() + HOUR, 'limit');
    const t = h.task(p.id, { startAt: Date.now() + 100 });
    await h.scheduler.start();
    let changes = 0;
    h.store.on('change', () => changes++);
    await wait(120);
    h.scheduler.tick();
    h.scheduler.tick();
    expect(changes).toBe(1);
    expect(h.scheduler.waitingFor(h.store.getTask(t.id)!)).toContain('paused');
  });

  it('keeps the time over a restart, and starts a missed task late', async () => {
    const h = new Harness();
    const p = h.project();
    const future = h.task(p.id, { startAt: Date.now() + HOUR });
    const missed = h.task(p.id, { startAt: Date.now() + 50 });
    await h.stop();
    await wait(60);
    await h.restart();
    await h.until(missed.id, 'done');
    expect(h.store.getTask(future.id)).toMatchObject({ status: 'queued', startAt: future.startAt });
  });

  it('can be changed, started now and cancelled', async () => {
    const h = new Harness();
    const p = h.project();
    const t = h.task(p.id, { startAt: Date.now() + HOUR });
    await h.scheduler.start();
    h.scheduler.cancel(t.id);
    expect(h.store.getTask(t.id)!.status).toBe('failed');
    h.scheduler.retry(t.id, false); // a retry is meant to run now
    await h.until(t.id, 'done');
  });
});

describe('the API', () => {
  const setup = async () => {
    const h = new Harness();
    h.project();
    await h.scheduler.start();
    const app = buildApp({ ...h, merges: new MergeWatcher(h.store), dataDir: h.dir, port: 4747 });
    const send = (method: 'POST' | 'PUT', url: string, payload: object) =>
      app.inject({ method, url, headers: { host: '127.0.0.1:4747' }, payload });
    const add = (startAt: unknown) => send('POST', '/api/tasks', { project: 'repo', prompt: 'p', startAt });
    return { h, send, add };
  };

  it('takes local and absolute times', async () => {
    const { h, send, add } = await setup();
    const at = Math.floor((Date.now() + HOUR) / 60_000) * 60_000;
    expect((await add(toField(at))).json()).toMatchObject({ status: 'queued', startAt: at });
    expect((await add(new Date(at).toISOString())).json()).toMatchObject({ status: 'queued', startAt: at });
    expect((await add(null)).json().startAt).toBeNull();

    expect((await send('PUT', '/api/tasks/1/start', { startAt: new Date(at + HOUR).toISOString() })).statusCode).toBe(200);
    expect(h.store.getTask(1)!.startAt).toBe(at + HOUR);
    expect((await send('PUT', '/api/tasks/1/start', { startAt: null })).statusCode).toBe(200);
    await h.until(1, 'done');
    expect((await send('PUT', '/api/tasks/1/start', { startAt: null })).statusCode).toBe(409);
  });

  it('refuses times that make no sense', async () => {
    const { h, add } = await setup();
    for (const bad of ['tonight', '2027-01-31', '2099-01-01T00:00', '2020-01-01T00:00', '2027-13-45T99:99', 5]) {
      expect((await add(bad)).statusCode, String(bad)).toBe(400);
    }
    expect(h.store.listTasks()).toEqual([]);
  });
});

it('converts to the form and back', () => {
  const at = new Date(2027, 6, 4, 2, 30).getTime(); // local time
  expect(toField(at)).toBe('2027-07-04T02:30');
  expect(fromField('2027-07-04T02:30')).toBe(new Date(at).toISOString());
  expect([toField(null), fromField('')]).toEqual(['', null]);
});
