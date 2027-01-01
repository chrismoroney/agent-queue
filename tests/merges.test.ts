import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app.ts';
import { MergeWatcher } from '../src/server/merges.ts';
import { Store } from '../src/server/store.ts';
import type { NewTask } from '../src/server/store.ts';
import { git, Harness, tempDir } from './helpers.ts';

const ID = ['-c', 'user.name=T', '-c', 'user.email=t@example.com'];

async function finished(values: Partial<NewTask> = {}) {
  const h = new Harness();
  const p = h.project();
  const repo = p.repoPath;
  const remote = join(h.dir, 'remote.git');
  mkdirSync(remote);
  git(remote, 'init', '-q', '--bare', '-b', 'main');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-q', 'origin', 'main');
  const t = h.task(p.id, values);
  await h.scheduler.start();
  const task = await h.until(t.id, 'done').catch(() => h.store.getTask(t.id)!);
  const merges = new MergeWatcher(h.store);
  const app = buildApp({ ...h, merges, dataDir: h.dir, port: 4747 });
  const archive = (archived = true) => app.inject({
    method: 'POST', url: `/api/tasks/${t.id}/archive`, headers: { host: '127.0.0.1:4747' }, payload: { archived },
  });
  /** Does something to main on "GitHub", from a separate clone. */
  const onGitHub = (...commands: string[][]) => {
    const clone = join(h.dir, 'clone');
    git(h.dir, 'clone', '-q', remote, clone);
    for (const args of commands) git(clone, ...ID, ...args);
    git(clone, 'push', '-q', 'origin', 'main');
  };
  const isMarked = () => h.store.getTask(t.id)!.mergedAt !== null;
  return { h, p, repo, remote, task, branch: task.branch!, merges, archive, onGitHub, isMarked };
}

describe('noticing merges', () => {
  it('sees nothing before the merge, then a local merge', async () => {
    const { h, repo, task, branch, merges, isMarked } = await finished();
    expect(await merges.check(true)).toEqual([]);
    expect(isMarked()).toBe(false);
    git(repo, ...ID, 'merge', '-q', '--no-ff', '-m', 'merge', branch);
    await merges.check(false);
    expect(isMarked()).toBe(true);
    expect(h.store.getTask(task.id)!.updatedAt).toBe(task.updatedAt); // so it is not new in the summary again
  });

  it('sees a squash merge on GitHub, even after later work, and leaves main alone', async () => {
    const { repo, branch, merges, onGitHub, isMarked } = await finished();
    // A second commit, so that the squash matches no single commit.
    const worktree = git(repo, 'worktree', 'list').split('\n').find((l) => l.includes(branch))!.split(' ')[0]!;
    writeFileSync(join(worktree, 'second.txt'), 'two\n');
    git(worktree, 'add', '-A');
    git(worktree, 'commit', '-qm', 'second');
    git(repo, 'push', '-q', 'origin', branch);
    const main = git(repo, 'rev-parse', 'main');
    onGitHub(['merge', '--squash', `origin/${branch}`], ['commit', '-qm', 'squashed'], ['rm', '-q', 'second.txt'], ['commit', '-qm', 'later work']);
    await merges.check(false); // the pushed branch is enough reason to ask GitHub
    expect(isMarked()).toBe(true);
    expect(git(repo, 'rev-parse', 'main')).toBe(main);
  });

  it('sees a rebased merge', async () => {
    const { repo, branch, merges, onGitHub, isMarked } = await finished();
    git(repo, 'push', '-q', 'origin', branch);
    onGitHub(['commit', '-q', '--allow-empty', '-m', 'other'], ['cherry-pick', `origin/${branch}`]);
    await merges.check(false);
    expect(isMarked()).toBe(true);
  });

  it('sees a squash merge that includes commits added on GitHub', async () => {
    const { repo, branch, merges, onGitHub, isMarked } = await finished();
    git(repo, 'push', '-q', 'origin', branch);
    onGitHub(['checkout', '-q', branch], ['mv', 'README.md', 'READ.md'], ['commit', '-qm', 'fix from review'],
      ['push', '-q', 'origin', branch], ['checkout', '-q', 'main']);
    await merges.check(false);
    expect(isMarked()).toBe(false); // pushed, but not merged yet
    const clone = join(repo, '..', 'clone');
    git(clone, 'merge', '--squash', branch);
    git(clone, ...ID, 'commit', '-qm', 'squashed');
    git(clone, 'push', '-q', 'origin', 'main', `:${branch}`); // GitHub can delete the branch as well
    await merges.check(false);
    expect(isMarked()).toBe(true);
  });

  it('remembers a push that git kept no record of', async () => {
    const { h, repo, task, branch, merges, onGitHub, isMarked } = await finished();
    git(repo, 'push', '-q', 'origin', branch);
    git(repo, 'update-ref', '-d', `refs/remotes/origin/${branch}`); // as in a clone of a single branch
    onGitHub(['merge', '-q', '--no-ff', '-m', 'merge', `origin/${branch}`]);
    await merges.check(false);
    expect(isMarked()).toBe(false);
    h.store.markTask(task.id, { pushedAt: Date.now() });
    await merges.check(false);
    expect(isMarked()).toBe(true);
  });

  it('still tags a task that was archived right after the merge', async () => {
    const { h, repo, task, branch, merges, archive, onGitHub, isMarked } = await finished();
    git(repo, 'push', '-q', 'origin', branch);
    onGitHub(['merge', '-q', '--no-ff', '-m', 'merge', `origin/${branch}`]);
    await archive();
    const archivedAt = h.store.getTask(task.id)!.archivedAt;
    h.store.markTask(task.id, { archivedAt: Date.now() - 2 * 24 * 60 * 60_000 });
    await merges.check(false); // archived long ago, so not worth asking GitHub about
    expect(isMarked()).toBe(false);
    h.store.markTask(task.id, { archivedAt });
    await merges.check(false);
    expect(isMarked()).toBe(true);
    expect(h.store.getTask(task.id)!.archivedAt).toBe(archivedAt);
  });

  it('looks when asked by the page, but not over and over', async () => {
    const { repo, branch, merges, isMarked } = await finished();
    git(repo, ...ID, 'merge', '-q', '--no-ff', '-m', 'merge', branch);
    const check = vi.spyOn(merges, 'check');
    merges.look();
    merges.look();
    expect(check).toHaveBeenCalledTimes(1);
    await check.mock.results[0]!.value;
    expect(isMarked()).toBe(true);
  });

  it('keeps going after an unexpected error', async () => {
    const { h, repo, branch, merges, isMarked } = await finished();
    git(repo, ...ID, 'merge', '-q', '--no-ff', '-m', 'merge', branch);
    vi.spyOn(h.store, 'listProjects').mockImplementationOnce(() => { throw new Error('odd'); });
    expect(await merges.check(false)).toEqual(['odd']);
    expect(merges.problems).toEqual(['odd']);
    expect(await merges.check(false)).toEqual([]);
    expect(merges.problems).toEqual([]);
    expect(isMarked()).toBe(true);
  });

  it('does not call unrelated or empty work merged', async () => {
    const other = await finished();
    git(other.repo, 'push', '-q', 'origin', other.branch);
    other.onGitHub(['commit', '-q', '--allow-empty', '-m', 'unrelated']);
    await other.merges.check(true);
    expect(other.isMarked()).toBe(false);
    const empty = await finished({ prompt: '[fake:nochange]' });
    await empty.merges.check(true);
    expect(empty.isMarked()).toBe(false);
  });

  it('reports a remote it cannot reach, but still sees local merges', async () => {
    const { repo, branch, merges, isMarked } = await finished();
    git(repo, 'remote', 'set-url', 'origin', join(repo, 'gone'));
    git(repo, ...ID, 'merge', '-q', '--no-ff', '-m', 'merge', branch);
    expect((await merges.check(true))[0]).toContain('git fetch failed');
    expect(isMarked()).toBe(true);
  });
});

describe('archiving', () => {
  it('removes the worktree and keeps the branch', async () => {
    const { h, repo, task, branch, archive } = await finished();
    expect((await archive()).json()).toEqual({ note: '' });
    expect(h.store.getTask(task.id)!.archivedAt).not.toBeNull();
    expect(existsSync(task.worktree!)).toBe(false);
    expect(git(repo, 'branch', '--list', branch)).not.toBe('');
    await archive(false);
    expect(h.store.getTask(task.id)!.archivedAt).toBeNull();
  });

  it('keeps a worktree that has uncommitted work', async () => {
    const { task, archive } = await finished();
    writeFileSync(join(task.worktree!, 'mine.txt'), 'not committed');
    expect((await archive()).json().note).toContain('worktree stays');
    expect(existsSync(join(task.worktree!, 'mine.txt'))).toBe(true);
  });

  it('refuses while the task, or one that waits for it, is still queued', async () => {
    const { h, p, task, archive } = await finished();
    h.store.updateTask(task.id, { status: 'failed' });
    h.task(p.id, { dependsOn: task.id });
    expect((await archive()).json().error).toContain('still waiting');
    h.store.updateTask(task.id, { status: 'queued' });
    expect((await archive()).statusCode).toBe(409);
  });

  it('can be retried afterwards, on the same branch', async () => {
    const { h, task, archive } = await finished();
    h.store.updateTask(task.id, { status: 'needs_me' });
    await archive();
    h.scheduler.retry(task.id, false);
    const again = await h.until(task.id, 'done');
    expect(again).toMatchObject({ branch: task.branch, archivedAt: null });
    expect(existsSync(again.worktree!)).toBe(true);
  });
});

it('upgrades a database from before these columns', () => {
  const file = join(tempDir(), 'queue.db');
  new Store(file).close();
  const old = new DatabaseSync(file);
  old.exec('ALTER TABLE tasks DROP COLUMN mergedAt; ALTER TABLE tasks DROP COLUMN archivedAt; ALTER TABLE tasks DROP COLUMN startAt; ALTER TABLE tasks DROP COLUMN repeat; ALTER TABLE tasks DROP COLUMN repeatFrom; ALTER TABLE tasks DROP COLUMN pushedAt');
  old.close();
  const store = new Store(file);
  const p = store.createProject({
    name: 'p', repoPath: '/', baseBranch: 'main', setupCommand: '', checkCommand: '', allowedProviders: ['fake'], defaultProvider: 'fake', autoPullRequest: false,
  });
  const t = store.createTask({
    projectId: p.id, title: 't', prompt: 'p', provider: 'fake', dependsOn: null, independent: false, priority: 0, timeLimitMinutes: 1,
  });
  store.markTask(t.id, { archivedAt: 5 });
  expect(store.getTask(t.id)).toMatchObject({ mergedAt: null, archivedAt: 5, startAt: null, repeat: null, repeatFrom: null });
  store.close();
});
