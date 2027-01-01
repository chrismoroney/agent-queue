# Agent Queue

A local web app that runs a backlog of coding prompts across your git projects.
Each task gets its own branch and worktree. Nothing is ever merged or deleted for you,
and nothing is pushed unless you ask for a pull request.

It has a queue, scheduler and board, with **Claude Code**, **Codex** and a **fake** agent.

## Run it

Needs macOS or Linux, Node 22.13 or later, and git.

```bash
npm install
npm start
```

Open http://127.0.0.1:4747. For development, `npm run dev` reloads the UI as you edit;
restart it after changing the server. `npm test` runs the tests.

| Variable | Default | |
|---|---|---|
| `AGENT_QUEUE_PORT` | `4747` | Port on 127.0.0.1 |
| `AGENT_QUEUE_HOME` | `~/.agent-queue` | Database, logs and worktrees |
| `AGENT_QUEUE_KEEP_AWAKE` | `1` | `0` lets a Mac sleep while tasks are waiting |

## Import projects

On the Projects page, **Import from Claude Code** lists the git repositories you have used with Claude Code
on this computer. It reads only folder paths from Claude Code's files, and nothing is added until you pick it.

Tasks run in new worktrees, which have only the files that git tracks. If a project needs an untracked file
such as `.env`, copy it in the setup command: `cp ~/code/my-project/.env . && npm ci`. Make sure git ignores it,
or it will be committed with the task.

## Limit a computer to one provider

Each project lists the providers it allows, and the server checks that when a task is added and again before it runs.
To turn a provider off for every project on a computer, for example where work rules allow only Codex, make this file
and restart Agent Queue:

```bash
mkdir -p ~/.agent-queue && echo '{"providers": ["codex"]}' > ~/.agent-queue/config.json
```

Then nothing else can be chosen, imported or run, and the top of the page says "Codex only". Tasks already queued for
another provider become "Needs me". If the file has a mistake in it, Agent Queue does not start. The file belongs to the
data folder, so with another `AGENT_QUEUE_HOME` it needs its own. The names are `claude`, `codex` and `fake`.

This limits which agent Agent Queue starts. It does not control what that agent, a setup or check command, or a pull
request sends elsewhere.

## How tasks run

1. A branch `agent-queue/<id>-<title>` and its worktree are made from the project's base branch,
   or from the branch of the task it depends on.
2. The setup command runs once in the new worktree.
3. The agent works, and Agent Queue commits the result.
4. The check command runs. If it fails, the agent gets one more try with the output,
   then the task becomes "Needs me".

Tasks in a project run one at a time, by priority and then age, unless marked independent. You can mark a task
when you add it, or on its page while it is queued. Independent tasks that change the same files can conflict
when you merge them.
A task does not see an earlier task's changes unless it depends on it.
The time limit covers one start of a task, from setup to the last check.

Files that setup or the check create are committed too unless git ignores them,
so keep things like `node_modules` in `.gitignore`.

Worktrees stay until you archive the task. The branch is kept.

## Output

A task's page shows the agent's final answer under **Output**, above the log. For a review or a question, that is the
whole result: ask for a report in the prompt, and tell the agent not to change any files. If the task ran more than
once, the newest answer is shown and the earlier ones are below it.

Pictures in an answer are not loaded, and only web links can be clicked, so opening one contacts no other site.

## Tasks from your agents

Claude Code and Codex can send work here while you talk to them in a project. Open **Let your coding agents suggest
tasks** on the Projects page for the command that connects them. Then ask, such as "queue a task to add dark mode".

- Each task waits in the **Suggested** column. Open it to read, change, schedule, approve or dismiss it.
  Nothing runs before you approve it.
- An agent reaches only the project whose folder it works in. It can list that project's tasks and read their
  prompts and answers, so an agent should not be used in a project that does not allow it.
- Agents that Agent Queue itself started cannot suggest tasks.
- It works only on this computer, while Agent Queue is running. If you use another `AGENT_QUEUE_PORT`, the tool
  needs the same variable.

The approval keeps helpful agents from filling your queue. It is not protection against hostile software: any program
that runs as you on this computer can use Agent Queue's own API.

## Start times

Set **Start at** when you add a task, and it stays queued until then. To change the time, or to start it now,
open the task. Its branch is made when it starts, so it gets the base branch as it is on this computer at that moment.

A start time is the earliest a task can start. It still waits for a free slot, for other tasks in its project and
for a paused provider. Several tasks that become ready together start by priority and then age.

Agent Queue must be running and the computer awake. If not, the task starts as soon as both are true again.
See below for how that works on a Mac.

## Repeating tasks

A task with a start time can repeat every day, every weekday or every week, at the same local time. Each time is
a new task with its own branch, starting from the base branch as it is then. The next one is added when the current
one starts, so at most one is waiting: times missed while the computer was off run once, not several times.

To change or stop a series, open its queued task. Cancelling that task ends the series. Cancelling one that is
already running does not. **Start now** adds a run and keeps the usual times. A series carries on even if you have not merged the earlier results, and uses your plan's
limits each time. A repeating task cannot depend on another task.

## Keeping a Mac awake

While a task is running, waiting to start or due to start within 12 hours, Agent Queue keeps the Mac from going to sleep when idle,
and the top of the page says so. The display can still turn off. Once nothing is left to run, the Mac can sleep again.
A task that waits for one that failed does not count.

It cannot wake a sleeping Mac, and closing a laptop's lid still puts it to sleep. So a Mac that
is asleep when a task is due starts it late. Set `AGENT_QUEUE_KEEP_AWAKE=0` to turn this off. On Linux it does nothing.

## Summary

The Summary page lists what finished or failed since you last cleared it, and every task that needs you.
The number in the menu counts what is new.

## Claude Code

Agent Queue runs your own `claude` command with its existing login. Run `claude` once by itself
to sign in, and keep it up to date (`claude update`): this needs version 2.1.259 or later.

- It uses `auto` mode, where a safety classifier reviews risky actions, and anything that would
  need your approval is denied. Auto mode lowers the risk of unattended work but does not remove it.
- Pushing, merging and deleting branches are denied as well.
- Your user and project settings, hooks and MCP servers load as usual, even in a repo you have
  never opened in Claude Code. Only add projects you trust.
- If `ANTHROPIC_API_KEY` is set where you start Agent Queue, Claude Code uses it instead of your
  subscription. The task's log says so.
- At a usage limit, Claude's tasks pause until the reset time. If Claude is signed out or missing,
  they pause for 30 minutes at a time. **Resume now** on the board retries at once.

## Codex

Agent Queue runs your own `codex` command with its existing login. Sign in once with `codex login`.
It was built against Codex 0.180.0.

- It uses the `workspace-write` sandbox: commands can write only to the task's worktree and the
  system's temporary folders, and git data is read-only. Keep your projects out of `/tmp`.
- Commands have no network access, whatever your Codex settings say, and Codex cannot ask to leave
  the sandbox. Put anything that needs a download in the project's setup command.
  Codex's own web search tool follows your Codex settings.
- Codex loads a project's own Codex settings and MCP servers only if you have trusted that project.
- At a usage limit, Codex's tasks pause until the time in Codex's message. If Codex is signed out or
  missing, they pause for 30 minutes at a time.

## Pull requests

When a task has changes, its page has a **Push and open pull request** button. It pushes that task's branch
to the project's `origin` on GitHub with your usual git login, then opens GitHub's pull request page with the
title and prompt filled in. Nothing is created until you confirm it there. After a retry, use it again to push
the new commits.

To have this happen by itself, edit the project and tick **Push each finished task and open its pull request page**.
It is off unless you turn it on. Each task that becomes Done with changes is then pushed, and its page opens in your
default browser, also if Agent Queue's own page is closed. It sends the branch and the prompt to GitHub before you have
looked at them, so leave it off where that is not allowed. Failed tasks, ones that need you and ones without changes
are never pushed. If it does not work, the task is still done, its log says why, and the button is still there.

## Merged and archived tasks

A finished task is marked **Merged** once its changes are in the project's base branch, here or on GitHub,
whether by a merge, a squash or a rebase. Agent Queue looks every minute, when you come back
to its page, and when you click **Check for merges**. If it cannot reach GitHub, the board says why.
By itself, it contacts GitHub only for projects with a pushed task branch. Looking never changes your branches or files.

A task that you archived in the last day is still checked. Later, it is tagged if the merge is already known here.

**Archive** hides a task from the board and summary and removes its worktree folder. The branch stays, and so does
the folder if it holds uncommitted work. Tick **Show archived** to find a task again.

## Try the fake agent

Put a tag in the prompt: `[fake:fail]`, `[fake:limit]`, `[fake:slow]`, `[fake:nochange]`,
`[fake:broken]` or `[fake:broken-once]`. For the last two, set the project's check command to
`test ! -f BROKEN`.

## Add tasks from other tools

```bash
curl http://127.0.0.1:4747/api/tasks \
  -H 'Content-Type: application/json' \
  -d '{"project": "my-project", "prompt": "Fix the typo in the README"}'
```

`project` is a name or id. Optional: `title`, `provider`, `dependsOn` (a task id),
`independent`, `priority`, `timeLimitMinutes`,
`startAt` (such as `2027-01-31T02:00`, in local time), and with it `repeat` (`daily`, `weekdays` or `weekly`).
