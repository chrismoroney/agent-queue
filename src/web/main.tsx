import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useAction, useBoard, call } from './api.ts';
import { Board } from './Board.tsx';
import { time } from './format.ts';
import { Projects } from './Projects.tsx';
import { SummaryPage } from './SummaryPage.tsx';
import { summarize } from '../shared/summary.ts';
import './style.css';
import { TaskPage } from './TaskPage.tsx';

function useHash() {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const update = () => { setHash(location.hash); scrollTo(0, 0); };
    addEventListener('hashchange', update);
    return () => removeEventListener('hashchange', update);
  }, []);
  return hash;
}

function App() {
  const { board, connected } = useBoard();
  const hash = useHash();
  const { error, run } = useAction();
  const taskId = Number(/^#\/task\/(\d+)$/.exec(hash)?.[1]);
  const onProjects = hash === '#/projects';
  const onSummary = hash === '#/summary';
  const { newCount, running } = board ? summarize(board) : { newCount: 0, running: 0 };

  // The user has often just merged something on GitHub when they come back to this page.
  useEffect(() => {
    const look = () => {
      if (!document.hidden) call('POST', '/api/merges/look').catch(() => { /* the page says when the server is gone */ });
    };
    look();
    addEventListener('focus', look);
    document.addEventListener('visibilitychange', look);
    return () => {
      removeEventListener('focus', look);
      document.removeEventListener('visibilitychange', look);
    };
  }, []);

  useEffect(() => {
    document.title = running > 0 ? `(${running}) Agent Queue` : 'Agent Queue';
  }, [running]);

  return (
    <>
      <header className="top">
        <h1><a href="#/">Agent Queue</a></h1>
        <nav>
          <a href="#/" aria-current={!onProjects && !onSummary && !taskId ? 'page' : undefined}>Board</a>
          <a href="#/summary" aria-current={onSummary ? 'page' : undefined}>
            Summary{newCount > 0 && <span className="new" aria-label={`${newCount} new`}>{newCount}</span>}
          </a>
          <a href="#/projects" aria-current={onProjects ? 'page' : undefined}>Projects</a>
        </nav>
        {board && (
          <div className="end controls">
            {board.limited && <span className="muted">{board.providers.map((p) => p.label).join(' and ')} only</span>}
            {board.keepingAwake && (
              <span className="muted" title="Until no tasks are running or due to start within 12 hours. Closing the lid still puts it to sleep.">Keeping this Mac awake</span>
            )}
            <label className="inline">
              Run at once
              <select
                value={board.settings.maxConcurrent}
                onChange={(e) => run(() => call('PUT', '/api/settings', { maxConcurrent: Number(e.target.value) }))}
              >
                {[...new Set([1, 2, 3, 4, 6, 8, board.settings.maxConcurrent])].sort((a, b) => a - b)
                  .map((n) => <option key={n}>{n}</option>)}
              </select>
            </label>
          </div>
        )}
      </header>
      <main>
        {error && <p className="notice bad" role="alert">{error}</p>}
        {!connected && <p className="notice bad" role="status">Lost the connection to the server. Reconnecting…</p>}
        {board?.providers.filter((p) => p.pausedUntil).map((p) => (
          <p className="notice warn" key={p.id}>
            <span><strong>{p.label} is paused</strong> until {time(p.pausedUntil!)}. {p.pauseReason}</span>
            <button onClick={() => run(() => call('POST', `/api/providers/${p.id}/resume`))}>Resume now</button>
          </p>
        ))}
        {!board ? (connected && <p className="muted">Loading…</p>)
          : taskId ? <TaskPage key={taskId} id={taskId} board={board} />
          : onProjects || board.projects.length === 0 ? <Projects board={board} />
          : onSummary ? <SummaryPage board={board} />
          : <Board board={board} />}
      </main>
    </>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
