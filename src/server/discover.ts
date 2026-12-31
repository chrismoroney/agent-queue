import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import type { FoundProject } from '../shared/types.ts';
import { findRepo } from './git.ts';

/** The first part of a session file, which is enough to reach its folder. */
const HEAD_BYTES = 256 * 1024;

/**
 * Finds the git repositories that Claude Code has been used in on this computer.
 * It reads folder paths only: nothing else in Claude Code's files is kept or returned.
 */
export async function findClaudeProjects(ignoreInside: string, env = process.env): Promise<FoundProject[]> {
  const configDir = env.CLAUDE_CONFIG_DIR;
  const folders = new Set([
    ...(await foldersFromSettings(join(configDir ?? homedir(), '.claude.json'))),
    ...(await foldersFromSessions(join(configDir ?? join(homedir(), '.claude'), 'projects'))),
  ]);
  const repos = await Promise.all([...folders].filter((f) => existsSync(f)).map((f) => findRepo(f).catch(() => null)));

  // Subfolders and worktrees all lead to the same repository.
  const found = new Map<string, FoundProject>();
  for (const repo of repos) {
    if (!repo || found.has(repo.path) || repo.path.startsWith(ignoreInside + sep)) continue;
    found.set(repo.path, {
      name: basename(repo.path), repoPath: repo.path, baseBranch: repo.baseBranch, ...suggestCommands(repo.path),
    });
  }
  const list = [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
  // Two repositories can have the same folder name.
  const names = list.map((p) => p.name.toLowerCase());
  return list.map((p) => (names.filter((n) => n === p.name.toLowerCase()).length > 1
    ? { ...p, name: `${p.name} (${basename(dirname(p.repoPath))})` } : p));
}

/** Projects opened interactively. The same file holds account details, which are ignored. */
async function foldersFromSettings(file: string): Promise<string[]> {
  try {
    return Object.keys(JSON.parse(await readFile(file, 'utf8')).projects ?? {});
  } catch {
    return [];
  }
}

/** Every session has a file, in one folder per project, that says where it ran. */
async function foldersFromSessions(dir: string): Promise<string[]> {
  const projects = await readdir(dir).catch(() => []);
  const folders = await Promise.all(projects.map((name) => newestSessionFolder(join(dir, name)).catch(() => null)));
  return folders.filter((f) => f !== null);
}

async function newestSessionFolder(dir: string): Promise<string | null> {
  const files = (await readdir(dir)).filter((f) => f.endsWith('.jsonl')).map((f) => join(dir, f));
  const dated = await Promise.all(files.map(async (file) => ({ file, at: (await stat(file)).mtimeMs })));
  dated.sort((a, b) => b.at - a.at);
  for (const { file } of dated.slice(0, 3)) {
    const handle = await open(file);
    try {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0);
      for (const line of buffer.toString('utf8', 0, bytesRead).split('\n')) {
        try {
          const { cwd } = JSON.parse(line);
          if (typeof cwd === 'string') return cwd;
        } catch { /* cut off, or not JSON */ }
      }
    } finally {
      await handle.close();
    }
  }
  return null;
}

/** Guesses commands from the files in a repository. The user can change them before importing. */
export function suggestCommands(repo: string): { setupCommand: string; checkCommand: string } {
  const has = (file: string) => existsSync(join(repo, file));
  if (has('package.json')) {
    let scripts: Record<string, string> = {};
    try { scripts = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).scripts ?? {}; } catch { /* unreadable */ }
    const [tool, setupCommand] = has('pnpm-lock.yaml') ? ['pnpm', 'pnpm install --frozen-lockfile']
      : has('yarn.lock') ? ['yarn', 'yarn install']
      : has('bun.lock') || has('bun.lockb') ? ['bun', 'bun install --frozen-lockfile']
      : has('package-lock.json') ? ['npm', 'npm ci'] : ['npm', 'npm install'];
    const hasTests = scripts.test && !scripts.test.includes('no test specified');
    // CI=true stops some test runners from waiting for file changes.
    return { setupCommand, checkCommand: hasTests ? `CI=true ${tool} run test` : scripts.build ? `${tool} run build` : '' };
  }
  if (has('Cargo.toml')) return { setupCommand: '', checkCommand: 'cargo test' };
  if (has('go.mod')) return { setupCommand: '', checkCommand: 'go test ./...' };
  return { setupCommand: '', checkCommand: '' };
}

/** The same repository can be reached through links or, on a Mac, different upper and lower case. */
export function samePath(a: string, b: string) {
  try { return realpathSync.native(a) === realpathSync.native(b); } catch { return a === b; }
}
