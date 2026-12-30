import type { BoardState, BoardTask } from '../shared/types.ts';
import { summarize } from '../shared/summary.ts';
import { call, useAction } from './api.ts';
import { DiffCount } from './Board.tsx';
import { count, PROVIDER_LABELS, time } from './format.ts';

export function SummaryPage({ board }: { board: BoardState }) {
  const { needsMe, failed, done, running, queued, newCount, upTo } = summarize(board);
  const { busy, error, run } = useAction();
  const waiting = [running && `${running} running`, queued && `${queued} queued`].filter(Boolean).join(' and ');

  return (
    <article>
      <div className="heading">
        <div>
          <h2>{newCount ? `${count(newCount, 'task')} finished or stopped` : 'Nothing new'}</h2>
          <p className="muted">
            {board.summarySince ? `Since ${time(board.summarySince)}` : 'Since you started using Agent Queue'}
            {waiting && ` · ${waiting}`}
          </p>
        </div>
        {newCount > 0 && (
          <button disabled={busy} onClick={() => run(() => call('PUT', '/api/summary', { since: upTo }))}>Clear summary</button>
        )}
      </div>
      {error && <p className="notice bad" role="alert">{error}</p>}
      <Group board={board} status="needs_me" title="Needs me" tasks={needsMe} empty="No task needs you." />
      <Group board={board} status="failed" title="Failed" tasks={failed} empty="No new failures." />
      <Group board={board} status="done" title="Finished" tasks={done} empty="No newly finished tasks." />
      <p className="muted">
        Clearing hides failed and finished tasks here and keeps them on the board. Tasks that need you stay until you retry them.
      </p>
    </article>
  );
}

function Group(props: { board: BoardState; status: string; title: string; tasks: BoardTask[]; empty: string }) {
  const { board, status, title, tasks, empty } = props;
  return (
    <section className={`group ${status}`}>
      <h3><span className="dot" />{title}<span className="muted">{tasks.length}</span></h3>
      {tasks.length === 0 ? <p className="muted">{empty}</p> : (
        <ul>
          {tasks.map((task) => {
            const project = board.projects.find((p) => p.id === task.projectId);
            const held = status === 'done' ? 0
              : board.tasks.filter((t) => t.dependsOn === task.id && t.status === 'queued').length;
            return (
              <li key={task.id}>
                <a href={`#/task/${task.id}`}>{task.title}</a>
                {task.statusReason && <span className="reason">{task.statusReason}</span>}
                <span className="muted">
                  {project?.name} · {PROVIDER_LABELS[task.provider]} · {time(task.updatedAt)}
                  {!!task.lastRun?.diffSummary?.files && <> · <DiffCount diff={task.lastRun.diffSummary} /></>}
                  {held > 0 && ` · ${count(held, 'task')} waiting for this`}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
