import type { Project, Task } from '../shared/types.ts';
import { branchTip, originUrls, pushBranch } from './git.ts';

const MAX_PROMPT = 2000;

/**
 * Pushes one task's branch and returns the address of GitHub's page for opening a
 * pull request from it. The user reviews and creates the pull request there. This
 * is the only place that pushes. It runs when the user clicks the button, or when a
 * task is done in a project where the user turned that on.
 */
export async function preparePullRequest(project: Project, task: Task): Promise<string> {
  const { branch, baseCommit } = task;
  if (!branch || !baseCommit) throw new Error('This task has no branch yet.');
  const tip = await branchTip(project.repoPath, branch).catch(() => {
    throw new Error(`The branch ${branch} no longer exists.`);
  });
  if (tip === baseCommit) throw new Error('This task made no changes, so there is nothing to open a pull request for.');

  const repo = (await originUrls(project.repoPath)).map(parseGitHubRepo).find((r) => r !== null);
  if (!repo) throw new Error('This project\'s "origin" remote is not a GitHub repository.');
  await pushBranch(project.repoPath, branch);
  return pullRequestUrl(repo, project.baseBranch, task);
}

/** Returns "owner/name" only, so that a token inside the address goes no further. */
export function parseGitHubRepo(url: string): string | null {
  const match = /^(?:https?:\/\/(?:[^/@]*@)?(?:www\.)?github\.com\/|(?:ssh:\/\/)?git@(?:ssh\.)?github\.com(?::443)?[:/])([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return match ? `${match[1]}/${match[2]}` : null;
}

export function pullRequestUrl(repo: string, base: string, task: Pick<Task, 'title' | 'prompt' | 'branch' | 'dependsOn'>) {
  const prompt = task.prompt.length > MAX_PROMPT ? `${task.prompt.slice(0, MAX_PROMPT)}…` : task.prompt;
  const body = [
    task.dependsOn && `This also includes the changes of the task it builds on (task ${task.dependsOn}).`,
    `The task given to the agent:\n\n${prompt.replace(/^/gm, '> ')}`,
  ].filter(Boolean).join('\n\n');
  const path = (name: string) => name.split('/').map(encodeURIComponent).join('/');
  const query = new URLSearchParams({ expand: '1', title: task.title, body });
  return `https://github.com/${repo}/compare/${path(base)}...${path(task.branch!)}?${query}`;
}
