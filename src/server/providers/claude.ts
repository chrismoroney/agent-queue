import type { Usage } from '../../shared/types.ts';
import { runCli, type CliParser } from './cli.ts';
import type { Provider, ProviderEvent, ProviderRun, StartOptions } from './types.ts';

const MODE = 'auto';

const INSTRUCTIONS = `You are running unattended from a task queue, in a git worktree made for this task. \
Nobody can answer questions, so make reasonable choices and say what you chose. \
Stay on the current branch. Do not commit, merge, push, or delete branches: the queue commits your work when you finish.`;

// A second guard behind the instructions and auto mode's own checks.
const DENIED_TOOLS = [
  'AskUserQuestion',
  ...['git push', 'git merge', 'git branch -d', 'git branch -D', 'git branch --delete']
    .flatMap((command) => [`Bash(${command})`, `Bash(${command} *)`]),
];

/** Errors that would stop every task, not only this one. */
const ACCOUNT_ERRORS = new Set(['authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'billing_error']);
const LIMIT_TEXT = /\byou['’]ve (hit|reached) your\b.*\blimit\b/i;
const MISSING_SESSION = /No conversation found with session ID/i;
const MAX_OUTPUT = 1500;

/** Runs Claude Code with whatever login the `claude` command already has. */
export class ClaudeProvider implements Provider {
  readonly id = 'claude';
  readonly label = 'Claude Code';
  constructor(private file = 'claude') {}

  start(options: StartOptions): ProviderRun {
    let run = this.run(options);
    let cancelled = false;
    const startOver = () => {
      run = this.run({ ...options, sessionId: null });
      if (cancelled) run.cancel();
      return run.events;
    };
    async function* events(): AsyncGenerator<ProviderEvent> {
      for await (const event of run.events) {
        // Claude Code clears out old sessions. The prompt still has the whole task.
        if (event.type === 'result' && !event.ok && options.sessionId && MISSING_SESSION.test(event.message)) {
          yield { type: 'log', kind: 'system', text: 'The earlier session is gone. Starting a new one.' };
          yield* startOver();
          return;
        }
        yield event;
      }
    }
    return { events: events(), cancel: () => { cancelled = true; run.cancel(); } };
  }

  private run({ prompt, cwd, sessionId, sessionCostUsd }: StartOptions): ProviderRun {
    const args = [
      '-p', '--output-format', 'stream-json', '--verbose',
      '--permission-mode', MODE, '--permission-prompts', 'none',
      '--append-system-prompt', INSTRUCTIONS,
      '--disallowedTools', ...DENIED_TOOLS,
    ];
    if (sessionId) args.push('--resume', sessionId);
    return runCli({ file: this.file, args, cwd, input: prompt }, new ClaudeParser(sessionId ? sessionCostUsd : 0));
  }
}

export class ClaudeParser implements CliParser {
  private result: Record<string, any> | undefined;
  private errorKind = '';
  private rejectedUntil: number | undefined;
  private rejected = false;
  private toolNames = new Map<string, string>();

  /** `earlierCost`: what the resumed session had cost before, since Claude reports the total. */
  constructor(private earlierCost = 0) {}

  message(m: Record<string, any>): ProviderEvent[] {
    switch (m.type) {
      case 'system': return this.system(m);
      case 'assistant': return this.assistant(m);
      case 'user': return this.toolResults(m);
      case 'rate_limit_event': {
        const info = m.rate_limit_info ?? {};
        this.rejected = info.status === 'rejected';
        // In Unix seconds.
        this.rejectedUntil = this.rejected && typeof info.resetsAt === 'number' ? info.resetsAt * 1000 : undefined;
        return [];
      }
      case 'result':
        // Background work can lead to more than one. The last one counts.
        this.result = m;
        return [];
      default: return [];
    }
  }

  private system(m: Record<string, any>): ProviderEvent[] {
    if (m.subtype === 'init') {
      const events: ProviderEvent[] = [{ type: 'session', sessionId: String(m.session_id) }];
      const say = (text: string) => events.push({ type: 'log', kind: 'system', text });
      say(`Claude Code ${m.claude_code_version ?? ''} with ${m.model ?? 'its default model'}`);
      // The name of the source, such as ANTHROPIC_API_KEY. Never the key.
      if (m.apiKeySource && m.apiKeySource !== 'none') say(`Using an API key (${m.apiKeySource}), not a Claude subscription.`);
      if (m.permissionMode && m.permissionMode !== MODE) {
        say(`Auto mode is not available here, so Claude is in ${m.permissionMode} mode and many actions will be denied.`);
      }
      return events;
    }
    if (m.subtype === 'permission_denied') {
      return [{ type: 'log', kind: 'error', text: `Denied: ${m.message ?? m.tool_name}` }];
    }
    if (m.subtype === 'api_retry') {
      return [{ type: 'log', kind: 'system', text: `API error (${m.error ?? 'unknown'}). Retry ${m.attempt} of ${m.max_retries}.` }];
    }
    return [];
  }

  private assistant(m: Record<string, any>): ProviderEvent[] {
    if (m.error) this.errorKind = String(m.error);
    const events: ProviderEvent[] = [];
    for (const block of blocks(m)) {
      if (block.type === 'text' && block.text.trim()) events.push({ type: 'log', kind: 'agent', text: block.text });
      if (block.type === 'tool_use') {
        this.toolNames.set(block.id, block.name);
        events.push({ type: 'log', kind: 'tool', text: describeTool(block.name, block.input ?? {}) });
      }
    }
    return events;
  }

  /** Shows errors, and what commands printed. Other results, such as file contents, are noise. */
  private toolResults(m: Record<string, any>): ProviderEvent[] {
    const events: ProviderEvent[] = [];
    for (const block of blocks(m)) {
      if (block.type !== 'tool_result') continue;
      if (!block.is_error && this.toolNames.get(block.tool_use_id) !== 'Bash') continue;
      const text = resultText(block.content).trim();
      if (text) events.push({ type: 'log', kind: block.is_error ? 'error' : 'tool', text: shorten(text) });
    }
    return events;
  }

  finish(code: number | null, errors: string): ReturnType<CliParser['finish']> {
    const r = this.result;
    if (!r) {
      return [{ type: 'result', ok: false, message: errors || `Claude Code stopped without a result (exit code ${code}).` }];
    }
    const events: ProviderEvent[] = [{ type: 'usage', usage: this.usage(r) }];
    if (!r.is_error && r.subtype === 'success' && code === 0) {
      return [...events, { type: 'result', ok: true, message: r.result ?? '' }];
    }

    const message = r.errors?.join('\n') || r.result || errors || `Claude Code failed (exit code ${code}).`;
    const isLimit = LIMIT_TEXT.test(message)
      || (this.rejected && (this.errorKind === 'rate_limit' || r.api_error_status === 429));
    if (isLimit) events.push({ type: 'unavailable', message, resetsAt: this.rejectedUntil });
    else if (ACCOUNT_ERRORS.has(this.errorKind)) events.push({ type: 'unavailable', message });
    return [...events, { type: 'result', ok: false, message }];
  }

  private usage(r: Record<string, any>): Usage {
    const u = r.usage ?? {};
    return {
      inputTokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
      outputTokens: u.output_tokens ?? 0,
      ...(typeof r.total_cost_usd === 'number' && { costUsd: Math.max(0, r.total_cost_usd - this.earlierCost) }),
    };
  }
}

function blocks(m: Record<string, any>): Record<string, any>[] {
  return Array.isArray(m.message?.content) ? m.message.content : [];
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => part?.text ?? '').join('\n');
}

const shorten = (text: string) => (text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n…` : text);

function describeTool(name: string, input: Record<string, unknown>): string {
  const detail = input.command ?? input.file_path ?? input.pattern ?? input.url ?? input.query ?? input.description;
  return shorten(`${name}: ${typeof detail === 'string' ? detail : JSON.stringify(input)}`);
}
