import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.ts';
import { MergeWatcher } from '../src/server/merges.ts';
import { parseGitHubRepo, pullRequestUrl } from '../src/server/pull-request.ts';
import type { NewTask } from '../src/server/store.ts';
import { git, Harness } from './helpers.ts';

const ORIGIN = 'https://someone:secret-token@github.com/me/demo.git';

/** Runs a task in a repo whose GitHub address really leads to a local bare repo. */
async function finished(values: Partial<NewTask> = {}, origin: string | null = ORIGIN) {
  const h = new Harness();
  const p = h.project();
  const remote = join(h.dir, 'remote.git');
  mkdirSync(remote);
  git(remote, 'init', '-q', '--bare');
  if (origin) {
    git(p.repoPath, 'remote', 'add', 'origin', origin);
    git(p.repoPath, 'config', `url.${remote}.insteadOf`, origin);
  }
  const t = h.task(p.id, { title: 'Add a & b', prompt: 'line one\nline two', ...values });
  await h.scheduler.start();
  const task = await h.until(t.id, 'done');
  const app = buildApp({ ...h, merges: new MergeWatcher(h.store), dataDir: h.dir, port: 4747 });
  const open = () => app.inject({ method: 'POST', url: `/api/tasks/${t.id}/pull-request`, headers: { host: '127.0.0.1:4747' } });
  return { h, p, remote, task, open };
}

describe('opening a pull request', () => {
  it('pushes only that branch and links to a filled-in page', async () => {
    const { h, p, remote, task, open } = await finished();
    expect(git(remote, 'branch')).toBe(''); // nothing is pushed before it is asked for
    const response = await open();
    expect(response.statusCode).toBe(200);
    const url = new URL(response.json().url);
    expect(url.origin + url.pathname).toBe(`https://github.com/me/demo/compare/main...${task.branch}`);
    expect(url.searchParams.get('title')).toBe('Add a & b');
    expect(url.searchParams.get('body')).toContain('> line one\n> line two');
    expect(response.body).not.toContain('secret-token');
    expect(git(remote, 'for-each-ref', '--format=%(refname:short)')).toBe(task.branch);
    expect(git(remote, 'rev-parse', task.branch!)).toBe(git(p.repoPath, 'rev-parse', task.branch!));
    expect(h.store.getTask(task.id)!.pushedAt).not.toBeNull();
    expect((await open()).statusCode).toBe(200); // again is harmless
  });

  it('never overwrites different work on the remote', async () => {
    const { p, remote, task, open } = await finished();
    git(p.repoPath, 'commit', '-q', '--allow-empty', '-m', 'other work');
    git(p.repoPath, 'push', '-q', remote, `main:refs/heads/${task.branch}`);
    const before = git(remote, 'rev-parse', task.branch!);
    const response = await open();
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toContain('git push failed');
    expect(git(remote, 'rev-parse', task.branch!)).toBe(before);
  });

  it('explains when there is nothing to open', async () => {
    expect((await (await finished({ prompt: '[fake:nochange]' })).open()).json().error).toContain('no changes');
    expect((await (await finished({}, null)).open()).json().error).toContain('not a GitHub repository');
  });

  it('waits until the task has stopped', async () => {
    const { h, task, open } = await finished();
    h.store.updateTask(task.id, { status: 'queued' });
    expect((await open()).statusCode).toBe(409);
  });
});

it('reads GitHub addresses, without any login in them', () => {
  for (const url of [
    'https://github.com/me/demo', 'https://github.com/me/demo.git', 'https://user:token@github.com/me/demo.git',
    'git@github.com:me/demo.git', 'ssh://git@github.com/me/demo.git', 'ssh://git@ssh.github.com:443/me/demo.git',
  ]) expect(parseGitHubRepo(url), url).toBe('me/demo');
  for (const url of ['https://gitlab.com/me/demo', 'https://github.com.evil.example/me/demo', '/tmp/demo', 'https://github.com/me']) {
    expect(parseGitHubRepo(url), url).toBeNull();
  }
});

it('mentions the task it builds on, and keeps long prompts short', () => {
  const url = pullRequestUrl('me/demo', 'main', { title: 't', prompt: 'x'.repeat(9000), branch: 'agent-queue/2-t', dependsOn: 1 });
  expect(url.length).toBeLessThan(4000);
  expect(new URL(url).searchParams.get('body')).toContain('task 1');
});
