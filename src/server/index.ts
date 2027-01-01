import { mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildApp } from './app.ts';
import { autoPullRequest } from './auto-pull-request.ts';
import { readProviderLimit } from './config.ts';
import { ClaudeProvider } from './providers/claude.ts';
import { CodexProvider } from './providers/codex.ts';
import { FakeProvider } from './providers/fake.ts';
import { KeepAwake } from './keep-awake.ts';
import { MergeWatcher } from './merges.ts';
import type { Provider, ProviderMap } from './providers/types.ts';
import { Scheduler } from './scheduler.ts';
import { Store } from './store.ts';

const HOST = '127.0.0.1';
const port = Number(process.env.AGENT_QUEUE_PORT ?? 4747);
const dev = process.argv.includes('--dev');
const root = resolve(import.meta.dirname, '../..');

const home = process.env.AGENT_QUEUE_HOME ?? join(homedir(), '.agent-queue');
// Logs and prompts can be sensitive, so only this user can read the folder.
mkdirSync(home, { recursive: true, mode: 0o700 });
const dataDir = realpathSync(home);

async function main() {
  const limit = readProviderLimit(dataDir);
  const store = new Store(join(dataDir, 'queue.db'));
  const all: Provider[] = [new ClaudeProvider(), new CodexProvider(), new FakeProvider()];
  const providers: ProviderMap = new Map(all.filter((p) => !limit || limit.includes(p.id)).map((p) => [p.id, p]));
  const scheduler = new Scheduler(store, providers, join(dataDir, 'worktrees'));
  scheduler.onDone = (taskId, runId) => autoPullRequest(store, taskId, runId);
  const merges = new MergeWatcher(store);
  const keepAwake = process.platform === 'darwin' && process.env.AGENT_QUEUE_KEEP_AWAKE !== '0'
    ? new KeepAwake(store) : undefined;
  const app = buildApp({ store, scheduler, merges, keepAwake, limited: limit !== null, providers, port, dataDir, webRoot: dev ? undefined : join(root, 'dist') });

  if (dev) {
    const { createServer } = await import('vite');
    const vite = await createServer({
      configFile: join(root, 'vite.config.ts'),
      server: { middlewareMode: true, hmr: { server: app.server } },
    });
    app.setNotFoundHandler((request, reply) => {
      reply.hijack();
      vite.middlewares(request.raw, reply.raw);
    });
    app.addHook('onClose', () => vite.close());
  }

  await app.listen({ host: HOST, port });
  await scheduler.start();
  merges.start();
  keepAwake?.start();
  if (limit) console.log(`Limited to ${[...providers.values()].map((p) => p.label).join(' and ')} by ${join(dataDir, 'config.json')}`);
  console.log(`Agent Queue is running at http://${HOST}:${port}`);

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    console.log('Stopping agents. Their tasks go back in the queue.');
    keepAwake?.stop();
    await scheduler.shutdown();
    await merges.stop();
    await app.close();
    store.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('SIGHUP', stop);
}

main().catch((error: NodeJS.ErrnoException) => {
  console.error(error.code === 'EADDRINUSE'
    ? `Port ${port} is in use. Set AGENT_QUEUE_PORT to use another one.` : error.message);
  process.exit(1);
});
