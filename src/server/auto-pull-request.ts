import { execFile } from 'node:child_process';
import { preparePullRequest } from './pull-request.ts';
import type { Store } from './store.ts';

/** Opens a page in the user's browser. Done from here because browsers block tabs that no click asked for. */
export function openInBrowser(url: string): Promise<void> {
  const command = process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open';
  return new Promise((resolve, reject) => {
    execFile(command, [url], { timeout: 15_000 }, (error) => (error ? reject(new Error('Your browser could not be opened.')) : resolve()));
  });
}

/**
 * For projects where the user turned it on: pushes a finished task's branch and opens the page for its pull
 * request, as the button on the task page does. Never throws, because the task itself is done either way.
 */
export async function autoPullRequest(store: Store, taskId: number, runId: number, open = openInBrowser) {
  const task = store.getTask(taskId)!;
  const project = store.getProject(task.projectId)!; // read again, as it may have been turned off meanwhile
  if (!project.autoPullRequest) return;
  try {
    const url = await preparePullRequest(project, task);
    store.markTask(taskId, { pushedAt: Date.now() });
    store.addLog(taskId, runId, 'system', `Pushed ${task.branch} to GitHub.`);
    await open(url);
    store.addLog(taskId, runId, 'system', 'Opened the pull request page in your browser.');
  } catch (error) {
    store.addLog(taskId, runId, 'error', `The pull request page was not opened. ${(error as Error).message}`);
    store.updateTask(taskId, { statusReason: 'The pull request page could not be opened by itself. Use the button on the task\'s page.' });
  }
}
