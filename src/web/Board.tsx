import { useState, type FormEvent } from 'react';
import type { BoardState, BoardTask, DiffSummary, ProviderId } from '../shared/types.ts';
import { call, useAction } from './api.ts';
import { count, PROVIDER_LABELS, STATUSES } from './format.ts';

export function Board({ board }: { board: BoardState }) {
  const [project, setProject] = useState(0);
  const [provider, setProvider] = useState<ProviderId | ''>('');
  const tasks = board.tasks.filter((t) =>
    (!project || t.projectId === project) && (!provider || t.provider === provider));
  const projectName = (id: number) => board.projects.find((p) => p.id === id)?.name ?? '';

  return (
    <>
      <QuickAdd board={board} />
      <div className="filters">
        <label className="inline">Project
          <select value={project} onChange={(e) => setProject(Number(e.target.value))}>
            <option value={0}>All projects</option>
            {board.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <label className="inline">Provider
          <select value={provider} onChange={(e) => setProvider(e.target.value as ProviderId | '')}>
            <option value="">All providers</option>
            {board.providers.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
          </select>
        </label>
      </div>
      <div className="board">
        {STATUSES.map(({ id, label }) => {
          let column = tasks.filter((t) => t.status === id);
          // Queued tasks stay in the order they will run. The rest show the latest first.
          if (id !== 'queued') column = column.sort((a, b) => b.updatedAt - a.updatedAt);
          return (
            <section key={id} className={`column ${id}`} aria-label={label}>
              <h2><span className="dot" />{label}<span className="count">{column.length}</span></h2>
              {column.map((t) => <Card key={t.id} task={t} project={projectName(t.projectId)} />)}
            </section>
          );
        })}
      </div>
    </>
  );
}

function Card({ task, project }: { task: BoardTask; project: string }) {
  const note = task.waitingFor || task.statusReason;
  const diff = task.status !== 'queued' && task.lastRun?.diffSummary;
  return (
    <a className="card" href={`#/task/${task.id}`}>
      <span className="title">{task.title}</span>
      <span className="muted">#{task.id} · {project} · {PROVIDER_LABELS[task.provider]}</span>
      {(task.priority !== 0 || task.independent) && (
        <span className="muted">
          {[task.priority !== 0 && `Priority ${task.priority}`, task.independent && 'Independent'].filter(Boolean).join(' · ')}
        </span>
      )}
      {note && <span className="note">{note}</span>}
      {diff && diff.files > 0 && <span className="muted"><DiffCount diff={diff} /></span>}
    </a>
  );
}

export function DiffCount({ diff }: { diff: DiffSummary }) {
  return <>{count(diff.files, 'file')} <b className="add">+{diff.insertions}</b> <b className="del">−{diff.deletions}</b></>;
}

const EMPTY = { title: '', prompt: '', dependsOn: 0, independent: false, priority: 0, timeLimitMinutes: 60 };

function QuickAdd({ board }: { board: BoardState }) {
  const [form, setForm] = useState(EMPTY);
  const [projectId, setProjectId] = useState(board.projects[0]!.id);
  const [chosen, setChosen] = useState<ProviderId | ''>('');
  const { busy, error, run } = useAction();
  const set = (values: Partial<typeof EMPTY>) => setForm((f) => ({ ...f, ...values }));

  const project = board.projects.find((p) => p.id === projectId) ?? board.projects[0]!;
  const provider = chosen && project.allowedProviders.includes(chosen) ? chosen : project.defaultProvider;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const added = await run(() => call('POST', '/api/tasks', {
      ...form, project: project.id, provider, dependsOn: form.dependsOn || null,
    }));
    if (added) setForm((f) => ({ ...EMPTY, timeLimitMinutes: f.timeLimitMinutes }));
  };

  return (
    <form className="panel" onSubmit={submit}>
      <div className="row">
        <label>Project
          <select value={project.id} onChange={(e) => { setProjectId(Number(e.target.value)); set({ dependsOn: 0 }); }}>
            {board.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <label>Provider
          <select value={provider} onChange={(e) => setChosen(e.target.value as ProviderId)}>
            {project.allowedProviders.map((p) => <option key={p} value={p}>{PROVIDER_LABELS[p]}</option>)}
          </select>
        </label>
        <label className="grow">Title (optional)
          <input value={form.title} maxLength={200} onChange={(e) => set({ title: e.target.value })} />
        </label>
      </div>
      <label>Prompt
        <textarea
          required rows={3} value={form.prompt} onChange={(e) => set({ prompt: e.target.value })}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) e.currentTarget.form!.requestSubmit(); }}
        />
      </label>
      <details>
        <summary>Order and limits</summary>
        <div className="row">
          <label className="grow">Depends on
            <select value={form.dependsOn} onChange={(e) => set({ dependsOn: Number(e.target.value) })}>
              <option value={0}>Nothing: start from {project.baseBranch}</option>
              {board.tasks.filter((t) => t.projectId === project.id).sort((a, b) => b.id - a.id)
                .map((t) => <option key={t.id} value={t.id}>#{t.id} {t.title}</option>)}
            </select>
          </label>
          <label>Priority (higher runs first)
            <input type="number" required min={-1000} max={1000} value={form.priority}
              onChange={(e) => set({ priority: e.target.valueAsNumber || 0 })} />
          </label>
          <label>Time limit (minutes)
            <input type="number" required min={1} max={1440} value={form.timeLimitMinutes || ''}
              onChange={(e) => set({ timeLimitMinutes: e.target.valueAsNumber || 0 })} />
          </label>
        </div>
        <label className="inline">
          <input type="checkbox" checked={form.independent} onChange={(e) => set({ independent: e.target.checked })} />
          Independent: may run alongside other tasks in this project
        </label>
      </details>
      {error && <p className="notice bad" role="alert">{error}</p>}
      <button className="primary" disabled={busy}>Add task</button>
    </form>
  );
}
