import type { Usage } from '../../shared/types.ts';
import { INSTRUCTIONS, runCli, shorten, withSessionFallback, type CliParser } from './cli.ts';
import type { Provider, ProviderEvent, ProviderRun, StartOptions } from './types.ts';

const MISSING_SESSION = /no rollout found for thread id/i;
const LIMIT_TEXT = /you['’]ve hit your usage limit|you hit your spend cap|quota exceeded|has reached its spend limit|to use codex with your chatgpt plan/i;
const LOGIN_TEXT = /not logged in|codex login|(sign|log) in again|401 unauthorized/i;

const NO_NETWORK = 'Your commands have no network access, so work with the dependencies that are already installed.';

/** Runs Codex with whatever login the `codex` command already has. */
export class CodexProvider implements Provider {
  readonly id = 'codex';
  readonly label = 'Codex';
  constructor(private file = 'codex') {}

  start(options: StartOptions): ProviderRun {
    return withSessionFallback(options, MISSING_SESSION, (o) => this.run(o));
  }

  private run({ prompt, cwd, sessionId, sessionUsage }: StartOptions): ProviderRun {
    const args = [
      'exec', '--json', '--sandbox', 'workspace-write',
      // The user's own Codex settings could loosen these two. "never" means that Codex
      // cannot ask to run something outside the sandbox. The sandbox itself stays on.
      '-c', 'approval_policy="never"',
      '-c', 'sandbox_workspace_write.network_access=false',
      // The sandbox option has to come before `resume`, which does not take it.
      ...(sessionId ? ['resume', sessionId] : []),
      '-', // read the prompt from stdin
    ];
    const input = `${INSTRUCTIONS} ${NO_NETWORK}\n\nThe task:\n${prompt}`;
    return runCli({ file: this.file, args, cwd, input }, new CodexParser(sessionId ? sessionUsage : {}));
  }
}

export class CodexParser implements CliParser {
  private completed = false;
  private failure = '';
  private lastMessage = '';
  private usage: Usage | undefined;

  /** `earlier`: what the resumed session had used before, since Codex reports the total. */
  constructor(private earlier: Usage = {}) {}

  message(m: Record<string, any>): ProviderEvent[] {
    switch (m.type) {
      case 'thread.started': return [{ type: 'session', sessionId: String(m.thread_id) }];
      case 'item.started': return this.itemStarted(m.item ?? {});
      case 'item.completed': return this.itemCompleted(m.item ?? {});
      case 'turn.completed':
        this.completed = true;
        this.usage = {
          // Cached input is already part of input_tokens.
          inputTokens: Math.max(0, (m.usage?.input_tokens ?? 0) - (this.earlier.inputTokens ?? 0)),
          outputTokens: Math.max(0, (m.usage?.output_tokens ?? 0) - (this.earlier.outputTokens ?? 0)),
        };
        return [];
      case 'turn.failed':
        this.failure = m.error?.message ?? 'The Codex turn failed.';
        return [];
      // Not always the end: Codex also sends these while it reconnects.
      case 'error': return [{ type: 'log', kind: 'error', text: String(m.message) }];
      default: return [];
    }
  }

  private itemStarted(item: Record<string, any>): ProviderEvent[] {
    if (item.type === 'command_execution') {
      return [{ type: 'log', kind: 'tool', text: shorten(`Shell: ${String(item.command).replace(/^\S*sh -lc /, '').trim()}`) }];
    }
    if (item.type === 'mcp_tool_call') return [{ type: 'log', kind: 'tool', text: `${item.server}: ${item.tool}` }];
    return [];
  }

  private itemCompleted(item: Record<string, any>): ProviderEvent[] {
    const failed = item.status === 'failed' || item.status === 'declined';
    const log = (kind: 'agent' | 'tool' | 'error' | 'system', text: unknown): ProviderEvent[] =>
      (typeof text === 'string' && text.trim() ? [{ type: 'log', kind, text: kind === 'agent' ? text : shorten(text.trim()) }] : []);
    switch (item.type) {
      case 'agent_message':
        this.lastMessage = item.text ?? '';
        return log('agent', item.text);
      case 'command_execution': return log(failed ? 'error' : 'tool', item.aggregated_output);
      case 'file_change': {
        const changes = (item.changes ?? []).map((c: Record<string, any>) => `${c.kind} ${c.path}`).join(', ');
        return log(failed ? 'error' : 'tool', `${failed ? 'Edit failed' : 'Edit'}: ${changes}`);
      }
      case 'mcp_tool_call': return log('error', item.error?.message);
      case 'web_search': return log('tool', `Web search: ${item.query ?? ''}`);
      case 'error': return log(item.severity === 'warning' ? 'system' : 'error', item.message);
      default: return [];
    }
  }

  finish(code: number | null, errors: string): ReturnType<CliParser['finish']> {
    const events: ProviderEvent[] = this.usage ? [{ type: 'usage', usage: this.usage }] : [];
    if (this.completed && !this.failure && code === 0) {
      return [...events, { type: 'result', ok: true, message: this.lastMessage }];
    }
    // Startup errors go to the error output, after any warnings.
    const message = this.failure || /^Error: ([\s\S]+)/m.exec(errors)?.[1] || errors
      || `Codex stopped without a result (exit code ${code}).`;
    if (LIMIT_TEXT.test(message)) events.push({ type: 'unavailable', message, resetsAt: resetTime(message) });
    else if (LOGIN_TEXT.test(message)) events.push({ type: 'unavailable', message });
    return [...events, { type: 'result', ok: false, message }];
  }
}

/**
 * Codex only gives the reset time in its message, in local time: "try again at
 * 5:53 PM" for today, or "try again at Dec 31st, 2026 5:53 PM".
 */
export function resetTime(message: string, now = new Date()): number | undefined {
  const match = /try again at (?:([A-Z][a-z]{2}) (\d{1,2})(?:st|nd|rd|th), (\d{4}) )?(\d{1,2}:\d{2} [AP]M)/.exec(message);
  if (!match) return undefined;
  const [, month, day, year, clock] = match;
  const date = month ? `${month} ${day}, ${year}` : now.toDateString();
  const time = new Date(`${date} ${clock}`).getTime();
  // The seconds are cut off, so wait out the whole minute.
  return Number.isNaN(time) ? undefined : time + 60_000;
}
