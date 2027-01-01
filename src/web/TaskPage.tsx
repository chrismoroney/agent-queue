import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { BoardState, LogLine, Repeat, Run, Task } from '../shared/types.ts';
import { Output } from './Output.tsx';
import { Suggestion } from './Suggestion.tsx';
import { RepeatField } from './RepeatField.tsx';
import { call, useAction } from './api.ts';
import { duration, fromField, PROVIDER_LABELS, REPEAT_LABELS, RUN_LABELS, startsLater, startText, statusLabel, time, toField, usageText } from './format.ts';

interface Details { task: Task & { waitingFor: string }; runs: Run[] }

export function TaskPage({ id, board }: { id: number; board: BoardState }) {
  const [details, setDetails] = useState<Details | null>(null);
  const [diff, setDiff] = useState('');
  const [loadError, setLoadError] = useState('');
  const [note, setNote] = useState('');
  const [pullRequestUrl, setPullRequestUrl] = useState('');
  const { busy, error, run } = useAction();
  const now = useNow();

  // The board is replaced on every change, so it also says when to reload this page.
  useEffect(() => {
    let current = true;
    call<Details>('GET', `/api/tasks/${id}`).then(
      (d) => { if (current) { setDetails(d); setLoadError(''); } },
      (e: Error) => { if (current) setLoadError(e.message); });
    return () => { current = false; };
  }, [id, board]);

  // The branch only changes when a run commits, which also updates its summary.
  const diffKey = details?.runs.map((r) => `${r.id}${r.status}${JSON.stringify(r.diffSummary)}`).join();
  useEffect(() => {
    let current = true;
    if (diffKey) {
      call<{ diff: string }>('GET', `/api/tasks/${id}/diff`)
        .then((d) => { if (current) setDiff(d.diff); }, () => { /* the page's own error covers this */ });
    }
    return () => { current = false; };
  }, [id, diffKey]);

  if (loadError && !details) return <p className="notice bad" role="alert">{loadError}</p>;
  if (!details) return <p className="muted">Loading…</p>;
  const { task, runs } = details;
  const project = board.projects.find((p) => p.id === task.projectId);
  const later = startsLater(task);
  const active = task.status === 'running' || task.status === 'checking';
  const retryable = task.status === 'failed' || task.status === 'needs_me';
  const lastCheck = runs.findLast((r) => r.checkResult !== null);
  const stopped = !active && task.status !== 'queued' && task.status !== 'suggested';
  const canOpenPullRequest = !task.mergedAt && !task.archivedAt && stopped && !!runs.findLast((r) => r.diffSummary)?.diffSummary?.files;
  const archive = (archived: boolean) => run(async () => {
    setNote((await call<{ note: string }>('POST', `/api/tasks/${id}/archive`, { archived })).note);
  });
  const openPullRequest = () => {
    // Opened right away, because browsers block a new tab that comes later.
    const tab = window.open('', '_blank');
    if (tab) {
      tab.opener = null;
      tab.document.title = 'Pushing…';
      tab.document.body.textContent = `Pushing ${task.branch} to GitHub…`;
    }
    void run(async () => {
      setPullRequestUrl('');
      const { url } = await call<{ url: string }>('POST', `/api/tasks/${id}/pull-request`);
      setPullRequestUrl(url);
      if (tab) tab.location.href = url;
    }).then((ok) => { if (!ok) tab?.close(); });
  };
  const act = (path: string, body: object = {}) => run(() => call('POST', `/api/tasks/${id}/${path}`, body));

  return (
    <article>
      <div className="heading">
        <h2>{task.title}</h2>
        <div className="buttons">
          {canOpenPullRequest && (
            <button className={task.status === 'done' ? 'primary' : undefined} disabled={busy} onClick={openPullRequest}
              title="Pushes this task's branch to GitHub, then opens the pull request page">Push and open pull request</button>
          )}
          {(active || task.status === 'queued') && <button className="danger" disabled={busy} onClick={() => act('cancel')}>Cancel</button>}
          {retryable && <button className="primary" disabled={busy} onClick={() => act('retry')}>Retry</button>}
          {stopped && (task.archivedAt
            ? <button disabled={busy} onClick={() => archive(false)}>Unarchive</button>
            : <button className={task.mergedAt ? 'primary' : undefined} disabled={busy} onClick={() => archive(true)}
                title="Hides this task and removes its worktree folder. The branch stays.">Archive</button>)}
          {retryable && task.branch && (
            <button disabled={busy} onClick={() => act('retry', { fresh: true })} title="Uses a new branch and keeps the old one">Start over</button>
          )}
        </div>
      </div>
      <p>
        <span className={`badge ${task.status}`}><span className="dot" />{statusLabel(task.status)}</span>
        {' '}{later ? startText(later) : task.waitingFor || task.statusReason}
      </p>
      {task.status === 'queued' && (
        <p>
          <label className="inline">
            <input type="checkbox" checked={task.independent} disabled={busy}
              onChange={(e) => { const independent = e.target.checked; void run(() => call('PUT', `/api/tasks/${id}/independent`, { independent })); }} />
            Independent: may run alongside other tasks in this project
          </label>
        </p>
      )}
      {task.status === 'queued' && <StartTime key={`${task.startAt}${task.repeat}`} task={task} />}
      {(task.mergedAt || task.archivedAt || task.repeat) && (
        <p className="tags">
          {task.repeat && <span className="tag">{REPEAT_LABELS[task.repeat]}</span>}
          {task.mergedAt && <span className="tag merged">Merged into {project?.baseBranch}</span>}
          {task.archivedAt && <span className="tag">Archived</span>}
        </p>
      )}
      {note && <p className="notice warn" role="status">{note}</p>}
      {error && <p className="notice bad" role="alert">{error}</p>}
      {pullRequestUrl && (
        <p className="notice good" role="status">
          <span>The branch is on GitHub. <a href={pullRequestUrl} target="_blank" rel="noreferrer">Finish the pull request there</a>.</span>
        </p>
      )}

      {task.status === 'suggested' && project && <Suggestion task={task} project={project} board={board} />}

      {task.status !== 'suggested' && <><dl className="panel">
        <dt>Project</dt><dd>{project?.name}</dd>
        <dt>Provider</dt><dd>{PROVIDER_LABELS[task.provider]}</dd>
        {task.dependsOn && <><dt>Depends on</dt><dd><a href={`#/task/${task.dependsOn}`}>Task {task.dependsOn}</a></dd></>}
        {task.branch && <><dt>Branch</dt><dd><code>{task.branch}</code></dd></>}
        {task.worktree && <><dt>Worktree</dt><dd><code>{task.worktree}</code></dd></>}
        <dt>Prompt</dt><dd className="pre">{task.prompt}</dd>
      </dl>

      <Output runs={runs} active={active} />

      <h3>Log</h3>
      <Log id={id} runs={runs} /></>}

      {lastCheck && (
        <>
          <h3>Check: {lastCheck.checkResult}</h3>
          {lastCheck.checkResult === 'skipped'
            ? <p className="muted">This project has no check command.</p>
            : <pre className="box">{lastCheck.checkOutput || '(no output)'}</pre>}
        </>
      )}

      {diff && <><h3>Changes</h3><Diff text={diff} /></>}

      {runs.length > 0 && (
        <>
          <h3>Runs</h3>
          <div className="scroll">
            <table>
              <thead><tr><th>Run</th><th>Result</th><th>Started</th><th>Took</th><th>Usage</th></tr></thead>
              <tbody>
                {runs.map((r, i) => (
                  <tr key={r.id}>
                    <td>{i + 1}</td>
                    <td>{RUN_LABELS[r.status]}{r.error && <div className="muted">{r.error}</div>}</td>
                    <td>{time(r.startedAt)}</td>
                    <td>{duration(r, now)}</td>
                    <td>{r.usage ? usageText(r.usage) : 'Not reported'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </article>
  );
}

function StartTime({ task }: { task: Task }) {
  const [value, setValue] = useState(toField(startsLater(task)));
  const { busy, error, run } = useAction();
  const [repeat, setRepeat] = useState<Repeat | ''>(task.repeat ?? '');
  const save = (body: object) => run(() => call('PUT', `/api/tasks/${task.id}/start`, body));
  return (
    <>
      <form className="filters" onSubmit={(e) => { e.preventDefault(); void save({ startAt: fromField(value), repeat: repeat || null }); }}>
        <label className="inline">Start at
          <input type="datetime-local" required value={value} onChange={(e) => setValue(e.target.value)} />
        </label>
        {!task.dependsOn && <label className="inline">Repeat<RepeatField value={repeat} onChange={setRepeat} /></label>}
        <button disabled={busy || !value || (value === toField(task.startAt) && repeat === (task.repeat ?? ''))}>Save time</button>
        {startsLater(task) && (
          <button type="button" disabled={busy} onClick={() => save({ startAt: null })}
            title={`Starts as soon as nothing else is in the way.${task.repeat ? ' The next one still starts at its usual time.' : ''}`}>Start now</button>
        )}
      </form>
      {task.repeat && <p className="muted">Each time, a new task is added when this one starts. Cancel this task to stop the series.</p>}
      {error && <p className="notice bad" role="alert">{error}</p>}
    </>
  );
}

function useNow() {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function Log({ id, runs }: { id: number; runs: Run[] }) {
  const [lines, setLines] = useState<LogLine[]>([]);
  const box = useRef<HTMLDivElement>(null);
  const follow = useRef(true);

  useEffect(() => {
    // Lines can arrive in bursts, so add them once per frame.
    let waiting: LogLine[] = [];
    let timer: number | undefined;
    const events = new EventSource(`/api/tasks/${id}/logs`);
    events.onmessage = (event) => {
      waiting.push(JSON.parse(event.data));
      timer ??= window.setTimeout(() => {
        timer = undefined;
        const batch = waiting;
        waiting = [];
        setLines((old) => [...old, ...batch].slice(-5000));
      }, 50);
    };
    return () => { events.close(); clearTimeout(timer); setLines([]); };
  }, [id]);

  useLayoutEffect(() => {
    if (follow.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [lines]);

  return (
    <div
      className="box log" ref={box} tabIndex={0} role="log" aria-label="Task log"
      onScroll={({ currentTarget: el }) => { follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 30; }}
    >
      {lines.length === 0 && <span className="muted">Nothing yet.</span>}
      {lines.map((line, i) => (
        <Fragment key={line.id}>
          {line.runId !== lines[i - 1]?.runId && (
            <div className="runmark">Run {runs.findIndex((r) => r.id === line.runId) + 1 || ''}</div>
          )}
          <div className={`line ${line.kind}`}><span className="kind">{line.kind}</span><span>{line.text}</span></div>
        </Fragment>
      ))}
    </div>
  );
}

function Diff({ text }: { text: string }) {
  return (
    <pre className="box diff">
      {text.split('\n').map((line, i) => {
        const kind = /^(diff |index |--- |\+\+\+ |new file|deleted file)/.test(line) ? 'meta'
          : line.startsWith('@@') ? 'hunk' : line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : '';
        return <div key={i} className={kind}>{line || ' '}</div>;
      })}
    </pre>
  );
}
