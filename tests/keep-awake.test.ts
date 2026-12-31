import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasWork, KeepAwake } from '../src/server/keep-awake.ts';
import type { TaskStatus } from '../src/shared/types.ts';
import { Harness, tempDir } from './helpers.ts';

const HOUR = 60 * 60_000;
const task = (id: number, status: TaskStatus, dependsOn: number | null = null, startAt: number | null = null) =>
  ({ id, status, dependsOn, startAt });
const isRunning = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Stands in for caffeinate: records its process and arguments, then waits. */
function stub() {
  const dir = tempDir();
  const file = join(dir, 'caffeinate');
  writeFileSync(file, `#!/bin/sh\necho "$$ $@" >> '${dir}/calls'\nexec sleep 60\n`);
  chmodSync(file, 0o755);
  const calls = () => {
    try { return readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n'); } catch { return []; }
  };
  return { file, calls };
}

let awake: KeepAwake | undefined;
afterEach(() => { awake?.stop(); awake = undefined; vi.restoreAllMocks(); });

it('knows when there is work', () => {
  expect(hasWork([])).toBe(false);
  expect(hasWork([task(1, 'done'), task(2, 'failed'), task(3, 'needs_me')])).toBe(false);
  expect(hasWork([task(1, 'queued')])).toBe(true);
  expect(hasWork([task(1, 'running')])).toBe(true);
  expect(hasWork([task(1, 'checking')])).toBe(true);
  expect(hasWork([task(1, 'done'), task(2, 'queued', 1)])).toBe(true);
  // A series always has a next task, which must not keep the computer awake for good.
  expect(hasWork([task(1, 'queued', null, Date.now() + 11 * HOUR)])).toBe(true);
  expect(hasWork([task(1, 'queued', null, Date.now() + 13 * HOUR)])).toBe(false);
  // These wait for the user, perhaps for days.
  expect(hasWork([task(1, 'failed'), task(2, 'queued', 1), task(3, 'queued', 2)])).toBe(false);
});

describe('keeping the computer awake', () => {
  it('starts with a scheduled task, and ends when nothing is left', async () => {
    const h = new Harness();
    const p = h.project();
    const { file, calls } = stub();
    awake = new KeepAwake(h.store, file);
    awake.start();
    expect(awake.active).toBe(false);

    const t = h.task(p.id, { startAt: Date.now() + HOUR });
    await vi.waitFor(() => expect(calls()).toHaveLength(1));
    const [pid, ...args] = calls()[0]!.split(' ');
    expect(args).toEqual(['-i', '-w', String(process.pid)]);
    expect(awake.active).toBe(true);

    h.task(p.id, { startAt: Date.now() + HOUR }); // one is enough for both
    h.scheduler.cancel(t.id);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(calls()).toHaveLength(1);
    expect(awake.active).toBe(true);

    h.scheduler.cancel(t.id + 1);
    await vi.waitFor(() => expect(isRunning(Number(pid))).toBe(false));
    expect(awake.active).toBe(false);
  });

  it('ends when the app stops', async () => {
    const h = new Harness();
    h.task(h.project().id);
    const { file, calls } = stub();
    awake = new KeepAwake(h.store, file);
    awake.start();
    await vi.waitFor(() => expect(calls()).toHaveLength(1));
    awake.stop();
    await vi.waitFor(() => expect(isRunning(Number(calls()[0]!.split(' ')[0]))).toBe(false));
  });

  it('says so once if it cannot, and leaves the queue alone', async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    const h = new Harness();
    const p = h.project();
    awake = new KeepAwake(h.store, '/no/such/command');
    awake.start();
    const t = h.task(p.id);
    await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(1));
    await h.scheduler.start();
    await h.until(t.id, 'done');
    h.task(p.id, { startAt: Date.now() + HOUR });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(report).toHaveBeenCalledTimes(1);
    expect(awake.active).toBe(false);
  });
});
