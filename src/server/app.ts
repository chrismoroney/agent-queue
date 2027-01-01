import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { PROVIDER_IDS, REPEATS } from '../shared/types.ts';
import type { BoardState, LogLine, ProjectInput, ProviderId, ProviderState, Repeat, Settings, Task } from '../shared/types.ts';
import { findClaudeProjects, samePath } from './discover.ts';
import { branchExists, diffText, validateRepo } from './git.ts';
import { addAgentApi } from './agent-api.ts';
import type { KeepAwake } from './keep-awake.ts';
import type { MergeWatcher } from './merges.ts';
import { preparePullRequest } from './pull-request.ts';
import type { ProviderMap } from './providers/types.ts';
import type { Scheduler } from './scheduler.ts';
import type { Store } from './store.ts';

const MAX_DIFF = 1_000_000;
const AGENT_TOOL = resolve(import.meta.dirname, '../../agent-tool.js');

class HttpError extends Error {
  constructor(readonly statusCode: number, message: string) { super(message); }
}

export interface AppOptions {
  store: Store;
  scheduler: Scheduler;
  merges: MergeWatcher;
  /** Only on a Mac. */
  keepAwake?: KeepAwake;
  /** Only these can be used, whatever a project allows. */
  providers: ProviderMap;
  /** Whether the user's config file left some out. */
  limited?: boolean;
  port: number;
  /** Where task worktrees and other data live. */
  dataDir: string;
  /** The built UI, if there is one to serve. */
  webRoot?: string;
}

const id = { type: 'integer', minimum: 1 } as const;
const name = { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' } as const;
const provider = { enum: PROVIDER_IDS } as const;
const params = { type: 'object', properties: { id: { type: 'string', pattern: '^[0-9]{1,15}$' } } } as const;

const projectBody = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'repoPath', 'baseBranch', 'allowedProviders', 'defaultProvider'],
  properties: {
    name,
    repoPath: { type: 'string', minLength: 1 },
    baseBranch: { type: 'string', minLength: 1 },
    setupCommand: { type: 'string', default: '' },
    checkCommand: { type: 'string', default: '' },
    allowedProviders: { type: 'array', items: provider, minItems: 1, uniqueItems: true },
    defaultProvider: provider,
    autoPullRequest: { type: 'boolean', default: false },
  },
} as const;

// A date alone is refused, because JavaScript would read it as midnight in UTC.
const startAt = {
  anyOf: [{ type: 'string', maxLength: 40, pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}' }, { type: 'null' }],
  description: 'Like 2027-01-31T02:00, in local time unless it ends with Z or an offset',
} as const;
const repeat = { enum: [...REPEATS, null] } as const;
const YEAR_MS = 366 * 24 * 60 * 60_000;

function parseStart(value: string | null | undefined): number | null {
  if (!value) return null;
  const at = Date.parse(value);
  if (Number.isNaN(at)) throw new HttpError(400, 'That start time is not a valid date and time.');
  // The form has no seconds, so the current minute must count.
  if (at < Date.now() - 60_000) throw new HttpError(400, 'That start time has already passed.');
  if (at > Date.now() + YEAR_MS) throw new HttpError(400, 'Choose a start time within the next year.');
  return at;
}

const taskBody = {
  type: 'object',
  additionalProperties: false,
  required: ['project', 'prompt'],
  properties: {
    project: { anyOf: [id, name], description: 'Project id or name' },
    title: { type: 'string', maxLength: 200 },
    prompt: { type: 'string', minLength: 1, maxLength: 200_000, pattern: '\\S' },
    provider,
    dependsOn: { anyOf: [id, { type: 'null' }] },
    independent: { type: 'boolean', default: false },
    priority: { type: 'integer', minimum: -1000, maximum: 1000, default: 0 },
    timeLimitMinutes: { type: 'number', minimum: 1, maximum: 1440, default: 60 },
    startAt,
    repeat,
  },
} as const;

interface TaskBody {
  project: number | string;
  title?: string;
  prompt: string;
  provider?: ProviderId;
  dependsOn?: number | null;
  independent: boolean;
  priority: number;
  timeLimitMinutes: number;
  startAt?: string | null;
  repeat?: Repeat | null;
}

export function buildApp({ store, scheduler, merges, keepAwake, limited = false, providers, port, dataDir, webRoot }: AppOptions): FastifyInstance {
  const app = Fastify({
    forceCloseConnections: true,
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false, allowUnionTypes: true } },
  });
  // Only JSON bodies. A web page cannot send those to another origin without a preflight.
  app.removeContentTypeParser('text/plain');

  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const origins = new Set([...hosts].map((host) => `http://${host}`));
  app.addHook('onRequest', async (request) => {
    // The Host check stops DNS rebinding, where a hostile name resolves to 127.0.0.1.
    if (!hosts.has(request.headers.host ?? '')) throw new HttpError(403, 'Unknown host.');
    const { origin } = request.headers;
    if (origin !== undefined && !origins.has(origin)) throw new HttpError(403, 'Other origins are not allowed.');
    const site = request.headers['sec-fetch-site'];
    if (request.url.startsWith('/api') && (site === 'cross-site' || site === 'same-site')) {
      throw new HttpError(403, 'Other origins are not allowed.');
    }
  });
  app.addHook('onSend', async (_request, reply) => {
    reply.header('X-Frame-Options', 'DENY');
    reply.header('X-Content-Type-Options', 'nosniff');
  });
  app.setErrorHandler((error: Error & { statusCode?: number }, _request, reply) => {
    const status = error.statusCode ?? 500;
    if (status >= 500) console.error(error);
    reply.code(status).send({ error: error.message });
  });

  const findTask = (request: { params: unknown }): Task => {
    const task = store.getTask(Number((request.params as { id: string }).id));
    if (!task) throw new HttpError(404, 'No such task.');
    return task;
  };

  const turnedOff = (id: ProviderId) => `The ${id} provider is turned off on this computer.`;

  const listProviders = (): ProviderState[] => [...providers.values()].map((p) => {
    const pause = store.getPause(p.id);
    return { id: p.id, label: p.label, pausedUntil: pause?.until ?? null, pauseReason: pause?.reason ?? '' };
  });

  /** So that a suggestion can always be dismissed without leaving a queued task behind. */
  const mustBeApproved = (taskId: number | null | undefined) => {
    if (taskId && store.getTask(taskId)?.status === 'suggested') throw new HttpError(409, `Approve task ${taskId} first, because this one builds on it.`);
  };

  const waitingFor = (task: Task) => (task.status === 'queued' ? scheduler.waitingFor(task) : '');

  // Board
  app.get('/api/state', async (): Promise<BoardState> => {
    const runs = new Map(store.lastRuns().map(({ output: _, checkOutput: __, ...run }) => [run.taskId, run]));
    return {
      projects: store.listProjects(),
      tasks: store.listTasks().map((task) => ({
        ...task, waitingFor: waitingFor(task), lastRun: runs.get(task.id) ?? null,
      })),
      providers: listProviders(),
      settings: store.getSettings(),
      summarySince: store.getSummarySince(),
      keepingAwake: keepAwake?.active ?? false,
      mergeProblems: merges.problems,
      limited,
      agentTool: AGENT_TOOL,
    };
  });

  app.put<{ Body: { since: number } }>('/api/summary', {
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['since'],
        properties: { since: { type: 'integer', minimum: 0 } },
      },
    },
  }, async (request) => {
    // Never move into the future, which would hide tasks that have not finished yet.
    store.setSummarySince(Math.min(request.body.since, Date.now()));
    return { summarySince: store.getSummarySince() };
  });

  app.put<{ Body: Settings }>('/api/settings', {
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['maxConcurrent'],
        properties: { maxConcurrent: { type: 'integer', minimum: 1, maximum: 20 } },
      },
    },
  }, async (request) => {
    store.setSettings(request.body);
    scheduler.tick();
    return store.getSettings();
  });

  app.post<{ Params: { id: ProviderId } }>('/api/providers/:id/resume', async (request) => {
    if (!providers.has(request.params.id)) throw new HttpError(404, 'No such provider.');
    store.clearPause(request.params.id);
    scheduler.tick();
    return { ok: true };
  });

  // Projects
  const cleanProject = async (input: ProjectInput, existingId?: number): Promise<ProjectInput> => {
    const clean = { ...input, name: input.name.trim(), baseBranch: input.baseBranch.trim() };
    const unavailable = clean.allowedProviders.find((p) => !providers.has(p));
    if (unavailable) throw new HttpError(400, turnedOff(unavailable));
    if (!clean.allowedProviders.includes(clean.defaultProvider)) {
      throw new HttpError(400, 'The default provider must be one of the allowed providers.');
    }
    const sameName = store.findProject(clean.name);
    if (sameName && sameName.id !== existingId) throw new HttpError(409, 'A project with that name already exists.');
    const path = clean.repoPath.trim().replace(/^~(?=\/|$)/, homedir());
    if (!isAbsolute(path)) throw new HttpError(400, 'Use a full path to the repository, starting with / or ~.');
    try {
      clean.repoPath = await validateRepo(path, clean.baseBranch);
    } catch (error) {
      throw new HttpError(400, (error as Error).message);
    }
    return clean;
  };

  app.get('/api/projects/found', async () => {
    const added = store.listProjects();
    return (await findClaudeProjects(dataDir)).filter((f) => !added.some((p) => samePath(p.repoPath, f.repoPath)));
  });

  app.post<{ Body: ProjectInput }>('/api/projects', { schema: { body: projectBody } }, async (request, reply) => {
    reply.code(201);
    return store.createProject(await cleanProject(request.body));
  });

  app.put<{ Params: { id: string }; Body: ProjectInput }>(
    '/api/projects/:id', { schema: { params, body: projectBody } }, async (request) => {
      const project = store.getProject(Number(request.params.id));
      if (!project) throw new HttpError(404, 'No such project.');
      const clean = await cleanProject(request.body, project.id);
      if (clean.repoPath !== project.repoPath && store.listTasks().some((t) => t.projectId === project.id)) {
        throw new HttpError(409, 'This project has tasks with branches in its repository. Add a new project instead.');
      }
      const updated = store.updateProject(project.id, clean);
      scheduler.tick();
      return updated;
    });

  // Tasks
  app.post<{ Body: TaskBody }>('/api/tasks', { schema: { body: taskBody } }, async (request, reply) => {
    const body = request.body;
    const project = typeof body.project === 'number'
      ? store.getProject(body.project) : store.findProject(body.project.trim());
    if (!project) throw new HttpError(400, 'No such project.');
    const chosen = body.provider ?? project.defaultProvider;
    if (!project.allowedProviders.includes(chosen)) {
      throw new HttpError(400, `${project.name} does not allow the ${chosen} provider.`);
    }
    if (!providers.has(chosen)) throw new HttpError(400, turnedOff(chosen));
    if (body.dependsOn && store.getTask(body.dependsOn)?.projectId !== project.id) {
      throw new HttpError(400, 'A task can only depend on a task in the same project.');
    }
    mustBeApproved(body.dependsOn);
    const startAt = parseStart(body.startAt);
    if (body.repeat && startAt === null) throw new HttpError(400, 'A repeating task needs a start time.');
    if (body.repeat && body.dependsOn) throw new HttpError(400, 'A repeating task cannot depend on another task.');
    const prompt = body.prompt.trim();
    const task = store.createTask({
      projectId: project.id,
      title: body.title?.trim() || prompt.split('\n')[0]!.slice(0, 80),
      prompt,
      provider: chosen,
      dependsOn: body.dependsOn ?? null,
      independent: body.independent,
      priority: body.priority,
      timeLimitMinutes: body.timeLimitMinutes,
      startAt,
      repeat: body.repeat ?? null,
      repeatFrom: body.repeat ? startAt : null,
    });
    scheduler.tick();
    reply.code(201);
    return store.getTask(task.id);
  });

  // Suggestions from agents
  addAgentApi(app, { store, providers, dataDir, turnedOff });

  app.post<{ Body: { title: string; prompt: string; provider: ProviderId; startAt?: string | null } }>('/api/tasks/:id/approve', {
    schema: {
      params,
      body: {
        type: 'object', additionalProperties: false, required: ['title', 'prompt', 'provider'],
        properties: { title: name, prompt: taskBody.properties.prompt, provider, startAt },
      },
    },
  }, async (request) => {
    const task = findTask(request);
    if (task.status !== 'suggested') throw new HttpError(409, 'This task is not waiting for approval.');
    const project = store.getProject(task.projectId)!;
    const { title, prompt, provider: chosen } = request.body;
    if (!project.allowedProviders.includes(chosen)) throw new HttpError(400, `${project.name} does not allow the ${chosen} provider.`);
    if (!providers.has(chosen)) throw new HttpError(400, turnedOff(chosen));
    mustBeApproved(task.dependsOn);
    store.updateTask(task.id, {
      title: title.trim(), prompt: prompt.trim(), provider: chosen, startAt: parseStart(request.body.startAt), status: 'queued', statusReason: '',
    });
    scheduler.tick();
    return { ok: true };
  });

  app.post('/api/tasks/:id/dismiss', { schema: { params } }, async (request) => {
    const task = findTask(request);
    if (task.status !== 'suggested') throw new HttpError(409, 'This task is not waiting for approval.');
    const next = store.listTasks().find((t) => t.dependsOn === task.id);
    if (next) throw new HttpError(409, `Task ${next.id} builds on this one. Dismiss that one first.`);
    store.deleteSuggestion(task.id);
    return { ok: true };
  });

  app.get('/api/tasks/:id', { schema: { params } }, async (request) => {
    const task = findTask(request);
    return { task: { ...task, waitingFor: waitingFor(task) }, runs: store.listRuns(task.id) };
  });

  app.get('/api/tasks/:id/diff', { schema: { params } }, async (request) => {
    const task = findTask(request);
    const project = store.getProject(task.projectId)!;
    if (!task.branch || !task.baseCommit || !(await branchExists(project.repoPath, task.branch))) return { diff: '' };
    const diff = await diffText(project.repoPath, task.baseCommit, task.branch);
    return { diff: diff.length > MAX_DIFF ? `${diff.slice(0, MAX_DIFF)}\n… (truncated)` : diff };
  });

  app.put<{ Body: { startAt: string | null; repeat?: Repeat | null } }>('/api/tasks/:id/start', {
    schema: { params, body: { type: 'object', additionalProperties: false, required: ['startAt'], properties: { startAt, repeat } } },
  }, async (request) => {
    const task = findTask(request);
    if (task.status !== 'queued' || scheduler.isActive(task.id)) {
      throw new HttpError(409, 'Only a queued task can have its start time changed.');
    }
    const startAt = parseStart(request.body.startAt);
    // Left out, it stays as it is.
    const repeats = request.body.repeat === undefined ? task.repeat : request.body.repeat;
    if (request.body.repeat && startAt === null) throw new HttpError(400, 'A repeating task needs a start time.');
    if (repeats && task.dependsOn) throw new HttpError(400, 'A repeating task cannot depend on another task.');
    scheduler.setStart(task.id, startAt, repeats);
    return { ok: true };
  });

  app.put<{ Body: { independent: boolean } }>('/api/tasks/:id/independent', {
    schema: {
      params,
      body: { type: 'object', additionalProperties: false, required: ['independent'], properties: { independent: { type: 'boolean' } } },
    },
  }, async (request) => {
    const task = findTask(request);
    if (task.status !== 'queued' || scheduler.isActive(task.id)) {
      throw new HttpError(409, 'Only a queued task can be made independent or not.');
    }
    scheduler.setIndependent(task.id, request.body.independent);
    return { ok: true };
  });

  app.post('/api/tasks/:id/cancel', { schema: { params } }, async (request) => {
    const task = findTask(request);
    if (task.status !== 'queued' && !scheduler.isActive(task.id)) throw new HttpError(409, 'This task is not queued or running.');
    scheduler.cancel(task.id);
    return { ok: true };
  });

  app.post<{ Body: { fresh?: boolean } }>('/api/tasks/:id/retry', {
    schema: {
      params,
      body: { type: 'object', additionalProperties: false, properties: { fresh: { type: 'boolean' } } },
    },
  }, async (request) => {
    const task = findTask(request);
    if (task.status !== 'failed' && task.status !== 'needs_me') {
      throw new HttpError(409, 'Only a failed task, or one that needs you, can be retried.');
    }
    const project = store.getProject(task.projectId)!;
    if (!project.allowedProviders.includes(task.provider)) {
      throw new HttpError(400, `${project.name} does not allow the ${task.provider} provider.`);
    }
    if (!providers.has(task.provider)) throw new HttpError(400, turnedOff(task.provider));
    scheduler.retry(task.id, request.body.fresh ?? false);
    return { ok: true };
  });

  app.post('/api/merges/check', async () => {
    const merged = () => store.listTasks().filter((t) => t.mergedAt !== null).length;
    const before = merged();
    const problems = await merges.check(true);
    return { problems, found: Math.max(0, merged() - before) };
  });
  // The page asks for this whenever the user comes back to it. The board then updates by itself.
  app.post('/api/merges/look', async () => {
    merges.look();
    return { ok: true };
  });

  app.post<{ Body: { archived: boolean } }>('/api/tasks/:id/archive', {
    schema: {
      params,
      body: { type: 'object', additionalProperties: false, required: ['archived'], properties: { archived: { type: 'boolean' } } },
    },
  }, async (request) => {
    const task = findTask(request);
    if (!request.body.archived) {
      store.markTask(task.id, { archivedAt: null });
      return { note: '' };
    }
    if (task.status === 'suggested' || task.status === 'queued' || scheduler.isActive(task.id)) throw new HttpError(409, 'Only a task that has stopped can be archived.');
    const waiting = store.listTasks().filter((t) => t.dependsOn === task.id && t.status === 'queued');
    if (task.status !== 'done' && waiting.length) {
      throw new HttpError(409, `Task ${waiting[0]!.id} is still waiting for this one. Cancel that task first.`);
    }
    return { note: await scheduler.archive(task) };
  });

  app.post('/api/tasks/:id/pull-request', { schema: { params } }, async (request) => {
    const task = findTask(request);
    if (task.status === 'queued' || scheduler.isActive(task.id)) {
      throw new HttpError(409, 'Wait until this task has stopped before opening a pull request.');
    }
    try {
      const url = await preparePullRequest(store.getProject(task.projectId)!, task);
      store.markTask(task.id, { pushedAt: Date.now() });
      return { url };
    } catch (error) {
      throw new HttpError(400, (error as Error).message);
    }
  });

  // Live updates, as server-sent events
  const openStream = (reply: FastifyReply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    });
    reply.raw.write('retry: 1000\n\n');
  };

  app.get('/api/events', async (request, reply) => {
    openStream(reply);
    // Many writes can happen at once, so send at most one notice per 100 ms.
    let pending: NodeJS.Timeout | undefined;
    const onChange = () => {
      pending ??= setTimeout(() => { pending = undefined; reply.raw.write('event: change\ndata: {}\n\n'); }, 100);
    };
    store.on('change', onChange);
    request.raw.on('close', () => { clearTimeout(pending); store.off('change', onChange); });
  });

  app.get('/api/tasks/:id/logs', { schema: { params } }, async (request, reply) => {
    const task = findTask(request);
    openStream(reply);
    const send = (line: LogLine) => reply.raw.write(`id: ${line.id}\ndata: ${JSON.stringify(line)}\n\n`);
    // After a dropped connection, the browser says which line it saw last.
    const after = Number(request.headers['last-event-id']) || 0;
    for (const line of store.listLogs(task.id, after)) send(line);
    const onLog = (line: LogLine, taskId: number) => { if (taskId === task.id) send(line); };
    store.on('log', onLog);
    request.raw.on('close', () => store.off('log', onLog));
  });

  if (webRoot && existsSync(join(webRoot, 'index.html'))) app.register(fastifyStatic, { root: webRoot });
  return app;
}
