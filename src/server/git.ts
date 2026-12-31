import { execFile } from 'node:child_process';
import { existsSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { DiffSummary } from '../shared/types.ts';

const exec = promisify(execFile);

/**
 * Runs git with no shell. This app never merges or deletes a branch, and pushes
 * only a task's own branch, when the user asks for a pull request.
 */
async function git(cwd: string, args: string[], options: { timeout?: number; maxBuffer?: number } = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' };
  // Set when the server is itself started from a git hook; they would point git at the wrong repo.
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[key];
  try {
    const { stdout } = await exec('git', args, {
      cwd, env, maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024, timeout: options.timeout ?? 120_000,
    });
    return stdout;
  } catch (error) {
    const { stderr, stdout, message } = error as { stderr?: string; stdout?: string; message: string };
    // Some remote addresses have a password or token in them.
    const reason = (stderr || stdout || message).trim().replace(/:\/\/[^/@\s]+@/g, '://');
    // Skips over any "-c name=value" options.
    const command = args.find((arg, i) => arg !== '-c' && args[i - 1] !== '-c');
    throw new Error(`git ${command} failed: ${reason}`);
  }
}

async function succeeds(cwd: string, args: string[]) {
  return git(cwd, args).then(() => true, () => false);
}

export const branchExists = (repo: string, branch: string) =>
  succeeds(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);

/** Returns the repo's real top-level path, or throws a message for the user. */
export async function validateRepo(path: string, baseBranch: string): Promise<string> {
  if (!existsSync(path)) throw new Error(`Folder not found: ${path}`);
  let top: string;
  try {
    top = (await git(path, ['rev-parse', '--show-toplevel'])).trim();
  } catch {
    throw new Error(`Not a git repository: ${path}`);
  }
  if (realpathSync(top) !== realpathSync(path)) throw new Error(`Use the top folder of the repository: ${top}`);
  if (!(await branchExists(top, baseBranch))) throw new Error(`No local branch named "${baseBranch}" in ${top}`);
  return top;
}

/** The repository that a folder belongs to, even if it is a subfolder or a worktree of it. */
export async function findRepo(folder: string): Promise<{ path: string; baseBranch: string } | null> {
  const common = realpathSync(resolve(folder, (await git(folder, ['rev-parse', '--git-common-dir'])).trim()));
  // Leaves out bare repositories and submodules, whose git folder is somewhere else.
  if (basename(common) !== '.git') return null;
  const path = dirname(common);
  const remoteDefault = await git(path, ['symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD']).catch(() => '');
  const candidates = [remoteDefault.trim().replace(/^origin\//, ''), 'main', 'master', await currentBranch(path)];
  for (const baseBranch of candidates) {
    if (baseBranch && (await branchExists(path, baseBranch))) return { path, baseBranch };
  }
  return null;
}

/** The origin remote's address, as written and after the user's own git shortcuts are applied. */
export async function originUrls(repo: string): Promise<string[]> {
  const urls = await Promise.all([['config', '--get', 'remote.origin.url'], ['remote', 'get-url', 'origin']]
    .map((args) => git(repo, args).catch(() => '')));
  return urls.map((url) => url.trim()).filter(Boolean);
}

/** Whether this computer knows of a copy of the branch on the remote. */
export const wasPushed = (repo: string, branch: string) =>
  succeeds(repo, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`]);

/**
 * Updates origin/<branch> and what is known of the task branches there, as any git app does.
 * It changes no local branch and no files.
 */
export async function fetchBranch(repo: string, branch: string) {
  // This runs in the background, so SSH must fail rather than ask for a password.
  const ownSsh = process.env.GIT_SSH_COMMAND || (await git(repo, ['config', '--get', 'core.sshCommand']).catch(() => ''));
  const quiet = ownSsh ? [] : ['-c', 'core.sshCommand=ssh -o BatchMode=yes'];
  await git(repo, [...quiet, 'fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
    // A pattern does not fail if a branch was deleted on the remote, and keeps its last known commit.
    '+refs/heads/agent-queue/*:refs/remotes/origin/agent-queue/*'], { timeout: 60_000 });
}

/** The latest known commits of a branch, here and on the remote. */
export async function baseTips(repo: string, branch: string): Promise<string[]> {
  const tips = await Promise.all([`refs/heads/${branch}`, `refs/remotes/origin/${branch}`]
    .map((ref) => git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).catch(() => '')));
  return [...new Set(tips.map((t) => t.trim()).filter(Boolean))];
}

/** A task branch's latest commits: here, and on the remote if commits were added to it there. */
export async function taskTips(repo: string, branch: string): Promise<string[]> {
  const local = await branchTip(repo, branch).catch(() => null);
  if (!local) return [];
  const remote = await git(repo, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}^{commit}`])
    .then((tip) => tip.trim(), () => '');
  const added = remote && remote !== local && (await succeeds(repo, ['merge-base', '--is-ancestor', local, remote]));
  return added ? [local, remote] : [local];
}

/** Whether a commit's changes are in `base`, by a merge, a rebase or a squash. */
export async function isMerged(repo: string, tip: string, base: string): Promise<boolean> {
  if (await succeeds(repo, ['merge-base', '--is-ancestor', tip, base])) return true;
  const out = (args: string[]) => git(repo, args).then((s) => s.trim(), () => '');
  const fork = await out(['merge-base', tip, base]);
  if (!fork) return false;
  // Rebased: every commit has a twin with the same changes in base. "-" marks those.
  const allThere = (cherry: string) => cherry !== '' && cherry.split('\n').every((line) => line.startsWith('-'));
  if (allThere(await out(['cherry', base, tip]))) return true;
  // Squashed: the branch as one commit has a twin. The commit made here is on no branch.
  const squashed = await out(['-c', 'user.name=Agent Queue', '-c', 'user.email=agent-queue@localhost',
    'commit-tree', '--no-gpg-sign', `${tip}^{tree}`, '-p', fork, '-m', 'squashed']);
  if (squashed && allThere(await out(['cherry', base, squashed]))) return true;
  // Merged with other edits around it: merging again would change nothing.
  const merged = await out(['merge-tree', '--write-tree', base, tip]);
  return merged !== '' && merged === (await out(['rev-parse', `${base}^{tree}`]));
}

/** Removes a worktree's folder, but not its branch. Git refuses if it holds uncommitted work. */
export async function removeWorktree(repo: string, path: string) {
  await git(repo, ['worktree', 'remove', path]);
}

/** Never forces, so it cannot overwrite work that is already on the remote. */
export async function pushBranch(repo: string, branch: string) {
  // The repo's own pre-push hook runs, and may be slow.
  await git(repo, ['push', 'origin', `refs/heads/${branch}:refs/heads/${branch}`], { timeout: 5 * 60_000 });
}

export async function branchTip(repo: string, branch: string) {
  return (await git(repo, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`])).trim();
}

/**
 * Makes the worktree, or picks up one left by an earlier run. Safe to call again
 * after a crash. Returns true if the worktree is new.
 */
export async function ensureWorktree(repo: string, path: string, branch: string, startCommit: string): Promise<boolean> {
  if (existsSync(path)) {
    const top = await git(path, ['rev-parse', '--show-toplevel']).catch(() => '');
    if (top && realpathSync(top.trim()) === realpathSync(path)) {
      // Nothing else is using this worktree, so a lock can only be from a stopped process.
      const lock = (await git(path, ['rev-parse', '--git-path', 'index.lock'])).trim();
      rmSync(resolve(path, lock), { force: true });
      return false;
    }
    throw new Error(`${path} exists but is not this task's worktree. Move it away, then retry.`);
  }
  await git(repo, ['worktree', 'prune']);
  if (await branchExists(repo, branch)) await git(repo, ['worktree', 'add', path, branch]);
  else await git(repo, ['worktree', 'add', '--no-track', '-b', branch, path, startCommit]);
  return true;
}

export async function currentBranch(worktree: string) {
  return (await git(worktree, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => '')).trim();
}

/** Commits everything in the worktree. Returns false if there was nothing to commit. */
export async function commitAll(worktree: string, message: string): Promise<boolean> {
  await git(worktree, ['add', '-A']);
  if (await succeeds(worktree, ['diff', '--cached', '--quiet'])) return false;
  // The repo's own commit hooks run, and may be slow.
  await git(worktree, ['commit', '-m', message], { timeout: 5 * 60_000 });
  return true;
}

export async function diffSummary(repo: string, from: string, to: string): Promise<DiffSummary> {
  const out = await git(repo, ['diff', '--shortstat', '--no-ext-diff', from, to, '--']);
  const count = (pattern: RegExp) => Number(pattern.exec(out)?.[1] ?? 0);
  return {
    files: count(/(\d+) files? changed/),
    insertions: count(/(\d+) insertion/),
    deletions: count(/(\d+) deletion/),
  };
}

export const diffText = (repo: string, from: string, to: string) =>
  git(repo, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', from, to, '--']);
