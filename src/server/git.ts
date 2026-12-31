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
    throw new Error(`git ${args[0]} failed: ${reason}`);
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
