const NOTE = `## Agent Queue
When I ask you to queue, schedule or hand off work, use the agent-queue tool \`suggest_task\` instead of doing it now.
For a large job that does not need my input, offer to queue it. Write the prompt so that it stands on its own.
If you are already running as an Agent Queue task, do the work yourself.`;

/** How to let the user's own agents suggest tasks. */
export function ConnectAgents({ tool, providers }: { tool: string; providers: string[] }) {
  const path = `'${tool.replaceAll("'", "'\\''")}'`;
  return (
    <details className="panel">
      <summary>Let your coding agents suggest tasks</summary>
      <p>Claude Code and Codex can send work here while you talk to them in a project. Each task waits under <strong>Suggested</strong> until you approve it.</p>
      <p className="muted">Run this once in Terminal, then restart the agent:</p>
      {providers.includes('claude') && <><p className="muted">Claude Code</p><pre className="box">claude mcp add --scope user agent-queue -- node {path}</pre></>}
      {providers.includes('codex') && <><p className="muted">Codex</p><pre className="box">codex mcp add agent-queue -- node {path}</pre></>}
      <p className="muted">Then ask for it, such as “queue a task to add dark mode”. To make it a habit, add this to a project's CLAUDE.md or AGENTS.md:</p>
      <pre className="box">{NOTE}</pre>
      <p className="muted">An agent sees tasks and answers only for the project it is working in. It must run on this computer, with Agent Queue running.</p>
    </details>
  );
}
