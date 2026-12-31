import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { findClaudeProjects, suggestCommands } from '../src/server/discover.ts';
import { git, makeRepo, tempDir } from './helpers.ts';

function claudeDir(dir: string, settings: string[], sessions: string[]) {
  const config = join(dir, 'config');
  mkdirSync(join(config, 'projects'), { recursive: true });
  writeFileSync(join(config, '.claude.json'), JSON.stringify({
    oauthAccount: { emailAddress: 'private@example.com' }, projects: Object.fromEntries(settings.map((p) => [p, {}])),
  }));
  sessions.forEach((cwd, i) => {
    mkdirSync(join(config, 'projects', `p${i}`));
    writeFileSync(join(config, 'projects', `p${i}`, 's.jsonl'),
      `not json\n${JSON.stringify({ type: 'mode' })}\n${JSON.stringify({ cwd, message: 'private words' })}\n`);
  });
  return { CLAUDE_CONFIG_DIR: config };
}

it('finds each repository once, from settings and sessions', async () => {
  const dir = tempDir();
  const [a, b] = [makeRepo(dir, 'alpha'), makeRepo(dir, 'beta')];
  mkdirSync(join(a, 'src'));
  git(a, 'worktree', 'add', '-q', '-b', 'side', join(dir, 'alpha-side'));
  mkdirSync(join(dir, 'plain'));
  const env = claudeDir(dir, [a, join(dir, 'plain'), join(dir, 'gone')], [join(a, 'src'), join(dir, 'alpha-side'), b]);
  const found = await findClaudeProjects(join(dir, 'data'), env);
  expect(found.map((p) => [p.name, p.repoPath, p.baseBranch])).toEqual([['alpha', a, 'main'], ['beta', b, 'main']]);
  expect(JSON.stringify(found)).not.toContain('private');
});

it('tells apart repositories with the same name, and skips its own data', async () => {
  const dir = tempDir();
  const paths = ['one', 'two', 'data'].map((parent) => { mkdirSync(join(dir, parent)); return makeRepo(join(dir, parent), 'app'); });
  const found = await findClaudeProjects(join(dir, 'data'), claudeDir(dir, paths, []));
  expect(found.map((p) => p.name)).toEqual(['app (one)', 'app (two)']);
});

it('uses the current branch when there is no main, and copes with no Claude Code files', async () => {
  const dir = tempDir();
  const repo = makeRepo(dir);
  git(repo, 'branch', '-m', 'trunk');
  expect((await findClaudeProjects(join(dir, 'data'), claudeDir(dir, [repo], [])))[0]!.baseBranch).toBe('trunk');
  expect(await findClaudeProjects(dir, { CLAUDE_CONFIG_DIR: join(dir, 'missing') })).toEqual([]);
});

it('suggests commands', () => {
  const suggest = (files: Record<string, string>) => {
    const dir = tempDir();
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    return Object.values(suggestCommands(dir));
  };
  const pkg = (scripts: object) => JSON.stringify({ scripts });
  expect(suggest({ 'package.json': pkg({ test: 'vitest' }), 'package-lock.json': '' })).toEqual(['npm ci', 'CI=true npm run test']);
  expect(suggest({ 'package.json': pkg({ test: 'echo "Error: no test specified" && exit 1', build: 'x' }), 'pnpm-lock.yaml': '' }))
    .toEqual(['pnpm install --frozen-lockfile', 'pnpm run build']);
  expect(suggest({ 'package.json': 'broken' })).toEqual(['npm install', '']);
  expect(suggest({ 'go.mod': '' })).toEqual(['', 'go test ./...']);
  expect(suggest({})).toEqual(['', '']);
});
