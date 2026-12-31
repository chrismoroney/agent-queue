import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app.ts';
import { MergeWatcher } from '../src/server/merges.ts';
import { nextRepeat } from '../src/server/repeat.ts';
import { Harness } from './helpers.ts';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

describe('the next time', () => {
  const at = (...d: [number, number, number, number, number]) => new Date(...d).getTime();
  const friday = at(2027, 0, 1, 2, 0);

  it('keeps its time of day', () => {
    expect(nextRepeat('daily', friday, friday)).toBe(at(2027, 0, 2, 2, 0));
    expect(nextRepeat('weekly', friday, friday)).toBe(at(2027, 0, 8, 2, 0));
    expect(nextRepeat('weekdays', friday, friday)).toBe(at(2027, 0, 4, 2, 0)); // a Monday
  });

  it('skips times that were missed, and keeps the usual time after a late or early start', () => {
    expect(nextRepeat('daily', friday, at(2027, 0, 6, 9, 30))).toBe(at(2027, 0, 7, 2, 0));
    expect(nextRepeat('weekly', friday, at(2027, 0, 20, 9, 30))).toBe(at(2027, 0, 22, 2, 0));
    expect(nextRepeat('weekly', at(2027, 0, 8, 2, 0), friday)).toBe(at(2027, 0, 8, 2, 0));
  });

  it('comes back to its time after a clock change', () => {
    vi.stubEnv('TZ', 'America/New_York');
    try {
      const from = at(2027, 2, 12, 2, 30); // 2:30 does not exist on March 14
      const during = nextRepeat('daily', from, at(2027, 2, 13, 2, 30));
      expect(new Date(during).getDate()).toBe(14);
      const after = new Date(nextRepeat('daily', from, during));
      expect([after.getDate(), after.getHours(), after.getMinutes()]).toEqual([15, 2, 30]);
      const autumn = new Date(nextRepeat('daily', from, at(2027, 10, 7, 12, 0)));
      expect([autumn.getMonth(), autumn.getDate(), autumn.getHours(), autumn.getMinutes()]).toEqual([10, 8, 2, 30]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

const setup = async () => {
  const h = new Harness();
  const p = h.project();
  await h.scheduler.start();
  const app = buildApp({ ...h, merges: new MergeWatcher(h.store), dataDir: h.dir, port: 4747 });
  const send = (method: 'POST' | 'PUT', url: string, payload: object) =>
    app.inject({ method, url, headers: { host: '127.0.0.1:4747' }, payload });
  const add = (values: object) => send('POST', '/api/tasks', { project: 'repo', prompt: 'p', ...values });
  const soon = () => new Date(Date.now() + 2 * HOUR).toISOString();
  return { h, p, send, add, soon };
};

describe('a series', () => {
  it('adds the next task when one starts, and only one', async () => {
    const { h, send, add, soon } = await setup();
    const at = Math.floor((Date.now() + 2 * HOUR) / 60_000) * 60_000;
    const first = (await add({ startAt: new Date(at).toISOString(), repeat: 'weekly', title: 'Hunt', priority: 3, timeLimitMinutes: 90 })).json();
    expect(first).toMatchObject({ repeat: 'weekly', repeatFrom: first.startAt });
    expect(h.store.listTasks()).toHaveLength(1);

    await send('PUT', '/api/tasks/1/start', { startAt: null }); // start now
    const done = await h.until(1, 'done');
    expect(done.repeat).toBeNull();
    expect(h.store.listTasks()).toHaveLength(2);
    // Started early, so there is still one at the usual time.
    expect(h.store.getTask(2)).toMatchObject({
      status: 'queued', title: 'Hunt', prompt: 'p', priority: 3, timeLimitMinutes: 90, repeat: 'weekly',
      repeatFrom: first.startAt, startAt: first.startAt, branch: null,
    });
    await send('PUT', '/api/tasks/2/start', { startAt: null });
    expect((await h.until(2, 'done')).branch).not.toBe(done.branch);
    expect(h.store.getTask(3)!.startAt).toBe(first.startAt);
    expect(h.store.listTasks()).toHaveLength(3);
  });

  it('does not add another after a retry or a usage limit', async () => {
    const { h, p } = await setup();
    const from = Date.now() - DAY;
    const t = h.task(p.id, { prompt: '[fake:fail]', startAt: from, repeat: 'daily', repeatFrom: from });
    h.scheduler.tick();
    await h.until(t.id, 'failed');
    h.scheduler.retry(t.id, false);
    await h.until(t.id, 'failed');
    const limited = h.task(p.id, { prompt: '[fake:limit]', startAt: from, repeat: 'daily', repeatFrom: from });
    h.scheduler.tick();
    await vi.waitFor(() => expect(h.store.getPause('fake')).toBeDefined());
    await h.until(limited.id, 'queued');
    expect(h.store.listTasks()).toHaveLength(4);
    expect(h.store.listTasks().filter((x) => x.repeat)).toHaveLength(2);
  });

  it('runs once after the app was closed for days', async () => {
    const h = new Harness();
    const from = Date.now() - 5 * DAY - HOUR;
    h.task(h.project().id, { startAt: from, repeat: 'daily', repeatFrom: from });
    await h.scheduler.start();
    await h.until(1, 'done');
    expect(h.store.listTasks()).toHaveLength(2);
    expect(h.store.getTask(2)!.startAt).toBeGreaterThan(Date.now());
  });

  it('ends when its queued task is cancelled', async () => {
    const { h, add, soon } = await setup();
    await add({ startAt: soon(), repeat: 'daily' });
    h.scheduler.cancel(1);
    h.scheduler.retry(1, false); // now a single task
    await h.until(1, 'done');
    expect(h.store.listTasks()).toHaveLength(1);
  });

  it('can be changed', async () => {
    const { h, send, add, soon } = await setup();
    await add({ startAt: soon() });
    const at = new Date(Date.now() + 5 * HOUR).toISOString();
    await send('PUT', '/api/tasks/1/start', { startAt: at, repeat: 'weekdays' });
    expect(h.store.getTask(1)).toMatchObject({ repeat: 'weekdays', startAt: Date.parse(at), repeatFrom: Date.parse(at) });
    const later = new Date(Date.now() + 6 * HOUR).toISOString();
    await send('PUT', '/api/tasks/1/start', { startAt: later }); // keeps repeating, from the new time
    expect(h.store.getTask(1)).toMatchObject({ repeat: 'weekdays', repeatFrom: Date.parse(later) });
    await send('PUT', '/api/tasks/1/start', { startAt: later, repeat: null });
    expect(h.store.getTask(1)).toMatchObject({ repeat: null, repeatFrom: null, startAt: Date.parse(later) });
  });

  it('needs a start time, a known interval and no dependency', async () => {
    const { h, add, soon } = await setup();
    await add({ startAt: soon() });
    expect((await add({ repeat: 'daily' })).json().error).toContain('needs a start time');
    expect((await add({ startAt: soon(), repeat: 'hourly' })).statusCode).toBe(400);
    expect((await add({ startAt: soon(), repeat: 'daily', dependsOn: 1 })).json().error).toContain('cannot depend');
    expect(h.store.listTasks()).toHaveLength(1);
  });
});
