import { realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { PROVIDER_IDS, type Project, type ProviderId, type Task } from '../shared/types.ts';
import { samePath } from './discover.ts';
import { findRepo } from './git.ts';
import type { ProviderMap } from './providers/types.ts';
import type { Store } from './store.ts';

const MAX_WAITING = 30;
const LISTED = 30;

const folder = { type: 'string', minLength: 1, maxLength: 4096 } as const;
const id = { type: 'integer', minimum: 1 } as const;
const body = <P extends object>(required: string[], properties: P) => ({
  schema: { body: { type: 'object', additionalProperties: false, required: ['folder', ...required], properties: { folder, ...properties } } },
});

class AgentError extends Error {
  constructor(readonly statusCode: number, message: string) { super(message); }
}

interface Options { store: Store; providers: ProviderMap; dataDir: string; turnedOff: (id: ProviderId) => string }

/**
 * What agent-tool.js uses. An agent reaches only the project whose folder it works in, so that what
 * a Codex-only project holds does not end up in Claude, or the reverse. Suggested tasks wait for the user.
 */
export function addAgentApi(app: FastifyInstance, { store, providers, dataDir, turnedOff }: Options) {
  const findProject = async (path: string): Promise<Project> => {
    let real: string;
    try { real = realpathSync(path); } catch { throw new AgentError(400, 'That folder does not exist.'); }
    if (`${real}${sep}`.startsWith(join(dataDir, 'worktrees') + sep)) {
      throw new AgentError(403, 'You are running as an Agent Queue task. Do the work yourself, and mention any follow-up in your final answer.');
    }
    const repo = await findRepo(real).catch(() => null);
    const project = repo && store.listProjects().find((p) => samePath(p.repoPath, repo.path));
    if (!project) throw new AgentError(404, 'This folder is not a project in Agent Queue. Ask the user to add it on the Projects page.');
    return project;
  };
  const brief = ({ id, title, status, statusReason, provider, dependsOn, branch, mergedAt }: Task) => ({
    id, title, status, ...(statusReason && { statusReason }), provider, ...(dependsOn && { after: dependsOn }),
    ...(branch && { branch }), merged: mergedAt !== null,
  });

  app.post<{ Body: { folder: string; title: string; prompt: string; provider?: ProviderId; after?: number; agent?: string } }>(
    '/api/agent/suggest', body(['title', 'prompt'], {
      title: { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' },
      prompt: { type: 'string', minLength: 1, maxLength: 50_000, pattern: '\\S' },
      provider: { enum: PROVIDER_IDS }, after: id, agent: { type: 'string', maxLength: 60 },
    }), async (request, reply) => {
      const { title, prompt, provider, after, agent } = request.body;
      const project = await findProject(request.body.folder);
      const chosen = provider ?? project.defaultProvider;
      if (!project.allowedProviders.includes(chosen)) throw new AgentError(400, `${project.name} does not allow the ${chosen} provider.`);
      if (!providers.has(chosen)) throw new AgentError(400, turnedOff(chosen));
      const tasks = store.listTasks().filter((t) => t.projectId === project.id);
      if (after && !tasks.some((t) => t.id === after)) throw new AgentError(400, `There is no task ${after} in this project.`);
      if (tasks.filter((t) => t.status === 'suggested').length >= MAX_WAITING) {
        throw new AgentError(429, `${MAX_WAITING} suggestions are already waiting for the user in this project. Stop adding more.`);
      }
      const task = store.createTask({
        projectId: project.id, title: title.trim(), prompt: prompt.trim(), provider: chosen, dependsOn: after ?? null,
        independent: false, priority: 0, timeLimitMinutes: 60,
        status: 'suggested', statusReason: `Suggested by ${agent?.trim() || 'an agent'}. Waiting for your approval.`,
      });
      reply.code(201);
      return { ...brief(task), next: 'Tell the user that it is waiting for their approval in Agent Queue. It does not run before that.' };
    });

  app.post<{ Body: { folder: string } }>('/api/agent/list', body([], {}), async (request) => {
    const project = await findProject(request.body.folder);
    const tasks = store.listTasks().filter((t) => t.projectId === project.id && !t.archivedAt).sort((a, b) => b.id - a.id);
    return { project: project.name, tasks: tasks.slice(0, LISTED).map(brief), ...(tasks.length > LISTED && { older: tasks.length - LISTED }) };
  });

  app.post<{ Body: { folder: string; id: number } }>('/api/agent/get', body(['id'], { id }), async (request) => {
    const project = await findProject(request.body.folder);
    const task = store.getTask(request.body.id);
    if (task?.projectId !== project.id) throw new AgentError(404, `There is no task ${request.body.id} in this project.`);
    const runs = store.listRuns(task.id);
    return { ...brief(task), prompt: task.prompt, answer: runs.findLast((r) => r.output)?.output ?? '', check: runs.at(-1)?.checkResult ?? null };
  });
}
